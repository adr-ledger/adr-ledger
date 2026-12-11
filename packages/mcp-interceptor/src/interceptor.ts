// McpLedgerInterceptor — the second write path for MCP tools/call .
//
// It owns its OWN LedgerClient (own agent_id, signing key / signer_key_id and original store), separate
// from the agent's SDK client. For each tools/call it records an intent BEFORE forwarding (fail-closed
// classes are blocked when ADR Ledger is unavailable — the tool is not executed) and a result AFTER the response
// (tool results, isError results and JSON-RPC errors alike; results are always fail-open).
//
// Every record carries ext.adr_recorder = RECORDER_MARK so original bundles, certificates  and the
// verifier can label it: "second write path, same environment as the audited party, limited independence".

import { randomUUID } from 'node:crypto';
import { reconcileTag } from '@adr-ledger/core';
import {
  effectiveFailPolicy,
  FailClosedError,
  type ActionClass,
  type FailPolicy,
  type LedgerClient,
  type RecordHandle,
} from '@adr-ledger/sdk';
import { INPUT_SUMMARY_META_KEY, mcpCallDigest, mcpOutcomeDigest, normalizeErrorMessage, TRACE_META_KEY, type McpOutcome } from './digest.js';
import {
  classifyTools,
  DEFAULT_UNCLASSIFIED_POLICY,
  formatClassification,
  resolvePolicy,
  type ResolvedPolicy,
  type ToolClassification,
  type ToolPolicyInput,
  type UnclassifiedPolicy,
} from './policy.js';

export const INTERCEPTOR_VERSION = 'mcp-interceptor/0.1.0';
/** JSON-RPC error code returned when the interceptor blocks a call (server-defined range). */
export const BLOCKED_ERROR_CODE = -32050;

export type InterceptorPosition = 'client' | 'server' | 'proxy';

/** Label carried by every interceptor record (hashed field ext.adr_recorder). the tenant console / verifier display it. */
export function recorderMark(position: InterceptorPosition) {
  return {
    kind: 'mcp_interceptor',
    write_path: 'second_writer',
    environment: 'audited_party',
    independence: 'limited',
    position,
    version: INTERCEPTOR_VERSION,
    statement_zh: '第二寫入路徑（MCP 攔截器）：與被稽核方同一環境運行，獨立性有限；與 SDK 紀錄對帳只能顯示兩條寫入路徑是否一致，不證明所有動作皆有紀錄。',
    statement_en:
      "Second write path (MCP interceptor) running in the audited party's own environment; independence is limited. Agreement with the SDK records shows the two write paths are consistent, not that every action was recorded.",
  } as const;
}

export interface InterceptorEvent {
  type: 'intent_recorded' | 'result_recorded' | 'blocked' | 'record_error' | 'tool_classification';
  tool_name: string;
  trace_id: string;
  record_hash?: string;
  status?: RecordHandle['status'];
  detail?: string;
  /**
   * E2: why ADR Ledger refused / has not yet accepted the record, as noted by the LedgerClient (e.g. "422 escrow_required",
   * "422 escrow_hash_mismatch", "503 …"). Set on record_error and blocked events when known.
   */
  ledger_error?: string;
  /** tool_classification only: how each listed tool will be treated (confirm, then pin it in `tools`). */
  classification?: ToolClassification[];
}

export interface McpInterceptorOptions {
  /** A LedgerClient dedicated to the interceptor (own agentId / signer / storePath). Never the agent's SDK client. */
  ledger: LedgerClient;
  position: InterceptorPosition;
  /** Tenant reconcile key (≥32 bytes, never sent to ADR Ledger). When set, records carry reconcile_tag (tenant must enable it at ADR Ledger). */
  reconcileKey?: Uint8Array;
  /** Tool name -> action class / policy. Unlisted tools fall back to `classify`, then name heuristics. */
  tools?: Record<string, ToolPolicyInput>;
  classify?: (toolName: string, args: unknown) => ToolPolicyInput | undefined;
  /** Mirror of the failPolicy given to `ledger` (decides blocking when the local store itself fails). */
  failPolicy?: FailPolicy;
  /**
   * Tools that the table, the classifier and the name heuristics all fail to classify (action_class "other"
   * by heuristic). 'closed' (default): treated as fail-closed — blocked when the intent cannot be delivered
   * to ADR Ledger, whatever failPolicy.other says. 'open': follow failPolicy.other. To let a specific tool run
   * fail-open, list it in `tools` (e.g. `{ get_weather: 'other' }`) after checking the start-up classification.
   */
  unclassifiedPolicy?: UnclassifiedPolicy;
  /** Recorded once in the interceptor's config record. */
  config?: { tool_manifest?: unknown; authorization_scope?: unknown; capture_policy?: unknown };
  onEvent?: (e: InterceptorEvent) => void;
}

