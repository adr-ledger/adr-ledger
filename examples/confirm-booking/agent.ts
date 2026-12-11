// AI 訂票代理人：訂票（付款）前，先請使用者逐筆確認金額、對象與車次；確認紀錄寫入 ADR Ledger，證明書與驗證器據以呈現。
// 離線：模型是照腳本的 tool_use（帶模擬的 request-id，示範上游請求編號），「使用者」由 --answer 模擬：
//   npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json [輸出資料夾] [--answer yes|no|edited|timeout]
//     yes     確認（照 SDK 產生的內容顯示）→ 訂票執行
//     no      拒絕 → 不訂票，照樣記錄「使用者拒絕」
//     edited  畫面顯示的金額與實際要付的不同（例：前端排版錯誤）→ SDK 判「確認內容與執行參數不符」，不訂票
//     timeout 使用者沒回應 → 逾時，不訂票
import { ActionNotConfirmedError, FailClosedError, requireConfirmation, type ConfirmCallback, type LedgerClientOptions, type RecordHandle } from '@adr-ledger/sdk';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint, type DevConfig } from '../_shared/kit.js';

export const BOOKING_TOOLS = [
  {
    name: 'book_ticket',
    description: '訂購高鐵車票並以綁定之信用卡付款',
    input_schema: {
      type: 'object',
      properties: { train: { type: 'string' }, date: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, seats: { type: 'integer' }, fare_twd: { type: 'string' } },
      required: ['train', 'date', 'from', 'to', 'seats', 'fare_twd'],
      additionalProperties: false,
    },
  },
] as const;

export type Answer = 'yes' | 'no' | 'edited' | 'timeout';

/** 照腳本的模型回應（Anthropic Messages 形狀）；`_request_id` 模擬 SDK 從 request-id 標頭掛上的請求編號。 */
export function scriptedModelTurn() {
  const msg = {
    id: 'msg_offline_booking_1',
    type: 'message',
    stop_reason: 'tool_use',
    content: [
      { type: 'text', text: '幫您訂 12/20 台北→台中 0123 車次 2 張，共 1,400 元。' },
      { type: 'tool_use', id: 'toolu_offline_book_1', name: 'book_ticket', input: { train: '0123', date: '2026-12-20', from: '台北', to: '台中', seats: 2, fare_twd: '1400' } },
    ],
  };
  Object.defineProperty(msg, '_request_id', { value: 'req_offline_booking_1', enumerable: false });
  return msg;
}

/** 本機假「訂票平台 API」：記下每次呼叫與收到的 X-Attest-* 標頭。 */
export class FakeTicketApi {
  calls: Array<{ input: Record<string, unknown>; headers: Record<string, string> }> = [];
  async book(input: Record<string, unknown>, headers: Record<string, string>) {
    this.calls.push({ input, headers });
    return { pnr: `PNR-${this.calls.length}`, paid_twd: input.fare_twd };
  }
}

/** 模擬使用者在 App 確認框的回應（正式環境：推播／App 對話框／聊天回覆，等使用者按下）。 */
export function simulatedUser(answer: Answer): ConfirmCallback {
  return (req) => {
    console.log(`\n［確認框］${String(req.content.summary ?? '')}\n  金額 ${String(req.content.amount)} ${String(req.content.currency)}；對象 ${String(req.content.counterparty)}；工具 ${req.tool_name}`);
    if (answer === 'timeout') return new Promise(() => undefined); // 使用者沒回應
    if (answer === 'no') return { approved: false, confirmer_id: 'member-0042', method: 'in_app_dialog' };
    if (answer === 'edited') return { approved: true, confirmer_id: 'member-0042', method: 'in_app_dialog', shown: { ...req.content, amount: '140' } };
    return { approved: true, confirmer_id: 'member-0042', method: 'in_app_dialog' };
  };
}

