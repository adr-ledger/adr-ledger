import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { reconcileContentCheck, reconcilePairKey, reconcileTag } from '../src/index.js';

const K = new Uint8Array(32).map((_, i) => i);
const D1 = 'a'.repeat(64);
const D2 = 'b'.repeat(64);

describe('reconcile_tag ', () => {
  it('matches an independent HMAC-SHA256 computation (node:crypto)', () => {
    const pair = createHmac('sha256', K).update('adr/reconcile/pair\ntoolu_01').digest().subarray(0, 16);
    const content = createHmac('sha256', K).update(`adr/reconcile/content\ntoolu_01\n${D1}`).digest().subarray(0, 16);
    expect(reconcileTag(K, 'toolu_01', D1)).toBe(Buffer.concat([pair, content]).toString('hex'));
  });
  it('same trace -> same pair half; content half differs iff digest differs; NFC applied to trace', () => {
    const a = reconcileTag(K, 'café', D1);
    const b = reconcileTag(K, 'café', D1);
    const c = reconcileTag(K, 'café', D2);
    expect(a).toBe(b);
    expect(reconcilePairKey(a)).toBe(reconcilePairKey(c));
    expect(reconcileContentCheck(a)).not.toBe(reconcileContentCheck(c));
    expect(reconcilePairKey(reconcileTag(K, 'other', D1))).not.toBe(reconcilePairKey(a));
  });
  it('different tenant key -> unrelated tag; short keys / bad digests rejected', () => {
    const K2 = new Uint8Array(32).fill(7);
    expect(reconcilePairKey(reconcileTag(K2, 'x', D1))).not.toBe(reconcilePairKey(reconcileTag(K, 'x', D1)));
    expect(() => reconcileTag(new Uint8Array(16), 'x', D1)).toThrow(/at least 32/);
    expect(() => reconcileTag(K, 'x', 'zz')).toThrow(/64 lowercase hex/);
    expect(() => reconcileTag(K, '', D1)).toThrow(/trace_id/);
  });
});
