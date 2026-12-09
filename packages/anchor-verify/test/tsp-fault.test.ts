import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { buildTimeStampReq, parseTimeStampResp, parseTimeStampToken, toHex, verifyTimestampToken } from '../src/index.js';
import { createFakeTsa, opensslVerify, type FakeTsa } from './fake-tsa.js';

let tsa: FakeTsa;
beforeAll(() => {
  tsa = createFakeTsa();
}, 60_000);
afterAll(() => tsa?.cleanup());

const digest = new Uint8Array(randomBytes(32));
const nonce = new Uint8Array(randomBytes(8));
nonce[0]! |= 0x80; // exercise the leading-zero INTEGER encoding

describe('RFC 3161 against local openssl TSA', () => {
  it('our TimeStampReq is accepted by openssl; RSA token passes and openssl agrees', () => {
    const resp = tsa.reply(buildTimeStampReq(digest, { nonce }));
    expect(parseTimeStampResp(resp).status).toBe('granted');
    const r = verifyTimestampToken(resp, digest, { trustAnchors: [tsa.caDer], expectedNonce: nonce });
    expect(r.errors).toEqual([]);
    expect(r.status).toBe('pass');
    expect(Math.abs(Date.parse(r.genTime!) - Date.now())).toBeLessThan(60_000);
    expect(opensslVerify(tsa, resp, toHex(digest))).toBe(true);
  });

  it('ECDSA P-256 TSA token passes', () => {
    const r = verifyTimestampToken(tsa.reply(buildTimeStampReq(digest, { nonce }), 'ec'), digest, {
      trustAnchors: [tsa.caDer],
      expectedNonce: nonce,
    });
    expect(r.errors).toEqual([]);
    expect(r.status).toBe('pass');
  });

  it('openssl-built query (cross-check of request encoding) works with our verifier', () => {
    const r = verifyTimestampToken(tsa.reply(tsa.query(toHex(digest))), digest, { trustAnchors: [tsa.caDer] });
    expect(r.status).toBe('pass');
  });

  it('FAULT response digest mismatch -> fail (messageImprint)', () => {
    const other = new Uint8Array(randomBytes(32));
    const r = verifyTimestampToken(tsa.reply(buildTimeStampReq(other, { nonce })), digest, { trustAnchors: [tsa.caDer], expectedNonce: nonce });
    expect(r.status).toBe('fail');
    expect(r.checks.messageImprint).toBe('fail');
  });

  it('FAULT nonce mismatch (replayed / foreign response) -> fail', () => {
    const otherNonce = new Uint8Array(randomBytes(8));
    const r = verifyTimestampToken(tsa.reply(buildTimeStampReq(digest, { nonce: otherNonce })), digest, {
      trustAnchors: [tsa.caDer],
      expectedNonce: nonce,
    });
    expect(r.status).toBe('fail');
    expect(r.checks.nonce).toBe('fail');
  });

  it('FAULT TSA certificate expired at genTime -> fail (chain)', () => {
    const r = verifyTimestampToken(tsa.reply(buildTimeStampReq(digest, { nonce }), 'expired'), digest, { trustAnchors: [tsa.caDer] });
    expect(r.status).toBe('fail');
    expect(r.checks.chain).toBe('fail');
    expect(r.errors.join()).toMatch(/not valid at/);
  });

  it('FAULT TSA certificate without timeStamping EKU -> fail', () => {
    const good = parseTimeStampToken(tsa.reply(buildTimeStampReq(digest, { nonce })));
    // control: the same TSTInfo re-signed via `openssl cms -cades` by a proper TSA cert passes
    const ctl = verifyTimestampToken(tsa.signTstInfo(good.tstInfoDer, 'rsa'), digest, { trustAnchors: [tsa.caDer] });
    expect(ctl.errors).toEqual([]);
    expect(ctl.status).toBe('pass');
    const r = verifyTimestampToken(tsa.signTstInfo(good.tstInfoDer, 'no_eku'), digest, { trustAnchors: [tsa.caDer] });
    expect(r.status).toBe('fail');
    expect(r.checks.extendedKeyUsage).toBe('fail');
    expect(r.checks.signature).toBe('pass');
  });

  it('FAULT TSA chained to an untrusted root -> indeterminate (identity unproven), never pass', () => {
    const r = verifyTimestampToken(tsa.reply(buildTimeStampReq(digest, { nonce }), 'other_ca'), digest, { trustAnchors: [tsa.caDer] });
    expect(r.status).toBe('indeterminate');
    expect(r.checks.chain).toBe('untrusted');
  });

  it('FAULT token bytes altered (genTime in TSTInfo) -> fail, openssl agrees', () => {
    const resp = tsa.reply(buildTimeStampReq(digest, { nonce }));
    const bad = resp.slice();
    const i = bad.findIndex((b, k) => b === 0x18 && bad[k + 2] === 0x32 && bad[k + 3] === 0x30);
    expect(i).toBeGreaterThan(0);
    bad[i + 7] = bad[i + 7] === 0x30 ? 0x31 : 0x30; // a month/day digit
    const r = verifyTimestampToken(bad, digest, { trustAnchors: [tsa.caDer] });
    expect(r.status).toBe('fail');
    expect(r.checks.signedAttributes).toBe('fail');
    expect(opensslVerify(tsa, bad, toHex(digest))).toBe(false);
  });

  it('FAULT signature bytes altered -> fail', () => {
    const resp = tsa.reply(buildTimeStampReq(digest, { nonce }));
    const bad = resp.slice();
    bad[bad.length - 10] ^= 0xff; // trailing bytes are the RSA signature value
    const r = verifyTimestampToken(bad, digest, { trustAnchors: [tsa.caDer] });
    expect(r.status).toBe('fail');
    expect(r.checks.signature).toBe('fail');
  });

  it('FAULT garbage / truncated input never throws', () => {
    const resp = tsa.reply(buildTimeStampReq(digest, { nonce }));
    for (const bad of [new Uint8Array(0), Uint8Array.of(0x30, 0x80), resp.slice(0, 100), new Uint8Array(randomBytes(300))]) {
      const r = verifyTimestampToken(bad, digest, { trustAnchors: [tsa.caDer] });
      expect(r.status).toBe('fail');
    }
  });
});
