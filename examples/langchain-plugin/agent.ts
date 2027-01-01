// @adr-ledger/langchain 外掛（integrations/langchain）：同一個 LangGraph 工具迴圈，兩種掛法——
//   --mode wrapper（預設）：wrapTools() 包工具；intent 先同步取得收據、X-Attest-* 標頭帶進商店 API、付款 fail-closed 會擋。
//   --mode callback      ：AdrLedgerCallbackHandler 掛在 callbacks；工具不用改，但只觀察、不能擋（LedgerClient 須把付款設 fail-open）。
// 離線：model 節點回傳預錄的 AIMessage（沿用 ../langgraph/agent.ts 的 scriptedModel）。
//   npx tsx examples/langchain-plugin/agent.ts examples/adrl-dev.json [輸出資料夾] [--mode wrapper|callback]
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { HumanMessage, type AIMessage } from '@langchain/core/messages';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import type { LedgerClientOptions } from '@adr-ledger/sdk';
import { AdrLedgerCallbackHandler, attestHeadersFrom, wrapTools, type RecordEvent, type ToolPolicies } from '../../integrations/langchain/src/index.js';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';
import { CONFIG, FakeShopApi, RunLog, TOOLS, TOOL_POLICY, USER_MESSAGE, type ToolName } from '../_shared/shop.js';
import { scriptedModel } from '../langgraph/agent.js';

const SCHEMAS: Record<ToolName, z.ZodObject<any>> = {
  lookup_order: z.object({ order_id: z.string() }),
  issue_store_credit: z.object({ order_id: z.string(), amount: z.string().describe('新台幣金額（字串）'), reason: z.string() }),
};

/** 與 _shared/shop.ts 的 TOOL_POLICY 同一份分類；付款另由參數補 amount／currency。 */
export const POLICIES: ToolPolicies = {
  lookup_order: TOOL_POLICY.lookup_order,
  issue_store_credit: { ...TOOL_POLICY.issue_store_credit, intent: (a) => ({ amount: String(a.amount), currency: 'TWD' }) },
};

export type PluginMode = 'wrapper' | 'callback';

export async function runLangChainPlugin(cfg: DevConfig, storePath: string, ledgerOpts: Partial<LedgerClientOptions> = {}, mode: PluginMode = 'wrapper') {
  // callback 模式只觀察：付款類改 fail-open（否則 AdrLedgerCallbackHandler 建構時報錯）
  const client = await openClient(cfg, storePath, mode === 'callback' ? { ...ledgerOpts, failPolicy: { payment: 'open', ...(ledgerOpts.failPolicy ?? {}) } } : ledgerOpts);
  const shop = new FakeShopApi();
  const log = new RunLog();
  const onRecord = (ev: RecordEvent) => {
    const content = ev.blocked ? `blocked: evidence ledger unavailable (${ev.blocked.reason})` : ev.error ? `error: ${String(ev.error)}` : 'ok';
    log.tools.push({ tool: ev.tool, traceId: ev.traceId ?? '', ok: !ev.blocked && !ev.error, content, blocked: !!ev.blocked, intent: ev.intent, result: ev.result });
  };
  try {
    log.config = await client.recordConfig({ ...CONFIG, model_provider: `langchain-plugin-${mode}` });
    // 工具本身不知道 ADR Ledger：收據標頭（wrapper 模式才有）由 config 取得
    const base = TOOLS.map((t) =>
      tool(async (input, config) => JSON.stringify(await shop.call(t.name, input as Record<string, unknown>, attestHeadersFrom(config))), { name: t.name, description: t.description, schema: SCHEMAS[t.name] }),
    );
    const tools = mode === 'wrapper' ? wrapTools(base, client, POLICIES, { sessionId: 'sess-langchain-plugin', inputSummary: () => USER_MESSAGE, onRecord }) : base;
    const handler = mode === 'callback' ? new AdrLedgerCallbackHandler(client, POLICIES, { sessionId: 'sess-langchain-plugin', onRecord }) : undefined;
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('model', async (s) => ({ messages: [scriptedModel(s.messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge(START, 'model')
      .addConditionalEdges('model', (s) => ((s.messages.at(-1) as AIMessage).tool_calls?.length ? 'tools' : END))
      .addEdge('tools', 'model')
      .compile();
    const state = await graph.invoke({ messages: [new HumanMessage(USER_MESSAGE)] }, { recursionLimit: 12, ...(handler ? { callbacks: [handler] } : {}) });
    return { client, shop, log, handler, finalText: String(state.messages.at(-1)!.content) };
  } catch (e) {
    await client.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const mode = (process.argv.includes('--mode') ? process.argv[process.argv.indexOf('--mode') + 1] : 'wrapper') as PluginMode;
  const out = defaultOutDir(`langchain-plugin-${mode}`);
  const { client, shop, log, finalText } = await runLangChainPlugin(cfg, defaultStorePath(cfg), {}, mode);
  try {
    for (const t of log.tools) console.log(`${t.tool.padEnd(20)} intent ${t.intent?.status} seq=${t.intent?.seq}  result ${t.result?.status} seq=${t.result?.seq}`);
    console.log(`商店 API 收到的標頭：${shop.calls.map((c) => c.headers['X-Attest-Seq'] ?? '（無：callback 模式拿不到收據）').join('、')}`);
    console.log(`最後回覆：${finalText}`);
    await exportForVerifier(cfg, client, log.records(), out);
    console.log(`\n驗證：${verifierHint(out, cfg.ledgerKeyFingerprint)}`);
  } finally {
    await client.close();
  }
}
