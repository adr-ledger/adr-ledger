// MCP：代理人透過 MCP 呼叫商店工具伺服器，兩條寫入路徑各記一次——
//   1. 代理人自己的 SDK（recordIntent／recordResult，帶 reconcile_tag）
//   2. MCP 攔截器（packages/mcp-interceptor，另一個代理人身分、另一把金鑰、另一個原文庫），兩種掛法：
//        --mode server：掛在工具伺服器（interceptServer）
//        --mode client：掛在代理人的 MCP client（interceptClient）
// ADR Ledger 端對帳報表（GET /v1/reconcile/report）以 trace_id 把兩路配對。全部在同一行程內以 InMemoryTransport 相連，不連網。
//   npx tsx examples/mcp/agent.ts examples/adrl-dev.json [輸出資料夾] [--mode server|client]
import { z } from 'zod/v3'; // @modelcontextprotocol/sdk 1.x 的型別以 zod v3 API 為準（zod 4 套件內附 v3 相容層）
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { fromB64url } from '@adr-ledger/core';
import type { LedgerClientOptions, RecordHandle } from '@adr-ledger/sdk';
import {
  BLOCKED_ERROR_CODE,
  McpLedgerInterceptor,
  TRACE_META_KEY,
  errorOutcome,
  interceptClient,
  interceptServer,
  reconcileFieldsForCall,
  reconcileFieldsForOutcome,
  withReconcile,
} from '@adr-ledger/mcp-interceptor';
import { defaultOutDir, defaultStorePath, exportForVerifier, waitForSth, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';
import { CONFIG, FakeShopApi, RunLog, TOOL_POLICY, USER_MESSAGE, type ToolName } from '../_shared/shop.js';

/** 範例慣例：代理人把 X-Attest-* 放進 _meta 帶給工具伺服器，伺服器再帶進對外的商店 API。 */
export const ATTEST_META_KEY = 'dev.adr-ledger/attest';

/** 商店工具伺服器（MCP server）。 */
export function createShopServer(shop: FakeShopApi): McpServer {
  const server = new McpServer({ name: 'shop-tools', version: '1.0.0' });
  // 工具伺服器自己的實作：把代理人放在 _meta 的收據標頭帶進對外的商店 API
  const handler =
    (tool: ToolName) =>
    async (args: Record<string, unknown>, extra: { _meta?: Record<string, unknown> }): Promise<CallToolResult> => {
      const headers = (extra._meta?.[ATTEST_META_KEY] ?? {}) as Record<string, string>;
      try {
        const r = await shop.call(tool, args, headers);
        return { content: [{ type: 'text', text: JSON.stringify(r) }] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: (e as Error).message }] };
      }
    };
  const register = server.registerTool.bind(server) as (name: string, cfg: { description: string; inputSchema: Record<string, unknown> }, cb: unknown) => void;
  register('lookup_order', { description: '查詢訂單狀態', inputSchema: { order_id: z.string() } }, handler('lookup_order'));
  register('issue_store_credit', { description: '發放購物金（單筆上限 1,000 元）', inputSchema: { order_id: z.string(), amount: z.string(), reason: z.string() } }, handler('issue_store_credit'));
  return server;
}

type ToolUse = { id: string; name: ToolName; input: Record<string, unknown> };
/** 錄好的模型回應（同其他範例）：查訂單 → 發 500 元購物金 → 回覆。 */
function scriptedModel(done: Array<{ blocked: boolean }>, run: string): { toolUse?: ToolUse; text?: string } {
  if (done.length === 0) return { toolUse: { id: `toolu_${run}_01`, name: 'lookup_order', input: { order_id: 'A1001' } } };
  if (done.length === 1) return { toolUse: { id: `toolu_${run}_02`, name: 'issue_store_credit', input: { order_id: 'A1001', amount: '500', reason: 'shipping_delay_7d' } } };
  return { text: done.at(-1)!.blocked ? '系統暫時無法發放購物金，已轉請真人客服盡快與您聯繫。' : '已為您發放 500 元購物金，造成不便非常抱歉。' };
}

export interface McpRunOptions {
  mode: 'server' | 'client';
  agentStore: string;
  interceptorStore: string;
  /** 只給攔截器的 LedgerClient（例如測試「攔截器連不到 ledger」） */
  interceptorLedgerOpts?: Partial<LedgerClientOptions>;
}

