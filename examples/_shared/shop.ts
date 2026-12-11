// 範例共用情境：網路商店的 AI 客服，有兩個工具——查訂單（讀個資，fail-open）、發購物金（付款，fail-closed）。
// 「商店後台 API」是本機假物件（不連網），記下每次呼叫收到的 X-Attest-* 標頭，用來示範「收據回寫動作」。
// 各框架範例只差在「誰驅動 tool_use 迴圈」；記錄方式一律是 recordTool()（＝ SDK 的 recordedAction）。
import { FailClosedError, recordedAction, type LedgerClient, type ConfigInput, type IntentInput, type RecordHandle } from '@adr-ledger/sdk';

export const SYSTEM_PROMPT = '你是網路商店的 AI 客服。購物金單筆上限 1,000 元，超過請轉真人。';

/** 工具清單（JSON Schema；各框架的工具定義由此產生，送給 recordConfig 的也是這份）。 */
export const TOOLS = [
  {
    name: 'lookup_order',
    description: '查詢訂單狀態',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'issue_store_credit',
    description: '發放購物金（單筆上限 1,000 元）',
    input_schema: {
      type: 'object',
      properties: { order_id: { type: 'string' }, amount: { type: 'string', description: '新台幣金額（字串）' }, reason: { type: 'string' } },
      required: ['order_id', 'amount', 'reason'],
      additionalProperties: false,
    },
  },
] as const;
export type ToolName = (typeof TOOLS)[number]['name'];

/** 每個工具的明文分類（導入方決定一次）：付款類預設 fail-closed，讀取類 fail-open。 */
export const TOOL_POLICY: Record<ToolName, Pick<IntentInput, 'action_class' | 'risk_tier' | 'human_in_loop' | 'approval_kind'>> = {
  lookup_order: { action_class: 'read_personal_data', risk_tier: 1, human_in_loop: 'none', approval_kind: 'none' },
  issue_store_credit: { action_class: 'payment', risk_tier: 3, human_in_loop: 'pre_approved_scope', approval_kind: 'pre_approved_batch' },
};

export const CONFIG: ConfigInput = {
  model_provider: 'example',
  model_id: 'scripted-model',
  model_version: 'offline-1',
  system_prompt: SYSTEM_PROMPT,
  tool_manifest: TOOLS.map((t) => ({ ...t })),
  capture_policy: { record: 'all_tools', raw_result: true },
  authorization_scope: { max_store_credit_twd: '1000' },
};

export const USER_MESSAGE = '我的訂單 A1001 晚了一週才到，可以補償嗎？';

/** 本機假「商店後台 API」：不連網；記下收到的標頭，示範 X-Attest-Seq 被帶進對外動作。 */
export class FakeShopApi {
  calls: Array<{ tool: ToolName; input: Record<string, unknown>; headers: Record<string, string> }> = [];
  private n = 0;
  async call(tool: ToolName, input: Record<string, any>, headers: Record<string, string>): Promise<Record<string, unknown>> {
    this.calls.push({ tool, input, headers });
    if (tool === 'lookup_order') return { order_id: input.order_id, status: 'delivered', delayed_days: 7 };
    if (Number(input.amount) > 1000) throw new Error('over limit: 單筆上限 1,000 元');
    return { credit_id: `SC-${++this.n}`, order_id: input.order_id, amount: String(input.amount), currency: 'TWD' };
  }
}

export interface ToolOutcome {
  ok: boolean;
  /** 給模型看的 tool_result 內容 */
  content: string;
  blocked?: boolean;
  intent?: RecordHandle;
  result?: RecordHandle;
}

/** 本次執行留下的紀錄（給測試與匯出用）。 */
export class RunLog {
  config?: RecordHandle;
  tools: Array<{ tool: string; traceId: string } & ToolOutcome> = [];
  /** {檔名前綴: record_hash}，交給 exportForVerifier */
  records(): Record<string, string> {
    const out: Record<string, string> = {};
    if (this.config) out['00-config'] = this.config.record_hash;
    this.tools.forEach((t, i) => {
      const p = `${String(i + 1).padStart(2, '0')}-${t.tool}`;
      if (t.intent) out[`${p}-intent`] = t.intent.record_hash;
      if (t.result) out[`${p}-result`] = t.result.record_hash;
    });
    return out;
  }
}

/**
 * 記錄並執行一次工具呼叫：intent（動作前，同步取得收據）→ 帶 X-Attest-* 標頭執行 → result。
 * 付款類在 ledger 不可用時拋 FailClosedError：工具不執行，回給模型「已擋下」。
 */
export async function recordTool(
  client: LedgerClient,
  shop: FakeShopApi,
  log: RunLog,
  call: { tool: string; input: Record<string, any>; traceId: string; sessionId: string; userText?: string; providerResponse?: unknown },
): Promise<ToolOutcome> {
  const policy = TOOL_POLICY[call.tool as ToolName];
  let out: ToolOutcome;
  if (!policy) {
    out = { ok: false, content: `unknown tool ${call.tool}` };
  } else {
    try {
      const r = await recordedAction(
        client,
        {
          ...policy,
          tool_name: call.tool,
          parameters: call.input,
          ...(call.tool === 'issue_store_credit' ? { amount: String(call.input.amount), currency: 'TWD' } : {}),
          input_summary: call.userText,
          trace_id: call.traceId, // 模型的 tool call id；MCP 攔截器對帳也用同一個
          session_id: call.sessionId,
        },
        (_intent, attestHeaders) => shop.call(call.tool as ToolName, call.input, attestHeaders),
        // v0.1.8：提出這個工具呼叫的模型回應 → 上游請求編號記入 intent（雜湊欄位 provider_request_id／provider_response_id）
        call.providerResponse !== undefined ? { providerResponse: call.providerResponse } : {},
      );
      out = { ok: true, content: JSON.stringify(r.value), intent: r.intent, result: r.result };
    } catch (e) {
      if (e instanceof FailClosedError) {
        out = { ok: false, blocked: true, content: `blocked: evidence ledger unavailable (${e.reason}); action NOT executed — tell the customer a human will follow up` };
      } else {
        out = { ok: false, content: `error: ${(e as Error).message}` };
      }
    }
  }
  log.tools.push({ tool: call.tool, traceId: call.traceId, ...out });
  return out;
}

/** 模擬「ledger 停機」：代理人到 ledger 的連線全部失敗（測試 fail-closed 用）。 */
export const unreachableFetch: typeof fetch = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED（範例：ledger 停機）') }));
