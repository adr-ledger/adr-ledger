// Minimal strict DER reader/writer (X.690) sufficient for X.509, CMS SignedData and RFC 3161.
// Pure TypeScript, no Node APIs: runs in browsers.

export class DerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DerError';
  }
}

export const TAG = {
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8_STRING: 0x0c,
  PRINTABLE_STRING: 0x13,
  IA5_STRING: 0x16,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  SEQUENCE: 0x30,
  SET: 0x31,
} as const;

/** One parsed TLV. `raw` is the full encoding (tag+length+value), `value` the contents. */
export interface Der {
  tag: number;
  /** Full TLV bytes (a view into the input). */
  raw: Uint8Array;
  /** Content bytes. */
  value: Uint8Array;
  constructed: boolean;
}

function readOne(buf: Uint8Array, pos: number): { node: Der; next: number } {
  if (pos >= buf.length) throw new DerError('unexpected end of data');
  const tag = buf[pos]!;
  if ((tag & 0x1f) === 0x1f) throw new DerError('high-tag-number form not supported');
  let p = pos + 1;
  if (p >= buf.length) throw new DerError('truncated length');
  let len = buf[p++]!;
  if (len === 0x80) throw new DerError('indefinite length is not DER');
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4) throw new DerError('length too large');
    if (p + n > buf.length) throw new DerError('truncated length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++]!;
    if (len < 0x80 || (n > 1 && buf[p - n] === 0)) throw new DerError('non-minimal length');
  }
  if (p + len > buf.length) throw new DerError('content exceeds buffer');
  return {
    node: { tag, raw: buf.subarray(pos, p + len), value: buf.subarray(p, p + len), constructed: (tag & 0x20) !== 0 },
    next: p + len,
  };
}

/** Parse exactly one TLV that spans the whole buffer. */
export function parseDer(buf: Uint8Array): Der {
  const { node, next } = readOne(buf, 0);
  if (next !== buf.length) throw new DerError('trailing data after DER object');
  return node;
}

/** Children of a constructed node. */
export function children(node: Der): Der[] {
  if (!node.constructed) throw new DerError(`tag 0x${node.tag.toString(16)} is not constructed`);
  const out: Der[] = [];
  let pos = 0;
  while (pos < node.value.length) {
    const { node: c, next } = readOne(node.value, pos);
    out.push(c);
    pos = next;
  }
  return out;
}

export function expectTag(node: Der | undefined, tag: number, what: string): Der {
  if (!node) throw new DerError(`${what}: missing`);
  if (node.tag !== tag) throw new DerError(`${what}: expected tag 0x${tag.toString(16)}, got 0x${node.tag.toString(16)}`);
  return node;
}

export function seq(node: Der | undefined, what: string): Der[] {
  return children(expectTag(node, TAG.SEQUENCE, what));
}

export function decodeOid(node: Der): string {
  expectTag(node, TAG.OID, 'OID');
  const v = node.value;
  if (v.length === 0) throw new DerError('empty OID');
  const parts: number[] = [];
  let acc = 0;
  for (let i = 0; i < v.length; i++) {
    const b = v[i]!;
    if (acc === 0 && b === 0x80) throw new DerError('non-minimal OID arc');
    acc = acc * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      parts.push(acc);
      acc = 0;
    } else if (i === v.length - 1) throw new DerError('truncated OID');
  }
  const first = parts[0]!;
  const a = first < 40 ? 0 : first < 80 ? 1 : 2;
  return [a, first - a * 40, ...parts.slice(1)].join('.');
}

export function decodeInteger(node: Der): bigint {
  expectTag(node, TAG.INTEGER, 'INTEGER');
  const v = node.value;
  if (v.length === 0) throw new DerError('empty INTEGER');
  if (v.length > 1 && ((v[0] === 0 && !(v[1]! & 0x80)) || (v[0] === 0xff && v[1]! & 0x80))) {
    throw new DerError('non-minimal INTEGER');
  }
  let n = 0n;
  for (const b of v) n = (n << 8n) | BigInt(b);
  if (v[0]! & 0x80) n -= 1n << BigInt(v.length * 8);
  return n;
}

export function decodeSmallInt(node: Der): number {
  const n = decodeInteger(node);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < 0n) throw new DerError('integer out of range');
  return Number(n);
}

