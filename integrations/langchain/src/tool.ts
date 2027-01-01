// LangChain 工具包裝（會擋）：動作前記 intent、同步取得收據 → 執行原工具 → 記 result。沿用 SDK recordedAction；
// fail-closed 類別（預設付款等）在 ADR Ledger 不可用時**不執行**工具。
//
// 不在執行期 import @langchain/core：以 Object.create(tool) 產生一個「繼承原工具」的物件，只覆寫 _call。原工具的
// name／description／schema、輸入驗證、callbacks、ToolMessage 組裝全部照舊（StructuredTool.call 呼叫 this._call）。
import { FailClosedError, recordedAction, type LedgerClient, type RecordHandle } from '@adr-ledger/sdk';
import { argsObject, buildIntent, type ToolPolicies, type ToolPolicy } from './policy.js';

/** RunnableConfig.configurable 內放收據標頭與 intent 收據的鍵。工具函式以 attestHeadersFrom(config) 取用。 */
export const ATTEST_HEADERS_KEY = 'adr_attest_headers';
export const INTENT_KEY = 'adr_intent';

/**
 * LangChain StructuredTool 的最小形狀（duck typing；@langchain/core 1.x）。`_call` 在 LangChain 型別裡是 protected，
 * 所以型別上只要求 `name`，執行期再檢查 `_call`。
 */
export interface LangChainToolLike {
  name: string;
}
type CallFn = (arg: unknown, runManager?: unknown, parentConfig?: LangChainConfigLike) => Promise<unknown>;
export interface LangChainConfigLike {
  configurable?: Record<string, unknown>;
  toolCall?: { id?: string; name?: string; args?: unknown };
  [k: string]: unknown;
}

export interface RecordEvent {
  tool: string;
  traceId: string | undefined;
  intent?: RecordHandle;
  result?: RecordHandle;
  /** fail-closed：工具沒有執行 */
  blocked?: FailClosedError;
  /** 工具本身丟出的錯誤（result 記為 failure 後照樣往外丟） */
  error?: unknown;
}

export interface WrapOptions {
  /** session_id：固定字串，或依每次呼叫的 config 決定。 */
  sessionId?: string | ((config: LangChainConfigLike | undefined) => string | undefined);
  /** 使用者原始輸入摘要（只雜湊，原文不進紀錄）。 */
  inputSummary?: (config: LangChainConfigLike | undefined) => unknown;
  /**
   * fail-closed 擋下時回給模型的內容。預設回傳一段 `blocked: …` 文字（工具迴圈可繼續、模型可改口轉真人）；
   * 要讓例外往外丟，傳 `(e) => { throw e; }`。
   */
  onBlocked?: (e: FailClosedError, toolName: string) => unknown;
  /** 每次記錄後通知（測試、儀表板用）。 */
  onRecord?: (ev: RecordEvent) => void;
}

const defaultBlocked = (e: FailClosedError) =>
  `blocked: evidence ledger unavailable (${e.reason}); action NOT executed — tell the user a human will follow up`;

/** 工具函式內取得要帶給對方（商店、金流 API）的 X-Attest-* 標頭。 */
export function attestHeadersFrom(config: unknown): Record<string, string> {
  const c = (config as LangChainConfigLike | undefined)?.configurable?.[ATTEST_HEADERS_KEY];
  return c && typeof c === 'object' ? { ...(c as Record<string, string>) } : {};
}
/** 工具函式內取得本次 intent 的收據（seq、record_hash）。 */
export function intentFrom(config: unknown): RecordHandle | undefined {
  return (config as LangChainConfigLike | undefined)?.configurable?.[INTENT_KEY] as RecordHandle | undefined;
}

/**
 * 包一個 LangChain 工具：回傳的物件 `instanceof` 原工具類別、同名同 schema，可直接交給 ToolNode、createAgent、
 * bindTools。trace_id ＝ 模型的 tool_call id（config.toolCall.id）。
 */
export function withAdrLedger<T extends LangChainToolLike>(tool: T, client: LedgerClient, policy: ToolPolicy, opts: WrapOptions = {}): T {
  const original = (tool as unknown as { _call?: CallFn })?._call;
  if (typeof original !== 'function' || typeof tool.name !== 'string') throw new TypeError('withAdrLedger: expected a LangChain StructuredTool (has name and _call)');
  const wrapped = Object.create(tool) as T;
  Object.defineProperty(wrapped, '_call', {
    configurable: true,
    writable: true,
    value: async function (this: T, arg: unknown, runManager?: unknown, config?: LangChainConfigLike) {
      const traceId = config?.toolCall?.id;
      const sessionId = typeof opts.sessionId === 'function' ? opts.sessionId(config) : opts.sessionId;
      const args = argsObject(arg);
      const intent = buildIntent(tool.name, policy, args, { traceId, sessionId, inputSummary: opts.inputSummary?.(config) });
      try {
        const r = await recordedAction(client, intent, (ih, headers) =>
          original.call(this, arg, runManager, { ...(config ?? {}), configurable: { ...(config?.configurable ?? {}), [ATTEST_HEADERS_KEY]: headers, [INTENT_KEY]: ih } }),
        );
        opts.onRecord?.({ tool: tool.name, traceId, intent: r.intent, result: r.result });
        return r.value;
      } catch (e) {
        if (e instanceof FailClosedError) {
          opts.onRecord?.({ tool: tool.name, traceId, intent: e.handle, result: e.blockedResult ?? undefined, blocked: e });
          return (opts.onBlocked ?? defaultBlocked)(e, tool.name);
        }
        opts.onRecord?.({ tool: tool.name, traceId, error: e });
        throw e;
      }
    },
  });
  return wrapped;
}

/** 一次包一組工具；`policies` 沒列到的工具照原樣回傳會不安全，所以直接報錯。 */
export function wrapTools<T extends LangChainToolLike>(tools: T[], client: LedgerClient, policies: ToolPolicies, opts: WrapOptions = {}): T[] {
  const missing = tools.filter((t) => !policies[t.name]).map((t) => t.name);
  if (missing.length) throw new Error(`wrapTools: no ToolPolicy for ${missing.join(', ')}`);
  return tools.map((t) => withAdrLedger(t, client, policies[t.name]!, opts));
}
