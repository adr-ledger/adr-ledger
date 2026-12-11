// Anthropic SDK（@anthropic-ai/sdk）tool use 迴圈，每個 tool_use 經 ADR Ledger 記錄。
// 離線：Anthropic client 換上「錄好的回應」fetch（recorded.json），不呼叫 api.anthropic.com、不需要 API key。
//   npx tsx examples/anthropic-tool-use/agent.ts examples/adrl-dev.json [輸出資料夾]
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import type { LedgerClientOptions } from '@adr-ledger/sdk';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';
import { CONFIG, FakeShopApi, RunLog, SYSTEM_PROMPT, TOOLS, USER_MESSAGE, recordTool } from '../_shared/shop.js';

export const MODEL = 'claude-opus-5-5';

/**
 * 錄好的 Messages API 回應：依「上一輪 tool_result 是否被擋」挑下一則。真接線時刪掉 fetch 選項即可。
 * 也檢查請求確實是 Messages API 形狀（帶 tools、tool_result 對上 tool_use id）。
 */
export function recordedAnthropicFetch(): typeof fetch {
  const tape = JSON.parse(readFileSync(new URL('./recorded.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  let turn = 0;
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith('/v1/messages')) throw new Error(`recorded fetch: unexpected ${url}`);
    const body = JSON.parse(String(init?.body));
    if (!Array.isArray(body.tools) || body.tools.length !== TOOLS.length) throw new Error('recorded fetch: tools missing');
    const last = body.messages.at(-1);
    const results = Array.isArray(last.content) ? last.content.filter((b: any) => b.type === 'tool_result') : [];
    turn++;
    const key = turn === 1 ? 'turn1' : turn === 2 ? 'turn2' : results.some((r: any) => r.is_error) ? 'turn3_blocked' : 'turn3_done';
    return new Response(JSON.stringify(tape[key]), { status: 200, headers: { 'content-type': 'application/json', 'request-id': `req_offline_${turn}` } });
  };
}

export async function runAnthropicAgent(cfg: DevConfig, storePath: string, ledgerOpts: Partial<LedgerClientOptions> = {}) {
  const client = await openClient(cfg, storePath, ledgerOpts);
  const shop = new FakeShopApi();
  const log = new RunLog();
  try {
    log.config = await client.recordConfig({ ...CONFIG, model_provider: 'anthropic', model_id: MODEL });
    const anthropic = new Anthropic({ apiKey: 'offline-example', fetch: recordedAnthropicFetch(), maxRetries: 0 });
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: USER_MESSAGE }];
    let finalText = '';
    for (let i = 0; i < 6; i++) {
      const msg = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        tools: TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as unknown as Anthropic.Tool.InputSchema })),
        messages,
      });
      messages.push({ role: 'assistant', content: msg.content });
      if (msg.stop_reason !== 'tool_use') {
        finalText = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
        break;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const b of msg.content) {
        if (b.type !== 'tool_use') continue;
        // providerResponse：msg 帶 Anthropic SDK 掛上的 _request_id（request-id 標頭）與 msg.id，記入 intent 供日後與 Anthropic 紀錄比對
        const out = await recordTool(client, shop, log, { tool: b.name, input: b.input as Record<string, unknown>, traceId: b.id, sessionId: 'sess-anthropic', userText: USER_MESSAGE, providerResponse: msg });
        results.push({ type: 'tool_result', tool_use_id: b.id, content: out.content, ...(out.ok ? {} : { is_error: true }) });
      }
      messages.push({ role: 'user', content: results });
    }
    return { client, shop, log, finalText, messages };
  } catch (e) {
    await client.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const out = defaultOutDir('anthropic');
  const { client, shop, log, finalText } = await runAnthropicAgent(cfg, defaultStorePath(cfg));
  try {
    for (const t of log.tools) console.log(`${t.tool.padEnd(20)} intent ${t.intent?.status} seq=${t.intent?.seq}  result ${t.result?.status} seq=${t.result?.seq}`);
    console.log(`商店 API 收到的標頭：${shop.calls.map((c) => c.headers['X-Attest-Seq']).join('、')}`);
    console.log(`模型最後回覆：${finalText}`);
    await exportForVerifier(cfg, client, log.records(), out);
    console.log(`\n驗證：${verifierHint(out, cfg.ledgerKeyFingerprint)}`);
  } finally {
    await client.close();
  }
}
