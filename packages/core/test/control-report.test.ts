import { describe, expect, it } from 'vitest';
import {
  CONTROL_REPORT_NOT_CLAIMS_EN,
  CONTROL_REPORT_NOT_CLAIMS_ZH,
  CONTROL_REPORT_SIGNATURE_DOMAIN,
  CONTROL_REPORT_STATEMENTS_EN,
  CONTROL_REPORT_STATEMENTS_ZH,
  SPEC_ID,
  SoftwareEd25519Signer,
  certificateSigningInput,
  controlReportContentHash,
  controlReportSigningInput,
  keyFingerprint,
  ratioString,
  signCertificate,
  signControlReport,
  toB64url,
  verifyCertificate,
  verifyControlReport,
  type ControlReport,
  type ControlReportPayload,
} from '../src/index.js';

const signer = SoftwareEd25519Signer.generate('adrl-tw-test');

function payload(content: Record<string, unknown> = { actions: [{ action_class: 'payment', intents: 3 }], note: 'Café' }, s = signer): ControlReportPayload {
  return {
    spec: SPEC_ID,
    type: 'control_report',
    template: 'control/0.1',
    report_id: 'cr_aaaaaaaaaaaaaaaa',
    content_hash: controlReportContentHash(content),
    content,
    issuance: { issued_at: '2027-01-01T00:00:00.000Z', signer: { key_id: s.keyId, alg: 'Ed25519', fingerprint: keyFingerprint(s.publicKey), public_key: toB64url(s.publicKey), signature_domain: CONTROL_REPORT_SIGNATURE_DOMAIN } },
  };
}

describe('control report (spec 07, v0.1.16)', () => {
  it('signature domain is adr-ledger/0.1/control_report', () => {
    expect(CONTROL_REPORT_SIGNATURE_DOMAIN).toBe('adr-ledger/0.1/control_report');
    expect(new TextDecoder().decode(controlReportSigningInput(payload()).slice(0, 30))).toBe('adr-ledger/0.1/control_report\n');
  });

  it('sign → verify with the embedded key; the fingerprint is returned for pinning', async () => {
    const p = payload();
    const r: ControlReport = { payload: p, signature: await signControlReport(signer, p) };
    expect(verifyControlReport(r)).toEqual({ ok: true, problems: [], fingerprint: keyFingerprint(signer.publicKey) });
    expect(verifyControlReport(r, signer.publicKey).ok).toBe(true);
  });

  it('tampered content / content_hash / signature / swapped key are caught', async () => {
    const p = payload();
    const r: ControlReport = { payload: p, signature: await signControlReport(signer, p) };
    const c1 = structuredClone(r);
    (c1.payload.content.actions as Array<Record<string, number>>)[0]!.intents = 2;
    expect(verifyControlReport(c1).problems).toEqual(['content_hash', 'signature']);
    const c2 = structuredClone(r);
    c2.payload.content_hash = '0'.repeat(64);
    expect(verifyControlReport(c2).problems).toEqual(['content_hash', 'signature']);
    const c3 = structuredClone(r);
    c3.signature.value = c3.signature.value.startsWith('A') ? 'B' + c3.signature.value.slice(1) : 'A' + c3.signature.value.slice(1);
    expect(verifyControlReport(c3).problems).toEqual(['signature']);
    // someone else re-signs with their own key and puts it in: self-consistent, but the fingerprint differs → pinning decides
    const other = SoftwareEd25519Signer.generate('adrl-tw-test');
    const p4 = payload(p.content, other);
    const r4: ControlReport = { payload: p4, signature: await signControlReport(other, p4) };
    const v4 = verifyControlReport(r4);
    expect(v4.ok).toBe(true);
    expect(v4.fingerprint).not.toBe(keyFingerprint(signer.publicKey));
    expect(verifyControlReport(r4, signer.publicKey).problems).toContain('signature');
    // stated fingerprint ≠ embedded key
    const c5 = structuredClone(r);
    (c5.payload.issuance.signer as Record<string, string>).fingerprint = keyFingerprint(other.publicKey);
    expect(verifyControlReport(c5).problems).toContain('signer_key');
    // no key at all
    const c6 = structuredClone(r);
    delete (c6.payload.issuance.signer as Record<string, string>).public_key;
    expect(verifyControlReport(c6).problems).toEqual(['signer_key', 'signature']);
    expect(verifyControlReport({ payload: { ...p, type: 'certificate' } } as unknown as ControlReport).problems).toEqual(['shape']);
  });

  it('domain separation: a control-report signature is not a certificate signature and vice versa', async () => {
    const p = payload();
    const sig = await signControlReport(signer, p);
    const asCert = { payload: { ...p, type: 'certificate', certificate_id: p.report_id, custody: {} }, signature: sig };
    expect(verifyCertificate(signer.publicKey, asCert as never).problems).toContain('signature');
    const certPayload = { ...p, type: 'certificate', certificate_id: 'ct_aaaaaaaaaaaaaaaa', custody: {} } as never;
    const certSig = await signCertificate(signer, certPayload);
    expect(verifyControlReport({ payload: p, signature: certSig }).problems).toContain('signature');
    expect(certificateSigningInput(certPayload)).not.toEqual(controlReportSigningInput(p));
  });

  it('ratios are fixed 4-decimal strings; zero denominator → null', () => {
    expect(ratioString(7, 8)).toBe('0.8750');
    expect(ratioString(1, 3)).toBe('0.3333');
    expect(ratioString(2, 3)).toBe('0.6667');
    expect(ratioString(3, 3)).toBe('1.0000');
    expect(ratioString(0, 5)).toBe('0.0000');
    expect(ratioString(1, 0)).toBeNull();
    expect(ratioString(1.5, 3)).toBeNull();
  });

  it('fixed texts: zh and en aligned; the report never scores or advises', () => {
    expect(CONTROL_REPORT_STATEMENTS_ZH.length).toBe(CONTROL_REPORT_STATEMENTS_EN.length);
    expect(CONTROL_REPORT_NOT_CLAIMS_ZH.length).toBe(CONTROL_REPORT_NOT_CLAIMS_EN.length);
    expect(CONTROL_REPORT_NOT_CLAIMS_ZH[0]).toMatch(/不評分/);
    expect(CONTROL_REPORT_STATEMENTS_ZH.join('')).toMatch(/只反映客戶已送交/);
    expect(CONTROL_REPORT_STATEMENTS_ZH.join('')).toMatch(/SDK 設定申報/);
    expect(CONTROL_REPORT_STATEMENTS_ZH.join('')).toMatch(/由客戶自行登錄/);
  });
});
