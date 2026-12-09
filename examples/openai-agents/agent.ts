// OpenAI Agents SDK（@openai/agents）：Agent＋function tools，每個工具呼叫經 ADR Ledger 記錄。
// 離線：OpenAI client 換上「錄好的回應」fetch（recorded.json，Chat Completions 形狀），並關閉 tracing
// （Agents SDK 預設會把 trace 送到 OpenAI）。不需要 API key、不連外網。
//   npx tsx examples/openai-agents/agent.ts examples/adrl-dev.json [輸出資料夾]
import { readFileSync } from 'node:fs';
import OpenAI from 'openai';
import { Agent, OpenAIProvider, Runner, tool, setTracingDisabled } from '@openai/agents';
import type { LedgerClientOptions } from '@adr-ledger/sdk';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';
import { CONFIG, FakeShopApi, RunLog, SYSTEM_PROMPT, TOOLS, USER_MESSAGE, recordTool } from '../_shared/shop.js';

export const MODEL = 'gpt-5';

/** 錄好的 Chat Completions 回應：依上一則 tool 訊息是否為「已擋下」挑第三輪。 */
export function recordedOpenAIFetch(): typeof fetch {
  const tape = JSON.parse(readFileSync(new URL('./recorded.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  let turn = 0;
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith('/chat/completions')) throw new Error(`recorded fetch: unexpected ${url}`);
    const body = JSON.parse(String(init?.body));
    if (!Array.isArray(body.tools) || body.tools.length !== TOOLS.length) throw new Error('recorded fetch: tools missing');
    const last = body.messages.at(-1);
    turn++;
    const key = turn === 1 ? 'turn1' : turn === 2 ? 'turn2' : last.role === 'tool' && String(last.content).startsWith('blocked:') ? 'turn3_blocked' : 'turn3_done';
    return new Response(JSON.stringify(tape[key]), { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': `req_offline_${turn}` } });
  };
}

export async function runOpenAIAgent(cfg: DevConfig, storePath: string, ledgerOpts: Partial<LedgerClientOptions> = {}) {
  setTracingDisabled(true); // 預設會把 trace 送到 OpenAI；範例全程離線
  // 每次執行自己的 Runner＋模型供應者（Chat Completions），OpenAI client 換上錄好的回應；真接線時改成 new OpenAI() 即可
  const runner = new Runner({
    modelProvider: new OpenAIProvider({ openAIClient: new OpenAI({ apiKey: 'offline-example', fetch: recordedOpenAIFetch(), maxRetries: 0 }), useResponses: false }),
  });

  const client = await openClient(cfg, storePath, ledgerOpts);
  const shop = new FakeShopApi();
  const log = new RunLog();
  try {
    log.config = await client.recordConfig({ ...CONFIG, model_provider: 'openai', model_id: MODEL });
    // 每個工具的 execute 都走 recordTool：intent（動作前）→ 帶 X-Attest-* 執行 → result
    const tools = TOOLS.map((t) =>
      tool({
        name: t.name,
        description: t.description,
        parameters: t.input_schema as any,
        strict: true,
        execute: async (input, _ctx, details) => {
          const out = await recordTool(client, shop, log, {
            tool: t.name,
            input: input as Record<string, unknown>,
            traceId: details?.toolCall?.callId ?? `openai:${log.tools.length}`,
            sessionId: 'sess-openai-agents',
            userText: USER_MESSAGE,
          });
          return out.content;
        },
      }),
    );
    const agent = new Agent({ name: 'shop-support', instructions: SYSTEM_PROMPT, model: MODEL, tools });
    const result = await runner.run(agent, USER_MESSAGE, { maxTurns: 6 });
    return { client, shop, log, finalText: String(result.finalOutput ?? '') };
  } catch (e) {
    await client.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const out = defaultOutDir('openai-agents');
  const { client, shop, log, finalText } = await runOpenAIAgent(cfg, defaultStorePath(cfg));
  try {
    for (const t of log.tools) console.log(`${t.tool.padEnd(20)} intent ${t.intent?.status} seq=${t.intent?.seq}  result ${t.result?.status} seq=${t.result?.seq}`);
    console.log(`商店 API 收到的標頭：${shop.calls.map((c) => c.headers['X-Attest-Seq']).join('、')}`);
    console.log(`Agent 最後回覆：${finalText}`);
    await exportForVerifier(cfg, client, log.records(), out);
    console.log(`\n驗證：${verifierHint(out, cfg.ledgerKeyFingerprint)}`);
  } finally {
    await client.close();
  }
}
