import { describe, expect, it } from 'vitest';
import { newRecordSecret, deriveSalt, deriveFieldKey, toHex, bytesEqual } from '../src/index.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

describe('record secret m', () => {
  it('is 32 random bytes', () => {
    const a = newRecordSecret();
    expect(a.length).toBe(32);
    expect(toHex(a)).not.toBe(toHex(newRecordSecret()));
  });
  it('salt and field keys are distinct, deterministic, and independent of each other', () => {
    const m = newRecordSecret();
    const s = deriveSalt(m);
    expect(s.length).toBe(32);
    expect(bytesEqual(s, deriveSalt(m))).toBe(true);
    const k1 = deriveFieldKey(m, 'amount');
    const k2 = deriveFieldKey(m, 'approver_id');
    expect(bytesEqual(k1, k2)).toBe(false);
    expect(bytesEqual(k1, s)).toBe(false);
    // salt is not an input to field-key derivation: knowing salt (disclosed for verification) gives nothing.
    expect(bytesEqual(deriveFieldKey(s, 'amount'), k1)).toBe(false);
  });
  it('matches RFC 5869 HKDF-SHA256 with empty salt', () => {
    const m = new Uint8Array(32).fill(7);
    expect(toHex(deriveSalt(m))).toBe(toHex(hkdf(sha256, m, new Uint8Array(0), new TextEncoder().encode('adr/record'), 32)));
  });
  it('NFC-normalizes field names and rejects short secrets / empty names', () => {
    const m = newRecordSecret();
    expect(toHex(deriveFieldKey(m, 'Café'))).toBe(toHex(deriveFieldKey(m, 'Café')));
    expect(() => deriveSalt(new Uint8Array(15))).toThrow();
    expect(() => deriveFieldKey(m, '')).toThrow();
  });
});
