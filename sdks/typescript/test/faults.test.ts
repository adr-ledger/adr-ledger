// Fault injection (sdks/README.md §8). Each case states the expected behaviour.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ZERO_HASH } from '@adr-ledger/core';
import {
  FailClosedError,
  LedgerClient,
  LedgerRejectedError,
  StoreWriteError,
} from '../src/index.js';
import { configured, mailIntent, payIntent, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  env.ledger.clearFaults();
  await env.cleanup();
});

const phases = () => env.ledger.state().entries.map((e) => e.record.phase);
const atA = (h: string) => env.ledger.state().entries.filter((e) => e.record.record_hash === h);

async function expectFailClosed(p: Promise<unknown>, reason: string): Promise<FailClosedError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(FailClosedError);
    expect((e as FailClosedError).reason).toBe(reason);
    return e as FailClosedError;
  }
  throw new Error('expected FailClosedError');
}

describe.each([
  ['A timeout (request hangs, not committed)', 'hang'],
  ['A 5xx', 'http_503'],
  ['A connection reset (not committed)', 'reset'],
] as const)('%s', (_label, fault) => {
  it('payment is blocked (fail-closed) and a not_executed result is queued; both late-submitted after recovery', async () => {
    const c = await configured(env);
    env.ledger.inject(fault, 10);
    const err = await expectFailClosed(c.recordIntent(payIntent), 'unavailable');
    expect(err.handle.status).toBe('queued');
    expect(err.blockedResult?.status).toBe('queued');
    expect(c.queueDepth()).toBe(2);
    expect(atA(err.handle.record_hash)).toHaveLength(0);
    env.ledger.clearFaults();
    const rep = await c.flush();
    expect(rep).toMatchObject({ sent: 2, remaining: 0, stopped_reason: null });
    const intentAtA = atA(err.handle.record_hash)[0]!;
    expect(intentAtA.record.late_submission).toBe(true);
    const resultAtA = atA(err.blockedResult!.record_hash)[0]!;
    expect(resultAtA.record).toMatchObject({ phase: 'result', intent_hash: err.handle.record_hash, late_submission: true });
    expect(c.exportOriginal(err.blockedResult!.record_hash).record).toMatchObject({
      result_status: 'not_executed',
      error: 'ledger_unavailable_fail_closed',
    });
  });

  it('send_message is fail-open: queued now, late_submission=true after recovery', async () => {
    const c = await configured(env);
    env.ledger.inject(fault, 10);
    const h = await c.recordIntent(mailIntent);
    expect(h.status).toBe('queued');
    expect(env.events.some((e) => e.type === 'queued' && e.record_hash === h.record_hash)).toBe(true);
    env.ledger.clearFaults();
    await c.flush();
    const after = c.getRecord(h.record_hash)!;
    expect(after).toMatchObject({ status: 'submitted', late_submission: true });
    expect(atA(h.record_hash)[0]!.record.late_submission).toBe(true);
  });
});

describe('network down (port closed: ECONNREFUSED)', () => {
  it('queues in order, drains in original order on recovery; chain at ADR Ledger is unbroken', async () => {
    const c = await configured(env, { breakerBaseMs: 0 }); // breaker off: the next record itself drains the queue
    await env.ledger.down();
    const a = await c.recordIntent(mailIntent);
    const r = await c.recordResult(a, { result_status: 'success' });
    const b = await c.recordIntent(mailIntent);
    await expectFailClosed(c.recordIntent(payIntent), 'unavailable');
    expect(c.queueDepth()).toBe(5); // a, r, b, pay intent, not_executed result
    await env.ledger.up();
    const d = await c.recordIntent(mailIntent); // drains the queue first, then sends d synchronously
    expect(d.status).toBe('submitted');
    expect(d.late_submission).toBe(false);
    const st = env.ledger.state().entries;
    expect(st.map((e) => e.record.phase)).toEqual(['config', 'intent', 'result', 'intent', 'intent', 'result', 'intent']);
    expect(st.map((e) => e.record.record_hash).slice(1, 4)).toEqual([a.record_hash, r.record_hash, b.record_hash]);
    expect(st.every((e, i) => i === 0 || e.chain.prev === 'found')).toBe(true);
    expect(st.slice(1, 6).every((e) => e.record.late_submission === true)).toBe(true);
    expect(st[6]!.record).not.toHaveProperty('late_submission');
    // the result recorded while offline had no intent seq yet; intent_hash still links it
    expect(st[2]!.record.intent_hash).toBe(a.record_hash);
    expect(st[2]!.record).not.toHaveProperty('intent_seq');
  });

  it('background flush timer drains the queue after recovery', async () => {
    const c = await configured(env, { flushIntervalMs: 100 });
    await env.ledger.down();
    await c.recordIntent(mailIntent);
    await env.ledger.up();
    await new Promise((r) => setTimeout(r, 400));
    expect(c.queueDepth()).toBe(0);
  });
});

