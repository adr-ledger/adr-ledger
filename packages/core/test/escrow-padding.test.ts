// （spec 06-escrow §2.1）：adr-escrow/2 長度填充。只新增；adr-escrow/1 行為不變。
import { describe, expect, it } from 'vitest';
import {
  checkEscrowEnvelopeShape,
  computeRecordHash,
  deriveSalt,
  ESCROW_FORMAT,
  ESCROW_FORMAT_PADDED,
  ESCROW_PAD_BLOCK,
  escrowPad,
  escrowUnpad,
  fromB64url,
  generateEscrowKeyPair,
  newRecordSecret,
  openEscrow,
  sealEscrow,
  sealEscrowPadded,
  toB64url,
} from '../src/index.js';

function sample(note: string) {
  const record = { schema_version: '0.1', canonicalization: 'jcs-1/nfc', tenant_id: 'tn_aaaaaaaaaaaaaaaa', agent_id: 'ag_bbbbbbbbbbbbbbbb', phase: 'heartbeat', note };
  const m = newRecordSecret();
  return { tenant_id: record.tenant_id, agent_id: record.agent_id, record_hash: computeRecordHash(record, deriveSalt(m)), record, record_secret: m };
}

describe('escrowPad / escrowUnpad', () => {
  it('pads to the next whole block, always adding at least one byte', () => {
    for (const [n, want] of [[0, 4096], [1, 4096], [4095, 4096], [4096, 8192], [5000, 8192]] as const) {
      const p = escrowPad(new Uint8Array(n).fill(0x41));
      expect(p.length, String(n)).toBe(want);
      expect(p[n]).toBe(0x80);
      expect(escrowUnpad(p)).toEqual(new Uint8Array(n).fill(0x41));
    }
  });
  it('rejects malformed padding: wrong length, no 0x80 marker, all zero, non-minimal (an extra zero block)', () => {
    const p = escrowPad(new Uint8Array([1, 2, 3]));
    expect(() => escrowUnpad(p.subarray(0, 4095))).toThrow(/whole number/);
    const noMarker = p.slice();
    noMarker[3] = 0x7f;
    expect(() => escrowUnpad(noMarker)).toThrow(/padding/);
    expect(() => escrowUnpad(new Uint8Array(4096))).toThrow(/padding/);
    const extra = new Uint8Array(8192);
    extra.set(p);
    expect(() => escrowUnpad(extra)).toThrow(/padding/);
  });
});

describe('adr-escrow/2 envelopes', () => {
  it('ciphertext length depends only on the size class; opens to the same record; v1 still opens', async () => {
    const kp = generateEscrowKeyPair();
    const pk = fromB64url(kp.public_key);
    const sk = fromB64url(kp.secret_key);
    const a = sample('x');
    const b = sample('y'.repeat(2000));
    const ea = await sealEscrowPadded(pk, a);
    const eb = await sealEscrowPadded(pk, b);
    expect(ea.escrow_format).toBe(ESCROW_FORMAT_PADDED);
    expect(fromB64url(ea.ct).length).toBe(ESCROW_PAD_BLOCK + 16);
    expect(fromB64url(eb.ct).length).toBe(ESCROW_PAD_BLOCK + 16);
    expect(checkEscrowEnvelopeShape(ea)).toEqual([]);
    const oa = await openEscrow(sk, ea);
    expect(oa.record).toEqual(a.record);
    expect(oa.original.salt).toBe(toB64url(deriveSalt(a.record_secret)));
    const v1 = await sealEscrow(pk, a);
    expect(v1.escrow_format).toBe(ESCROW_FORMAT);
    expect((await openEscrow(sk, v1)).record).toEqual(a.record);
  });
  it('format is bound by the AAD: relabelling /2 ↔ /1 fails; a /2 envelope with a non-block ciphertext fails the shape check', async () => {
    const kp = generateEscrowKeyPair();
    const pk = fromB64url(kp.public_key);
    const sk = fromB64url(kp.secret_key);
    const s = sample('z');
    const v2 = await sealEscrowPadded(pk, s);
    await expect(openEscrow(sk, { ...v2, escrow_format: ESCROW_FORMAT })).rejects.toMatchObject({ code: 'decrypt_failed' });
    const v1 = await sealEscrow(pk, s);
    expect(checkEscrowEnvelopeShape({ ...v1, escrow_format: ESCROW_FORMAT_PADDED })).toEqual(['ct_padding']);
    expect(checkEscrowEnvelopeShape({ ...v2, escrow_format: 'adr-escrow/9' })).toEqual(['escrow_format']);
    await expect(sealEscrowPadded(pk, { ...s, record_hash: 'ab'.repeat(32) })).rejects.toMatchObject({ code: 'preimage_mismatch' });
  });
});