export function decodeBoolean(node: Der): boolean {
  expectTag(node, TAG.BOOLEAN, 'BOOLEAN');
  if (node.value.length !== 1) throw new DerError('bad BOOLEAN');
  if (node.value[0] === 0) return false;
  if (node.value[0] === 0xff) return true;
  throw new DerError('non-DER BOOLEAN');
}

export function decodeBitString(node: Der): Uint8Array {
  expectTag(node, TAG.BIT_STRING, 'BIT STRING');
  if (node.value.length === 0) throw new DerError('empty BIT STRING');
  if (node.value[0] !== 0) throw new DerError('BIT STRING with unused bits not supported here');
  return node.value.subarray(1);
}

/** BIT STRING as a bit list (named bits, e.g. KeyUsage). */
export function decodeNamedBits(node: Der): boolean[] {
  expectTag(node, TAG.BIT_STRING, 'BIT STRING');
  const unused = node.value[0] ?? 0;
  const bytes = node.value.subarray(1);
  const bits: boolean[] = [];
  for (let i = 0; i < bytes.length * 8 - unused; i++) bits.push(((bytes[i >> 3]! >> (7 - (i & 7))) & 1) === 1);
  return bits;
}

/** UTCTime or GeneralizedTime -> Date (UTC, 'Z' form only, as DER requires). */
export function decodeTime(node: Der): Date {
  const s = new TextDecoder().decode(node.value);
  let m: RegExpMatchArray | null;
  if (node.tag === TAG.UTC_TIME) {
    m = s.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) throw new DerError(`bad UTCTime ${s}`);
    const yy = Number(m[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
  }
  if (node.tag === TAG.GENERALIZED_TIME) {
    m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d+))?Z$/);
    if (!m) throw new DerError(`bad GeneralizedTime ${s}`);
    const ms = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms));
  }
  throw new DerError(`not a time (tag 0x${node.tag.toString(16)})`);
}

/** Raw GeneralizedTime text (keeps sub-second precision exactly as the TSA wrote it). */
export function timeText(node: Der): string {
  return new TextDecoder().decode(node.value);
}

export function decodeString(node: Der): string {
  return new TextDecoder().decode(node.value);
}

// ---------------------------------------------------------------------------------------------
// Encoder (only what the TimeStampReq builder and tests need).

function encodeLength(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

export function encodeTlv(tag: number, value: Uint8Array): Uint8Array {
  const len = encodeLength(value.length);
  const out = new Uint8Array(1 + len.length + value.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(value, 1 + len.length);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const encodeSequence = (...items: Uint8Array[]) => encodeTlv(TAG.SEQUENCE, concat(...items));

export function encodeOid(oid: string): Uint8Array {
  const arcs = oid.split('.').map((x) => Number(x));
  if (arcs.length < 2) throw new DerError('bad OID');
  const body: number[] = [];
  const enc = (n: number) => {
    const tmp = [n & 0x7f];
    n = Math.floor(n / 128);
    while (n > 0) {
      tmp.unshift((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    body.push(...tmp);
  };
  enc(arcs[0]! * 40 + arcs[1]!);
  for (const a of arcs.slice(2)) enc(a);
  return encodeTlv(TAG.OID, Uint8Array.from(body));
}

/** Non-negative INTEGER from big-endian magnitude bytes (minimal encoding). */
export function encodeUnsignedInteger(magnitude: Uint8Array): Uint8Array {
  let i = 0;
  while (i < magnitude.length - 1 && magnitude[i] === 0) i++;
  let v = magnitude.subarray(i);
  if (v.length === 0) v = Uint8Array.of(0);
  if (v[0]! & 0x80) v = concat(Uint8Array.of(0), v);
  return encodeTlv(TAG.INTEGER, v);
}

export const encodeOctetString = (v: Uint8Array) => encodeTlv(TAG.OCTET_STRING, v);
export const encodeNull = () => Uint8Array.of(0x05, 0x00);
export const encodeBoolean = (b: boolean) => Uint8Array.of(0x01, 0x01, b ? 0xff : 0x00);

/** Big-endian unsigned magnitude of an INTEGER node (sign must be non-negative). */
export function integerMagnitude(node: Der): Uint8Array {
  expectTag(node, TAG.INTEGER, 'INTEGER');
  if (node.value[0]! & 0x80) throw new DerError('negative INTEGER');
  return node.value[0] === 0 && node.value.length > 1 ? node.value.subarray(1) : node.value;
}
