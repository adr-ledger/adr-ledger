// Public keys and signature verification for RSA (PKCS#1 v1.5, PSS) and ECDSA (P-256/384/521).
// Pure: BigInt modexp for RSA, @noble/curves for ECDSA.

import { p256, p384, p521 } from '@noble/curves/nist.js';
import {
  type Der,
  DerError,
  TAG,
  children,
  decodeBitString,
  decodeOid,
  decodeSmallInt,
  encodeNull,
  encodeOctetString,
  encodeOid,
  encodeSequence,
  integerMagnitude,
  parseDer,
  seq,
} from './der.js';
import { HASH_LEN, HASH_OIDS, type HashName, hash } from './hash.js';
import { bytesEqual } from './bytes.js';

export interface AlgorithmIdentifier {
  oid: string;
  params?: Der;
}

export function parseAlgId(node: Der | undefined, what = 'AlgorithmIdentifier'): AlgorithmIdentifier {
  const c = seq(node, what);
  return { oid: decodeOid(c[0]!), params: c[1] };
}

export type PublicKey =
  | { kind: 'rsa'; n: bigint; e: bigint; bits: number }
  | { kind: 'ec'; curve: 'P-256' | 'P-384' | 'P-521'; point: Uint8Array };

const CURVES: Record<string, 'P-256' | 'P-384' | 'P-521'> = {
  '1.2.840.10045.3.1.7': 'P-256',
  '1.3.132.0.34': 'P-384',
  '1.3.132.0.35': 'P-521',
};