export interface CallInfo {
  tool_name: string;
  arguments?: unknown;
  /** JSON-RPC id of the tools/call request (when visible at this position). */
  request_id?: string | number;
  session_id?: string;
  /** Request params._meta (a caller-provided trace id under TRACE_META_KEY wins). */
  meta?: Record<string, unknown>;
  /** Explicit trace id (overrides meta / request id). */
  trace_id?: string;
  /**
   * E2: raw user input behind this call (overrides meta[INPUT_SUMMARY_META_KEY]). Same rule as the SDK's intent
   * `input_summary`: hashed always; raw copy in ext.input_summary only with includeRawInput (default true).
   */
  input_summary?: unknown;
}

/** E2: the input summary of a call: explicit > _meta[INPUT_SUMMARY_META_KEY] > none. */
export function resolveInputSummary(c: CallInfo): unknown {
  if (c.input_summary !== undefined) return c.input_summary;
  return c.meta?.[INPUT_SUMMARY_META_KEY];
}

/** E2: a hint appended to escrow-related refusals so operators know what to fix. */
function escrowHint(err: string | undefined): string | undefined {
  if (!err) return undefined;
  if (err.includes('escrow_required')) return `${err} (this tenant requires adr-escrow/3: configure \`custody\` on the interceptor's LedgerClient)`;
  if (/escrow_(hash_mismatch|mismatch|layer_key_unknown)/.test(err) || (err.startsWith('422 schema_invalid') && err.includes('escrow')))
    return `${err} (the escrow sent with the record was refused; check the custody keys against GET /v1/public/escrow-layer-keys)`;
  return err;
}

export interface Ticket {
  blocked: false;
  trace_id: string;
  call: CallInfo;
  policy: ResolvedPolicy;
  intent: RecordHandle | null;
}
export interface Blocked {
  blocked: true;
  trace_id: string;
  reason: 'fail_closed' | 'record_error';
  detail: string;
  intent: RecordHandle | null;
  /** JSON-RPC error object to return to the caller instead of executing the tool. */
  error: { code: number; message: string; data: Record<string, unknown> };
}

/** Trace id resolution: explicit > _meta[TRACE_META_KEY] > "mcp:<session|->:<request id>" > generated. */
export function resolveTraceId(c: CallInfo): string {
  if (c.trace_id) return c.trace_id;
  const m = c.meta?.[TRACE_META_KEY];
  if (typeof m === 'string' && m.length > 0 && m.length <= 512) return m;
  if (c.request_id !== undefined) return `mcp:${c.session_id ?? '-'}:${String(c.request_id)}`;
  return `mcp-gen:${randomUUID()}`;
}

export class McpLedgerInterceptor {
  readonly mark: ReturnType<typeof recorderMark>;
  private readonly failPolicy: Record<ActionClass, 'closed' | 'open'>;
  private readonly unclassifiedPolicy: UnclassifiedPolicy;
  private readonly reported = new Set<string>();

  private constructor(private readonly o: McpInterceptorOptions) {
    this.mark = recorderMark(o.position);
    this.failPolicy = effectiveFailPolicy(o.failPolicy);
    this.unclassifiedPolicy = o.unclassifiedPolicy ?? DEFAULT_UNCLASSIFIED_POLICY;
    if (this.unclassifiedPolicy !== 'closed' && this.unclassifiedPolicy !== 'open') {
      throw new Error('unclassifiedPolicy must be "closed" or "open"');
    }
    if (o.reconcileKey && o.reconcileKey.length < 32) throw new Error('reconcileKey must be at least 32 bytes');
  }

  /** Creates the interceptor and records its config (tool table, capture policy, recorder label). */
  static async create(o: McpInterceptorOptions): Promise<McpLedgerInterceptor> {
    const ic = new McpLedgerInterceptor(o);
    const cfg = await o.ledger.recordConfig({
      tool_manifest: o.config?.tool_manifest ?? {
        interceptor: INTERCEPTOR_VERSION,
        tool_policies: o.tools ?? {},
        heuristics: 'name-words-v2',
        unclassified_policy: ic.unclassifiedPolicy,
      },
      capture_policy: o.config?.capture_policy ?? {
        scope: 'mcp tools/call',
        records: ['intent before forwarding', 'result after response (tool result, isError, JSON-RPC error)'],
        reconcile_tag: o.reconcileKey ? 'on' : 'off',
      },
      authorization_scope: o.config?.authorization_scope,
      ext: { adr_recorder: ic.mark },
    });
    if (cfg.status === 'rejected') {
      // E2: e.g. 422 escrow_required when the service requires custody and this LedgerClient has none — say so at start-up.
      const err = escrowHint(ic.ledgerError(cfg.record_hash));
      ic.emit({ type: 'record_error', tool_name: '*', trace_id: '-', record_hash: cfg.record_hash, status: cfg.status, detail: `config record rejected by ADR Ledger: ${err ?? 'rejected'}`, ledger_error: err });
    }
    return ic;
  }

