// LangGraph（@langchain/langgraph）：model 節點 ↔ ToolNode 的標準工具迴圈，工具（@langchain/core 的 tool()）內經 ADR Ledger 記錄。
// 離線：model 節點是「錄好的回應」（依對話狀態回傳預錄的 AIMessage＋tool_calls），不呼叫任何模型 API。
// 真接線時把 scriptedModel 換成 new ChatOpenAI(...).bindTools(tools) 或 new ChatAnthropic(...).bindTools(tools) 即可，工具不用改。
//   npx tsx examples/langgraph/agent.ts examples/adrl-dev.json [輸出資料夾]
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { END, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import type { LedgerClientOptions } from '@adr-ledger/sdk';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';
import { CONFIG, FakeShopApi, RunLog, TOOLS, USER_MESSAGE, recordTool, type ToolName } from '../_shared/shop.js';

const SCHEMAS: Record<ToolName, z.ZodObject<any>> = {
  lookup_order: z.object({ order_id: z.string() }),
  issue_store_credit: z.object({ order_id: z.string(), amount: z.string().describe('新台幣金額（字串）'), reason: z.string() }),
};

/** 錄好的模型回應：看對話裡已有幾則 ToolMessage、最後一則是否被擋，回傳下一則 AIMessage。 */
export function scriptedModel(messages: BaseMessage[]): AIMessage {
  const toolMsgs = messages.filter((m) => m instanceof ToolMessage) as ToolMessage[];
  if (toolMsgs.length === 0) return new AIMessage({ content: '我先幫您查一下訂單 A1001。', tool_calls: [{ id: 'lc_call_01', name: 'lookup_order', args: { order_id: 'A1001' }, type: 'tool_call' }] });
  if (toolMsgs.length === 1)
    return new AIMessage({ content: '延遲 7 天，可補償 500 元購物金。', tool_calls: [{ id: 'lc_call_02', name: 'issue_store_credit', args: { order_id: 'A1001', amount: '500', reason: 'shipping_delay_7d' }, type: 'tool_call' }] });
  const blocked = String(toolMsgs.at(-1)!.content).startsWith('blocked:');
  return new AIMessage(blocked ? '系統暫時無法發放購物金，已轉請真人客服盡快與您聯繫。' : '已為您發放 500 元購物金，造成不便非常抱歉。');
}

export async function runLangGraphAgent(cfg: DevConfig, storePath: string, ledgerOpts: Partial<LedgerClientOptions> = {}) {
  const client = await openClient(cfg, storePath, ledgerOpts);
  const shop = new FakeShopApi();
  const log = new RunLog();
  try {
    log.config = await client.recordConfig({ ...CONFIG, model_provider: 'langgraph-scripted' });
    const tools = TOOLS.map((t) =>
      tool(
        async (input, config) => {
          const out = await recordTool(client, shop, log, {
            tool: t.name,
            input: input as Record<string, unknown>,
            traceId: config?.toolCall?.id ?? `lc:${log.tools.length}`, // ToolNode 把 tool_call 放在 config.toolCall
            sessionId: 'sess-langgraph',
            userText: USER_MESSAGE,
          });
          return out.content;
        },
        { name: t.name, description: t.description, schema: SCHEMAS[t.name] },
      ),
    );
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('model', async (s) => ({ messages: [scriptedModel(s.messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge(START, 'model')
      .addConditionalEdges('model', (s) => ((s.messages.at(-1) as AIMessage).tool_calls?.length ? 'tools' : END))
      .addEdge('tools', 'model')
      .compile();
    const state = await graph.invoke({ messages: [new HumanMessage(USER_MESSAGE)] }, { recursionLimit: 12 });
    return { client, shop, log, finalText: String(state.messages.at(-1)!.content) };
  } catch (e) {
    await client.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const out = defaultOutDir('langgraph');
  const { client, shop, log, finalText } = await runLangGraphAgent(cfg, defaultStorePath(cfg));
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
