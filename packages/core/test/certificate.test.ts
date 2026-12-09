import { describe, expect, it } from 'vitest';
import {
  CERTIFICATE_SIGNATURE_DOMAIN,
  NOT_PROVEN_CLAUSES_ZH,
  SPEC_ID,
  SoftwareEd25519Signer,
  certificateContentHash,
  certificateSigningInput,
  signCertificate,
  signObject,
  verifyCertificate,
  type Certificate,
  type CertificatePayload,
} from '../src/index.js';

const signer = SoftwareEd25519Signer.generate('adrl-tw-test');

function payload(content: Record<string, unknown> = { claims: [{ claim_id: 'C1', verdict: 'supported' }], note: 'Café' }): CertificatePayload {
  return {
    spec: SPEC_ID,
    type: 'certificate',
    template: 'tw/0.1',
    certificate_id: 'ct_aaaaaaaaaaaaaaaa',
    content_hash: certificateContentHash(content),
    content,
    issuance: { applicant: { party_id: 'dp_aaaaaaaaaaaaaaaa' }, issued_at: '2026-12-08T00:00:00.000Z' },
    custody: {},
  };
}

describe('certificate (spec 06)', () => {
  it('signature domain is adr-ledger/0.1/certificate', () => {
    expect(CERTIFICATE_SIGNATURE_DOMAIN).toBe('adr-ledger/0.1/certificate');
    const p = payload();
    const prefix = new TextDecoder().decode(certificateSigningInput(p).slice(0, 27));
    expect(prefix).toBe('adr-ledger/0.1/certificate\n');
  });

  it('sign → verify ok; tamper content / content_hash / signature are caught', async () => {
    const p = payload();
    const cert: Certificate = { payload: p, signature: await signCertificate(signer, p) };
    expect(verifyCertificate(signer.publicKey, cert)).toEqual({ ok: true, problems: [] });

    const c1 = structuredClone(cert);
    (c1.payload.content as { note: string }).note = 'Cafe';
    expect(verifyCertificate(signer.publicKey, c1).problems).toEqual(['content_hash', 'signature']);

    const c2 = structuredClone(cert);
    (c2.payload.issuance as { applicant: { party_id: string } }).applicant.party_id = 'vd_bbbbbbbbbbbbbbbb';
    expect(verifyCertificate(signer.publicKey, c2).problems).toEqual(['signature']);

    const c3 = structuredClone(cert);
    const v = c3.signature.value;
    c3.signature.value = v.slice(0, 10) + (v[10] === 'A' ? 'B' : 'A') + v.slice(11);
    expect(verifyCertificate(signer.publicKey, c3).ok).toBe(false);

    expect(verifyCertificate(SoftwareEd25519Signer.generate('x').publicKey, cert).problems).toEqual(['signature']);
  });

  it('domain separation: a receipt/STH-domain signature over the same payload does not verify', async () => {
    const p = payload();
    const wrong = await signObject(signer, 'sth', p);
    expect(verifyCertificate(signer.publicKey, { payload: p, signature: wrong }).problems).toEqual(['signature']);
  });

  it('content hash is NFC/JCS based (key order and Unicode form do not matter)', () => {
    expect(certificateContentHash({ b: 1, a: 'Café' })).toBe(certificateContentHash({ a: 'Café', b: 1 }));
  });

  it('fixed not-proven clauses include the three required statements', () => {
    const all = NOT_PROVEN_CLAUSES_ZH.join('\n');
    expect(all).toContain('不證明紀錄所對應原文之內容當初為真');
    expect(all).toContain('不證明未送交');
    expect(all).toContain('不認定任何一方之責任歸屬');
  });

  it('shape errors', () => {
    expect(verifyCertificate(signer.publicKey, { payload: { ...payload(), type: 'x' } as never, signature: { key_id: 'k', alg: 'Ed25519', value: '' } }).problems).toEqual(['shape']);
  });
});
