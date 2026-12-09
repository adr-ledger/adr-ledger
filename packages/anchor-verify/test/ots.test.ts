import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  addOp,
  allAttestations,
  mergeTimestamp,
  newDetachedTimestamp,
  parseBlockHeader,
  parseOts,
  parseTimestamp,
  serializeOts,
  serializeTimestamp,
  verifyOts,
  type HeaderMap,
} from '../src/index.js';
import { fx, fxText } from './helpers.js';

const ots = fx('hello-world.txt.ots');
const digest = sha256(fx('hello-world.txt'));
const allHeaders: HeaderMap = JSON.parse(fxText('btc-headers-358391-358396.json'));
const only = (...hs: number[]): HeaderMap => Object.fromEntries(hs.map((h) => [h, allHeaders[h]!]));

describe('OpenTimestamps parse/serialize', () => {
  it('round-trips the reference hello-world.txt.ots byte-for-byte', () => {
    const f = parseOts(ots);
    expect(f.hashOp).toBe('sha256');
    expect(serializeOts(f)).toEqual(ots);
    expect(allAttestations(f.timestamp).map((a) => a.attestation)).toEqual([{ kind: 'bitcoin', height: 358391 }]);
  });

  it('block header parsing: hash, merkle root, PoW', () => {
    const h = parseBlockHeader(allHeaders[358391] as string);
    expect(h.hash).toBe('000000000000000003e892881a8cdcdc117c06d444057c98b6f04a9ee75a2319');
    expect(h.powValid).toBe(true);
    expect(new Date(h.time * 1000).toISOString()).toBe('2015-05-28T15:41:18.000Z');
  });
});

describe('verifyOts (real Bitcoin attestation, block 358391)', () => {
  it('pass with 6 chained headers; reports block and finality times', () => {
    const r = verifyOts(ots, digest, allHeaders);
    expect(r.errors).toEqual([]);
    expect(r.status).toBe('pass');
    expect(r.attestations[0]).toMatchObject({ result: 'verified', height: 358391, confirmationsProven: 6 });
    expect(r.earliestBlockTime).toBe('2015-05-28T15:41:18.000Z');
    expect(r.earliestFinalityTime).toBe(new Date(parseBlockHeader(allHeaders[358396] as string).time * 1000).toISOString());
  });

  it('single header -> indeterminate (6 confirmations not proven)', () => {
    const r = verifyOts(ots, digest, only(358391));
    expect(r.status).toBe('indeterminate');
    expect(r.attestations[0]!.confirmationsProven).toBe(1);
  });

  it('single header + trusted tipHeight -> pass', () => {
    expect(verifyOts(ots, digest, only(358391), { tipHeight: 900000 }).status).toBe('pass');
  });

  it('no headers -> indeterminate with no_header', () => {
    const r = verifyOts(ots, digest);
    expect(r.status).toBe('indeterminate');
    expect(r.attestations[0]!.result).toBe('no_header');
  });

  it('broken header chain counts only linked confirmations', () => {
    const r = verifyOts(ots, digest, only(358391, 358392, 358394, 358395, 358396));
    expect(r.attestations[0]!.confirmationsProven).toBe(2);
    expect(r.status).toBe('indeterminate');
  });

  // fault injection: tampered .ots
  it('FAULT .ots tampered (one byte of an op argument flipped) -> fail', () => {
    const bad = ots.slice();
    bad[0x50] ^= 0x01; // inside the first prepend argument (transaction bytes)
    const r = verifyOts(bad, digest, allHeaders);
    expect(r.status).toBe('fail');
    expect(r.attestations.some((a) => a.result === 'merkle_root_mismatch')).toBe(true);
  });

  it('FAULT .ots tampered (attested height changed) -> fail/indeterminate, never pass', () => {
    const f = parseOts(ots);
    const node = allAttestations(f.timestamp)[0]!;
    // rewrite attestation height to 358392 (a header we do have)
    (node.attestation as { height: number }).height = 358392;
    const r = verifyOts(serializeOts(f), digest, allHeaders);
    expect(r.status).toBe('fail');
  });

  it('FAULT .ots truncated -> fail (parse error)', () => {
    const r = verifyOts(ots.slice(0, ots.length - 3), digest, allHeaders);
    expect(r.status).toBe('fail');
    expect(r.errors[0]).toMatch(/parse error/);
  });

  it('FAULT digest mismatch (proof for other data) -> fail', () => {
    const r = verifyOts(ots, sha256(new TextEncoder().encode('Hello World?\n')), allHeaders);
    expect(r.status).toBe('fail');
    expect(r.digestMatches).toBe(false);
  });

  it('FAULT wrong header supplied for the height -> fail', () => {
    const r = verifyOts(ots, digest, { 358391: allHeaders[358392]! });
    expect(r.status).toBe('fail');
  });

  it('FAULT header with invalid proof-of-work -> fail', () => {
    const h = (allHeaders[358391] as string).split('');
    h[h.length - 1] = h[h.length - 1] === '0' ? '1' : '0'; // change nonce
    const r = verifyOts(ots, digest, { 358391: h.join('') });
    expect(r.status).toBe('fail');
    expect(r.attestations[0]!.result).toBe('bad_header');
  });
});

describe('construction and merge (service side)', () => {
  it('new stamp + calendar response -> pending; merge is idempotent', () => {
    const d = sha256(new TextEncoder().encode('root'));
    const { file, submitNode } = newDetachedTimestamp(d, new Uint8Array(16).fill(7));
    // simulated calendar response: prepend 4 bytes, sha256, pending attestation
    const cal = { msg: submitNode.msg, attestations: [], ops: [] } as Parameters<typeof mergeTimestamp>[0];
    const leaf = addOp(addOp(cal, { kind: 'prepend', arg: Uint8Array.of(1, 2, 3, 4) }), { kind: 'sha256' });
    leaf.attestations.push({ kind: 'pending', uri: 'https://alice.btc.calendar.opentimestamps.org' });
    const wire = serializeTimestamp(cal);
    mergeTimestamp(submitNode, parseTimestamp(wire, submitNode.msg));
    mergeTimestamp(submitNode, parseTimestamp(wire, submitNode.msg));
    const bytes = serializeOts(file);
    const r = verifyOts(bytes, d);
    expect(r.status).toBe('pending');
    expect(r.attestations).toHaveLength(1);
    expect(serializeOts(parseOts(bytes))).toEqual(bytes);
  });

  it('calendar response for a different message cannot be merged', () => {
    const d = sha256(new TextEncoder().encode('root'));
    const { submitNode } = newDetachedTimestamp(d, new Uint8Array(16));
    expect(() => mergeTimestamp(submitNode, { msg: d, attestations: [], ops: [] })).toThrow();
  });
});

describe('recorded real calendar submission (alice + bob, 2026-12-08)', () => {
  const pend = fx('ots-calendar-pending-2026-12-08.ots');
  const d = fromHexStr(fxText('ots-calendar-pending-2026-12-08.digest.hex'));
  it('parses, round-trips, and is pending at both calendars', () => {
    expect(serializeOts(parseOts(pend))).toEqual(pend);
    const r = verifyOts(pend, d);
    expect(r.status).toBe('pending');
    expect(r.attestations.map((a) => a.uri).sort()).toEqual([
      'https://alice.btc.calendar.opentimestamps.org',
      'https://bob.btc.calendar.opentimestamps.org',
    ]);
  });
  it('FAULT pending proof for another digest -> fail', () => {
    expect(verifyOts(pend, sha256(d)).status).toBe('fail');
  });
});

function fromHexStr(h: string): Uint8Array {
  return Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
}
