// Original-record escrow: the full record AND its per-record secret m, encrypted on the client to a
// public key held by the deployer (or by the customer in D-only mode). A stores only the ciphertext and
// never holds a decryption key.
//
// Scheme: HPKE (RFC 9180) base mode, single-shot, suite
//   KEM  DHKEM(X25519, HKDF-SHA256)  0x0020
//   KDF  HKDF-SHA256                  0x0001
//   AEAD AES-128-GCM                  0x0001
// Why this suite: X25519 + HKDF from @noble (already a core dependency, audited, runs in the browser);
// AES-GCM from WebCrypto (built into every browser and Node ≥ 19) and from Python `cryptography` — so the
// browser verifier page can decrypt with zero new dependencies and Python seals the identical format.
// ChaCha20-Poly1305 / XChaCha would need a new JS dependency (not in WebCrypto). AES-128 vs -256: this
// suite is RFC 9180 Appendix ADR Ledger.1, so the implementation is checked against the RFC's published vectors;
// 128-bit security matches X25519's.
//
// Binding (anti relocation / substitution): the AEAD AAD is
//   UTF-8("adr-ledger/0.1/escrow\n") || JCS(header)
// where header = {spec, type, escrow_format, suite, tenant_id, agent_id, record_hash, recipient_key_id}.
// Any change of tenant, agent, record_hash or recipient in the stored header makes decryption fail;
// moving ciphertext from one record row to another fails. After decryption, the recovered (record, m)
// must reproduce header.record_hash (preimage check), so a valid ciphertext of record X cannot be
// presented as record Y even by someone who controls the encryption side.
// log_id is deliberately NOT bound: a fail-open record may be sealed before it has a receipt (no log_id
// yet), and the tenant's log is determined by tenant_id (+ yearly shard) at ADR Ledger.

import { x25519 } from '@noble/curves/ed25519.js';
import { extract as hkdfExtract, expand as hkdfExpand } from '@noble/hashes/hkdf.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { canonicalize } from './jcs.js';
import { bytesEqual, concatBytes, fromB64url, toB64url, toHex, utf8 } from './encoding.js';
import { computeRecordHash, sha256 } from './hash.js';
import { deriveSalt } from './secret.js';
import { SPEC_ID } from './sign.js';

export const ESCROW_FORMAT = 'adr-escrow/1' as const;
/**
 * (spec 06-escrow §2.1, additive): `adr-escrow/2` = adr-escrow/1 with length padding. The plaintext JCS bytes get
 * 0x80 then 0x00 … up to the next multiple of ESCROW_PAD_BLOCK bytes (ISO/IEC 7816-4 style), so the ciphertext length
 * reveals only a size class, not the record's exact length. Everything else (suite, info, AAD, preimage check) is
 * identical; the format string is in the AAD, so a /2 envelope cannot be relabelled /1 or vice versa.
 */
export const ESCROW_FORMAT_PADDED = 'adr-escrow/2' as const;
export const ESCROW_FORMATS = [ESCROW_FORMAT, ESCROW_FORMAT_PADDED] as const;
export type EscrowFormat = (typeof ESCROW_FORMATS)[number];
/** Fixed padding block (bytes of plaintext) of adr-escrow/2. */
export const ESCROW_PAD_BLOCK = 4096;
export const ESCROW_SUITE = 'hpke-base/x25519-hkdf-sha256/hkdf-sha256/aes-128-gcm' as const;
export const ESCROW_INFO = 'adr-ledger/escrow/1';
const AAD_PREFIX = `${SPEC_ID}/escrow\n`;
const KEY_ID_PREFIX = 'adr-ledger/escrow-key/X25519\n';

export class EscrowError extends Error {
  constructor(
    message: string,
    /** bad_format | bad_key | decrypt_failed | preimage_mismatch | header_mismatch */
    readonly code: string,
  ) {
    super(message);
    this.name = 'EscrowError';
  }
}

// ------------------------------------------------------------------------------------------- HPKE

