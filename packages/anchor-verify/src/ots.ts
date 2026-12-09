// OpenTimestamps (.ots) parsing, serialization, merging and offline verification.
// Format: https://github.com/opentimestamps/python-opentimestamps (core/serialize.py, core/timestamp.py,
// core/op.py, core/notary.py). Pure and synchronous; usable in browsers.

import { bytesEqual, fromHex, toHex } from './bytes.js';
import { keccak_256, ripemd160, sha1, sha256 } from './hash.js';

export const OTS_MAGIC = Uint8Array.from([
  0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00, 0x00, 0x50, 0x72, 0x6f,
  0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94,
]);
const MAX_MSG = 4096;
const MAX_DEPTH = 256;

export type HashOpKind = 'sha1' | 'ripemd160' | 'sha256' | 'keccak256';
export type Op =
  | { kind: HashOpKind | 'reverse' | 'hexlify' }
  | { kind: 'append' | 'prepend'; arg: Uint8Array };

export type Attestation =
  | { kind: 'bitcoin'; height: number }
  | { kind: 'litecoin'; height: number }
  | { kind: 'pending'; uri: string }
  | { kind: 'unknown'; tag: string; payload: Uint8Array };

export interface Timestamp {
  msg: Uint8Array;
  attestations: Attestation[];
  ops: Array<{ op: Op; stamp: Timestamp }>;
}

export interface DetachedTimestampFile {
  hashOp: HashOpKind;
  digest: Uint8Array;
  timestamp: Timestamp;
}

const OP_TAGS: Record<number, Op['kind']> = {
  0x02: 'sha1',
  0x03: 'ripemd160',
  0x08: 'sha256',
  0x67: 'keccak256',
  0xf0: 'append',
  0xf1: 'prepend',
  0xf2: 'reverse',
  0xf3: 'hexlify',
};
const OP_TAG_BY_KIND = Object.fromEntries(Object.entries(OP_TAGS).map(([t, k]) => [k, Number(t)])) as Record<Op['kind'], number>;
const HASH_LEN: Record<HashOpKind, number> = { sha1: 20, ripemd160: 20, sha256: 32, keccak256: 32 };

const ATT_BITCOIN = '0588960d73d71901';
const ATT_LITECOIN = '06869a0d73d71b45';
const ATT_PENDING = '83dfe30d2ef90c8e';

export class OtsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OtsError';
  }
}

// ---------------------------------------------------------------------------------------------
// Primitive I/O

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  bytes(n: number): Uint8Array {
    if (this.pos + n > this.buf.length) throw new OtsError('unexpected end of .ots data');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  byte(): number {
    return this.bytes(1)[0]!;
  }
  varuint(): number {
    let value = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      value += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 49) throw new OtsError('varuint too large');
    }
    return value;
  }
  varbytes(max: number, min = 0): Uint8Array {
    const n = this.varuint();
    if (n > max || n < min) throw new OtsError(`varbytes length ${n} out of range`);
    return this.bytes(n);
  }
  atEnd() {
    return this.pos === this.buf.length;
  }
}

class Writer {
  parts: number[] = [];
  bytes(b: Uint8Array) {
    for (const x of b) this.parts.push(x);
  }
  byte(b: number) {
    this.parts.push(b);
  }
  varuint(n: number) {
    if (n === 0) return this.parts.push(0);
    while (n > 0) {
      const b = n % 128;
      n = Math.floor(n / 128);
      this.parts.push(n > 0 ? b | 0x80 : b);
    }
  }
  varbytes(b: Uint8Array) {
    this.varuint(b.length);
    this.bytes(b);
  }
  out() {
    return Uint8Array.from(this.parts);
  }
}

// ---------------------------------------------------------------------------------------------
// Ops

