import { afterEach, beforeEach, expect, it } from 'vitest';
import { RecordedToolLoop, type Model } from '../examples/tool-loop.js';
import { configured, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.cleanup();
});

const policy = {
  issue_store_credit: { action_class: 'payment' as const, risk_tier: 3 as const, human_in_loop: 'none' as const, approval_kind: 'pre_approved_batch' as const, amountOf: (i: any) => String(i.amount) },
  send_email: { action_class: 'send_message' as const, risk_tier: 1 as const, human_in_loop: 'none' as const, approval_kind: 'none' as const },
};
function scripted(): Model {
  let n = 0;
  return async () => {
    n++;
    if (n === 1)
      return {
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: '我來補發購物金並通知您。' },
          { type: 'tool_use', id: 'toolu_01', name: 'issue_store_credit', input: { customer_ref: 'C-1029', amount: '500' } },
          { type: 'tool_use', id: 'toolu_02', name: 'send_email', input: { to: 'c@example.com', body: '已補發 500 元' } },
        ],
      };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: '完成' }] };
  };
}

it('each tool call becomes intent -> result with the tool_use id as trace; headers carry X-Attest-Seq', async () => {
  const c = await configured(env);
  const seenHeaders: Record<string, string>[] = [];
  const tools = {
    issue_store_credit: async (_i: unknown, h: Record<string, string>) => (seenHeaders.push(h), { credit_id: 'SC-1' }),
    send_email: async (_i: unknown, h: Record<string, string>) => (seenHeaders.push(h), { sent: true }),
  };
  const msgs = await new RecordedToolLoop(c, policy, tools).run(scripted(), '訂單延遲，可以補償嗎？');
  const phases = env.ledger.state().entries.map((e) => `${e.record.phase}:${e.record.action_class ?? ''}`);
  expect(phases).toEqual(['config:', 'intent:payment', 'result:payment', 'intent:send_message', 'result:send_message']);
  expect(seenHeaders.every((h) => /^lg_[a-z2-7]{16}\/\d+$/.test(h['X-Attest-Seq']!))).toBe(true);
  const intentHash = env.ledger.state().entries[1]!.record.record_hash as string;
  expect(c.exportOriginal(intentHash).record.trace_id).toBe('toolu_01');
  expect((msgs[2]!.content as any[]).every((r) => !r.is_error)).toBe(true);
});

it('A down: payment tool is blocked (not executed) and reported to the model; email runs and is queued', async () => {
  const c = await configured(env);
  await env.ledger.down();
  let paid = false;
  let mailed = false;
  const tools = {
    issue_store_credit: async () => ((paid = true), {}),
    send_email: async () => ((mailed = true), {}),
  };
  const msgs = await new RecordedToolLoop(c, policy, tools).run(scripted(), '訂單延遲');
  const results = msgs[2]!.content as any[];
  expect(paid).toBe(false);
  expect(mailed).toBe(true);
  expect(results[0]).toMatchObject({ tool_use_id: 'toolu_01', is_error: true });
  expect(results[0].content).toMatch(/not executed/);
  expect(results[1].is_error).toBeUndefined();
  expect(c.queueDepth()).toBe(4); // pay intent + not_executed result + mail intent + mail result
});
