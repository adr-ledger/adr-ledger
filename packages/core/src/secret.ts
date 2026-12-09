// Per-record master secret m (2026-12-08).
//   salt      = HKDF-SHA256(ikm = m, salt = empty, info = "adr/record",        L = 32)
//   field key = HKDF-SHA256(ikm = m, salt = empty, info = "adr/field/" + name, L = 32)
// record_hash = SHA-256(JCS(record) || salt) is unchanged. The client stores m with the original;
// disclosing salt (to verify record_hash) does not reveal any field key.

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { utf8 } from './encoding.js';
import { MIN_SALT_BYTES } from './hash.js';

export const RECORD_SECRET_BYTES = 32;
export const SALT_INFO = 'adr/record';
export const FIELD_INFO_PREFIX = 'adr/field/';

function checkSecret(m: Uint8Array): void {
  if (m.length < MIN_SALT_BYTES) throw new Error(`record secret must be at least ${MIN_SALT_BYTES} bytes (spec: 32)`);
}

export function newRecordSecret(): Uint8Array {
  return randomBytes(RECORD_SECRET_BYTES);
}

export function deriveSalt(m: Uint8Array): Uint8Array {
  checkSecret(m);
  return hkdf(nobleSha256, m, undefined, utf8(SALT_INFO), 32);
}

export function deriveFieldKey(m: Uint8Array, name: string): Uint8Array {
  checkSecret(m);
  if (typeof name !== 'string' || name.length === 0) throw new Error('field name required');
  return hkdf(nobleSha256, m, undefined, utf8(FIELD_INFO_PREFIX + name.normalize('NFC')), 32);
}
