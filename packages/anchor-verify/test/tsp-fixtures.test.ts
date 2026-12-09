import { describe, expect, it } from 'vitest';
import { fromHex, parseTimeStampResp, parseTimeStampToken, verifyTimestampToken } from '../src/index.js';
import { fx, fxText } from './helpers.js';

const digest = fromHex(fxText('fixture-digest.hex'));
const digicertRoot = fx('digicert-trusted-root-g4.cer');
const freetsaRoot = fx('freetsa-root.cer');

describe('recorded real TSA responses', () => {
  it('DigiCert public TSA response (2026-12-08) verifies against DigiCert Trusted Root G4', () => {
    const r = verifyTimestampToken(fx('digicert.tsr'), digest, {
      trustAnchors: [digicertRoot],
      expectedNonce: fromHex('4e549f8e729a5796'),
    });
    expect(r.errors).toEqual([]);
    expect(r.status).toBe('pass');
    expect(r.genTime).toBe('2026-12-08T12:22:07.000Z');
    expect(r.tsaSubject).toContain('DigiCert SHA256 RSA4096 Timestamp Responder 2026 1');
    expect(r.chainSubjects?.length).toBe(3);
  });

  it('token-only form (ContentInfo) verifies identically', () => {
    const r = verifyTimestampToken(fx('digicert.tst'), digest, { trustAnchors: [digicertRoot] });
    expect(r.status).toBe('pass');
  });

  it('without trust anchors the result is indeterminate, never pass', () => {
    const r = verifyTimestampToken(fx('digicert.tst'), digest);
    expect(r.status).toBe('indeterminate');
    expect(r.checks.signature).toBe('pass');
  });

  it('wrong trust anchor (FreeTSA root) -> indeterminate (untrusted root), never pass', () => {
    const r = verifyTimestampToken(fx('digicert.tst'), digest, { trustAnchors: [freetsaRoot] });
    expect(r.status).toBe('indeterminate');
    expect(r.checks.chain).toBe('untrusted');
  });

  it('FreeTSA real rejection response (2026-12-08) parses as rejection without token', () => {
    const resp = parseTimeStampResp(fx('freetsa-rejected-2026-12-08.tsr'));
    expect(resp.status).toBe('rejection');
    expect(resp.statusText.join(' ')).toContain('serial number');
    expect(resp.failInfo).toContain('addInfoNotAvailable');
    expect(resp.token).toBeUndefined();
    const r = verifyTimestampToken(fx('freetsa-rejected-2026-12-08.tsr'), digest, { trustAnchors: [freetsaRoot] });
    expect(r.status).toBe('fail');
    expect(r.checks.parse).toBe('fail');
  });

  it('parses TSTInfo fields', () => {
    const p = parseTimeStampToken(fx('digicert.tsr'));
    expect(p.tstInfo.policy).toBe('2.16.840.1.114412.7.1');
    expect(p.tstInfo.serialHex.toLowerCase()).toContain('0d82acf721b7e4e4af933ea113dca8e0');
  });
});