describe('circuit breaker (ADR Ledger outage must not add a timeout to every fail-open action)', () => {
  it('after one timeout, fail-open records queue immediately; fail-closed intents still attempt; flush closes the breaker', async () => {
    const c = await configured(env, { timeoutMs: 600 });
    env.ledger.inject('hang', 100);
    let t = Date.now();
    expect((await c.recordIntent(mailIntent)).status).toBe('queued');
    expect(Date.now() - t).toBeGreaterThanOrEqual(550); // first one pays the timeout
    const posts = env.ledger.state().post_count;
    t = Date.now();
    for (let i = 0; i < 3; i++) expect((await c.recordIntent(mailIntent)).status).toBe('queued');
    expect(Date.now() - t).toBeLessThan(300); // breaker open: no network wait
    expect(env.ledger.state().post_count).toBe(posts);
    await expectFailClosed(c.recordIntent(payIntent), 'unavailable'); // fail-closed: real attempt
    expect(env.ledger.state().post_count).toBeGreaterThan(posts);
    env.ledger.clearFaults();
    expect(await c.flush()).toMatchObject({ remaining: 0, stopped_reason: null });
    const after = await c.recordIntent(mailIntent);
    expect(after).toMatchObject({ status: 'submitted', late_submission: false });
  });

  it('window expires: the next fail-open record tries again', async () => {
    const c = await configured(env, { breakerBaseMs: 150 });
    await env.ledger.down();
    expect((await c.recordIntent(mailIntent)).status).toBe('queued');
    await env.ledger.up();
    expect((await c.recordIntent(mailIntent)).status).toBe('queued'); // still inside the window
    await new Promise((r) => setTimeout(r, 200));
    const h = await c.recordIntent(mailIntent); // drains the 2 queued, then sends synchronously
    expect(h).toMatchObject({ status: 'submitted', late_submission: false });
    expect(c.queueDepth()).toBe(0);
  });
});

describe.each([
  ['commit then reset', 'commit_then_reset'],
  ['commit then hang past client timeout', 'commit_then_hang'],
] as const)('A committed but the response was lost (%s)', (_l, fault) => {
  it('fail-open: queued; flush gets 409 and recovers the original receipt (late=false); ADR Ledger holds exactly one copy', async () => {
    const c = await configured(env);
    env.ledger.inject(fault, 1);
    const h = await c.recordIntent(mailIntent);
    expect(h.status).toBe('queued');
    expect(atA(h.record_hash)).toHaveLength(1);
    await c.flush();
    const after = c.getRecord(h.record_hash)!;
    expect(after).toMatchObject({ status: 'submitted', late_submission: false });
    expect(after.receipt!.payload.seq).toBe(atA(h.record_hash)[0]!.seq);
    expect(atA(h.record_hash)).toHaveLength(1);
    expect(env.events.some((e) => e.type === 'recovered_receipt')).toBe(true);
  });

  it('fail-closed: the SDK cannot know it was recorded, so it blocks; the not_executed result tells the truth later', async () => {
    const c = await configured(env);
    env.ledger.inject(fault, 1);
    const err = await expectFailClosed(c.recordIntent(payIntent), 'unavailable');
    expect(atA(err.handle.record_hash)).toHaveLength(1);
    await c.flush();
    expect(c.getRecord(err.handle.record_hash)!.status).toBe('submitted');
    expect(atA(err.blockedResult!.record_hash)[0]!.record.intent_hash).toBe(err.handle.record_hash);
  });
});

