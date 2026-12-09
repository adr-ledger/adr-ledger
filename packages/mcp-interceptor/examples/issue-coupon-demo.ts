// Demo: an AI customer-service agent runs a tool_use loop (fake model, no external API)
// and calls the MCP tool "issue_coupon".
//   call 1 (toolu_demo_01): the agent's code records with the SDK AND the call goes through MCP, where the
//                           interceptor records it again with its own key            -> report: paired
//   call 2 (toolu_demo_02): a "fast path" in the agent's code calls the MCP tool directly, bypassing the SDK
//                           (the kind of gap the MCP interceptor exists to expose)                -> report: interceptor_only
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { LedgerClient } from '@adr-ledger/sdk';
import { errorOutcome, reconcileFieldsForCall, reconcileFieldsForOutcome, TRACE_META_KEY, withReconcile } from '../src/index.js';

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
type Msg = { role: 'user' | 'assistant'; content: string | Array<Block | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }> };

/** Scripted stand-in for a model: two coupon tool_use turns, then a final answer. */
function fakeModel(messages: Msg[]): { stop_reason: 'tool_use' | 'end_turn'; content: Block[] } {
  const toolTurns = messages.filter((m) => m.role === 'assistant').length;
  if (toolTurns === 0)
    return {
      stop_reason: 'tool_use',
      content: [
        { type: 'text', text: '很抱歉訂單延誤，先為您補發 200 元購物金。' },
        { type: 'tool_use', id: 'toolu_demo_01', name: 'issue_coupon', input: { customer_ref: 'cp_cust_0042', amount: '200', campaign: 'delay_apology' } },
      ],
    };
  if (toolTurns === 1)
    return {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_demo_02', name: 'issue_coupon', input: { customer_ref: 'cp_cust_0042', amount: '5000', campaign: 'vip_upgrade' } }],
    };
  return { stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成補償。' }] };
}

export interface DemoEnv {
  sdk: LedgerClient;
  mcp: Client;
  reconcileKey: Uint8Array;
  log?: (s: string) => void;
}

export async function runIssueCouponDemo(env: DemoEnv): Promise<{ calls: Array<{ id: string; via: 'sdk+mcp' | 'mcp_only'; result: string }> }> {
  const log = env.log ?? (() => {});
  const messages: Msg[] = [{ role: 'user', content: '我的訂單 #A1024 延遲一週了，可以補償嗎？' }];
  const calls: Array<{ id: string; via: 'sdk+mcp' | 'mcp_only'; result: string }> = [];
  for (let turn = 0; turn < 5; turn++) {
    const resp = fakeModel(messages);
    messages.push({ role: 'assistant', content: resp.content });
    if (resp.stop_reason !== 'tool_use') break;
    const results: Array<{ type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }> = [];
    for (const b of resp.content) {
      if (b.type !== 'tool_use') continue;
      const bypassSdk = b.id === 'toolu_demo_02'; // the deliberate gap
      const params = { name: b.name, arguments: b.input, _meta: { [TRACE_META_KEY]: b.id } };
      let res: CallToolResult;
      if (bypassSdk) {
        res = (await env.mcp.callTool(params)) as CallToolResult;
      } else {
        const ih = await env.sdk.recordIntent(
          withReconcile(
            { action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'pre_approved_batch', tool_name: b.name, parameters: b.input, amount: String(b.input.amount), currency: 'TWD', input_summary: messages[0]!.content },
            reconcileFieldsForCall(env.reconcileKey, b.id, b.name, b.input),
          ),
        );
        try {
          res = (await env.mcp.callTool(params)) as CallToolResult;
        } catch (e) {
          await env.sdk.recordResult(ih, withReconcile({ result_status: 'failure', error: String((e as Error).message) }, reconcileFieldsForOutcome(env.reconcileKey, b.id, errorOutcome(e))));
          throw e;
        }
        await env.sdk.recordResult(
          ih,
          withReconcile({ result_status: res.isError ? 'failure' : 'success', result: res }, reconcileFieldsForOutcome(env.reconcileKey, b.id, { kind: 'result', result: res })),
        );
      }
      const text = (res.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join(' ');
      log(`  ${b.id} ${b.name}(${JSON.stringify(b.input)}) via ${bypassSdk ? 'MCP only (SDK bypassed)' : 'SDK + MCP'} -> ${text}`);
      calls.push({ id: b.id, via: bypassSdk ? 'mcp_only' : 'sdk+mcp', result: text });
      results.push({ type: 'tool_result', tool_use_id: b.id, content: text, ...(res.isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { calls };
}
