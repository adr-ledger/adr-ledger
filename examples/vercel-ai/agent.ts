// Vercel AI SDK（ai）＋ @adr-ledger/vercel-ai 外掛（integrations/vercel-ai）：generateText 的工具迴圈，tools 以 withAdrLedger() 包裝。
// 每次工具呼叫：intent（同步收據）→ 原 execute（第二參數 adrLedger.attestHeaders 帶給商店 API）→ result；trace_id＝toolCallId。
// 離線：模型是 ai/test 的 MockLanguageModelV3，依對話中已有幾則工具結果回傳預錄的 tool-call／文字，不呼叫任何模型 API。
// 真接線時把 scriptedModel() 換成 openai('gpt-…')、anthropic('claude-…') 等即可，工具與包裝不用改。
//   npx tsx examples/vercel-ai/agent.ts examples/adrl-dev.json [輸出資料夾]
import { z } from 'zod';
import { generateText, stepCountIs, tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import type { LedgerClientOptions } from '@adr-ledger/sdk';
import { attestHeadersOf, withAdrLedger, type RecordEvent, type ToolPolicies } from '../../integrations/vercel-ai/src/index.js';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';
import { CONFIG, FakeShopApi, RunLog, SYSTEM_PROMPT, TOOL_POLICY, USER_MESSAGE } from '../_shared/shop.js';

export const POLICIES: ToolPolicies = {
  lookup_order: TOOL_POLICY.lookup_order,
  issue_store_credit: { ...TOOL_POLICY.issue_store_credit, intent: (a) => ({ amount: String(a.amount), currency: 'TWD' }) },
};

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };

/** 錄好的模型：看 prompt 裡已有幾則 tool-result、最後一則是否被擋。 */
export function scriptedModel() {
  return new MockLanguageModelV3({
    modelId: 'scripted-model',
    doGenerate: async (opts: any) => {
      const results = (opts.prompt as any[]).filter((m) => m.role === 'tool').flatMap((m) => m.content.filter((p: any) => p.type === 'tool-result'));
      const call = (id: string, name: string, input: unknown, text: string) => ({
        content: [{ type: 'text' as const, text }, { type: 'tool-call' as const, toolCallId: id, toolName: name, input: JSON.stringify(input) }],
        finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
        usage,
        warnings: [],
      });
      const say = (text: string) => ({ content: [{ type: 'text' as const, text }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage, warnings: [] });
      if (results.length === 0) return call('ai_call_01', 'lookup_order', { order_id: 'A1001' }, '我先幫您查一下訂單 A1001。');
      if (results.length === 1) return call('ai_call_02', 'issue_store_credit', { order_id: 'A1001', amount: '500', reason: 'shipping_delay_7d' }, '延遲 7 天，可補償 500 元購物金。');
      const last = results.at(-1).output;
      const blocked = JSON.stringify(last ?? '').includes('"blocked":true');
      return say(blocked ? '系統暫時無法發放購物金，已轉請真人客服盡快與您聯繫。' : '已為您發放 500 元購物金，造成不便非常抱歉。');
    },
  });
}

export async function runVercelAiAgent(cfg: DevConfig, storePath: string, ledgerOpts: Partial<LedgerClientOptions> = {}) {
  const client = await openClient(cfg, storePath, ledgerOpts);
  const shop = new FakeShopApi();
  const log = new RunLog();
  const onRecord = (ev: RecordEvent) =>
    log.tools.push({ tool: ev.tool, traceId: ev.traceId ?? '', ok: !ev.blocked && !ev.error, content: ev.blocked ? 'blocked' : 'ok', blocked: !!ev.blocked, intent: ev.intent, result: ev.result });
  try {
    log.config = await client.recordConfig({ ...CONFIG, model_provider: 'vercel-ai-scripted' });
    const tools = withAdrLedger(
      {
        lookup_order: tool({
          description: '查詢訂單狀態',
          inputSchema: z.object({ order_id: z.string() }),
          execute: async (input, options) => shop.call('lookup_order', input, attestHeadersOf(options)),
        }),
        issue_store_credit: tool({
          description: '發放購物金（單筆上限 1,000 元）',
          inputSchema: z.object({ order_id: z.string(), amount: z.string().describe('新台幣金額（字串）'), reason: z.string() }),
          execute: async (input, options) => shop.call('issue_store_credit', input, attestHeadersOf(options)),
        }),
      },
      client,
      POLICIES,
      { sessionId: 'sess-vercel-ai', onRecord },
    );
    const r = await generateText({ model: scriptedModel(), system: SYSTEM_PROMPT, prompt: USER_MESSAGE, tools, stopWhen: stepCountIs(6) });
    return { client, shop, log, finalText: r.text };
  } catch (e) {
    await client.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const out = defaultOutDir('vercel-ai');
  const { client, shop, log, finalText } = await runVercelAiAgent(cfg, defaultStorePath(cfg));
  try {
    for (const t of log.tools) console.log(`${t.tool.padEnd(20)} intent ${t.intent?.status} seq=${t.intent?.seq}  result ${t.result?.status} seq=${t.result?.seq}`);
    console.log(`商店 API 收到的標頭：${shop.calls.map((c) => c.headers['X-Attest-Seq']).join('、')}`);
    console.log(`最後回覆：${finalText}`);
    await exportForVerifier(cfg, client, log.records(), out);
    console.log(`\n驗證：${verifierHint(out, cfg.ledgerKeyFingerprint)}`);
  } finally {
    await client.close();
  }
}
