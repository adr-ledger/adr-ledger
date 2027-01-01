// v0.1.17 (spec 04 §4) proof backfill: fetch → local check → keep in the store; upgrade until anchored; fall back to the
// inclusion proof on an older service; failures are logged, never thrown, and never block recording (fail-closed path).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keyFingerprint } from '@adr-ledger/core';
import { verifyFiles } from '../../../tools/verifier/src/verify.js';
import { LedgerClient, RecordInputError } from '../src/index.js';
import { configured, mailIntent, payIntent, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.cleanup();
});

/** A clock the test can move forward (re-checks happen at most every 10 minutes). */
function clock() {
  let t = Date.parse('2027-01-01T00:00:00.000Z');
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}
const manual = { proofBackfill: { intervalMs: 0, initialDelayMs: 0 } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('proof backfill (v0.1.17)', () => {
  it('older service (no bundle route): keeps the inclusion proof + STH; the verifier accepts the stored bundle', async () => {
    const c = await configured(env, manual);
    const h = await c.recordIntent(mailIntent);
    const rep = await c.backfillProofs();
    expect(rep).toMatchObject({ checked: 2, stored: 2, upgraded: 0, failed: 0, skipped_reason: null });
    const st = c.proofBackfillStatus(h.record_hash)!;
    expect(st).toMatchObject({ source: 'inclusion', timestamped: false, anchor_status: null, attempts: 0, last_error: null });
    const bundle = c.storedProofBundle(h.record_hash)!;
    expect(bundle.type).toBe('proof_bundle');
    const r = await verifyFiles(
      { files: [{ name: 'o.json', json: c.exportOriginal(h.record_hash) }, { name: 'b.json', json: bundle }] },
      { trustedKeyFingerprints: [keyFingerprint(env.ledger.aSigner.publicKey)] },
    );
    expect(r.items.flatMap((i) => i.checks).filter((x) => x.status === 'fail')).toEqual([]);
    expect(r.verdict).toBe('consistent');
    expect(env.events.filter((e) => e.type === 'proof_backfilled')).toHaveLength(2);
    // nothing left to do within the re-check window
    expect(await c.backfillProofs()).toMatchObject({ checked: 0 });
  });

  it('complete bundle: stored, then upgraded as timestamp and anchor arrive; confirmed bundles are left alone', async () => {
    const k = clock();
    const c = await configured(env, { ...manual, now: k.now });
    const h = await c.recordIntent(mailIntent);
    env.ledger.bundle = { mode: 'on', anchor: 'none', timestamped: false };
    expect(await c.backfillProofs()).toMatchObject({ stored: 2, failed: 0 });
    expect(c.proofBackfillStatus(h.record_hash)).toMatchObject({ source: 'bundle', timestamped: false, anchor_status: null });

    env.ledger.bundle = { mode: 'on', anchor: 'pending', timestamped: true };
    expect(await c.backfillProofs()).toMatchObject({ checked: 0 }); // re-check waits 10 minutes
    k.advance(11 * 60_000);
    expect(await c.backfillProofs()).toMatchObject({ checked: 2, upgraded: 2 });
    expect(c.proofBackfillStatus(h.record_hash)).toMatchObject({ timestamped: true, anchor_status: 'pending' });
    const b = c.storedProofBundle(h.record_hash)!;
    expect((b.anchors as unknown[]).length).toBe(1);
    expect((b.timestamps as unknown[]).length).toBe(1);

    k.advance(11 * 60_000);
    expect(await c.backfillProofs()).toMatchObject({ checked: 2, upgraded: 0 }); // nothing better: touched only
    env.ledger.bundle = { mode: 'on', anchor: 'confirmed', timestamped: true };
    k.advance(11 * 60_000);
    expect(await c.backfillProofs()).toMatchObject({ checked: 2, upgraded: 2 });
    expect(c.proofBackfillStatus(h.record_hash)!.anchor_status).toBe('confirmed');
    k.advance(24 * 3600_000);
    const before = env.ledger.state().proof_requests!.bundle;
    expect(await c.backfillProofs()).toMatchObject({ checked: 0 });
    expect(env.ledger.state().proof_requests!.bundle).toBe(before);
  });

  it('not-yet-anchored bundles are re-fetched only within upgradeWindowDays after submission', async () => {
    const k = clock();
    const c = await configured(env, { proofBackfill: { intervalMs: 0, initialDelayMs: 0, upgradeWindowDays: 1 }, now: k.now });
    env.ledger.bundle = { mode: 'on', anchor: 'pending', timestamped: true };
    await c.recordIntent(mailIntent);
    expect(await c.backfillProofs()).toMatchObject({ stored: 2 });
    k.advance(2 * 86_400_000);
    expect(await c.backfillProofs()).toMatchObject({ checked: 0 });
  });

  it('a pass pages through every candidate (batchSize) up to maxPerPass; the rest wait for the next pass', async () => {
    const c = await configured(env, { proofBackfill: { intervalMs: 0, initialDelayMs: 0, batchSize: 1 } });
    for (let i = 0; i < 3; i++) await c.recordIntent({ ...mailIntent, trace_id: `t-${i}` });
    expect(await c.backfillProofs()).toMatchObject({ checked: 4, stored: 4 });
    const d = await LedgerClient.open(env.options({ storePath: join(env.dir, 'cap.sqlite'), proofBackfill: { intervalMs: 0, initialDelayMs: 0, batchSize: 2, maxPerPass: 3 } }));
    try {
      await d.recordConfig({ tool_manifest_hash: 'ab'.repeat(32), capture_policy_hash: 'cd'.repeat(32) });
      for (let i = 0; i < 4; i++) await d.recordIntent({ ...mailIntent, trace_id: `u-${i}` });
      expect(await d.backfillProofs()).toMatchObject({ checked: 3, stored: 3 });
      expect(await d.backfillProofs()).toMatchObject({ checked: 2, stored: 2 });
    } finally {
      await d.close();
    }
  });

  it.each([
    ['tamper_path', 'inclusion proof does not verify'],
    ['foreign_head', "region_head is not a head of this bundle's STH chain"],
  ] as const)('a bundle that fails the local check (%s) is not kept; logged, not thrown', async (mode, why) => {
    const c = await configured(env, manual);
    const h = await c.recordIntent(mailIntent);
    env.ledger.bundle = { mode, anchor: 'pending', timestamped: false };
    const rep = await c.backfillProofs();
    expect(rep).toMatchObject({ stored: 0, failed: 2, skipped_reason: null });
    expect(c.storedProofBundle(h.record_hash)).toBeNull();
    expect(c.proofBackfillStatus(h.record_hash)).toMatchObject({ source: null, attempts: 1 });
    expect(c.proofBackfillStatus(h.record_hash)!.last_error).toContain(why);
    expect(env.events.some((e) => e.type === 'proof_backfill_error' && e.detail!.includes(why))).toBe(true);
  });

  it('ADR Ledger down: the pass stops (ledger_unavailable) without throwing; records stay candidates', async () => {
    const c = await configured(env, manual);
    const h = await c.recordIntent(mailIntent);
    await env.ledger.down();
    const rep = await c.backfillProofs();
    expect(rep.skipped_reason).toBe('ledger_unavailable');
    expect(rep.failed).toBe(0);
    await env.ledger.up();
    expect(await c.backfillProofs()).toMatchObject({ stored: 2, skipped_reason: null });
    expect(c.storedProofBundle(h.record_hash)).not.toBeNull();
  });

  it('does not take the recording lock: a fail-closed payment goes through while a slow pass is in flight', async () => {
    const c = await configured(env, manual);
    await c.recordIntent(mailIntent);
    env.ledger.bundle = { mode: 'on', anchor: 'none', timestamped: false, delayMs: 400 };
    const order: string[] = [];
    const pass = c.backfillProofs().then((r) => (order.push('backfill'), r));
    await sleep(50);
    const pay = await c.recordIntent(payIntent);
    order.push('payment');
    expect(pay.status).toBe('submitted');
    await pass;
    expect(order).toEqual(['payment', 'backfill']);
    // concurrent calls share one pass
    const [a, b] = [c.backfillProofs(), c.backfillProofs()];
    expect(a).toBe(b);
    await a;
  });

  it('background timer: first pass after initialDelayMs (default on); proofBackfill: false turns it off', async () => {
    const c = await configured(env, { proofBackfill: { initialDelayMs: 100 } });
    const h = await c.recordIntent(mailIntent);
    for (let i = 0; i < 50 && !c.storedProofBundle(h.record_hash); i++) await sleep(20);
    expect(c.storedProofBundle(h.record_hash)).not.toBeNull();
    await c.close();

    const off = await LedgerClient.open(env.options({ storePath: join(env.dir, 'off.sqlite'), proofBackfill: false }));
    expect(await off.backfillProofs()).toMatchObject({ skipped_reason: 'disabled', checked: 0 });
    await off.close();
  });

  it('invalid options refuse to start; a store without proof support disables the backfill silently', async () => {
    await expect(env.open({ storePath: join(env.dir, 'x.sqlite'), proofBackfill: { batchSize: 0 } })).rejects.toBeInstanceOf(RecordInputError);
    await expect(env.open({ storePath: join(env.dir, 'y.sqlite'), proofBackfill: { intervalMs: -1 } })).rejects.toBeInstanceOf(RecordInputError);
    const c = await configured(env, manual);
    (c as unknown as { store: { proofCandidates?: unknown } }).store.proofCandidates = undefined;
    expect(await c.backfillProofs()).toMatchObject({ skipped_reason: 'store_unsupported', checked: 0 });
    expect(c.proofBackfillStatus('0'.repeat(64))).toBeNull();
  });

  it('kept across restarts; exportEvidence carries proof_bundle and exportAll writes <hash>.bundle.json', async () => {
    const c = await configured(env, manual);
    const h = await c.recordIntent(mailIntent);
    await c.backfillProofs();
    await c.close();
    const c2 = await env.open(manual);
    expect(c2.storedProofBundle(h.record_hash)).not.toBeNull();
    expect(c2.exportEvidence(h.record_hash).proof_bundle).toEqual(c2.storedProofBundle(h.record_hash));
    const out = join(env.dir, 'export');
    c2.exportAll(out);
    const names = readdirSync(out);
    expect(names).toContain(`${h.record_hash}.bundle.json`);
    expect(JSON.parse(readFileSync(join(out, `${h.record_hash}.bundle.json`), 'utf8'))).toEqual(c2.storedProofBundle(h.record_hash));
  });
});