function bytesToBigInt(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function bigIntToBytes(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  if (n !== 0n) throw new Error('integer too large');
  return out;
}

export function parseSpki(node: Der): PublicKey {
  const c = seq(node, 'SubjectPublicKeyInfo');
  const alg = parseAlgId(c[0]);
  const keyBits = decodeBitString(c[1]!);
  if (alg.oid === '1.2.840.113549.1.1.1') {
    const k = seq(parseDer(keyBits), 'RSAPublicKey');
    const nb = integerMagnitude(k[0]!);
    const n = bytesToBigInt(nb);
    const e = bytesToBigInt(integerMagnitude(k[1]!));
    return { kind: 'rsa', n, e, bits: n.toString(2).length };
  }
  if (alg.oid === '1.2.840.10045.2.1') {
    if (!alg.params || alg.params.tag !== TAG.OID) throw new DerError('EC key without namedCurve');
    const curve = CURVES[decodeOid(alg.params)];
    if (!curve) throw new DerError(`unsupported EC curve ${decodeOid(alg.params)}`);
    return { kind: 'ec', curve, point: keyBits };
  }
  throw new DerError(`unsupported public key algorithm ${alg.oid}`);
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}

function rsaPublic(key: { n: bigint; e: bigint; bits: number }, sig: Uint8Array): Uint8Array | null {
  const k = Math.ceil(key.bits / 8);
  if (sig.length !== k) return null;
  const s = bytesToBigInt(sig);
  if (s >= key.n) return null;
  return bigIntToBytes(modPow(s, key.e, key.n), k);
}

function digestInfo(h: HashName, digest: Uint8Array, withNull: boolean): Uint8Array {
  const alg = withNull ? encodeSequence(encodeOid(hashOid(h)), encodeNull()) : encodeSequence(encodeOid(hashOid(h)));
  return encodeSequence(alg, encodeOctetString(digest));
}

function hashOid(h: HashName): string {
  for (const [oid, name] of Object.entries(HASH_OIDS)) if (name === h) return oid;
  throw new Error(`no OID for ${h}`);
}

function verifyPkcs1v15(key: { n: bigint; e: bigint; bits: number }, h: HashName, data: Uint8Array, sig: Uint8Array) {
  const em = rsaPublic(key, sig);
  if (!em) return false;
  const digest = hash(h, data);
  for (const withNull of [true, false]) {
    const t = digestInfo(h, digest, withNull);
    if (em.length < t.length + 11) return false;
    const expected = new Uint8Array(em.length);
    expected[0] = 0;
    expected[1] = 1;
    expected.fill(0xff, 2, em.length - t.length - 1);
    expected[em.length - t.length - 1] = 0;
    expected.set(t, em.length - t.length);
    if (bytesEqual(em, expected)) return true;
  }
  return false;
}

function mgf1(h: HashName, seed: Uint8Array, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let o = 0;
  for (let counter = 0; o < len; counter++) {
    const c = Uint8Array.of((counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255);
    const block = hash(h, concatBytes(seed, c));
    out.set(block.subarray(0, Math.min(block.length, len - o)), o);
    o += block.length;
  }
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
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

interface PssParams {
  hash: HashName;
  mgfHash: HashName;
  saltLength: number;
}

function parsePssParams(params: Der | undefined): PssParams {
  const out: PssParams = { hash: 'sha1', mgfHash: 'sha1', saltLength: 20 };
  if (!params || params.tag === TAG.NULL) return out;
  for (const c of seq(params, 'RSASSA-PSS-params')) {
    const inner = children(c)[0]!;
    if (c.tag === 0xa0) out.hash = hashByOid(parseAlgId(inner).oid);
    else if (c.tag === 0xa1) {
      const mgf = parseAlgId(inner);
      if (mgf.oid !== '1.2.840.113549.1.1.8') throw new DerError('unsupported MGF');
      out.mgfHash = hashByOid(parseAlgId(mgf.params).oid);
    } else if (c.tag === 0xa2) out.saltLength = decodeSmallInt(inner);
    else if (c.tag === 0xa3) {
      if (decodeSmallInt(inner) !== 1) throw new DerError('unsupported PSS trailerField');
    }
  }
  return out;
}

function verifyPss(key: { n: bigint; e: bigint; bits: number }, p: PssParams, data: Uint8Array, sig: Uint8Array) {
  const em0 = rsaPublic(key, sig);
  if (!em0) return false;
  const emBits = key.bits - 1;
  const emLen = Math.ceil(emBits / 8);
  const em = em0.subarray(em0.length - emLen);
  if (em0.length > emLen && em0[0] !== 0) return false;
  const hLen = HASH_LEN[p.hash];
  const mHash = hash(p.hash, data);
  if (emLen < hLen + p.saltLength + 2) return false;
  if (em[emLen - 1] !== 0xbc) return false;
  const maskedDB = em.subarray(0, emLen - hLen - 1);
  const H = em.subarray(emLen - hLen - 1, emLen - 1);
  const zeroBits = 8 * emLen - emBits;
  if (zeroBits > 0 && maskedDB[0]! >> (8 - zeroBits) !== 0) return false;
  const dbMask = mgf1(p.mgfHash, H, maskedDB.length);
  const DB = maskedDB.map((b, i) => b ^ dbMask[i]!);
  if (zeroBits > 0) DB[0]! &= 0xff >> zeroBits;
  const psLen = emLen - hLen - p.saltLength - 2;
  for (let i = 0; i < psLen; i++) if (DB[i] !== 0) return false;
  if (DB[psLen] !== 1) return false;
  const salt = DB.subarray(DB.length - p.saltLength);
  const Hp = hash(p.hash, concatBytes(new Uint8Array(8), mHash, salt));
  return bytesEqual(H, Hp);
}

function hashByOid(oid: string): HashName {
  const h = HASH_OIDS[oid];
  if (!h) throw new DerError(`unsupported hash ${oid}`);
  return h;
}

const RSA_PKCS1: Record<string, HashName> = {
  '1.2.840.113549.1.1.5': 'sha1',
  '1.2.840.113549.1.1.14': 'sha224',
  '1.2.840.113549.1.1.11': 'sha256',
  '1.2.840.113549.1.1.12': 'sha384',
  '1.2.840.113549.1.1.13': 'sha512',
};
const ECDSA: Record<string, HashName> = {
  '1.2.840.10045.4.1': 'sha1',
  '1.2.840.10045.4.3.1': 'sha224',
  '1.2.840.10045.4.3.2': 'sha256',
  '1.2.840.10045.4.3.3': 'sha384',
  '1.2.840.10045.4.3.4': 'sha512',
};

export interface SignatureCheck {
  ok: boolean;
  /** Hash actually used. */
  hash?: HashName;
  error?: string;
}

/**
 * Verify `signature` over `data` with `key` under algorithm `alg`.
 * `digestHint` is used when `alg` names only the key type (CMS rsaEncryption / id-ecPublicKey).
 */
export function verifySignature(
  key: PublicKey,
  alg: AlgorithmIdentifier,
  data: Uint8Array,
  signature: Uint8Array,
  digestHint?: HashName,
): SignatureCheck {
  try {
    if (key.kind === 'rsa') {
      if (key.bits < 2048) return { ok: false, error: `RSA key too small (${key.bits} bits)` };
      let h = RSA_PKCS1[alg.oid];
      if (!h && alg.oid === '1.2.840.113549.1.1.1') h = digestHint;
      if (h) return { ok: verifyPkcs1v15(key, h, data, signature), hash: h };
      if (alg.oid === '1.2.840.113549.1.1.10') {
        const p = parsePssParams(alg.params);
        return { ok: verifyPss(key, p, data, signature), hash: p.hash };
      }
      return { ok: false, error: `unsupported RSA signature algorithm ${alg.oid}` };
    }
    let h = ECDSA[alg.oid];
    if (!h && alg.oid === '1.2.840.10045.2.1') h = digestHint;
    if (!h) return { ok: false, error: `unsupported ECDSA signature algorithm ${alg.oid}` };
    const digest = hash(h, data);
    const curve = key.curve === 'P-256' ? p256 : key.curve === 'P-384' ? p384 : p521;
    return { ok: curve.verify(signature, digest, key.point, { prehash: false, format: 'der', lowS: false }), hash: h };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