export function applyOp(op: Op, msg: Uint8Array): Uint8Array {
  if (msg.length > MAX_MSG) throw new OtsError('message too long');
  let r: Uint8Array;
  switch (op.kind) {
    case 'sha1':
      r = sha1(msg);
      break;
    case 'ripemd160':
      r = ripemd160(msg);
      break;
    case 'sha256':
      r = sha256(msg);
      break;
    case 'keccak256':
      r = keccak_256(msg);
      break;
    case 'append':
      r = concat(msg, op.arg);
      break;
    case 'prepend':
      r = concat(op.arg, msg);
      break;
    case 'reverse':
      r = msg.slice().reverse();
      break;
    case 'hexlify':
      r = new TextEncoder().encode(toHex(msg));
      break;
  }
  if (r.length > MAX_MSG) throw new OtsError('op result too long');
  return r;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function opEquals(a: Op, b: Op): boolean {
  if (a.kind !== b.kind) return false;
  if ('arg' in a && 'arg' in b) return bytesEqual(a.arg, b.arg);
  return true;
}

function readOp(r: Reader, tag: number): Op {
  const kind = OP_TAGS[tag];
  if (!kind) throw new OtsError(`unknown op tag 0x${tag.toString(16)}`);
  if (kind === 'append' || kind === 'prepend') return { kind, arg: r.varbytes(MAX_MSG, 1) };
  return { kind } as Op;
}

function writeOp(w: Writer, op: Op) {
  w.byte(OP_TAG_BY_KIND[op.kind]);
  if ('arg' in op) w.varbytes(op.arg);
}

// ---------------------------------------------------------------------------------------------
// Attestations

function readAttestation(r: Reader): Attestation {
  const tag = toHex(r.bytes(8));
  const payload = r.varbytes(8192);
  const pr = new Reader(payload);
  if (tag === ATT_BITCOIN || tag === ATT_LITECOIN) {
    const height = pr.varuint();
    if (!pr.atEnd()) throw new OtsError('trailing bytes in block attestation');
    return { kind: tag === ATT_BITCOIN ? 'bitcoin' : 'litecoin', height };
  }
  if (tag === ATT_PENDING) {
    const uri = new TextDecoder('utf-8', { fatal: true }).decode(pr.varbytes(1000));
    if (!pr.atEnd()) throw new OtsError('trailing bytes in pending attestation');
    if (!/^[A-Za-z0-9.\-_/:]+$/.test(uri)) throw new OtsError('pending attestation URI has illegal characters');
    return { kind: 'pending', uri };
  }
  return { kind: 'unknown', tag, payload: payload.slice() };
}

function writeAttestation(w: Writer, a: Attestation) {
  const p = new Writer();
  switch (a.kind) {
    case 'bitcoin':
      w.bytes(fromHex(ATT_BITCOIN));
      p.varuint(a.height);
      break;
    case 'litecoin':
      w.bytes(fromHex(ATT_LITECOIN));
      p.varuint(a.height);
      break;
    case 'pending':
      w.bytes(fromHex(ATT_PENDING));
      p.varbytes(new TextEncoder().encode(a.uri));
      break;
    case 'unknown':
      w.bytes(fromHex(a.tag));
      p.bytes(a.payload);
      break;
  }
  w.varbytes(p.out());
}

function attEquals(a: Attestation, b: Attestation): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'pending') return a.uri === (b as typeof a).uri;
  if (a.kind === 'unknown') return a.tag === (b as typeof a).tag && bytesEqual(a.payload, (b as typeof a).payload);
  return a.height === (b as { height: number }).height;
}

// ---------------------------------------------------------------------------------------------
// Timestamp (tree)

function readTimestamp(r: Reader, msg: Uint8Array, depth: number): Timestamp {
  if (depth > MAX_DEPTH) throw new OtsError('timestamp recursion too deep');
  const ts: Timestamp = { msg, attestations: [], ops: [] };
  const handle = (tag: number) => {
    if (tag === 0x00) ts.attestations.push(readAttestation(r));
    else {
      const op = readOp(r, tag);
      ts.ops.push({ op, stamp: readTimestamp(r, applyOp(op, msg), depth + 1) });
    }
  };
  let tag = r.byte();
  while (tag === 0xff) {
    handle(r.byte());
    tag = r.byte();
  }
  handle(tag);
  return ts;
}

function writeTimestamp(w: Writer, ts: Timestamp) {
  const items: Array<() => void> = [
    ...ts.attestations.map((a) => () => {
      w.byte(0x00);
      writeAttestation(w, a);
    }),
    ...ts.ops.map(({ op, stamp }) => () => {
      writeOp(w, op);
      writeTimestamp(w, stamp);
    }),
  ];
  if (items.length === 0) throw new OtsError('cannot serialize an empty timestamp');
  items.forEach((f, i) => {
    if (i < items.length - 1) w.byte(0xff);
    f();
  });
}