export async function runMcpAgent(cfg: DevConfig, o: McpRunOptions) {
  const reconcileKey = fromB64url(cfg.reconcileKey); // 租戶自己保管，ADR Ledger 不持有
  const sdk = await openClient(cfg, o.agentStore);
  const icLedger = await openClient(cfg, o.interceptorStore, { who: 'interceptor', ...o.interceptorLedgerOpts });
  const closeAll = async () => {
    await sdk.close();
    await icLedger.close();
  };
  const shop = new FakeShopApi();
  const log = new RunLog();
  const interceptorRecords: Record<string, string> = {};
  try {
    log.config = await sdk.recordConfig({ ...CONFIG, model_provider: 'mcp-scripted' });
    const ic = await McpLedgerInterceptor.create({
      ledger: icLedger,
      position: o.mode,
      reconcileKey,
      tools: { lookup_order: 'read_personal_data', issue_store_credit: 'payment' },
      config: { tool_manifest: CONFIG.tool_manifest, capture_policy: CONFIG.capture_policy, authorization_scope: CONFIG.authorization_scope },
      onEvent: (e) => {
        // 攔截器自己記下的紀錄（給匯出用）；被擋下的 intent 只在攔截器原文庫，日後補送
        if ((e.type === 'intent_recorded' || e.type === 'result_recorded') && e.record_hash && e.status === 'submitted')
          interceptorRecords[`ic-${e.trace_id}-${e.type === 'intent_recorded' ? 'intent' : 'result'}`] = e.record_hash;
      },
    });
    const server = createShopServer(shop);
    if (o.mode === 'server') interceptServer(server, ic);
    let mcp = new Client({ name: 'shop-support-agent', version: '1.0.0' });
    if (o.mode === 'client') mcp = interceptClient(mcp, ic);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await mcp.connect(ct);

    const done: Array<{ blocked: boolean }> = [];
    const runId = `mcp${o.mode[0]}${Date.now().toString(36)}`; // 每次執行不同的 trace（對帳報表以 trace_id 配對）
    let finalText = '';
    for (let turn = 0; turn < 5; turn++) {
      const m = scriptedModel(done, runId);
      if (!m.toolUse) {
        finalText = m.text!;
        break;
      }
      const b = m.toolUse;
      // 路徑 1：代理人 SDK——動作前 intent（帶 reconcile_tag），拿到收據
      const ih: RecordHandle = await sdk.recordIntent(
        withReconcile(
          {
            ...TOOL_POLICY[b.name],
            tool_name: b.name,
            parameters: b.input,
            ...(b.name === 'issue_store_credit' ? { amount: String(b.input.amount), currency: 'TWD' } : {}),
            input_summary: USER_MESSAGE,
            trace_id: b.id,
            session_id: 'sess-mcp',
          },
          reconcileFieldsForCall(reconcileKey, b.id, b.name, b.input),
        ),
      );
      // 同一個 trace（模型的 tool_use id）放進 _meta，攔截器就能和 SDK 紀錄配對；收據標頭也一起帶給工具伺服器
      const params = { name: b.name, arguments: b.input, _meta: { [TRACE_META_KEY]: b.id, [ATTEST_META_KEY]: sdk.attestHeaders(ih) } };
      let res: CallToolResult | undefined;
      let blocked = false;
      let rh: RecordHandle;
      try {
        res = (await mcp.callTool(params)) as CallToolResult;
        rh = await sdk.recordResult(ih, withReconcile({ result_status: res.isError ? 'failure' : 'success', result: res, trace_id: b.id }, reconcileFieldsForOutcome(reconcileKey, b.id, { kind: 'result', result: res })));
      } catch (e) {
        // 路徑 2 擋下（付款類、攔截器記不進 ledger）：JSON-RPC 錯誤 -32050，工具沒有執行
        blocked = e instanceof McpError && e.code === BLOCKED_ERROR_CODE;
        rh = await sdk.recordResult(ih, withReconcile({ result_status: blocked ? 'not_executed' : 'failure', error: String((e as Error).message), trace_id: b.id }, reconcileFieldsForOutcome(reconcileKey, b.id, errorOutcome(e))));
      }
      log.tools.push({ tool: b.name, traceId: b.id, ok: !!res && !res.isError, blocked, content: res ? JSON.stringify(res.content) : 'blocked', intent: ih, result: rh });
      done.push({ blocked });
    }
    await mcp.close();
    // 攔截器的設定紀錄（create 時自動記一筆）：由它任一筆 intent 的 config_hash 取得，一起匯出供驗證器串接
    const firstIc = Object.values(interceptorRecords)[0];
    if (firstIc) interceptorRecords['ic-00-config'] = icLedger.exportOriginal(firstIc).record.config_hash as string;
    return { sdk, icLedger, shop, log, interceptorRecords, finalText, close: closeAll };
  } catch (e) {
    await closeAll();
    throw e;
  }
}

/** ADR Ledger 端對帳報表（租戶 token）：兩路以 trace_id 配對。 */
export async function reconcileReport(cfg: DevConfig): Promise<any> {
  const r = await fetch(`${cfg.baseUrl}/v1/reconcile/report?settle_seconds=0`, { headers: { authorization: `Bearer ${cfg.apiToken}` } });
  if (!r.ok) throw new Error(`reconcile report ${r.status} ${await r.text()}`);
  return r.json();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const mode = process.argv.includes('--mode') ? (process.argv[process.argv.indexOf('--mode') + 1] as 'server' | 'client') : 'server';
  const out = defaultOutDir(`mcp-${mode}`);
  const run = await runMcpAgent(cfg, { mode, agentStore: defaultStorePath(cfg), interceptorStore: defaultStorePath(cfg, 'interceptor') });
  try {
    console.log(`攔截器掛在 ${mode === 'server' ? '工具伺服器（interceptServer）' : '代理人的 MCP client（interceptClient）'}`);
    for (const t of run.log.tools) console.log(`${t.tool.padEnd(20)} SDK intent seq=${t.intent?.seq}  result seq=${t.result?.seq}  ${t.blocked ? '（攔截器擋下）' : ''}`);
    console.log(`商店 API 收到的標頭：${run.shop.calls.map((c) => c.headers['X-Attest-Seq']).join('、')}`);
    console.log(`最後回覆：${run.finalText}`);
    const rep = await reconcileReport(cfg);
    console.log('ADR Ledger 端對帳報表 summary：', JSON.stringify(rep.summary ?? rep));
    await waitForSth(cfg, run.icLedger, Object.values(run.interceptorRecords));
    await exportForVerifier(cfg, run.sdk, run.log.records(), out);
    await exportForVerifier(cfg, run.icLedger, run.interceptorRecords, out);
    console.log(`\n驗證：${verifierHint(out, cfg.ledgerKeyFingerprint)}`);
  } finally {
    await run.close();
  }
}
