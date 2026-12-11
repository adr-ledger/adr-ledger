// 原文強制加密託管 `adr-escrow/3`（spec 06-escrow §7，v0.1.9 增補；只新增，/1、/2 之匯出與語意不變）。
//
// Shape (why it is not /2 with more recipients):
//   content layer   ck = 32 random bytes per record (never reused);
//                   ct = AES-256-GCM(ck, nonce, AAD = "adr-ledger/0.1/escrow\n" || JCS(content_header), pad4096(JCS({record, record_hash, record_secret})))
//                   content_header = {spec, type, escrow_format, suite, tenant_id, agent_id, record_hash}  (stable for the
//                   life of the ciphertext: changing a custodian or rotating a layer key never touches ct, which lives
//                   in write-once storage).
//   wraps           every holder gets its own wrap of ck; each wrap is bound to (content_header, holder, its key ids) by
//                   AAD = "adr-ledger/0.1/escrow-wrap\n" || JCS({...content_header, wrap: {holder, key ids}}):
//                     owner           HPKE(owner pk, ck)                       — the agent operator reads its own data back
//                     deployer        HPKE(deployer pk, ck)          (optional) — three-party mode convenience
//                     release         HPKE(operator pk, HPKE(custodian pk, ck)) — double layer: A ("operator") outside,
//                                                                               custodian inside; opening needs BOTH
//                     release_backup  same with a backup custodian   (optional) — reserved for a second custodian
//   The release wrap never exists in clear at ADR Ledger: unwrapping ADR Ledger's layer yields the custodian's ciphertext (`inner`), and
//   only the custodian layer yields ck. ck is then re-sealed to the requester (sealForRequester) bound to the release id.
//   Only someone who knows ck can add a wrap, so ADR Ledger cannot add itself as a recipient; removing wraps is how crypto-erase
//   works (spec 06-escrow §7.6).
//
// Primitives: the HPKE suite of /1 (RFC 9180 A.1: X25519 / HKDF-SHA256 / AES-128-GCM) for every wrap, AES-256-GCM
// (WebCrypto) for content — zero new dependencies in TS, browser and Python (`cryptography`).

import { x25519 } from '@noble/curves/ed25519.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { canonicalize, canonicalizeToString } from './jcs.js';
import { bytesEqual, concatBytes, fromB64url, toB64url, toHex, utf8 } from './encoding.js';
import { computeRecordHash, sha256 } from './hash.js';
import { deriveSalt } from './secret.js';
import { SPEC_ID } from './sign.js';
import {
  ESCROW_PAD_BLOCK,
  EscrowError,
  escrowKeyId,
  escrowPad,
  escrowUnpad,
  hpkeOpenBase,
  hpkeSealBase,
  type EscrowSealInput,
  type OpenedEscrow,
} from './escrow.js';

export const ESCROW_FORMAT_CUSTODY = 'adr-escrow/3' as const;
export const ESCROW_CUSTODY_SUITE = 'aes-256-gcm+hpke-base/x25519-hkdf-sha256/hkdf-sha256/aes-128-gcm' as const;
export const ESCROW_CUSTODY_HOLDERS = ['owner', 'release', 'release_backup', 'deployer'] as const;
export type EscrowCustodyHolder = (typeof ESCROW_CUSTODY_HOLDERS)[number];
/** Holders whose wrap is the double layer (operator outside, custodian inside). */
export const ESCROW_RELEASE_HOLDERS = ['release', 'release_backup'] as const;
export type EscrowReleaseHolder = (typeof ESCROW_RELEASE_HOLDERS)[number];

export const ESCROW_CUSTODY_INFO = {
  owner: 'adr-ledger/escrow/3/owner',
  deployer: 'adr-ledger/escrow/3/deployer',
  custodian: 'adr-ledger/escrow/3/custodian',
  operator: 'adr-ledger/escrow/3/operator',
  requester: 'adr-ledger/escrow/3/requester',
} as const;

