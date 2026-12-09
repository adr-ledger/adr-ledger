import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { BUILTIN_TSA_ROOTS, OtsAnchorVerifier, Rfc3161TimestampVerifier, certFingerprint, fromBase64, fromHex } from '../src/index.js';
import { fx, fxText } from './helpers.js';

const digest = fromHex(fxText('fixture-digest.hex'));
const headers = JSON.parse(fxText('btc-headers-358391-358396.json')) as Record<number, string>;
const tsIn = (token: Uint8Array, imprint = digest) => ({ tsa: 'digicert_public', token, chain: [], imprint, imprintAlg: 'sha-256' as const });

describe('built-in trust anchors', () => {
  it('fingerprints match the embedded DER', () => {
    for (const r of BUILTIN_TSA_ROOTS) expect(certFingerprint(fromBase64(r.der_b64))).toBe(r.sha256);
    // DigiCert Trusted Root G4, as published by DigiCert
    expect(BUILTIN_TSA_ROOTS[0]!.sha256).toBe('552f7bdcf1a7af9e6ce672017f4f12abf77240c78e761ac203d1d9d20ac89988');
  });
});

describe('Rfc3161TimestampVerifier (the verifier interface)', () => {
  const v = new Rfc3161TimestampVerifier();
  it('real DigiCert token -> pass with gen_time / serial / subject', async () => {
    const r = await v.verify(tsIn(fx('digicert.tst')));
    expect(r.status).toBe('pass');
    expect(r.gen_time).toBe('2026-12-08T12:22:07.000Z');
    expect(r.tsa_subject).toContain('DigiCert');
  });
  it('FAULT imprint is a different STH root -> fail', async () => {
    const r = await v.verify(tsIn(fx('digicert.tst'), sha256(digest)));
    expect(r.status).toBe('fail');
    expect(r.reason).toMatch(/樹根不同/);
  });
  it('FAULT token byte altered -> fail', async () => {
    const t = fx('digicert.tst').slice();
    t[t.length - 40] ^= 1;
    expect((await v.verify(tsIn(t))).status).toBe('fail');
  });
  it('no trusted root (anchors replaced) -> unverified, never pass', async () => {
    const r = await new Rfc3161TimestampVerifier({ trustAnchors: [fx('freetsa-root.cer')] }).verify(tsIn(fx('digicert.tst')));
    expect(r.status).toBe('unverified');
    expect(r.reason).toMatch(/--tsa-root/);
  });
});

describe('OtsAnchorVerifier (the verifier interface)', () => {
  const ots = fx('hello-world.txt.ots');
  const d = sha256(fx('hello-world.txt'));
  const v = new OtsAnchorVerifier();
  const inp = (h?: Record<number, string>, o = ots, dg = d) => ({ kind: 'opentimestamps' as const, ots: o, digest: dg, claimed_block_height: 358391, ...(h ? { block_headers: h } : {}) });
  it('six headers -> pass, block_time = 6th-confirmation block time', async () => {
    const r = await v.verify(inp(headers));
    expect(r.status).toBe('pass');
    expect(r.bitcoin_block_height).toBe(358391);
    expect(r.confirmations_assumed).toBe(6);
    expect(r.block_time! > '2015-05-28T15:41:18.000Z').toBe(true);
  });
  it('no headers -> unverified with header source hint', async () => {
    const r = await v.verify(inp());
    expect(r.status).toBe('unverified');
    expect(r.reason).toMatch(/區塊頭/);
  });
  it('one header -> unverified (confirmations not proven)', async () => {
    expect((await v.verify(inp({ 358391: headers[358391]! }))).status).toBe('unverified');
  });
  it('FAULT .ots altered -> fail', async () => {
    const bad = ots.slice();
    bad[0x50] ^= 1;
    expect((await v.verify(inp(headers, bad))).status).toBe('fail');
  });
  it('FAULT digest is not the region root -> fail', async () => {
    expect((await v.verify(inp(headers, ots, sha256(d)))).status).toBe('fail');
  });
  it('mainnet verifier rejects regtest-difficulty headers', async () => {
    const h = { ...headers, 358391: headers[358391]!.slice(0, 144) + 'ffff7f20' + headers[358391]!.slice(152) };
    expect((await v.verify(inp(h))).status).toBe('fail');
  });
});
