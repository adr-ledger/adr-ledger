import { randomBytes } from '@noble/hashes/utils.js';

export type IdPrefix = 'tn' | 'ag' | 'vd' | 'dp' | 'ak' | 'cp' | 'lg';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function idPattern(prefix: IdPrefix): string {
  return `^${prefix}_[a-z2-7]{16}$`;
}

/** ADR Ledger-issued opaque identifier: <prefix>_<16 base32 chars> (80 bits). */
export function newId(prefix: IdPrefix): string {
  const bytes = randomBytes(10);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `${prefix}_${out}`;
}

export function isId(prefix: IdPrefix, s: unknown): s is string {
  return typeof s === 'string' && new RegExp(idPattern(prefix)).test(s);
}

/** A time string in the fixed spec format YYYY-MM-DDTHH:MM:SS.sssZ. */
export const A_TIME_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$';

export function formatATime(ms: number): string {
  return new Date(ms).toISOString();
}