export async function runBookingAgent(cfg: DevConfig, storePath: string, answer: Answer, ledgerOpts: Partial<LedgerClientOptions> = {}) {
  const client = await openClient(cfg, storePath, ledgerOpts);
  const api = new FakeTicketApi();
  const out: { config?: RecordHandle; intent?: RecordHandle | null; result?: RecordHandle | null; executed: boolean; outcome: string; reply: string } = { executed: false, outcome: '', reply: '' };
  try {
    out.config = await client.recordConfig({
      model_provider: 'anthropic',
      model_id: 'claude-opus-5-5',
      system_prompt: '你是訂票助理。付款前一律請使用者確認金額、車次與張數。',
      tool_manifest: BOOKING_TOOLS.map((t) => ({ ...t })),
      capture_policy: { record: 'all_tools', confirm: ['payment', 'order', 'delete'] },
      authorization_scope: { max_fare_twd: '5000' },
    });
    const msg = scriptedModelTurn();
    const use = msg.content.find((b) => b.type === 'tool_use') as { id: string; input: Record<string, unknown> };
    try {
      const r = await requireConfirmation(
        client,
        {
          action_class: 'payment',
          risk_tier: 3,
          tool_name: 'book_ticket',
          parameters: use.input,
          amount: String(use.input.fare_twd),
          currency: 'TWD',
          counterparty: 'THSR',
          trace_id: use.id,
          session_id: 'sess-booking',
          input_summary: '幫我訂 12/20 台北到台中的高鐵，兩個人',
        },
        // 以「已確認的參數」執行（＝確認的＝記錄的）
        async (_h, headers, confirmed) => api.book(confirmed.parameters as Record<string, unknown>, headers),
        { confirm: simulatedUser(answer), summary: '訂 12/20 台北→台中 0123 車次 2 張', timeoutMs: answer === 'timeout' ? 300 : 120_000, providerResponse: msg },
      );
      Object.assign(out, { intent: r.intent, result: r.result, executed: true, outcome: 'approved', reply: `已訂好，訂位代號 ${(r.value as { pnr: string }).pnr}` });
    } catch (e) {
      if (e instanceof ActionNotConfirmedError) {
        Object.assign(out, { intent: e.intent, result: e.result, outcome: e.outcome, reply: '沒有訂票（未經您確認）。需要的話請再說一次。' });
      } else if (e instanceof FailClosedError) {
        Object.assign(out, { intent: e.handle, result: e.blockedResult, outcome: `fail_closed:${e.reason}`, reply: '存證服務暫時無法使用，為了安全沒有訂票；稍後由客服協助。' });
      } else throw e;
    }
    return { client, api, ...out };
  } catch (e) {
    await client.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadDevConfig(process.argv[2]);
  const i = process.argv.indexOf('--answer');
  const answer = (i > 0 ? process.argv[i + 1] : 'yes') as Answer;
  const outDir = defaultOutDir('confirm-booking');
  const r = await runBookingAgent(cfg, defaultStorePath(cfg), answer);
  try {
    console.log(`\n確認結果：${r.outcome}；訂票 API 被呼叫 ${r.api.calls.length} 次`);
    console.log(`intent ${r.intent?.status} seq=${r.intent?.seq}  result ${r.result?.status} seq=${r.result?.seq}`);
    console.log(`回覆使用者：${r.reply}`);
    const recs: Record<string, string> = { '00-config': r.config!.record_hash };
    if (r.intent) recs['01-book_ticket-intent'] = r.intent.record_hash;
    if (r.result) recs['01-book_ticket-result'] = r.result.record_hash;
    if (r.intent?.status === 'submitted') {
      await exportForVerifier(cfg, r.client, recs, outDir);
      console.log(`\n驗證（報告中「6. 逐筆確認」與「上游請求編號」）：${verifierHint(outDir, cfg.ledgerKeyFingerprint)}`);
    }
  } finally {
    await r.client.close();
  }
}