const I2OSP = (n: number, len: number) => {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--, n = Math.floor(n / 256)) out[i] = n & 255;
  return out;
};
const KEM_ID = 0x0020;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0001;
const NK = 16;
const NN = 12;
const KEM_SUITE = concatBytes(utf8('KEM'), I2OSP(KEM_ID, 2));
const HPKE_SUITE = concatBytes(utf8('HPKE'), I2OSP(KEM_ID, 2), I2OSP(KDF_ID, 2), I2OSP(AEAD_ID, 2));
const V1 = utf8('HPKE-v1');

function labeledExtract(suite: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Uint8Array {
  return hkdfExtract(nobleSha256, concatBytes(V1, suite, utf8(label), ikm), salt);
}
function labeledExpand(suite: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, L: number): Uint8Array {
  return hkdfExpand(nobleSha256, prk, concatBytes(I2OSP(L, 2), V1, suite, utf8(label), info), L);
}

/** RFC 9180 §7.1.3 DeriveKeyPair for X25519. */
export function hpkeDeriveKeyPair(ikm: Uint8Array): { secretKey: Uint8Array; publicKey: Uint8Array } {
  const prk = labeledExtract(KEM_SUITE, new Uint8Array(0), 'dkp_prk', ikm);
  const sk = labeledExpand(KEM_SUITE, prk, 'sk', new Uint8Array(0), 32);
  return { secretKey: sk, publicKey: x25519.getPublicKey(sk) };
}

function dh(sk: Uint8Array, pk: Uint8Array): Uint8Array {
  let out: Uint8Array;
  try {
    out = x25519.getSharedSecret(sk, pk);
  } catch (e) {
    throw new EscrowError(`X25519 failed: ${(e as Error).message}`, 'bad_key');
  }
  if (out.every((b) => b === 0)) throw new EscrowError('X25519 produced the all-zero shared secret', 'bad_key');
  return out;
}

function kemSharedSecret(dhOut: Uint8Array, enc: Uint8Array, pkR: Uint8Array): Uint8Array {
  const prk = labeledExtract(KEM_SUITE, new Uint8Array(0), 'eae_prk', dhOut);
  return labeledExpand(KEM_SUITE, prk, 'shared_secret', concatBytes(enc, pkR), 32);
}

/** RFC 9180 §5.1 KeySchedule, mode_base. Exported for the RFC vector test. */
export function hpkeKeySchedule(sharedSecret: Uint8Array, info: Uint8Array): { key: Uint8Array; baseNonce: Uint8Array } {
  const empty = new Uint8Array(0);
  const pskIdHash = labeledExtract(HPKE_SUITE, empty, 'psk_id_hash', empty);
  const infoHash = labeledExtract(HPKE_SUITE, empty, 'info_hash', info);
  const ctx = concatBytes(new Uint8Array([0]), pskIdHash, infoHash);
  const secret = labeledExtract(HPKE_SUITE, sharedSecret, 'secret', empty);
  return { key: labeledExpand(HPKE_SUITE, secret, 'key', ctx, NK), baseNonce: labeledExpand(HPKE_SUITE, secret, 'base_nonce', ctx, NN) };
}

// Minimal WebCrypto surface (core compiles without the DOM lib; runs in browsers and Node >= 19).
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

async function aesGcm(op: 'encrypt' | 'decrypt', key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const s = subtle();
  const k = await s.importKey('raw', key, { name: 'AES-GCM' }, false, [op]);
  const params = { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 };
  const out = op === 'encrypt' ? await s.encrypt(params, k, data) : await s.decrypt(params, k, data);
  return new Uint8Array(out);
}

/** Single-shot HPKE SealBase (RFC 9180 §6.1). `ikmE` only for test vectors (default: random ephemeral). */
export async function hpkeSealBase(
  pkR: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  pt: Uint8Array,
  ikmE?: Uint8Array,
): Promise<{ enc: Uint8Array; ct: Uint8Array }> {
  if (pkR.length !== 32) throw new EscrowError('recipient public key must be 32 bytes (X25519)', 'bad_key');
  const eph = hpkeDeriveKeyPair(ikmE ?? randomBytes(32));
  const enc = eph.publicKey;
  const ss = kemSharedSecret(dh(eph.secretKey, pkR), enc, pkR);
  const { key, baseNonce } = hpkeKeySchedule(ss, info);
  return { enc, ct: await aesGcm('encrypt', key, baseNonce, aad, pt) };
}

/** Single-shot HPKE OpenBase. Throws EscrowError('decrypt_failed') on any authentication failure. */
export async function hpkeOpenBase(skR: Uint8Array, enc: Uint8Array, info: Uint8Array, aad: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
  if (skR.length !== 32) throw new EscrowError('recipient secret key must be 32 bytes (X25519)', 'bad_key');
  if (enc.length !== 32) throw new EscrowError('enc must be 32 bytes', 'bad_format');
  const pkR = x25519.getPublicKey(skR);
  const ss = kemSharedSecret(dh(skR, enc), enc, pkR);
  const { key, baseNonce } = hpkeKeySchedule(ss, info);
  try {
    return await aesGcm('decrypt', key, baseNonce, aad, ct);
  } catch {
    throw new EscrowError('decryption failed: wrong key, or ciphertext / header was altered', 'decrypt_failed');
  }
}

// ------------------------------------------------------------------------------------------- keys

export interface EscrowKeyPair {
  /** = escrowKeyId(publicKey); what ADR Ledger stores and what the SDK pins. */
  key_id: string;
  /** base64url raw X25519 public key (32 bytes). */
  public_key: string;
  /** base64url raw X25519 secret key (32 bytes). Stays with the deployer; never sent to ADR Ledger or the vendor. */
  secret_key: string;
}

/** Recipient key id = SHA-256("adr-ledger/escrow-key/X25519\n" || pk), lowercase hex. Derivable by anyone from the key. */
export function escrowKeyId(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new EscrowError('X25519 public key must be 32 bytes', 'bad_key');
  return toHex(sha256(concatBytes(utf8(KEY_ID_PREFIX), publicKey)));
}

export function generateEscrowKeyPair(): EscrowKeyPair {
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  return { key_id: escrowKeyId(pk), public_key: toB64url(pk), secret_key: toB64url(sk) };
}

export function escrowPublicKeyFromSecret(secretKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secretKey);
}

