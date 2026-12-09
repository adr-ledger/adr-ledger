import { describe, expect, it } from 'vitest';
import {
  computeRecordHash,
  deriveSalt,
  escrowKeyId,
  fromB64url,
  fromHex,
  generateEscrowKeyPair,
  hpkeDeriveKeyPair,
  hpkeKeySchedule,
  hpkeOpenBase,
  hpkeSealBase,
  newRecordSecret,
  openEscrow,
  sealEscrow,
  toB64url,
  toHex,
  EscrowError,
} from '../src/index.js';
import { x25519 } from '@noble/curves/ed25519.js';

// RFC 9180 Appendix ADR Ledger.1.1 — DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, mode_base.
const A11 = {
  info: '4f6465206f6e2061204772656369616e2055726e',
  ikmE: '7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234',
  pkEm: '37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431',
  skEm: '52c4a758a802cd8b936eceea314432798d5baf2d7e9235dc084ab1b9cfa2f736',
  ikmR: '6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037',
  skRm: '4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8',
  shared_secret: 'fe0e18c9f024ce43799ae393c7e8fe8fce9d218875e8227b0187c04e7d2ea1fc',
  key: '4531685d41d65f03dc48f6b8302c05b0',
  base_nonce: '56d890e5accaaf011cff4b7d',
  pt: '4265617574792069732074727574682c20747275746820626561757479',
  aad0: '436f756e742d30',
  ct0: 'f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a',
};

describe('HPKE RFC 9180 A.1.1 (base, X25519/SHA-256/AES-128-GCM)', () => {
  it('DeriveKeyPair reproduces skEm / pkEm / skRm', () => {
    const e = hpkeDeriveKeyPair(fromHex(A11.ikmE));
    expect(toHex(e.secretKey)).toBe(A11.skEm);
    expect(toHex(e.publicKey)).toBe(A11.pkEm);
    expect(toHex(hpkeDeriveKeyPair(fromHex(A11.ikmR)).secretKey)).toBe(A11.skRm);
  });
  it('key schedule reproduces key / base_nonce', () => {
    const ks = hpkeKeySchedule(fromHex(A11.shared_secret), fromHex(A11.info));
    expect(toHex(ks.key)).toBe(A11.key);
    expect(toHex(ks.baseNonce)).toBe(A11.base_nonce);
  });
  it('seal (sequence 0) reproduces enc and ciphertext; open recovers plaintext', async () => {
    const pkR = x25519.getPublicKey(fromHex(A11.skRm));
    const { enc, ct } = await hpkeSealBase(pkR, fromHex(A11.info), fromHex(A11.aad0), fromHex(A11.pt), fromHex(A11.ikmE));
    expect(toHex(enc)).toBe(A11.pkEm);
    expect(toHex(ct)).toBe(A11.ct0);
    const pt = await hpkeOpenBase(fromHex(A11.skRm), enc, fromHex(A11.info), fromHex(A11.aad0), ct);
    expect(toHex(pt)).toBe(A11.pt);
  });
});

function sample() {
  const record = {
    schema_version: '0.1',
    canonicalization: 'jcs-1/nfc',
    tenant_id: 'tn_aaaaaaaaaaaaaaaa',
    agent_id: 'ag_bbbbbbbbbbbbbbbb',
    phase: 'heartbeat',
    note: '購物金 500 元 — ESCROW-MARKER',
  };
  const m = newRecordSecret();
  const record_hash = computeRecordHash(record, deriveSalt(m));
  return { record, m, record_hash, input: { tenant_id: record.tenant_id, agent_id: record.agent_id, record_hash, record, record_secret: m } };
}

describe('escrow envelope', () => {
  it('round-trips and yields a verifier-ready original package', async () => {
    const kp = generateEscrowKeyPair();
    const s = sample();
    const env = await sealEscrow(fromB64url(kp.public_key), s.input);
    expect(env.recipient_key_id).toBe(kp.key_id);
    expect(JSON.stringify(env)).not.toContain('ESCROW-MARKER');
    expect(JSON.stringify(env)).not.toContain(toB64url(s.m));
    const o = await openEscrow(fromB64url(kp.secret_key), env);
    expect(o.record).toEqual(s.record);
    expect(toHex(o.record_secret)).toBe(toHex(s.m));
    expect(o.original.salt).toBe(toB64url(deriveSalt(s.m)));
    expect(computeRecordHash(o.original.record, fromB64url(o.original.salt))).toBe(s.record_hash);
  });

  it('refuses to seal a wrong preimage', async () => {
    const kp = generateEscrowKeyPair();
    const s = sample();
    await expect(sealEscrow(fromB64url(kp.public_key), { ...s.input, record_hash: 'ab'.repeat(32) })).rejects.toMatchObject({ code: 'preimage_mismatch' });
  });

  it('a flipped ciphertext bit, a swapped record_hash / tenant / agent in the header, or a wrong key all fail', async () => {
    const kp = generateEscrowKeyPair();
    const s = sample();
    const env = await sealEscrow(fromB64url(kp.public_key), s.input);
    const sk = fromB64url(kp.secret_key);
    const ct = fromB64url(env.ct);
    ct[5] ^= 0x01;
    await expect(openEscrow(sk, { ...env, ct: toB64url(ct) })).rejects.toMatchObject({ code: 'decrypt_failed' });
    await expect(openEscrow(sk, { ...env, record_hash: sample().record_hash })).rejects.toMatchObject({ code: 'decrypt_failed' });
    await expect(openEscrow(sk, { ...env, tenant_id: 'tn_cccccccccccccccc' })).rejects.toMatchObject({ code: 'decrypt_failed' });
    await expect(openEscrow(sk, { ...env, agent_id: 'ag_cccccccccccccccc' })).rejects.toMatchObject({ code: 'decrypt_failed' });
    const other = generateEscrowKeyPair();
    await expect(openEscrow(fromB64url(other.secret_key), env)).rejects.toMatchObject({ code: 'bad_key' });
    // wrong key while also forging the recipient id: still cannot decrypt
    await expect(openEscrow(fromB64url(other.secret_key), { ...env, recipient_key_id: other.key_id })).rejects.toMatchObject({ code: 'decrypt_failed' });
    await expect(openEscrow(sk, { ...env, extra: 1 })).rejects.toBeInstanceOf(EscrowError);
  });

  it('key id is a domain-separated fingerprint', () => {
    const kp = generateEscrowKeyPair();
    expect(escrowKeyId(fromB64url(kp.public_key))).toBe(kp.key_id);
    expect(kp.key_id).toMatch(/^[0-9a-f]{64}$/);
  });
});
