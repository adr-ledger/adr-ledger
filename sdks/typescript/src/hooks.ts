// Framework-neutral hook: record intent -> run the action -> record result. Tool loops (Anthropic
// tool_use, OpenAI tool_calls, MCP tools/call) wrap each tool execution with recordedAction().
import { FailClosedError } from './errors.js';
import type { LedgerClient } from './client.js';
import type { IntentInput, RecordHandle } from './types.js';
import { withProviderIds } from './upstream.js';

export interface RecordedActionOutcome<T> {
  value: T;
  intent: RecordHandle;
  result: RecordHandle;
}

/**
 * 1. recordIntent(intent) — throws FailClosedError for fail-closed classes when ADR Ledger is unavailable
 *    (the action is NOT run);
 * 2. run(intentHandle, attestHeaders) — the action itself; pass the headers to the counterparty;
 * 3. recordResult(success | failure with the error message) — the action's own error is re-thrown.
 *
 * v0.1.8：`opts.providerResponse` ＝ 提出這個工具呼叫的模型回應物件（例 Anthropic `messages.create` 的回傳值）；
 * 其請求編號自動記入 intent 之 provider_request_id／provider_response_id（intent 已自行給值者不覆蓋）。
 */
export async function recordedAction<T>(
  client: LedgerClient,
  intent: IntentInput,
  run: (intent: RecordHandle, attestHeaders: Record<string, string>) => Promise<T>,
  opts: { resultOf?: (value: T) => unknown; providerResponse?: unknown } = {},
): Promise<RecordedActionOutcome<T>> {
  const ih = await client.recordIntent(withProviderIds(intent, opts.providerResponse));
  let value: T;
  try {
    value = await run(ih, client.attestHeaders(ih));
  } catch (e) {
    await client.recordResult(ih, { result_status: 'failure', error: String((e as Error)?.message ?? e), trace_id: intent.trace_id, session_id: intent.session_id });
    throw e;
  }
  const result = await client.recordResult(ih, {
    result_status: 'success',
    result: opts.resultOf ? opts.resultOf(value) : value,
    trace_id: intent.trace_id,
    session_id: intent.session_id,
  });
  return { value, intent: ih, result };
}

export { FailClosedError };