/** Parses a base64url X25519 public key; rejects wrong length and low-order points. */
export function parseEscrowPublicKey(b64: unknown): Uint8Array | null {
  if (typeof b64 !== 'string') return null;
  let pk: Uint8Array;
  try {
    pk = fromB64url(b64);
  } catch {
    return null;
  }
  if (pk.length !== 32) return null;
  // Reject keys whose DH output with a random scalar is all-zero (small-order points).
  try {
    const t = x25519.getSharedSecret(x25519.utils.randomSecretKey(), pk);
    if (t.every((b) => b === 0)) return null;
  } catch {
    return null;
  }
  return pk;
}

// ------------------------------------------------------------------------------------------- envelope

export interface EscrowHeader {
  spec: typeof SPEC_ID;
  type: 'escrow';
  /** adr-escrow/1 (unpadded) or adr-escrow/2 (padded). */
  escrow_format: EscrowFormat;
  suite: typeof ESCROW_SUITE;
  tenant_id: string;
  agent_id: string;
  record_hash: string;
  recipient_key_id: string;
}

export interface EscrowEnvelope extends EscrowHeader {
  /** base64url HPKE encapsulated key (32 bytes). */
  enc: string;
  /** base64url AES-128-GCM ciphertext || tag. */
  ct: string;
}

export const ESCROW_HEADER_FIELDS = ['spec', 'type', 'escrow_format', 'suite', 'tenant_id', 'agent_id', 'record_hash', 'recipient_key_id'] as const;

export function escrowHeaderOf(env: EscrowHeader): EscrowHeader {
  const h: Record<string, unknown> = {};
  for (const f of ESCROW_HEADER_FIELDS) h[f] = (env as unknown as Record<string, unknown>)[f];
  return h as unknown as EscrowHeader;
}

