// 工具的明文分類（導入方決定一次）＋由工具參數補 intent 欄位。與 SDK 的 IntentInput 同一組欄位，不另立格式。
import type { IntentInput } from '@adr-ledger/sdk';

/**
 * 每個工具一份：`action_class`／`risk_tier`／`human_in_loop`／`approval_kind` 為 ADR Ledger 看得到的明文分類
 * （付款、寄信等 fail-closed／fail-open 依 SDK 的 failPolicy 判斷）；`intent(args)` 可由工具參數補上 amount、currency、
 * counterparty、endpoint 等欄位（雜湊欄位，ADR Ledger 看不到原值）。
 */
export interface ToolPolicy extends Pick<IntentInput, 'action_class' | 'risk_tier' | 'human_in_loop' | 'approval_kind' | 'error_correction_offered'> {
  intent?: (args: Record<string, unknown>) => Partial<IntentInput>;
}

export type ToolPolicies = Record<string, ToolPolicy>;

/** 由分類＋工具呼叫組出 SDK 的 IntentInput。 */
export function buildIntent(
  toolName: string,
  policy: ToolPolicy,
  args: Record<string, unknown>,
  extra: { traceId?: string; sessionId?: string; inputSummary?: unknown },
): IntentInput {
  const { intent: mapper, ...cls } = policy;
  return {
    ...cls,
    tool_name: toolName,
    parameters: args,
    ...(extra.inputSummary !== undefined ? { input_summary: extra.inputSummary } : {}),
    ...(extra.traceId ? { trace_id: extra.traceId } : {}),
    ...(extra.sessionId ? { session_id: extra.sessionId } : {}),
    ...(mapper ? mapper(args) : {}),
  };
}

/** 工具參數可能是字串（LangChain 單一字串工具）；統一成物件記錄。 */
export function argsObject(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>;
  if (typeof input === 'string') {
    try {
      const v = JSON.parse(input);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* plain string */
    }
  }
  return { input };
}