describe('duplicate send', () => {
  it('re-posting the same envelope returns the identical original receipt (same seq, same signature)', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(mailIntent);
    const ev = c.exportEvidence(h.record_hash);
    const res = await fetch(env.apiUrl + '/v1/records', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.tenant.api_token}`, 'content-type': 'application/json' },
      body: JSON.stringify(ev.envelope),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { receipt: unknown }).receipt).toEqual(h.receipt);
    expect(atA(h.record_hash)).toHaveLength(1);
  });

  it('flushing twice does not resend submitted records', async () => {
    const c = await configured(env);
    await c.recordIntent(mailIntent);
    const n = env.ledger.state().post_count;
    expect(await c.flush()).toMatchObject({ sent: 0, remaining: 0 });
    expect(env.ledger.state().post_count).toBe(n);
  });

  it('a transient 503 is retried within the call (syncRetries) without being marked late', async () => {
    const c = await configured(env, { syncRetries: 1 });
    env.ledger.inject('http_503', 1);
    const h = await c.recordIntent(payIntent);
    expect(h).toMatchObject({ status: 'submitted', late_submission: false });
  });
});

describe('receipt tampering', () => {
  it.each(['tamper_receipt_sig', 'wrong_leaf', 'foreign_key'] as const)('%s: payment blocked (receipt_invalid)', async (fault) => {
    const c = await configured(env);
    env.ledger.inject(fault, 1);
    const err = await expectFailClosed(c.recordIntent(payIntent), 'receipt_invalid');
    expect(err.handle.receipt).toBeNull();
    expect(env.events.some((e) => e.type === 'receipt_invalid')).toBe(true);
  });

  it.each(['tamper_receipt_sig', 'wrong_leaf', 'foreign_key'] as const)('%s: send_message queued; later flush recovers the genuine receipt', async (fault) => {
    const c = await configured(env);
    env.ledger.inject(fault, 1);
    const h = await c.recordIntent(mailIntent);
    expect(h.status).toBe('queued');
    await c.flush();
    const after = c.getRecord(h.record_hash)!;
    expect(after.status).toBe('submitted');
    expect(after.receipt!.signature.key_id).toBe(env.ledger.aSigner.keyId);
  });

  it('TOFU: keys fetched from /v1/keys and pinned; a receipt from a new key id is refused', async () => {
    const c = await configured(env, { ledgerKeys: undefined });
    const ok = await c.recordIntent(mailIntent);
    expect(ok.status).toBe('submitted');
    env.ledger.inject('foreign_key', 1);
    const h = await c.recordIntent(mailIntent);
    expect(h.status).toBe('queued');
    expect(env.events.find((e) => e.type === 'receipt_invalid')?.detail).toMatch(/unknown\/unpinned/);
  });
});

describe('A rejects (4xx)', () => {
  it('revoked key: payment raises LedgerRejectedError, send_message returns rejected; the queue is not blocked', async () => {
    const c = await configured(env);
    env.ledger.revokeKey(env.agent.key_id);
    const err = await expectFailClosed(c.recordIntent(payIntent), 'rejected');
    expect(err).toBeInstanceOf(LedgerRejectedError);
    const m = await c.recordIntent(mailIntent);
    expect(m.status).toBe('rejected');
    expect(c.queueDepth()).toBe(0);
  });

  it('optional plaintext field not enabled for tenant -> rejected (422 optional_field_disabled)', async () => {
    const c = await configured(env);
    const m = await c.recordIntent({ ...mailIntent, recipient_domain: 'example.com' });
    expect(m.status).toBe('rejected');
    expect(env.events.find((e) => e.type === 'rejected')?.detail).toMatch(/optional_field_disabled/);
  });
});

describe('local store write failure', () => {
  it('commit failure: StoreWriteError, nothing sent, chain head unchanged; next record links to the old head', async () => {
    let fail = false;
    const c = await configured(env, {
      _testHooks: {
        beforeCommit: () => {
          if (fail) throw new Error('EIO: simulated disk write failure');
        },
      },
    });
    const a = await c.recordIntent(mailIntent);
    const posts = env.ledger.state().post_count;
    fail = true;
    await expect(c.recordIntent(payIntent)).rejects.toBeInstanceOf(StoreWriteError);
    await expect(c.recordIntent(mailIntent)).rejects.toBeInstanceOf(StoreWriteError); // fail-open does not cover local loss
    expect(env.ledger.state().post_count).toBe(posts);
    expect(c.queueDepth()).toBe(0);
    fail = false;
    const b = await c.recordIntent(mailIntent);
    expect(c.exportOriginal(b.record_hash).record.prev_hash).toBe(a.record_hash);
    expect(env.ledger.state().entries.at(-1)!.chain).toEqual({ prev: 'found', fork: false });
  });

  it('unwritable store location: open() fails with StoreWriteError before anything is sent', async () => {
    const ro = join(env.dir, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      await expect(LedgerClient.open(env.options({ storePath: join(ro, 'x.sqlite') }))).rejects.toBeInstanceOf(StoreWriteError);
    } finally {
      chmodSync(ro, 0o700);
    }
    expect(env.ledger.state().post_count).toBe(0);
  });
});

describe('fail policy overrides', () => {
  it('send_message overridden to closed is blocked; payment overridden to open is queued', async () => {
    const c = await configured(env, { failPolicy: { send_message: 'closed', payment: 'open' } });
    await env.ledger.down();
    await expectFailClosed(c.recordIntent(mailIntent), 'unavailable');
    const p = await c.recordIntent(payIntent);
    expect(p.status).toBe('queued');
    expect(c.failModeFor('delete')).toBe('closed');
  });

  it('unknown class in failPolicy is refused', async () => {
    await expect(env.open({ failPolicy: { wire: 'closed' } as never })).rejects.toThrow(/unknown action class/);
  });
});

it('genesis sanity: an agent whose first record was queued still starts at prev_hash zero', async () => {
  await env.ledger.down();
  const c = await env.open();
  const cfg = await c.recordConfig({ tool_manifest: [], capture_policy: {} });
  expect(cfg.status).toBe('queued');
  await env.ledger.up();
  await c.flush();
  expect(phases()).toEqual(['config']);
  expect(env.ledger.state().entries[0]!.record.prev_hash).toBe(ZERO_HASH);
  expect(env.ledger.state().entries[0]!.chain.prev).toBe('genesis');
});