/** AAD = UTF-8("adr-ledger/0.1/escrow\n") || JCS(header). */
export function escrowAad(header: EscrowHeader): Uint8Array {
  return concatBytes(utf8(AAD_PREFIX), canonicalize(escrowHeaderOf(header)));
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Structural check of an envelope (what ADR Ledger can check without any key). Returns a list of problems. */
export function checkEscrowEnvelopeShape(env: unknown): string[] {
  const p: string[] = [];
  if (!env || typeof env !== 'object' || Array.isArray(env)) return ['envelope must be an object'];
  const e = env as Record<string, unknown>;
  const allowed = new Set<string>([...ESCROW_HEADER_FIELDS, 'enc', 'ct']);
  for (const k of Object.keys(e)) if (!allowed.has(k)) p.push(`unknown field ${k}`);
  if (e.spec !== SPEC_ID) p.push('spec');
  if (e.type !== 'escrow') p.push('type');
  if (!(ESCROW_FORMATS as readonly unknown[]).includes(e.escrow_format)) p.push('escrow_format');
  if (e.suite !== ESCROW_SUITE) p.push('suite');
  for (const f of ['tenant_id', 'agent_id'] as const) if (typeof e[f] !== 'string' || !/^[a-z]{2}_[a-z2-7]{16}$/.test(e[f] as string)) p.push(f);
  for (const f of ['record_hash', 'recipient_key_id'] as const) if (typeof e[f] !== 'string' || !HEX64.test(e[f] as string)) p.push(f);
  try {
    if (typeof e.enc !== 'string' || fromB64url(e.enc).length !== 32) p.push('enc');
  } catch {
    p.push('enc');
  }
  try {
    // ciphertext = plaintext || 16-byte tag; plaintext is never empty
    if (typeof e.ct !== 'string' || fromB64url(e.ct).length <= 16) p.push('ct');
    // adr-escrow/2: plaintext length is a whole number of padding blocks (ADR Ledger can check this without any key)
    else if (e.escrow_format === ESCROW_FORMAT_PADDED && (fromB64url(e.ct).length - 16) % ESCROW_PAD_BLOCK !== 0) p.push('ct_padding');
  } catch {
    p.push('ct');
  }
  return p;
}

export interface EscrowSealInput {
  tenant_id: string;
  agent_id: string;
  record_hash: string;
  /** Full client-side record (no record_hash / late_submission), exactly as hashed. */
  record: Record<string, unknown>;
  /** Per-record master secret m (32 bytes). */
  record_secret: Uint8Array;
}

/**
 * Seals {record, m} to the recipient. Refuses to seal when (record, m) does not reproduce record_hash,
 * so an escrow can never be created for the wrong preimage.
 */
export async function sealEscrow(recipientPublicKey: Uint8Array, input: EscrowSealInput, _ikmE?: Uint8Array): Promise<EscrowEnvelope> {
  return sealWith(ESCROW_FORMAT, recipientPublicKey, input, _ikmE);
}

/** adr-escrow/2 padding: pt || 0x80 || 0x00* to the next multiple of `block` (always adds ≥ 1 byte). */
export function escrowPad(pt: Uint8Array, block = ESCROW_PAD_BLOCK): Uint8Array {
  const total = Math.ceil((pt.length + 1) / block) * block;
  const out = new Uint8Array(total);
  out.set(pt, 0);
  out[pt.length] = 0x80;
  return out;
}

/** Inverse of escrowPad; throws EscrowError('bad_format') on a malformed or non-minimal padding. */
export function escrowUnpad(padded: Uint8Array, block = ESCROW_PAD_BLOCK): Uint8Array {
  if (padded.length === 0 || padded.length % block !== 0) throw new EscrowError('padded plaintext is not a whole number of blocks', 'bad_format');
  let i = padded.length - 1;
  while (i >= 0 && padded[i] === 0) i--;
  if (i < 0 || padded[i] !== 0x80 || padded.length - i > block) throw new EscrowError('bad escrow padding', 'bad_format');
  return padded.subarray(0, i);
}

async function sealWith(format: EscrowFormat, recipientPublicKey: Uint8Array, input: EscrowSealInput, _ikmE?: Uint8Array): Promise<EscrowEnvelope> {
  const salt = deriveSalt(input.record_secret);
  if (computeRecordHash(input.record, salt) !== input.record_hash) {
    throw new EscrowError('record + record_secret do not reproduce record_hash; refusing to seal', 'preimage_mismatch');
  }
  const header: EscrowHeader = {
    spec: SPEC_ID,
    type: 'escrow',
    escrow_format: format,
    suite: ESCROW_SUITE,
    tenant_id: input.tenant_id,
    agent_id: input.agent_id,
    record_hash: input.record_hash,
    recipient_key_id: escrowKeyId(recipientPublicKey),
  };
  const body = canonicalize({ record: input.record, record_hash: input.record_hash, record_secret: toB64url(input.record_secret) });
  const pt = format === ESCROW_FORMAT_PADDED ? escrowPad(body) : body;
  const { enc, ct } = await hpkeSealBase(recipientPublicKey, utf8(ESCROW_INFO), escrowAad(header), pt, _ikmE);
  return { ...header, enc: toB64url(enc), ct: toB64url(ct) };
}

/**
 * seals {record, m} as adr-escrow/2 (length-padded to ESCROW_PAD_BLOCK). The SDKs use this; sealEscrow (v1,
 * unpadded) is kept unchanged for compatibility. openEscrow opens both.
 */
export async function sealEscrowPadded(recipientPublicKey: Uint8Array, input: EscrowSealInput, _ikmE?: Uint8Array): Promise<EscrowEnvelope> {
  return sealWith(ESCROW_FORMAT_PADDED, recipientPublicKey, input, _ikmE);
}

export interface OpenedEscrow {
  header: EscrowHeader;
  record: Record<string, unknown>;
  record_hash: string;
  /** Master secret m (32 bytes). Keep it: it also derives field keys for later partial disclosure. */
  record_secret: Uint8Array;
  /** Spec 04 §1 original package, ready for tools/verifier (salt only, m not included). */
  original: { spec: typeof SPEC_ID; type: 'original'; record: Record<string, unknown>; salt: string };
}

/**
 * Opens an escrow envelope with the recipient's X25519 secret key (browser- and Node-safe; pure apart
 * from WebCrypto AES-GCM). Checks: shape, recipient key id, AEAD (binds header), and that the recovered
 * record + m reproduce header.record_hash. The returned `original` goes straight into the verifier.
 */
export async function openEscrow(secretKey: Uint8Array, envelope: unknown): Promise<OpenedEscrow> {
  const problems = checkEscrowEnvelopeShape(envelope);
  if (problems.length) throw new EscrowError(`not an escrow envelope: ${problems.join(', ')}`, 'bad_format');
  const env = envelope as EscrowEnvelope;
  if (secretKey.length !== 32) throw new EscrowError('X25519 secret key must be 32 bytes', 'bad_key');
  const myKeyId = escrowKeyId(x25519.getPublicKey(secretKey));
  if (myKeyId !== env.recipient_key_id) {
    throw new EscrowError(`envelope is sealed to key ${env.recipient_key_id}, not to this key (${myKeyId})`, 'bad_key');
  }
  const header = escrowHeaderOf(env);
  const raw = await hpkeOpenBase(secretKey, fromB64url(env.enc), utf8(ESCROW_INFO), escrowAad(header), fromB64url(env.ct));
  const pt = env.escrow_format === ESCROW_FORMAT_PADDED ? escrowUnpad(raw) : raw;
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
  if (!bytesEqual(utf8(recomputed), utf8(header.record_hash))) {
    throw new EscrowError(`record + m hash to ${recomputed}, not ${header.record_hash}`, 'preimage_mismatch');
  }
  return {
    header,
    record,
    record_hash: header.record_hash,
    record_secret: m,
    original: { spec: SPEC_ID, type: 'original', record, salt: toB64url(salt) },
  };
}
