import { describe, expect, it } from 'vitest';
import {
  computeRecordHash,
  newSalt,
  SoftwareEd25519Signer,
  signObject,
  verifyObject,
  fromB64url,
  toB64url,
  randomFlip,
} from './helpers.js';

describe('record_hash', () => {
  const rec = { schema_version: '0.1', phase: 'intent', amount: '500' };
  it('salt changes the hash; same salt reproduces it', () => {
    const s1 = newSalt();
    const s2 = newSalt();
    expect(computeRecordHash(rec, s1)).toBe(computeRecordHash({ ...rec }, s1));
    expect(computeRecordHash(rec, s1)).not.toBe(computeRecordHash(rec, s2));
  });
  it('rejects salts shorter than 128 bits', () => {
    expect(() => computeRecordHash(rec, new Uint8Array(15))).toThrow();
    expect(() => newSalt(8)).toThrow();
  });
  it('rejects record_hash / late_submission inside the preimage', () => {
    expect(() => computeRecordHash({ ...rec, record_hash: 'x' }, newSalt())).toThrow();
    expect(() => computeRecordHash({ ...rec, late_submission: true }, newSalt())).toThrow();
  });
  it('member order does not matter', () => {
    const s = newSalt();
    expect(computeRecordHash({ a: '1', b: '2' }, s)).toBe(computeRecordHash({ b: '2', a: '1' }, s));
  });
});

describe('signatures', () => {
  it('sign/verify with domain separation per kind', async () => {
    const k = SoftwareEd25519Signer.generate('ak_aaaaaaaaaaaaaaaa');
    const obj = { x: 1 };
    const sig = await signObject(k, 'submission', obj);
    expect(verifyObject(k.publicKey, 'submission', obj, sig)).toBe(true);
    expect(verifyObject(k.publicKey, 'receipt', obj, sig)).toBe(false);
    expect(verifyObject(k.publicKey, 'submission', { x: 2 }, sig)).toBe(false);
    expect(verifyObject(k.publicKey, 'submission', obj, { ...sig, value: randomFlip(sig.value) })).toBe(false);
    expect(verifyObject(k.publicKey, 'submission', obj, { ...sig, value: 'not-base64!' })).toBe(false);
  });
  it('base64url round trip and canonical form', () => {
    for (let n = 0; n < 40; n++) {
      const b = newSalt(16).slice(0, n % 17);
      expect(fromB64url(toB64url(b))).toEqual(b);
    }
    expect(() => fromB64url('AB')).toThrow(); // non-canonical trailing bits
  });
});