/** Parse a bare timestamp (as returned by calendar servers) whose starting message is `msg`. */
export function parseTimestamp(bytes: Uint8Array, msg: Uint8Array): Timestamp {
  const r = new Reader(bytes);
  const ts = readTimestamp(r, msg, 0);
  if (!r.atEnd()) throw new OtsError('trailing data after timestamp');
  return ts;
}

export function serializeTimestamp(ts: Timestamp): Uint8Array {
  const w = new Writer();
  writeTimestamp(w, ts);
  return w.out();
}

export function parseOts(bytes: Uint8Array): DetachedTimestampFile {
  const r = new Reader(bytes);
  if (!bytesEqual(r.bytes(OTS_MAGIC.length), OTS_MAGIC)) throw new OtsError('not an OpenTimestamps proof (bad magic)');
  const version = r.varuint();
  if (version !== 1) throw new OtsError(`unsupported .ots version ${version}`);
  const kind = OP_TAGS[r.byte()];
  if (kind !== 'sha1' && kind !== 'ripemd160' && kind !== 'sha256' && kind !== 'keccak256') {
    throw new OtsError('file hash op is not a hash');
  }
  const digest = r.bytes(HASH_LEN[kind]).slice();
  const timestamp = readTimestamp(r, digest, 0);
  if (!r.atEnd()) throw new OtsError('trailing data after .ots proof');
  return { hashOp: kind, digest, timestamp };
}

export function serializeOts(f: DetachedTimestampFile): Uint8Array {
  const w = new Writer();
  w.bytes(OTS_MAGIC);
  w.varuint(1);
  w.byte(OP_TAG_BY_KIND[f.hashOp]);
  w.bytes(f.digest);
  writeTimestamp(w, f.timestamp);
  return w.out();
}

/** Merge `other` (same starting message) into `into`. Returns `into`. */
export function mergeTimestamp(into: Timestamp, other: Timestamp): Timestamp {
  if (!bytesEqual(into.msg, other.msg)) throw new OtsError('cannot merge timestamps for different messages');
  for (const a of other.attestations) if (!into.attestations.some((b) => attEquals(a, b))) into.attestations.push(a);
  for (const { op, stamp } of other.ops) {
    const existing = into.ops.find((x) => opEquals(x.op, op));
    if (existing) mergeTimestamp(existing.stamp, stamp);
    else into.ops.push({ op, stamp });
  }
  return into;
}

/** Add `op` under `ts` (or return the existing branch for an equal op). */
export function addOp(ts: Timestamp, op: Op): Timestamp {
  const existing = ts.ops.find((x) => opEquals(x.op, op));
  if (existing) return existing.stamp;
  const stamp: Timestamp = { msg: applyOp(op, ts.msg), attestations: [], ops: [] };
  ts.ops.push({ op, stamp });
  return stamp;
}

/** Every (commitment, attestation) pair in the tree. */
export function allAttestations(ts: Timestamp): Array<{ msg: Uint8Array; attestation: Attestation }> {
  const out: Array<{ msg: Uint8Array; attestation: Attestation }> = [];
  const walk = (t: Timestamp) => {
    for (const a of t.attestations) out.push({ msg: t.msg, attestation: a });
    for (const { stamp } of t.ops) walk(stamp);
  };
  walk(ts);
  return out;
}

/** Nodes carrying a pending attestation (for upgrade). */
export function pendingNodes(ts: Timestamp): Array<{ node: Timestamp; uri: string }> {
  const out: Array<{ node: Timestamp; uri: string }> = [];
  const walk = (t: Timestamp) => {
    for (const a of t.attestations) if (a.kind === 'pending') out.push({ node: t, uri: a.uri });
    for (const { stamp } of t.ops) walk(stamp);
  };
  walk(ts);
  return out;
}

/**
 * Prepare a new detached timestamp for a 32-byte SHA-256 digest the way the reference client
 * does (`ots stamp`): append a 16-byte random nonce, SHA-256, and return the node whose message
 * is submitted to calendars. The nonce keeps calendars from learning the digest.
 */
export function newDetachedTimestamp(digest: Uint8Array, nonce: Uint8Array): { file: DetachedTimestampFile; submitNode: Timestamp } {
  if (digest.length !== 32) throw new OtsError('digest must be 32 bytes (SHA-256)');
  if (nonce.length !== 16) throw new OtsError('nonce must be 16 bytes');
  const root: Timestamp = { msg: digest.slice(), attestations: [], ops: [] };
  const submitNode = addOp(addOp(root, { kind: 'append', arg: nonce }), { kind: 'sha256' });
  return { file: { hashOp: 'sha256', digest: digest.slice(), timestamp: root }, submitNode };
}