const CONTENT_AAD_PREFIX = `${SPEC_ID}/escrow\n`;
const WRAP_AAD_PREFIX = `${SPEC_ID}/escrow-wrap\n`;
const RELEASE_AAD_PREFIX = `${SPEC_ID}/escrow-release\n`;
/** Sizes (bytes): HPKE enc, a wrapped 32-byte ck, the custodian inner (enc || ct), the outer ct over inner. */
export const ESCROW_CUSTODY_SIZES = { enc: 32, ck: 32, nonce: 12, ckWrap: 48, inner: 80, outer: 96 } as const;

export interface EscrowContentHeader {
  spec: typeof SPEC_ID;
  type: 'escrow';
  escrow_format: typeof ESCROW_FORMAT_CUSTODY;
  suite: typeof ESCROW_CUSTODY_SUITE;
  tenant_id: string;
  agent_id: string;
  record_hash: string;
}
export const ESCROW_CONTENT_HEADER_FIELDS = ['spec', 'type', 'escrow_format', 'suite', 'tenant_id', 'agent_id', 'record_hash'] as const;

/** Key ids of a wrap (what its AAD binds). */
export type EscrowWrapKeys =
  | { holder: 'owner' | 'deployer'; key_id: string }
  | { holder: EscrowReleaseHolder; operator_key_id: string; custodian_key_id: string };

export type EscrowWrap = EscrowWrapKeys & {
  /** base64url HPKE enc (32 bytes); for release wraps: of the OUTER (operator) layer. */
  enc: string;
  /** base64url: 48 bytes (owner / deployer) or 96 bytes (release*: operator layer over the 80-byte custodian inner). */
  ct: string;
};

export interface EscrowCustodyEnvelope extends EscrowContentHeader {
  /** base64url 12-byte AES-GCM nonce of the content layer. */
  nonce: string;
  /** base64url AES-256-GCM ciphertext || 16-byte tag of the padded plaintext (length − 16 ≡ 0 mod 4096). */
  ct: string;
  /** In holder order owner, release, release_backup, deployer; owner and release are required. */
  wraps: EscrowWrap[];
}

export interface EscrowCustodyKeys {
  /** The agent operator's own X25519 public key (it can always read its own records back). */
  owner: Uint8Array;
  /** ADR Ledger's operator-layer wrap key (current registered key; SDK pins it). */
  operator: Uint8Array;
  /** Custodian-layer key (SDK pins it; obtained outside ADR Ledger, fingerprint checkable at the custodian). */
  custodian: Uint8Array;
  /** Optional second custodian (reserved; same double layer with the same operator key). */
  custodianBackup?: Uint8Array;
  /** Optional three-party deployer key. */
  deployer?: Uint8Array;
}

/** Deterministic inputs — test vectors only. */
export interface EscrowCustodyTestRng {
  ck?: Uint8Array;
  nonce?: Uint8Array;
  /** HPKE ephemeral IKM per wrap layer: owner, deployer, release_inner, release_outer, release_backup_inner, release_backup_outer. */
  ikm?: Partial<Record<'owner' | 'deployer' | 'release_inner' | 'release_outer' | 'release_backup_inner' | 'release_backup_outer', Uint8Array>>;
}

// --------------------------------------------------------------------------------------------- helpers

export function escrowContentHeaderOf(env: EscrowContentHeader): EscrowContentHeader {
  const h: Record<string, unknown> = {};
  for (const f of ESCROW_CONTENT_HEADER_FIELDS) h[f] = (env as unknown as Record<string, unknown>)[f];
  return h as unknown as EscrowContentHeader;
}

export function escrowContentAad(header: EscrowContentHeader): Uint8Array {
  return concatBytes(utf8(CONTENT_AAD_PREFIX), canonicalize(escrowContentHeaderOf(header)));
}

