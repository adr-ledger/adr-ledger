// LangChain callback handler（只觀察、不能擋）：從 handleToolStart／End／Error 記 intent／result。
//
// 與 withAdrLedger 的差別：callback 是 LangChain 事後通知，工具照樣執行——ADR Ledger 不可用時**擋不下**付款等高風險動作，
// 也拿不到收據標頭帶給對方。所以本 handler 要求 LedgerClient 對所列工具的 action_class 皆為 fail-open
// （LedgerClient.open({ failPolicy: { payment: 'open', … } })），否則建構時就報錯，避免記下「未執行」但實際已執行的紀錄。
// 要擋、要收據回寫動作，用 withAdrLedger／wrapTools。
//
// 不繼承 @langchain/core 的 BaseCallbackHandler（執行期不 import）：LangChain 對沒有 `name` 的物件以
// BaseCallbackHandler.fromMethods 包裝，複製自身屬性——所以方法寫成實例屬性（箭頭函式），並設 awaitHandlers＝true，
// intent 在工具執行前寫進原文庫（送件順序與動作先後一致）。
import type { LedgerClient, RecordHandle } from '@adr-ledger/sdk';
import { argsObject, buildIntent, type ToolPolicies } from './policy.js';
import type { RecordEvent } from './tool.js';

export interface CallbackOptions {
  sessionId?: string;
  /** 沒列在 policies 的工具：'skip'（不記，預設）或 'error'（拋錯，LangChain 只會印警告）。 */
  unknownTool?: 'skip' | 'error';
  onRecord?: (ev: RecordEvent) => void;
}

interface Pending {
  tool: string;
  traceId: string | undefined;
  intent: RecordHandle;
  sessionId?: string;
}

export class AdrLedgerCallbackHandler {
  /** LangChain：等本 handler 做完才繼續（intent 先於工具執行寫入）。 */
  readonly awaitHandlers = true;
  /** LangChain：本 handler 出錯不影響工具（觀察模式）。 */
  readonly raiseError = false;
  readonly ignoreLLM = true;
  readonly ignoreChain = true;
  readonly ignoreRetriever = true;
  readonly ignoreAgent = false;
  readonly ignoreCustomEvent = true;
  /** 背景記錄失敗的錯誤（觀察模式不往外丟）。 */
  readonly errors: unknown[] = [];
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly client: LedgerClient,
    private readonly policies: ToolPolicies,
    private readonly opts: CallbackOptions = {},
  ) {
    const closed = Object.entries(policies).filter(([, p]) => client.failModeFor(p.action_class) === 'closed');
    if (closed.length) {
      throw new Error(
        `AdrLedgerCallbackHandler only observes and cannot block a tool; these tools are fail-closed in the client's failPolicy: ${closed
          .map(([n, p]) => `${n}(${p.action_class})`)
          .join(', ')}. Use withAdrLedger()/wrapTools() to block, or open the client with failPolicy { ${[...new Set(closed.map(([, p]) => p.action_class))].map((c) => `${c}: 'open'`).join(', ')} } for observe-only recording.`,
      );
    }
  }

  handleToolStart = async (
    tool: { id?: string[]; name?: string; kwargs?: { name?: string } },
    input: string,
    runId: string,
    _parentRunId?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): Promise<void> => {
    const name = runName ?? tool?.name ?? tool?.kwargs?.name ?? tool?.id?.at(-1) ?? 'unknown_tool';
    const policy = this.policies[name];
    if (!policy) {
      if (this.opts.unknownTool === 'error') throw new Error(`AdrLedgerCallbackHandler: no ToolPolicy for ${name}`);
      return;
    }
    try {
      const intent = await this.client.recordIntent(buildIntent(name, policy, argsObject(input), { traceId: toolCallId, sessionId: this.opts.sessionId }));
      this.pending.set(runId, { tool: name, traceId: toolCallId, intent, sessionId: this.opts.sessionId });
    } catch (e) {
      this.errors.push(e);
      this.opts.onRecord?.({ tool: name, traceId: toolCallId, error: e });
    }
  };

  handleToolEnd = async (output: unknown, runId: string): Promise<void> => {
    const p = this.pending.get(runId);
    if (!p) return;
    this.pending.delete(runId);
    try {
      const result = await this.client.recordResult(p.intent, { result_status: 'success', result: toolOutputValue(output), trace_id: p.traceId, session_id: p.sessionId });
      this.opts.onRecord?.({ tool: p.tool, traceId: p.traceId, intent: p.intent, result });
    } catch (e) {
      this.errors.push(e);
    }
  };

  handleToolError = async (err: unknown, runId: string): Promise<void> => {
    const p = this.pending.get(runId);
    if (!p) return;
    this.pending.delete(runId);
    try {
      const result = await this.client.recordResult(p.intent, { result_status: 'failure', error: String((err as Error)?.message ?? err), trace_id: p.traceId, session_id: p.sessionId });
      this.opts.onRecord?.({ tool: p.tool, traceId: p.traceId, intent: p.intent, result, error: err });
    } catch (e) {
      this.errors.push(e);
    }
  };
}

/** ToolMessage（或其序列化）→ 內容；其他值原樣。 */
function toolOutputValue(output: unknown): unknown {
  if (output && typeof output === 'object') {
    const o = output as { content?: unknown; kwargs?: { content?: unknown } };
    if ('content' in o) return o.content;
    if (o.kwargs && 'content' in o.kwargs) return o.kwargs.content;
  }
  return output;
}
