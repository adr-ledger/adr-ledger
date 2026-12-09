// Canonicalization profile "jcs-1/nfc" (docs/spec/01-record.md §3):
//   1. JSON types only; numbers must be safe integers (no floats, NaN, Infinity).
//   2. NFC-normalize every string value and member name; duplicate names after NFC are an error.
//   3. RFC 8785 JCS serialization (members sorted by UTF-16 code units).
//   4. UTF-8 bytes.

import { utf8 } from './encoding.js';

export const CANONICALIZATION = 'jcs-1/nfc' as const;
export const RESERVED_MEMBER_NAMES = new Set(['$c']);

export class CanonicalizationError extends Error {
  constructor(
    message: string,
    public readonly path: string,
  ) {
    super(`${message} at ${path || '$'}`);
    this.name = 'CanonicalizationError';
  }
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function normString(s: string, path: string): string {
  if (hasLoneSurrogate(s)) throw new CanonicalizationError('lone surrogate in string', path);
  return s.normalize('NFC');
}

/** Returns a deep copy with every string and member name NFC-normalized; validates the profile's type rules. */
export function nfcNormalize(value: unknown, path = ''): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean':
      return value;
    case 'string':
      return normString(value, path);
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalizationError('non-finite number', path);
      if (!Number.isInteger(value)) throw new CanonicalizationError('non-integer number (encode as string)', path);
      if (!Number.isSafeInteger(value)) throw new CanonicalizationError('integer outside ±(2^53-1)', path);
      return value === 0 ? 0 : value; // folds -0 into 0
    case 'object': {
      if (Array.isArray(value)) return value.map((v, i) => nfcNormalize(v, `${path}[${i}]`));
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalizationError('only plain objects are allowed', path);
      }
      const out: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) throw new CanonicalizationError('undefined value', `${path}.${k}`);
        const nk = normString(k, `${path}.${k}`);
        if (RESERVED_MEMBER_NAMES.has(nk)) throw new CanonicalizationError(`reserved member name ${nk}`, path);
        if (Object.prototype.hasOwnProperty.call(out, nk)) {
          throw new CanonicalizationError(`duplicate member name after NFC: ${nk}`, path);
        }
        out[nk] = nfcNormalize(v, `${path}.${nk}`);
      }
      return out;
    }
    default:
      throw new CanonicalizationError(`unsupported type ${typeof value}`, path);
  }
}

function serialize(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return JSON.stringify(value); // safe integers only at this point
  if (typeof value === 'string') return JSON.stringify(value); // ES2019+ JSON.stringify == JCS string escaping
  if (Array.isArray(value)) return '[' + value.map(serialize).join(',') + ']';
  const obj = value as Record<string, unknown>;
  // Default JS sort compares UTF-16 code units, which is exactly what RFC 8785 §3.2.3 requires.
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + serialize(obj[k])).join(',') + '}';
}

/** Canonical text under profile jcs-1/nfc. */
export function canonicalizeToString(value: unknown): string {
  return serialize(nfcNormalize(value));
}

/** Canonical UTF-8 bytes under profile jcs-1/nfc. */
export function canonicalize(value: unknown): Uint8Array {
  return utf8(canonicalizeToString(value));
}

/**
 * Plain RFC 8785 serialization without the NFC / integer-only profile.
 * Exposed only so tests can check conformance with RFC 8785 Appendix vectors.
 */
export function jcsRaw(value: unknown): string {
  return serialize(value);
}
