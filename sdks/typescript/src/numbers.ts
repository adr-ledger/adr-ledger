// Numbers under profile jcs-1/nfc (spec 01 §3): only safe integers survive as JSON numbers.
// The SDK converts every other number to a string BEFORE hashing, using the ECMAScript Number::toString
// format (shortest round-trip digits). The Python SDK implements the identical rule (es_number_str), so
// both languages produce the same canonical bytes for the same value.

import { RecordInputError } from './errors.js';

/** ECMAScript Number::toString for finite numbers. */
export function esNumberString(n: number): string {
  if (!Number.isFinite(n)) throw new RecordInputError(`non-finite number ${n} cannot be recorded`);
  return String(n === 0 ? 0 : n);
}

/**
 * Deep copy that makes a value hashable under jcs-1/nfc:
 * - safe integers stay numbers (-0 becomes 0);
 * - other finite numbers (floats, unsafe integers) become strings via esNumberString;
 * - bigint becomes its decimal string;
 * - NaN / ±Infinity, functions, symbols, class instances (Date, Map, Uint8Array…) are rejected;
 * - object members whose value is undefined are dropped (as JSON.stringify does).
 */
export function coerceNumbers(value: unknown, path = '$'): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (Number.isSafeInteger(value)) return value === 0 ? 0 : value;
      return esNumberString(value);
    case 'bigint':
      return value.toString();
    case 'object': {
      if (Array.isArray(value)) {
        return value.map((v, i) => {
          if (v === undefined) throw new RecordInputError(`undefined array element at ${path}[${i}]`);
          return coerceNumbers(v, `${path}[${i}]`);
        });
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new RecordInputError(`only plain objects can be recorded at ${path} (got ${proto?.constructor?.name ?? 'object'}); hash binary data with contentHash()`);
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        out[k] = coerceNumbers(v, `${path}.${k}`);
      }
      return out;
    }
    default:
      throw new RecordInputError(`unsupported type ${typeof value} at ${path}`);
  }
}