export function escrowWrapKeysOf(w: EscrowWrapKeys): EscrowWrapKeys {
  return w.holder === 'owner' || w.holder === 'deployer'
    ? { holder: w.holder, key_id: (w as { key_id: string }).key_id }
    : { holder: w.holder, operator_key_id: (w as { operator_key_id: string }).operator_key_id, custodian_key_id: (w as { custodian_key_id: string }).custodian_key_id };
}

/** AAD of one wrap (both layers of a release wrap use the same AAD). */
export function escrowWrapAad(header: EscrowContentHeader, wrap: EscrowWrapKeys): Uint8Array {
  return concatBytes(utf8(WRAP_AAD_PREFIX), canonicalize({ ...escrowContentHeaderOf(header), wrap: escrowWrapKeysOf(wrap) }));
}

/** AAD of the requester re-seal: binds ck to the release id and the record. */
export function escrowReleaseAad(header: EscrowContentHeader, releaseId: string): Uint8Array {
  return concatBytes(utf8(RELEASE_AAD_PREFIX), utf8(releaseId), utf8('\n'), canonicalize(escrowContentHeaderOf(header)));
}

/** escrow_sha256 (receipt / leaf commitment) = SHA-256 of the envelope's JCS text, lowercase hex. */
export function escrowSha256(env: unknown): string {
  return toHex(sha256(utf8(canonicalizeToString(env))));
}