// ---------------------------------------------------------------------------------------------
// Bitcoin block headers

export interface BlockHeader {
  raw: Uint8Array;
  version: number;
  prevHash: string; // display (big-endian) hex
  merkleRoot: Uint8Array; // internal byte order, as committed by OTS
  time: number; // unix seconds
  bits: number;
  nonce: number;
  hash: string; // display hex
  powValid: boolean;
}

function u32le(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

export type BitcoinNetwork = 'mainnet' | 'regtest';
/** Largest allowed target (nBits) per network: mainnet 0x1d00ffff, regtest 0x207fffff. */
const POW_LIMITS: Record<BitcoinNetwork, bigint> = { mainnet: 0xffffn << 208n, regtest: 0x7fffffn << 232n };

export function parseBlockHeader(input: string | Uint8Array, network: BitcoinNetwork = 'mainnet'): BlockHeader {
  const raw = typeof input === 'string' ? fromHex(input) : input;
  if (raw.length !== 80) throw new OtsError(`block header must be 80 bytes, got ${raw.length}`);
  const h = sha256(sha256(raw));
  const hashLE = h;
  const bits = u32le(raw, 72);
  const exp = bits >>> 24;
  const mant = BigInt(bits & 0x007fffff);
  const target = exp <= 3 ? mant >> BigInt(8 * (3 - exp)) : mant << BigInt(8 * (exp - 3));
  let hv = 0n;
  for (let i = 31; i >= 0; i--) hv = (hv << 8n) | BigInt(hashLE[i]!);
  const powValid = (bits & 0x00800000) === 0 && target > 0n && target <= POW_LIMITS[network] && hv <= target;
  return {
    raw,
    version: u32le(raw, 0),
    prevHash: toHex(raw.slice(4, 36).reverse()),
    merkleRoot: raw.slice(36, 68),
    time: u32le(raw, 68),
    bits,
    nonce: u32le(raw, 76),
    hash: toHex(h.slice().reverse()),
    powValid,
  };
}

// ---------------------------------------------------------------------------------------------
// Verification

export type HeaderMap = Record<number, string | Uint8Array>;

export interface OtsAttestationResult {
  kind: Attestation['kind'];
  commitment: string; // hex message at the attestation
  height?: number;
  uri?: string;
  result: 'verified' | 'merkle_root_mismatch' | 'no_header' | 'bad_header' | 'pending' | 'unsupported';
  blockHash?: string;
  blockTime?: string; // ISO; time of the attesting block
  /** Headers supplied that chain on top of the attesting block (including it). */
  confirmationsProven?: number;
  /** ISO time of the block at height+minConfirmations-1, when supplied ("finality" time). */
  finalityTime?: string;
}

export interface OtsVerification {
  /**
   * pass: digest matches and ≥1 Bitcoin attestation verified against a supplied header with
   *       ≥ minConfirmations proven (chained headers) or asserted (tipHeight).
   * pending: structurally valid, only pending (calendar) attestations - upgrade later.
   * indeterminate: Bitcoin attestation present but headers missing / not enough confirmations.
   * fail: parse error, digest mismatch, or a Bitcoin attestation contradicts its header.
   */
  status: 'pass' | 'fail' | 'pending' | 'indeterminate';
  digestMatches: boolean;
  attestations: OtsAttestationResult[];
  /** Earliest verified Bitcoin block time (ISO): the data existed not later than this. */
  earliestBlockTime?: string;
  earliestFinalityTime?: string;
  errors: string[];
  warnings: string[];
}

export interface VerifyOtsOptions {
  /** Confirmations required for 'pass' . */
  minConfirmations?: number;
  /** Current chain tip height, if the caller knows it from a trusted source. */
  tipHeight?: number;
  /** 'regtest' only for local tests/demos; evidence verification must use 'mainnet' (default). */
  network?: BitcoinNetwork;
}

/**
 * Verify a serialized .ots proof for `digest` (32-byte SHA-256; for ADR Ledger the region-tree
 * root) against Bitcoin block headers supplied by the caller (`headers[height] = 80-byte header hex`).
 *
 * Header sources (not fetched here; this function is offline): the caller's own Bitcoin Core
 * (`bitcoin-cli getblockhash H` then `getblockheader <hash> false`), or a public explorer
 * (Blockstream Esplora `GET /api/block-height/H` -> hash, `GET /api/block/<hash>/header`),
 * ideally cross-checked across two independent sources; or the header snapshot embedded in
 * a proof bundle. Supplying headers H..H+5 linked by prev-hash proves 6 confirmations offline.
 */
export function verifyOts(ots: Uint8Array, digest: Uint8Array, headers: HeaderMap = {}, options: VerifyOtsOptions = {}): OtsVerification {
  const minConf = options.minConfirmations ?? 6;
  const v: OtsVerification = { status: 'fail', digestMatches: false, attestations: [], errors: [], warnings: [] };
  let f: DetachedTimestampFile;
  try {
    f = parseOts(ots);
  } catch (e) {
    v.errors.push(`.ots parse error: ${(e as Error).message}`);
    return v;
  }
  if (f.hashOp !== 'sha256') v.warnings.push(`.ots file hash op is ${f.hashOp}`);
  if (options.network === 'regtest') v.warnings.push('regtest network: NOT evidence of a Bitcoin mainnet anchor');
  v.digestMatches = bytesEqual(f.digest, digest);
  if (!v.digestMatches) v.errors.push(`.ots is for digest ${toHex(f.digest)}, expected ${toHex(digest)}`);

  const parsedHeaders = new Map<number, BlockHeader>();
  for (const [k, raw] of Object.entries(headers)) {
    try {
      parsedHeaders.set(Number(k), parseBlockHeader(raw, options.network ?? 'mainnet'));
    } catch (e) {
      v.warnings.push(`header ${k}: ${(e as Error).message}`);
    }
  }

  for (const { msg, attestation: a } of allAttestations(f.timestamp)) {
    const out: OtsAttestationResult = { kind: a.kind, commitment: toHex(msg), result: 'unsupported' };
    if (a.kind === 'pending') {
      out.uri = a.uri;
      out.result = 'pending';
    } else if (a.kind === 'bitcoin') {
      out.height = a.height;
      const h = parsedHeaders.get(a.height);
      if (!h) out.result = 'no_header';
      else if (!h.powValid) {
        out.result = 'bad_header';
        v.errors.push(`header for block ${a.height} fails proof-of-work check`);
      } else if (msg.length !== 32 || !bytesEqual(msg, h.merkleRoot)) {
        out.result = 'merkle_root_mismatch';
        out.blockHash = h.hash;
        v.errors.push(`Bitcoin attestation at height ${a.height} does not match the block's merkle root (proof altered or wrong header)`);
      } else {
        out.result = 'verified';
        out.blockHash = h.hash;
        out.blockTime = new Date(h.time * 1000).toISOString();
        // count chained confirmations from supplied headers
        let n = 1;
        let prev = h;
        while (n < 1000) {
          const next = parsedHeaders.get(a.height + n);
          if (!next || !next.powValid || next.prevHash !== prev.hash) break;
          if (n === minConf - 1) out.finalityTime = new Date(next.time * 1000).toISOString();
          prev = next;
          n++;
        }
        out.confirmationsProven = n;
        if (minConf === 1) out.finalityTime = out.blockTime;
      }
    } else {
      out.result = 'unsupported';
      v.warnings.push(`attestation kind ${a.kind} not verified`);
    }
    v.attestations.push(out);
  }

  const verified = v.attestations.filter((x) => x.result === 'verified');
  const final = verified.filter(
    (x) => (x.confirmationsProven ?? 0) >= minConf || (options.tipHeight !== undefined && options.tipHeight - x.height! + 1 >= minConf),
  );
  if (verified.length) {
    v.earliestBlockTime = verified.map((x) => x.blockTime!).sort()[0];
    const ft = final.map((x) => x.finalityTime).filter((x): x is string => !!x).sort()[0];
    if (ft) v.earliestFinalityTime = ft;
  }
  if (v.attestations.some((x) => x.result === 'no_header')) v.warnings.push('some Bitcoin attestations could not be checked: block header not supplied');
  if (verified.length && !final.length) v.warnings.push(`fewer than ${minConf} confirmations proven (supply headers up to height+${minConf - 1} or tipHeight)`);

  if (v.errors.length) v.status = 'fail';
  else if (final.length) v.status = 'pass';
  else if (v.attestations.length && v.attestations.every((x) => x.result === 'pending')) v.status = 'pending';
  else v.status = 'indeterminate';
  return v;
}
