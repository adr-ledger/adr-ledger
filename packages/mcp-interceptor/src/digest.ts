// Content digests and reconcile fields shared by BOTH writers (the agent's SDK code and the interceptor).
// They must hash the same normalized view of a call / outcome, otherwise every pair shows content_mismatch.
import { reconcileTag } from '@adr-ledger/core';
import { contentHash } from '@adr-ledger/sdk';

/** MCP `_meta` key carrying a caller-chosen trace id (e.g. the model's tool_use id) end to end. */
export const TRACE_META_KEY = 'dev.adr-ledger/trace_id';

/**
 * E2: MCP `_meta` key carrying the raw user input that led to this tool call (optional). The interceptor passes it to
 * its LedgerClient as the intent's `input_summary` — the SDK rule applies unchanged: always hashed into
 * input_summary_hash; kept under ext.input_summary of the full record (and so inside the adr-escrow/3 original) only
 * while the client's includeRawInput is true (default). A never receives it in clear.
 */
export const INPUT_SUMMARY_META_KEY = 'dev.adr-ledger/input_summary';

export type McpOutcome =
  | { kind: 'result'; result: { content?: unknown; structuredContent?: unknown; isError?: boolean; [k: string]: unknown } }
  | { kind: 'error'; error: { code: number; message: string; data?: unknown } };

/** Digest of the call as requested: tool name + arguments (missing arguments = {}). */
export function mcpCallDigest(toolName: string, args: unknown): string {
  return contentHash({ tool_name: toolName, arguments: args ?? {} });
}

/**
 * Digest of the outcome. Only the semantically relevant parts (content, structuredContent, isError, or the
 * JSON-RPC error code + message) so that the client-side (schema-parsed) and server-side views agree.
 */
export function mcpOutcomeDigest(o: McpOutcome): string {
  if (o.kind === 'error') return contentHash({ kind: 'error', code: o.error.code, message: normalizeErrorMessage(o.error.message) });
  const r = o.result;
  return contentHash({ kind: 'result', isError: r.isError === true, content: r.content ?? [], structuredContent: r.structuredContent ?? null });
}

export interface ReconcileFields {
  trace_id: string;
  reconcile_tag?: string;
  ext: { adr_reconcile: { content_digest: string } };
}

/** Fields to spread into recordIntent (SDK side) for an MCP tool call; tag only when a key is given. */
export function reconcileFieldsForCall(key: Uint8Array | undefined, traceId: string, toolName: string, args: unknown): ReconcileFields {
  const d = mcpCallDigest(toolName, args);
  return { trace_id: traceId, ...(key ? { reconcile_tag: reconcileTag(key, traceId, d) } : {}), ext: { adr_reconcile: { content_digest: d } } };
}

/** Fields to spread into recordResult (SDK side) for the outcome of an MCP tool call. */
export function reconcileFieldsForOutcome(key: Uint8Array | undefined, traceId: string, outcome: McpOutcome): ReconcileFields {
  const d = mcpOutcomeDigest(outcome);
  return { trace_id: traceId, ...(key ? { reconcile_tag: reconcileTag(key, traceId, d) } : {}), ext: { adr_reconcile: { content_digest: d } } };
}

/** Merges reconcile fields into an SDK input object (keeps the caller's own ext entries). */
export function withReconcile<T extends object>(
  input: T,
  f: ReconcileFields,
): T & { trace_id: string; reconcile_tag?: string; ext: Record<string, unknown> } {
  const own = (input as { ext?: Record<string, unknown> }).ext ?? {};
  return { ...input, trace_id: f.trace_id, ...(f.reconcile_tag ? { reconcile_tag: f.reconcile_tag } : {}), ext: { ...own, ...f.ext } };
}

/** Normalizes anything thrown by an MCP call into an outcome. */
export function errorOutcome(e: unknown): McpOutcome {
  const x = e as { code?: unknown; message?: unknown; data?: unknown };
  const code = typeof x?.code === 'number' ? x.code : -32603;
  const message = normalizeErrorMessage(typeof x?.message === 'string' ? x.message : String(e));
  return { kind: 'error', error: { code, message, ...(x?.data !== undefined ? { data: x.data } : {}) } };
}

/**
 * McpError formats its message as "MCP error <code>: <message>", and the TS SDK puts that formatted text on
 * the wire, so a client sees the prefix once or twice depending on where the error was thrown. Strip all.
 */
export function normalizeErrorMessage(m: string): string {
  return m.replace(/^(MCP error -?\d+: )+/, '');
}
