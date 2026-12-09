import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import {
  computeRecordHash,
  fromB64url,
  verifyInclusionHex,
  verifyObject,
  verifyReceipt,
  verifySth,
  ZERO_HASH,
  entryLeafHashHex,
} from '@adr-ledger/core';
import { contentHash, RecordInputError } from '../src/index.js';
import { configured, mailIntent, payIntent, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.cleanup();
});

describe('happy path: config -> intent -> result (demo chain)', () => {
  it('records the three-step chain with verified receipts and an unbroken prev_hash chain', async () => {
    const c = await configured(env);
    const intent = await c.recordIntent(payIntent);
    expect(intent.status).toBe('submitted');
    expect(intent.receipt?.payload.record_hash).toBe(intent.record_hash);
    const result = await c.recordResult(intent, { result_status: 'success', result: { credit_id: 'SC-77', amount: 500.5 } });
    expect(result.status).toBe('submitted');

    const st = env.ledger.state();
    expect(st.entries.map((e) => e.record.phase)).toEqual(['config', 'intent', 'result']);
    expect(st.entries.map((e) => e.chain.prev)).toEqual(['genesis', 'found', 'found']);
    expect(st.entries.every((e) => e.chain.fork === false)).toBe(true);
    // result points at the intent by hash and seq
    expect(st.entries[2]!.record.intent_hash).toBe(intent.record_hash);
    expect(st.entries[2]!.record.intent_seq).toBe(intent.seq);
    // late_submission is absent on synchronous sends
    expect(st.entries.every((e) => !('late_submission' in e.record))).toBe(true);
  });

  it('original bundle re-verifies: hash(full record, salt) = record_hash, plaintext subset matches ADR Ledger copy', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(payIntent);
    const orig = c.exportOriginal(h.record_hash);
    expect(computeRecordHash(orig.record, fromB64url(orig.salt))).toBe(h.record_hash);
    const atA = env.ledger.state().entries.find((e) => e.record.record_hash === h.record_hash)!.record;
    for (const [k, v] of Object.entries(atA)) {
      if (k === 'record_hash' || k === 'late_submission') continue;
      expect(orig.record[k]).toEqual(v);
    }
    // the hashed part carries config linkage and input summary hash, never sent to ADR Ledger
    expect(orig.record.config_hash).toBe(env.ledger.state().entries[0]!.record.record_hash);
    expect(atA.config_hash).toBe(orig.record.config_hash); // plaintext: ADR Ledger links intent -> config version
    expect(orig.record.system_prompt_hash).toBe(contentHash('You are a customer service agent. Never issue credit above 1000 TWD.'));
    expect(orig.record.input_summary_hash).toBe(contentHash(payIntent.input_summary));
    expect(atA).not.toHaveProperty('parameters');
    expect(atA).not.toHaveProperty('system_prompt_hash');
    // m is not exported; salt != m-derived field key (sanity)
    expect(JSON.stringify(orig)).not.toContain('record_secret');
  });

  it('evidence package: agent signature, receipt signature and leaf hash all verify offline', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(payIntent);
    const ev = c.exportEvidence(h.record_hash);
    expect(verifyObject(fromB64url(ev.agent_key.public_key), 'submission', ev.envelope.record, ev.envelope.signature)).toBe(true);
    const aKey = env.ledger.aSigner.publicKey;
    expect(verifyReceipt(ev.receipt!, () => aKey)).toBe(true);
    const p = ev.receipt!.payload;
    expect(
      entryLeafHashHex({ spec: 'adr-ledger/0.1', log_id: p.log_id, seq: p.seq, received_at: p.received_at, record: ev.envelope.record as never, submission_sig: ev.envelope.signature }),
    ).toBe(p.leaf_hash);
  });

  it('proof bundle (spec 04 §2) verifies: inclusion -> STH root, STH signature', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(payIntent);
    await c.recordResult(h, { result_status: 'success' });
    const b = (await c.fetchProofBundle(h.record_hash)) as any;
    expect(b.type).toBe('proof_bundle');
    expect(verifySth(b.sth, () => env.ledger.aSigner.publicKey)).toBe(true);
    expect(verifyInclusionHex(b.entry.leaf_hash, b.inclusion.seq, b.inclusion.tree_size, b.inclusion.audit_path, b.sth.payload.root_hash)).toBe(true);
    expect(b.timestamps).toEqual([]);
    expect(b.anchors).toEqual([]);
  });

  it('attestHeaders carries log/seq into the outbound action', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(payIntent);
    expect(c.attestHeaders(h)).toEqual({ 'X-Attest-Record': h.record_hash, 'X-Attest-Seq': `${env.tenant.log_id}/${h.seq}` });
  });

  it('heartbeat counts records since last heartbeat and queue depth', async () => {
    const c = await configured(env);
    await c.recordIntent(mailIntent);
    await c.recordIntent(mailIntent);
    const hb = await c.recordHeartbeat();
    const rec = env.ledger.state().entries.find((e) => e.record.record_hash === hb.record_hash)!.record;
    expect(rec).toMatchObject({ phase: 'heartbeat', records_since_last: 3, queue_depth: 0 });
    const hb2 = await c.recordHeartbeat();
    expect(env.ledger.state().entries.find((e) => e.record.record_hash === hb2.record_hash)!.record.records_since_last).toBe(0);
  });

  it('heartbeat timer fires on its own', async () => {
    const c = await configured(env, { heartbeatIntervalMs: 100 });
    await new Promise((r) => setTimeout(r, 350));
    await c.close();
    expect(env.ledger.state().entries.filter((e) => e.record.phase === 'heartbeat').length).toBeGreaterThanOrEqual(2);
  });

  it('config record carries tool/capture hashes in plaintext and fail policy in the hashed part', async () => {
    const c = await configured(env, { failPolicy: { send_message: 'closed' } });
    const cfg = env.ledger.state().entries[0]!.record;
    expect(cfg.tool_manifest_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(cfg.capture_policy_hash).toMatch(/^[0-9a-f]{64}$/);
    const orig = c.exportOriginal(cfg.record_hash as string);
    expect(orig.record.fail_policy).toMatchObject({ payment: 'closed', delete: 'closed', send_message: 'closed', order: 'open' });
    expect(orig.record.authorization_scope).toEqual({ max_credit: '1000', currency: 'TWD' });
  });

  it('changing the fail policy on reopen re-issues a config record automatically', async () => {
    const c = await configured(env);
    await c.close();
    const c2 = await env.open({ failPolicy: { send_message: 'closed' } });
    const st = env.ledger.state().entries;
    expect(st.map((e) => e.record.phase)).toEqual(['config', 'config']);
    const orig = c2.exportOriginal(st[1]!.record.record_hash as string);
    expect(orig.record.change_reason).toBe('fail_policy_changed');
    expect(orig.record.fail_policy).toMatchObject({ send_message: 'closed' });
  });

  it('chain survives restart (prev_hash continues from the persisted head)', async () => {
    const c = await configured(env);
    const a = await c.recordIntent(mailIntent);
    await c.close();
    const c2 = await env.open();
    const b = await c2.recordIntent(mailIntent);
    const orig = c2.exportOriginal(b.record_hash);
    expect(orig.record.prev_hash).toBe(a.record_hash);
    expect(env.ledger.state().entries.at(-1)!.chain.prev).toBe('found');
  });

  it('first record of an agent has prev_hash = 64 zeros', async () => {
    const c = await configured(env);
    const first = env.ledger.state().entries[0]!.record;
    expect(first.prev_hash).toBe(ZERO_HASH);
    void c;
  });

  it('incident notice records hashes of the notice and related records', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(payIntent);
    const n = await c.recordIncidentNotice({
      discovered_at: '2026-12-09T09:00:00.000+08:00',
      notified_party: 'customer',
      notice_content: '通知：誤發購物金將於 24 小時內收回',
      related_record_hashes: [h.record_hash],
    });
    expect(n.status).toBe('submitted');
    const orig = c.exportOriginal(n.record_hash);
    expect(orig.record.related_record_hashes).toEqual([h.record_hash]);
  });

  it('intent before any config is refused without storing anything', async () => {
    const c = await env.open();
    await expect(c.recordIntent(payIntent)).rejects.toBeInstanceOf(RecordInputError);
    expect(env.ledger.state().post_count).toBe(0);
  });

  it('input errors are refused before storing: NaN, hashed name shadowing plaintext, reserved $c, bad enum', async () => {
    const c = await configured(env);
    const before = env.ledger.state().post_count;
    await expect(c.recordIntent({ ...mailIntent, parameters: { t: Number.NaN } })).rejects.toBeInstanceOf(RecordInputError);
    await expect(c.recordIntent({ ...mailIntent, fields: { risk_tier: 1 } })).rejects.toBeInstanceOf(RecordInputError);
    await expect(c.recordIntent({ ...mailIntent, parameters: { $c: 'x' } })).rejects.toBeInstanceOf(RecordInputError);
    await expect(c.recordIntent({ ...mailIntent, human_in_loop: 'maybe' as never })).rejects.toBeInstanceOf(RecordInputError);
    expect(env.ledger.state().post_count).toBe(before);
    expect(c.queueDepth()).toBe(0);
  });

  it('floats in hashed fields are stored as ECMAScript strings', async () => {
    const c = await configured(env);
    const h = await c.recordIntent(mailIntent);
    expect((c.exportOriginal(h.record_hash).record.parameters as any).temperature).toBe('0.7');
  });

  it('exportAll writes original + evidence files with owner-only permissions; store file is 0600', async () => {
    const c = await configured(env);
    await c.recordIntent(payIntent);
    const out = env.dir + '/export';
    expect(c.exportAll(out)).toBe(2);
    const files = readdirSync(out);
    expect(files.filter((f) => f.endsWith('.original.json')).length).toBe(2);
    expect(statSync(out + '/' + files[0]).mode & 0o777).toBe(0o600);
    expect(statSync(env.storePath).mode & 0o777).toBe(0o600);
  });
});

describe('concurrency', () => {
  it('20 concurrent record calls are serialized: one unbroken chain, no fork, ADR Ledger receives them in local order', async () => {
    const c = await configured(env);
    const hs = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? c.recordHeartbeat() : c.recordIntent(mailIntent))));
    expect(hs.every((h) => h.status === 'submitted')).toBe(true);
    const st = env.ledger.state().entries;
    expect(st).toHaveLength(21);
    expect(st.slice(1).every((e) => e.chain.prev === 'found' && e.chain.fork === false)).toBe(true);
    for (let i = 1; i < st.length; i++) expect(st[i]!.record.prev_hash).toBe(st[i - 1]!.record.record_hash);
  });
});