interface MiniSubtle {
  importKey(format: 'raw', key: Uint8Array, alg: { name: 'AES-GCM' }, extractable: boolean, usages: string[]): Promise<unknown>;
  encrypt(params: object, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
  decrypt(params: object, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}
function subtle(): MiniSubtle {
  const s = (globalThis as { crypto?: { subtle?: MiniSubtle } }).crypto?.subtle;
  if (!s) throw new EscrowError('WebCrypto (crypto.subtle) is not available in this runtime', 'bad_format');
  return s;
}
async function aes256gcm(op: 'encrypt' | 'decrypt', key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  if (key.length !== 32) throw new EscrowError('content key must be 32 bytes', 'bad_key');
  const s = subtle();
  const k = await s.importKey('raw', key, { name: 'AES-GCM' }, false, [op]);
  const params = { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 };
  try {
    const out = op === 'encrypt' ? await s.encrypt(params, k, data) : await s.decrypt(params, k, data);
    return new Uint8Array(out);
  } catch {
    throw new EscrowError('content decryption failed: wrong content key, or ciphertext / header was altered', 'decrypt_failed');
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const ID_RE = /^[a-z]{2}_[a-z2-7]{16}$/;
const b64len = (v: unknown): number => {
  if (typeof v !== 'string') return -1;
  try {
    return fromB64url(v).length;
  } catch {
    return -1;
  }
};

/**
 * Structural check of an /3 envelope (what ADR Ledger checks without any key — strict whitelist, spec 06 §7.2). Returns problems.
 */
export function checkEscrowCustodyEnvelopeShape(env: unknown): string[] {
  const p: string[] = [];
  if (!env || typeof env !== 'object' || Array.isArray(env)) return ['envelope must be an object'];
  const e = env as Record<string, unknown>;
  const allowed = new Set<string>([...ESCROW_CONTENT_HEADER_FIELDS, 'nonce', 'ct', 'wraps']);
  for (const k of Object.keys(e)) if (!allowed.has(k)) p.push(`unknown field ${k}`);
  if (e.spec !== SPEC_ID) p.push('spec');
  if (e.type !== 'escrow') p.push('type');
  if (e.escrow_format !== ESCROW_FORMAT_CUSTODY) p.push('escrow_format');
  if (e.suite !== ESCROW_CUSTODY_SUITE) p.push('suite');
  for (const f of ['tenant_id', 'agent_id'] as const) if (typeof e[f] !== 'string' || !ID_RE.test(e[f] as string)) p.push(f);
  if (typeof e.record_hash !== 'string' || !HEX64.test(e.record_hash)) p.push('record_hash');
  if (b64len(e.nonce) !== ESCROW_CUSTODY_SIZES.nonce) p.push('nonce');
  const ctLen = b64len(e.ct);
  if (ctLen <= 16) p.push('ct');
  else if ((ctLen - 16) % ESCROW_PAD_BLOCK !== 0) p.push('ct_padding');
  if (!Array.isArray(e.wraps)) {
    p.push('wraps');
    return p;
  }
  const order = e.wraps.map((w) => (w && typeof w === 'object' ? (w as Record<string, unknown>).holder : undefined));
  const idx = order.map((h) => (ESCROW_CUSTODY_HOLDERS as readonly unknown[]).indexOf(h));
  if (idx.some((i) => i < 0)) p.push('wraps.holder');
  else if (idx.some((v, i) => i > 0 && v <= idx[i - 1]!)) p.push('wraps.order');
  if (!order.includes('owner')) p.push('wraps.owner_missing');
  if (!order.includes('release')) p.push('wraps.release_missing');
  for (const w of e.wraps as Array<Record<string, unknown>>) {
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
    const h = w.holder as string;
    const isRelease = h === 'release' || h === 'release_backup';
    const fields = isRelease ? ['holder', 'operator_key_id', 'custodian_key_id', 'enc', 'ct'] : ['holder', 'key_id', 'enc', 'ct'];
    for (const k of Object.keys(w)) if (!fields.includes(k)) p.push(`wraps.${h}.unknown field ${k}`);
    for (const k of isRelease ? ['operator_key_id', 'custodian_key_id'] : ['key_id']) if (typeof w[k] !== 'string' || !HEX64.test(w[k] as string)) p.push(`wraps.${h}.${k}`);
    if (b64len(w.enc) !== ESCROW_CUSTODY_SIZES.enc) p.push(`wraps.${h}.enc`);
    if (b64len(w.ct) !== (isRelease ? ESCROW_CUSTODY_SIZES.outer : ESCROW_CUSTODY_SIZES.ckWrap)) p.push(`wraps.${h}.ct`);
  }
  return [...new Set(p)];
}

// --------------------------------------------------------------------------------------------- seal

/**
 * Seals {record, m} as `adr-escrow/3`. Refuses when (record, m) does not reproduce record_hash. The returned envelope is
 * what the SDK sends in the SAME request as the submission (spec 02 §3 step 8b); ADR Ledger stores it in one transaction with the
 * log entry and commits to it with `escrow_sha256` in the leaf and the receipt.
 */
export async function sealEscrowCustody(keys: EscrowCustodyKeys, input: EscrowSealInput, rng: EscrowCustodyTestRng = {}): Promise<EscrowCustodyEnvelope> {
  const salt = deriveSalt(input.record_secret);
  if (computeRecordHash(input.record, salt) !== input.record_hash) {
    throw new EscrowError('record + record_secret do not reproduce record_hash; refusing to seal', 'preimage_mismatch');
  }
  for (const [n, k] of Object.entries(keys)) if (k !== undefined && (!(k instanceof Uint8Array) || k.length !== 32)) throw new EscrowError(`${n} key must be 32 bytes (X25519)`, 'bad_key');
  const header: EscrowContentHeader = {
    spec: SPEC_ID,
    type: 'escrow',
    escrow_format: ESCROW_FORMAT_CUSTODY,
    suite: ESCROW_CUSTODY_SUITE,
    tenant_id: input.tenant_id,
    agent_id: input.agent_id,
    record_hash: input.record_hash,
  };
  const ck = rng.ck ?? randomBytes(32);
  const nonce = rng.nonce ?? randomBytes(12);
  const body = canonicalize({ record: input.record, record_hash: input.record_hash, record_secret: toB64url(input.record_secret) });
  const ct = await aes256gcm('encrypt', ck, nonce, escrowContentAad(header), escrowPad(body));
  const wraps: EscrowWrap[] = [];
  const single = async (holder: 'owner' | 'deployer', pk: Uint8Array) => {
    const w: EscrowWrapKeys = { holder, key_id: escrowKeyId(pk) };
    const s = await hpkeSealBase(pk, utf8(ESCROW_CUSTODY_INFO[holder]), escrowWrapAad(header, w), ck, rng.ikm?.[holder]);
    wraps.push({ ...w, enc: toB64url(s.enc), ct: toB64url(s.ct) });
  };
  const double = async (holder: EscrowReleaseHolder, custodian: Uint8Array) => {
    const w: EscrowWrapKeys = { holder, operator_key_id: escrowKeyId(keys.operator), custodian_key_id: escrowKeyId(custodian) };
    const aad = escrowWrapAad(header, w);
    const inner = await hpkeSealBase(custodian, utf8(ESCROW_CUSTODY_INFO.custodian), aad, ck, rng.ikm?.[`${holder}_inner`]);
    const outer = await hpkeSealBase(keys.operator, utf8(ESCROW_CUSTODY_INFO.operator), aad, concatBytes(inner.enc, inner.ct), rng.ikm?.[`${holder}_outer`]);
    wraps.push({ ...w, enc: toB64url(outer.enc), ct: toB64url(outer.ct) });
  };
  await single('owner', keys.owner);
  await double('release', keys.custodian);
  if (keys.custodianBackup) await double('release_backup', keys.custodianBackup);
  if (keys.deployer) await single('deployer', keys.deployer);
  return { ...header, nonce: toB64url(nonce), ct: toB64url(ct), wraps };
}

// --------------------------------------------------------------------------------------------- open

function mustShape(env: unknown): EscrowCustodyEnvelope {
  const problems = checkEscrowCustodyEnvelopeShape(env);
  if (problems.length) throw new EscrowError(`not an adr-escrow/3 envelope: ${problems.join(', ')}`, 'bad_format');
  return env as EscrowCustodyEnvelope;
}

function wrapOf(env: EscrowCustodyEnvelope, holder: EscrowCustodyHolder): EscrowWrap {
  const w = env.wraps.find((x) => x.holder === holder);
  if (!w) throw new EscrowError(`envelope has no ${holder} wrap (destroyed or never present)`, 'bad_key');
  return w;
}

/** Decrypts the content layer with ck and runs the preimage check; returns the same shape as openEscrow. */
export async function openEscrowCustodyContent(ck: Uint8Array, envelope: unknown): Promise<OpenedEscrow> {
  return openContentLayer(ck, mustShape(envelope));
}

/**
 * v0.1.10: structural check of the CONTENT part of an /3 envelope only (`{spec…record_hash, nonce, ct}`, no `wraps`) —
 * e.g. the `content` of an `escrow_release_package` item. Same rules as checkEscrowCustodyEnvelopeShape for those fields.
 */
export function checkEscrowCustodyContentShape(content: unknown): string[] {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return ['content must be an object'];
  const c = content as Record<string, unknown>;
  const p = checkEscrowCustodyEnvelopeShape({ ...c, wraps: [] }).filter((x) => !x.startsWith('wraps'));
  if ('wraps' in c) p.unshift('unknown field wraps');
  return p;
}

/**
 * v0.1.10: decrypts the content part only (release package item `content`, opened with the ck recovered by
 * openForRequester). Same AEAD, unpadding and preimage check as openEscrowCustodyContent; wraps are not needed.
 */
export async function openEscrowCustodyContentOnly(ck: Uint8Array, content: unknown): Promise<OpenedEscrow> {
  const problems = checkEscrowCustodyContentShape(content);
  if (problems.length) throw new EscrowError(`not an adr-escrow/3 content part: ${problems.join(', ')}`, 'bad_format');
  return openContentLayer(ck, content as EscrowContentHeader & { nonce: string; ct: string });
}

async function openContentLayer(ck: Uint8Array, env: EscrowContentHeader & { nonce: string; ct: string }): Promise<OpenedEscrow> {
  const header = escrowContentHeaderOf(env);
  const raw = await aes256gcm('decrypt', ck, fromB64url(env.nonce), escrowContentAad(header), fromB64url(env.ct));
  const pt = escrowUnpad(raw);
  let body: { record?: unknown; record_hash?: unknown; record_secret?: unknown };
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pt));
  } catch {
    throw new EscrowError('decrypted payload is not JSON', 'bad_format');
  }
  if (!body || typeof body.record !== 'object' || body.record === null || typeof body.record_secret !== 'string') {
    throw new EscrowError('decrypted payload lacks record / record_secret', 'bad_format');
  }
  if (body.record_hash !== header.record_hash) throw new EscrowError('payload record_hash differs from header', 'header_mismatch');
  const m = fromB64url(body.record_secret);
  const salt = deriveSalt(m);
  const record = body.record as Record<string, unknown>;
  const recomputed = computeRecordHash(record, salt);
  if (!bytesEqual(utf8(recomputed), utf8(header.record_hash))) throw new EscrowError(`record + m hash to ${recomputed}, not ${header.record_hash}`, 'preimage_mismatch');
  return {
    header: header as unknown as OpenedEscrow['header'],
    record,
    record_hash: header.record_hash,
    record_secret: m,
    original: { spec: SPEC_ID, type: 'original', record, salt: toB64url(salt) },
  };
}

/** Owner / deployer: unwrap ck with the holder's own X25519 secret key, then open. */
export async function openEscrowCustodyWithKey(holder: 'owner' | 'deployer', secretKey: Uint8Array, envelope: unknown): Promise<OpenedEscrow & { ck: Uint8Array }> {
  const env = mustShape(envelope);
  const w = wrapOf(env, holder) as EscrowWrap & { key_id: string };
  if (secretKey.length !== 32) throw new EscrowError('X25519 secret key must be 32 bytes', 'bad_key');
  const mine = escrowKeyId(x25519.getPublicKey(secretKey));
  if (mine !== w.key_id) throw new EscrowError(`${holder} wrap is sealed to key ${w.key_id}, not to this key (${mine})`, 'bad_key');
  const ck = await hpkeOpenBase(secretKey, fromB64url(w.enc), utf8(ESCROW_CUSTODY_INFO[holder]), escrowWrapAad(env, w), fromB64url(w.ct));
  return { ...(await openEscrowCustodyContent(ck, env)), ck };
}

/**
 * ADR Ledger's step (operator layer): unwraps the OUTER layer of a release wrap. The result is still the custodian's ciphertext
 * (80 bytes: enc || ct) — A never obtains ck. `wrap` = the wrap row (holder + key ids + enc + ct).
 */
export async function unwrapOperatorLayer(operatorSecretKey: Uint8Array, header: EscrowContentHeader, wrap: EscrowWrap): Promise<Uint8Array> {
  if (wrap.holder !== 'release' && wrap.holder !== 'release_backup') throw new EscrowError('not a release wrap', 'bad_format');
  const mine = escrowKeyId(x25519.getPublicKey(operatorSecretKey));
  if (mine !== wrap.operator_key_id) throw new EscrowError(`release wrap is sealed to operator key ${wrap.operator_key_id}, not ${mine}`, 'bad_key');
  const inner = await hpkeOpenBase(operatorSecretKey, fromB64url(wrap.enc), utf8(ESCROW_CUSTODY_INFO.operator), escrowWrapAad(header, wrap), fromB64url(wrap.ct));
  if (inner.length !== ESCROW_CUSTODY_SIZES.inner) throw new EscrowError('operator layer did not yield an 80-byte custodian inner', 'bad_format');
  return inner;
}

/** Custodian's step: unwraps the inner layer → ck (32 bytes). */
export async function unwrapCustodianLayer(custodianSecretKey: Uint8Array, header: EscrowContentHeader, wrap: EscrowWrapKeys, inner: Uint8Array): Promise<Uint8Array> {
  if (wrap.holder !== 'release' && wrap.holder !== 'release_backup') throw new EscrowError('not a release wrap', 'bad_format');
  const mine = escrowKeyId(x25519.getPublicKey(custodianSecretKey));
  if (mine !== wrap.custodian_key_id) throw new EscrowError(`release wrap is sealed to custodian key ${wrap.custodian_key_id}, not ${mine}`, 'bad_key');
  if (inner.length !== ESCROW_CUSTODY_SIZES.inner) throw new EscrowError('custodian inner must be 80 bytes', 'bad_format');
  const ck = await hpkeOpenBase(custodianSecretKey, inner.subarray(0, 32), utf8(ESCROW_CUSTODY_INFO.custodian), escrowWrapAad(header, wrap), inner.subarray(32));
  if (ck.length !== 32) throw new EscrowError('custodian layer did not yield a 32-byte content key', 'bad_format');
  return ck;
}

/** Seals ck to the requester's one-time public key, bound to the release id (custodian side, after unwrapping). */
export async function sealForRequester(ck: Uint8Array, requesterPublicKey: Uint8Array, header: EscrowContentHeader, releaseId: string, ikmE?: Uint8Array): Promise<{ enc: string; ct: string }> {
  const s = await hpkeSealBase(requesterPublicKey, utf8(ESCROW_CUSTODY_INFO.requester), escrowReleaseAad(header, releaseId), ck, ikmE);
  return { enc: toB64url(s.enc), ct: toB64url(s.ct) };
}

/** Requester: recovers ck from a release package entry. */
export async function openForRequester(requesterSecretKey: Uint8Array, rewrap: { enc: string; ct: string }, header: EscrowContentHeader, releaseId: string): Promise<Uint8Array> {
  return hpkeOpenBase(requesterSecretKey, fromB64url(rewrap.enc), utf8(ESCROW_CUSTODY_INFO.requester), escrowReleaseAad(header, releaseId), fromB64url(rewrap.ct));
}

/**
 * Handover (spec 06 §7.8): builds a NEW release wrap for a new custodian (and/or new operator key) from ck. Runs inside the
 * custodian environment (ck exists only there); the content ciphertext is untouched.
 */
export async function buildReleaseWrap(
  ck: Uint8Array,
  header: EscrowContentHeader,
  holder: EscrowReleaseHolder,
  operatorPublicKey: Uint8Array,
  custodianPublicKey: Uint8Array,
): Promise<EscrowWrap> {
  const w: EscrowWrapKeys = { holder, operator_key_id: escrowKeyId(operatorPublicKey), custodian_key_id: escrowKeyId(custodianPublicKey) };
  const aad = escrowWrapAad(header, w);
  const inner = await hpkeSealBase(custodianPublicKey, utf8(ESCROW_CUSTODY_INFO.custodian), aad, ck);
  const outer = await hpkeSealBase(operatorPublicKey, utf8(ESCROW_CUSTODY_INFO.operator), aad, concatBytes(inner.enc, inner.ct));
  return { ...w, enc: toB64url(outer.enc), ct: toB64url(outer.ct) };
}

/** Header-only view usable by ADR Ledger (no secrets). */
export function escrowCustodyHeaderOf(env: EscrowCustodyEnvelope): EscrowContentHeader {
  return escrowContentHeaderOf(env);
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/**
 * Deterministic log id of a region's PUBLIC release chain (spec 06-escrow §7.6): `lg_` + the first 16 base32 characters
 * of SHA-256("adr-ledger/escrow-release-log/<region>"). A system log that never receives records; its custody chain is
 * anchored like every other (custody_head) and served without authentication.
 */
export function escrowReleaseLogId(region: string): string {
  const d = sha256(utf8(`adr-ledger/escrow-release-log/${region}`));
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of d) {
    value = ((value << 8) | b) >>> 0;
    bits += 8;
    while (bits >= 5 && out.length < 16) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= 16) break;
  }
  return `lg_${out}`;
}
