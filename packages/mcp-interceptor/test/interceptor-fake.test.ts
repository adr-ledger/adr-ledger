// MCP interceptor (second write path) against the in-memory fake ledger: runs without a database, so it is the
// interceptor suite of the open-source tree. The same behaviours are also tested against the real service
// (interceptor.test.ts) where that service is available.
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { keyFingerprint } from '@adr-ledger/core';
import { verifyFiles } from '../../../tools/verifier/src/verify.js';
import { BLOCKED_ERROR_CODE, reconcileStores } from '../src/index.js';
import { closeSharedFake, makeFakeWorld, RECONCILE_KEY, type FakeWorld } from './world-fake.js';

const worlds: FakeWorld[] = [];
async function world(...a: Parameters<typeof makeFakeWorld>) {
  const w = await makeFakeWorld(...a);
  worlds.push(w);
  return w;
}
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    w.restore();
    await w.close();
  }
});
afterAll(async () => closeSharedFake());

const coupon = { customer_ref: 'cp_cust_0042', amount: '500', campaign: 'apology' };

describe.each(['client', 'server', 'proxy'] as const)('fake ledger, placement: %s', (position) => {
  it('SDK + interceptor both record -> paired (intent and result); local reconcile agrees; the ledger never sees the trace', async () => {
    const w = await world(position);
    const res = await w.agentCall('toolu_paired_1', 'issue_coupon', coupon);
    expect(res.isError).toBeFalsy();
    const rep = await w.report();
    expect(rep.summary).toMatchObject({ paired: 2, content_mismatch: 0, sdk_only: 0, interceptor_only: 0 });
    expect(JSON.stringify(rep)).not.toContain('toolu_paired_1');
    const local = reconcileStores({ sdkStores: [w.sdkStore], interceptorStores: [w.icStore], reconcileKey: RECONCILE_KEY });
    expect(local.summary).toMatchObject({ paired: 2, content_mismatch: 0, invalid_tags: 0 });
    expect(w.tools.executed.get('issue_coupon')).toBe(1);
  });

  it('bypassing the SDK (direct MCP call) -> interceptor_only', async () => {
    const w = await world(position);
    await w.client.callTool({ name: 'issue_coupon', arguments: coupon });
    const rep = await w.report();
    expect(rep.summary).toMatchObject({ paired: 0, interceptor_only: 2, sdk_only: 0 });
  });

  it('ledger unavailable: payment tool blocked (never executed), fail-open tool passes and is late-submitted', async () => {
    const w = await world(position);
    w.cut();
    const err = await w.client.callTool({ name: 'issue_coupon', arguments: coupon }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(BLOCKED_ERROR_CODE);
    expect((err as McpError).data).toMatchObject({ adr_ledger: 'blocked', reason: 'fail_closed:unavailable', action_class: 'payment' });
    expect(w.tools.executed.get('issue_coupon') ?? 0).toBe(0);
    const mail = (await w.client.callTool({ name: 'send_email', arguments: { to: 'cp_cust_0042', template: 'sorry' } })) as CallToolResult;
    expect(mail.isError).toBeFalsy();
    expect(w.icLedger.queueDepth()).toBe(4);
    w.restore();
    expect(await w.icLedger.flush()).toMatchObject({ sent: 4, remaining: 0 });
    const rep = await w.report();
    const late = rep.items.flatMap((i: { interceptor: Array<{ late_submission: boolean }> }) => i.interceptor).filter((s: { late_submission: boolean }) => s.late_submission);
    expect(late.length).toBeGreaterThanOrEqual(3);
  });

  it('MCP errors are recorded as results (JSON-RPC error, isError result, unknown tool)', async () => {
    const w = await world(position);
    await expect(w.agentCall('toolu_rpc', 'rpc_error_tool', { campaign: 'x' })).rejects.toBeInstanceOf(McpError);
    const r2 = await w.agentCall('toolu_iserr', 'tool_error', { amount: '1' });
    expect(r2.isError).toBe(true);
    await expect(w.client.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toBeInstanceOf(McpError);
    const local = reconcileStores({ sdkStores: [w.sdkStore], interceptorStores: [w.icStore], reconcileKey: RECONCILE_KEY });
    const results = local.items.filter((i) => i.phase === 'result');
    expect(results).toHaveLength(3);
    for (const r of results) for (const s of r.interceptor) expect(s.result_status).toBe('failure');
    expect((await w.report()).summary).toMatchObject({ paired: 4, interceptor_only: 2, content_mismatch: 0 });
  });

  it('concurrent tool calls: 16 in flight, all paired, interceptor chain without forks', async () => {
    const w = await world(position);
    await Promise.all(Array.from({ length: 16 }, (_, i) => w.agentCall(`toolu_c${i}`, i % 2 ? 'lookup_order' : 'send_email', { order_id: `o${i}`, delay_ms: (i * 7) % 25 })));
    expect((await w.report()).summary).toMatchObject({ paired: 32, sdk_only: 0, interceptor_only: 0, content_mismatch: 0 });
    const mine = w.fake.state().entries.filter((e) => e.log_id === w.tenant.log_id && e.record.agent_id === w.icAgent);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.filter((e) => e.chain.fork || (e.chain.prev !== 'found' && e.chain.prev !== 'genesis'))).toEqual([]);
  });
});

describe('fake ledger: reconciliation and labelling', () => {
  it('SDK recorded different arguments than were actually sent -> content_mismatch', async () => {
    const w = await world('server');
    await w.agentCall('toolu_mm', 'issue_coupon', coupon, { recordArgs: { ...coupon, amount: '50' } });
    expect((await w.report()).summary.content_mismatch).toBeGreaterThanOrEqual(1);
  });

  it('reconcile_tag not enabled for the tenant: tagged interceptor records are rejected -> payment blocked', async () => {
    const w = await world('server', { enableReconcile: false });
    await expect(w.client.callTool({ name: 'issue_coupon', arguments: coupon })).rejects.toMatchObject({ code: BLOCKED_ERROR_CODE });
    expect(w.tools.executed.get('issue_coupon') ?? 0).toBe(0);
    expect(w.events.find((e) => e.type === 'blocked')?.detail).toBe('fail_closed:rejected');
  });

  it('interceptor records carry ext.adr_recorder (limited independence) and verify as consistent', async () => {
    const w = await world('client');
    await w.agentCall('toolu_label', 'issue_coupon', coupon);
    const local = reconcileStores({ sdkStores: [w.sdkStore], interceptorStores: [w.icStore] });
    const ih = local.items.find((i) => i.phase === 'intent')!.interceptor[0]!.record_hash;
    const rh = local.items.find((i) => i.phase === 'result')!.interceptor[0]!.record_hash;
    const orig = w.icLedger.exportOriginal(ih).record as any;
    expect(orig.ext.adr_recorder).toMatchObject({ kind: 'mcp_interceptor', write_path: 'second_writer', independence: 'limited', position: 'client' });
    const cfgHash = orig.config_hash as string;
    const rep = await w.report();
    expect(rep.writers).toEqual(expect.arrayContaining([{ agent_id: w.icAgent, writer_kind: 'mcp_interceptor' }]));
    const files = [];
    for (const [n, h] of [['config', cfgHash], ['intent', ih], ['result', rh]] as const) {
      files.push({ name: `${n}.original.json`, json: w.icLedger.exportOriginal(h) });
      files.push({ name: `${n}.bundle.json`, json: await w.icLedger.fetchProofBundle(h) });
    }
    const v = await verifyFiles({ files }, { trustedKeyFingerprints: [keyFingerprint(w.fake.aSigner.publicKey)] });
    expect([...v.items.flatMap((i: any) => i.checks), ...v.chain].filter((x: any) => x.status === 'fail')).toEqual([]);
    expect(v.verdict).toBe('consistent');
  });
});