  get ledger(): LedgerClient {
    return this.o.ledger;
  }

  /** How each tool name would be classified and whether it is fail-closed (no event, no side effect). */
  classify(toolNames: readonly string[]): ToolClassification[] {
    return classifyTools(toolNames, {
      tools: this.o.tools,
      classify: this.o.classify,
      failPolicy: this.failPolicy,
      unclassifiedPolicy: this.unclassifiedPolicy,
    });
  }

  /**
   * Called with the server's tool list (the adapters do this on every tools/list response). Emits one
   * `tool_classification` event per distinct list so the operator can confirm the heuristic classes; the
   * detail is a printable table. Returns the classification.
   */
  reportToolList(toolNames: readonly string[]): ToolClassification[] {
    const rows = this.classify(toolNames);
    const key = [...toolNames].sort().join('\u0000');
    if (!this.reported.has(key)) {
      this.reported.add(key);
      const unc = rows.filter((r) => r.unclassified).length;
      this.emit({
        type: 'tool_classification',
        tool_name: '*',
        trace_id: '-',
        classification: rows,
        detail: `${rows.length} tools, ${unc} unclassified (unclassifiedPolicy=${this.unclassifiedPolicy})\n${formatClassification(rows)}`,
      });
    }
    return rows;
  }

  private ledgerError(recordHash: string | undefined): string | undefined {
    if (!recordHash) return undefined;
    const l = this.o.ledger as LedgerClient & { lastError?: (h: string) => string | null };
    return (typeof l.lastError === 'function' ? l.lastError(recordHash) : null) ?? undefined;
  }

  private closedFor(policy: ResolvedPolicy): boolean {
    return this.failPolicy[policy.action_class] === 'closed' || (policy.unclassified && this.unclassifiedPolicy === 'closed');
  }

  private emit(e: InterceptorEvent): void {
    try {
      this.o.onEvent?.(e);
    } catch {
      /* listener errors never affect the call */
    }
  }

  private mcpExt(c: CallInfo) {
    return {
      method: 'tools/call',
      ...(c.request_id !== undefined ? { request_id: String(c.request_id) } : {}),
      ...(c.session_id ? { session_id: c.session_id } : {}),
      position: this.o.position,
    };
  }

  /** Before forwarding a tools/call. Returns a ticket, or a Blocked decision (do NOT execute the tool). */
  async begin(c: CallInfo): Promise<Ticket | Blocked> {
    const trace = resolveTraceId(c);
    const policy = resolvePolicy(c.tool_name, c.arguments, this.o.tools, this.o.classify);
    const digest = mcpCallDigest(c.tool_name, c.arguments);
    const inputSummary = resolveInputSummary(c);
    try {
      const h = await this.o.ledger.recordIntent({
        action_class: policy.action_class,
        risk_tier: policy.risk_tier,
        human_in_loop: policy.human_in_loop,
        approval_kind: policy.approval_kind,
        tool_name: c.tool_name,
        parameters: c.arguments ?? {},
        trace_id: trace,
        session_id: c.session_id,
        ...(inputSummary !== undefined ? { input_summary: inputSummary } : {}),
        ...(this.o.reconcileKey ? { reconcile_tag: reconcileTag(this.o.reconcileKey, trace, digest) } : {}),
        ext: { adr_recorder: this.mark, adr_reconcile: { content_digest: digest }, mcp: this.mcpExt(c), policy_source: policy.source },
      });
      this.emit({ type: 'intent_recorded', tool_name: c.tool_name, trace_id: trace, record_hash: h.record_hash, status: h.status });
      if (h.status === 'rejected') {
        // E2: a refused intent is NOT evidence (no receipt, no escrow at ADR Ledger). Never report it as recorded.
        const err = escrowHint(this.ledgerError(h.record_hash));
        this.emit({ type: 'record_error', tool_name: c.tool_name, trace_id: trace, record_hash: h.record_hash, status: h.status, detail: `intent rejected by ADR Ledger: ${err ?? 'rejected'}`, ledger_error: err });
      }
      if (h.status !== 'submitted' && this.closedFor(policy)) {
        // Only reachable for unclassified tools (the ledger client treats "other" per its own failPolicy, usually
        // open): apply fail-closed here — the tool is not executed, and a not_executed result is recorded like
        // the SDK does for its own fail-closed classes (untagged; queued until ADR Ledger is back).
        const reason = h.status === 'rejected' ? 'rejected' : 'unavailable';
        const detail = `fail_closed:${reason}`;
        if (reason !== 'rejected') {
          try {
            await this.o.ledger.recordResult(h, {
              result_status: 'not_executed',
              error: `ledger_${reason}_fail_closed_unclassified`,
              trace_id: trace,
              session_id: c.session_id,
              ext: { adr_recorder: this.mark, mcp: this.mcpExt(c) },
            });
          } catch (re) {
            this.emit({ type: 'record_error', tool_name: c.tool_name, trace_id: trace, detail: `not_executed result: ${(re as Error)?.message ?? String(re)}` });
          }
        }
        const lerr = escrowHint(this.ledgerError(h.record_hash));
        this.emit({ type: 'blocked', tool_name: c.tool_name, trace_id: trace, record_hash: h.record_hash, detail, ...(lerr ? { ledger_error: lerr } : {}) });
        return this.blockedDecision(c, policy, trace, 'fail_closed', detail, h, lerr);
      }
      return { blocked: false, trace_id: trace, call: c, policy, intent: h };
    } catch (e) {
      const closed = e instanceof FailClosedError || this.closedFor(policy);
      const detail = e instanceof FailClosedError ? `fail_closed:${e.reason}` : `record_error:${(e as Error)?.message ?? String(e)}`;
      if (!closed) {
        // fail-open class and the interceptor's own store failed: the call proceeds unrecorded (visible as sdk_only).
        this.emit({ type: 'record_error', tool_name: c.tool_name, trace_id: trace, detail });
        return { blocked: false, trace_id: trace, call: c, policy, intent: null };
      }
      const intent = e instanceof FailClosedError ? e.handle : null;
      const lerr = escrowHint(this.ledgerError(intent?.record_hash));
      this.emit({ type: 'blocked', tool_name: c.tool_name, trace_id: trace, record_hash: intent?.record_hash, detail, ...(lerr ? { ledger_error: lerr } : {}) });
      return this.blockedDecision(c, policy, trace, e instanceof FailClosedError ? 'fail_closed' : 'record_error', detail, intent, lerr);
    }
  }

