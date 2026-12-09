import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { canonicalize } from './jcs.js';
import { concatBytes, toHex } from './encoding.js';

export const MIN_SALT_BYTES = 16; // 128 bits,
export const DEFAULT_SALT_BYTES = 32;
export const ZERO_HASH = '0'.repeat(64);

/** Fields of the submission record that are NOT part of the record_hash preimage (spec 01 §1). */
export const NON_PREIMAGE_FIELDS = ['record_hash', 'late_submission'] as const;

export function sha256(data: Uint8Array): Uint8Array {
  return nobleSha256(data);
}

export function sha256Hex(data: Uint8Array): string {
  return toHex(nobleSha256(data));
}

export function newSalt(bytes = DEFAULT_SALT_BYTES): Uint8Array {
  if (bytes < MIN_SALT_BYTES) throw new Error(`salt must be at least ${MIN_SALT_BYTES} bytes`);
  return randomBytes(bytes);
}

/**
 * record_hash = SHA-256( JCS(NFC(record)) || salt )   (spec 01 §1)
 * `record` is the full client-side record, without record_hash / late_submission.
 */
export function computeRecordHash(record: Record<string, unknown>, salt: Uint8Array): string {
  if (salt.length < MIN_SALT_BYTES) throw new Error(`salt must be at least ${MIN_SALT_BYTES} bytes`);
  for (const f of NON_PREIMAGE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, f)) {
      throw new Error(`full record must not contain ${f}`);
    }
  }
  return sha256Hex(concatBytes(canonicalize(record), salt));
}
