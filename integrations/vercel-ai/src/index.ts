// @adr-ledger/vercel-ai — Vercel AI SDK（`ai`）接 ADR Ledger：包裝 tools 的 execute。
// 每次工具呼叫：動作前記 intent、同步取得收據 → 執行原 execute（第二參數多帶 adrLedger：收據標頭與 intent 收據）→ 記 result。
// trace_id ＝ AI SDK 的 toolCallId。fail-closed 類別（預設付款等）在 ADR Ledger 不可用時**不執行**原 execute。
// 執行期不 import `ai`：AI SDK 的 tool 是一般物件（description、inputSchema、execute…），只替換 execute。
import { FailClosedError, recordedAction, type IntentInput, type LedgerClient, type RecordHandle } from '@adr-ledger/sdk';

export interface ToolPolicy extends Pick<IntentInput, 'action_class' | 'risk_tier' | 'human_in_loop' | 'approval_kind' | 'error_correction_offered'> {
  /** 由工具輸入補 amount、currency、counterparty、endpoint 等欄位。 */
  intent?: (input: Record<string, unknown>) => Partial<IntentInput>;
}
export type ToolPolicies = Record<string, ToolPolicy>;

/** 原 execute 第二參數多出的欄位。 */
export interface AdrLedgerExecutionExtras {
  adrLedger: { attestHeaders: Record<string, string>; intent: RecordHandle };
}

export interface RecordEvent {
  tool: string;
  traceId: string | undefined;
  intent?: RecordHandle;
  result?: RecordHandle;
  blocked?: FailClosedError;
  error?: unknown;
}

export interface WrapOptions {
  sessionId?: string;
  /**
   * fail-closed 擋下時回給模型的工具結果。預設回傳 `{ blocked: true, reason, message }`（工具迴圈繼續，模型可改口）；
   * 要讓例外往外丟（AI SDK 會變成 tool-error），傳 `(e) => { throw e; }`。
   */
  onBlocked?: (e: FailClosedError, toolName: string) => unknown;
  onRecord?: (ev: RecordEvent) => void;
  /** 使用者原始輸入摘要（只雜湊）；預設取 messages 中最後一則 user 訊息文字。傳 null 不記。 */
  inputSummary?: ((options: { messages?: unknown[] }) => unknown) | null;
}

/** AI SDK tool 的最小形狀。 */
export interface AiToolLike {
  execute?: (input: any, options: any) => unknown;
  [k: string]: unknown;
}

const defaultBlocked = (e: FailClosedError) => ({
  blocked: true,
  reason: e.reason,
  message: 'evidence ledger unavailable; action NOT executed — tell the user a human will follow up',
});

/** 原 execute 內取得要帶給對方的 X-Attest-* 標頭。 */
export function attestHeadersOf(options: unknown): Record<string, string> {
  const x = (options as Partial<AdrLedgerExecutionExtras> | undefined)?.adrLedger;
  return x ? { ...x.attestHeaders } : {};
}

function lastUserText(messages: unknown[] | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n');
      if (t) return t;
    }
  }
  return undefined;
}

function isAsyncIterable(v: unknown): v is AsyncIterable<unknown> {
  return !!v && typeof (v as any)[Symbol.asyncIterator] === 'function';
}

/** 包一個工具。沒有 execute 的工具（由前端或供應商執行）無法在此記錄，原樣回傳。 */
export function withAdrLedgerTool<T extends AiToolLike>(name: string, tool: T, client: LedgerClient, policy: ToolPolicy, opts: WrapOptions = {}): T {
  const original = tool.execute;
  if (typeof original !== 'function') return tool;
  const { intent: mapper, ...cls } = policy;
  const execute = async (input: unknown, options: { toolCallId?: string; messages?: unknown[] } & Record<string, unknown>) => {
    const traceId = options?.toolCallId;
    const args = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : { input };
    const summary = opts.inputSummary === null ? undefined : opts.inputSummary ? opts.inputSummary(options ?? {}) : lastUserText(options?.messages);
    const intent: IntentInput = {
      ...cls,
      tool_name: name,
      parameters: args,
      ...(summary !== undefined ? { input_summary: summary } : {}),
      ...(traceId ? { trace_id: traceId } : {}),
      ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
      ...(mapper ? mapper(args) : {}),
    };
    try {
      const r = await recordedAction(client, intent, async (ih, headers) => {
        const out = await original.call(tool, input, { ...(options ?? {}), adrLedger: { attestHeaders: headers, intent: ih } });
        // 串流工具輸出：全部收完再記 result（記最後一個值），之後照原順序重播。
        if (isAsyncIterable(out)) {
          const chunks: unknown[] = [];
          for await (const c of out) chunks.push(c);
          return { __adrStream: chunks };
        }
        return out;
      }, { resultOf: (v: any) => (v && typeof v === 'object' && '__adrStream' in v ? (v.__adrStream as unknown[]).at(-1) : v) });
      opts.onRecord?.({ tool: name, traceId, intent: r.intent, result: r.result });
      const v = r.value as any;
      if (v && typeof v === 'object' && '__adrStream' in v) {
        const chunks = v.__adrStream as unknown[];
        return (async function* () {
          yield* chunks;
        })();
      }
      return v;
    } catch (e) {
      if (e instanceof FailClosedError) {
        opts.onRecord?.({ tool: name, traceId, intent: e.handle, result: e.blockedResult ?? undefined, blocked: e });
        return (opts.onBlocked ?? defaultBlocked)(e, name);
      }
      opts.onRecord?.({ tool: name, traceId, error: e });
      throw e;
    }
  };
  return { ...tool, execute } as T;
}

/**
 * 包一組 AI SDK tools（generateText／streamText 的 `tools`）。有 execute 而 policies 沒列到的工具直接報錯（不記錄就執行
 * 不安全）；沒有 execute 的工具原樣保留。
 */
export function withAdrLedger<TOOLS extends Record<string, AiToolLike>>(tools: TOOLS, client: LedgerClient, policies: ToolPolicies, opts: WrapOptions = {}): TOOLS {
  const missing = Object.entries(tools)
    .filter(([n, t]) => typeof t.execute === 'function' && !policies[n])
    .map(([n]) => n);
  if (missing.length) throw new Error(`withAdrLedger: no ToolPolicy for ${missing.join(', ')}`);
  return Object.fromEntries(Object.entries(tools).map(([n, t]) => [n, policies[n] ? withAdrLedgerTool(n, t, client, policies[n]!, opts) : t])) as TOOLS;
}