  private blockedDecision(
    c: CallInfo,
    policy: ResolvedPolicy,
    trace: string,
    reason: Blocked['reason'],
    detail: string,
    intent: RecordHandle | null,
    ledgerError?: string,
  ): Blocked {
    const why = policy.unclassified
      ? `unclassified tool (action_class other by heuristic) is fail-closed under unclassifiedPolicy=closed`
      : `${policy.action_class} is fail-closed`;
    return {
      blocked: true,
      trace_id: trace,
      reason,
      detail,
      intent,
      error: {
        code: BLOCKED_ERROR_CODE,
        message: `ADR Ledger interceptor blocked ${c.tool_name}: ${why} and the call could not be recorded (${detail})`,
        data: {
          adr_ledger: 'blocked',
          reason: detail,
          action_class: policy.action_class,
          trace_id: trace,
          ...(policy.unclassified ? { unclassified: true } : {}),
          ...(ledgerError ? { ledger_error: ledgerError } : {}),
        },
      },
    };
  }

  /** After the response. Never throws (results are fail-open; failures surface via onEvent). */
  async end(t: Ticket, outcome: McpOutcome): Promise<RecordHandle | null> {
    if (!t.intent) return null;
    const digest = mcpOutcomeDigest(outcome);
    const isFailure = outcome.kind === 'error' || outcome.result.isError === true;
    try {
      const h = await this.o.ledger.recordResult(t.intent, {
        result_status: isFailure ? 'failure' : 'success',
        result: outcome.kind === 'result' ? outcome.result : { jsonrpc_error: outcome.error },
        ...(outcome.kind === 'error' ? { error: `mcp_error ${outcome.error.code}: ${normalizeErrorMessage(outcome.error.message)}` } : {}),
        trace_id: t.trace_id,
        session_id: t.call.session_id,
        ...(this.o.reconcileKey ? { reconcile_tag: reconcileTag(this.o.reconcileKey, t.trace_id, digest) } : {}),
        ext: { adr_recorder: this.mark, adr_reconcile: { content_digest: digest }, mcp: this.mcpExt(t.call) },
      });
      this.emit({ type: 'result_recorded', tool_name: t.call.tool_name, trace_id: t.trace_id, record_hash: h.record_hash, status: h.status });
      if (h.status === 'rejected') {
        const err = escrowHint(this.ledgerError(h.record_hash));
        this.emit({ type: 'record_error', tool_name: t.call.tool_name, trace_id: t.trace_id, record_hash: h.record_hash, status: h.status, detail: `result rejected by ADR Ledger: ${err ?? 'rejected'}`, ledger_error: err });
      }
      return h;
    } catch (e) {
      this.emit({ type: 'record_error', tool_name: t.call.tool_name, trace_id: t.trace_id, detail: `result: ${(e as Error)?.message ?? String(e)}` });
      return null;
    }
  }
}
