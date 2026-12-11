// 高風險動作逐筆確認（規格 01 §7，v0.1.8 增補，只新增）。Python 版：adr_ledger.confirm.require_confirmation（行為相同）。
//
//   requireConfirmation(client, intent, run, { confirm })
//     1. action_class 屬需確認類別（預設 payment、order、delete）→ 依「實際要執行的參數」產生確認內容與綁定
//        （confirmationBinding，core），呼叫客戶提供的 confirm 回呼（顯示給使用者、等使用者按確認）；
//     2. 確認通過且畫面內容與執行參數相符 → recordIntent（明文 human_in_loop=approved_this_action、
//        approval_kind=ui_confirmation、error_correction_offered=confirm_step；確認紀錄進雜湊欄位 confirmation_*）
//        → run(…, confirmed.parameters) → recordResult；ADR Ledger 不可用時付款／刪除照 fail-closed 擋下（run 不會被呼叫）；
//     3. 拒絕、逾時、回呼丟例外、畫面內容與參數不符（含確認期間參數被改）→ **不執行**，照樣記 intent（確認結果）
//        與 result_status "not_executed"，拋 ActionNotConfirmedError。
//
// 確認不是授權（IETF draft-ietf-wimse-aims-00 §10.7）：確認紀錄不寫入「授權」群組
// （approver_id、grant_ref …），明文 approval_kind 用 ui_confirmation；客戶另有授權伺服器核發之 grant 時給
// approval_kind: 'authz_grant'（保留），grant 欄位照舊放 approval。

import { canonicalHash, confirmationBinding, confirmationContentProblems, CONFIRMATION_FIELDS, type ConfirmationOutcome } from '@adr-ledger/core';
import { ActionNotConfirmedError, FailClosedError, RecordInputError } from './errors.js';
import { recordedAction, type RecordedActionOutcome } from './hooks.js';
import { coerceNumbers } from './numbers.js';
import { withProviderIds } from './upstream.js';
import type { LedgerClient } from './client.js';
import type { ActionClass, ApprovalKind, HumanInLoop, IntentInput, RecordHandle } from './types.js';

/** 預設需逐筆確認之動作類別（客戶可改）。 */
export const DEFAULT_CONFIRM_ACTION_CLASSES: readonly ActionClass[] = ['payment', 'order', 'delete'];
/** 確認回呼預設等候上限（毫秒）。 */
export const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;

/** 交給確認回呼的請求。 */
export interface ConfirmationRequest {
  action_class: ActionClass;
  tool_name: string;
  /**
   * 建議顯示給使用者的內容（SDK 由實際參數產生）：action_class、tool_name、endpoint、amount、currency、counterparty（有者）＋summary。
   * 畫面若另行排版，請在決定中以 `shown` 回傳實際顯示的內容；金額、幣別、對象必須顯示且與此相同。
   */
  content: Record<string, unknown>;
  /** 將實際執行的參數（數字已依規則轉換之深拷貝，唯讀）。 */
  parameters: unknown;
  /** 送出確認請求的時間（SDK 時鐘，RFC 3339）。 */
  requested_at: string;
  trace_id?: string;
  session_id?: string;
}

/** 確認回呼的決定。回傳 boolean 等同 `{ approved }`。 */
export interface ConfirmationDecision {
  approved: boolean;
  /** 實際顯示給使用者的內容；省略＝照 request.content 顯示。 */
  shown?: Record<string, unknown>;
  /** 確認者識別（客戶自有代碼；只進雜湊欄位 confirmer_id）。 */
  confirmer_id?: string;
  /** 確認方式，例 `in_app_dialog`、`chat_reply`、`sms_otp`；省略用選項 method（預設 `callback`）。 */
  method?: string;
}

export type ConfirmCallback = (req: ConfirmationRequest) => ConfirmationDecision | boolean | Promise<ConfirmationDecision | boolean>;

export interface RequireConfirmationOptions<T> {
  confirm: ConfirmCallback;
  /** 需逐筆確認之 action_class（預設 payment、order、delete）。不在其中者照 recordedAction 處理、不呼叫回呼。 */
  actionClasses?: readonly ActionClass[];
  /** 等候確認上限（毫秒，預設 120000）；逾時＝未確認、不執行。 */
  timeoutMs?: number;
  /** 預設確認方式（決定中未給 method 時）。 */
  method?: string;
  /** 確認內容之摘要文字（顯示給使用者的一句話，例「訂 12/20 台北→台中高鐵 2 張」）。 */
  summary?: string;
  resultOf?: (value: T) => unknown;
  /** 提出此動作的模型回應物件；請求編號記入 intent（見 providerRequestIds）。 */
  providerResponse?: unknown;
}

/** 需確認類別之 human_in_loop／approval_kind 由 SDK 依確認結果填寫（approval_kind 給 authz_grant 者保留）。 */
export type ConfirmableIntentInput = Omit<IntentInput, 'human_in_loop' | 'approval_kind'> & {
  human_in_loop?: HumanInLoop;
  approval_kind?: ApprovalKind;
};

/** 寫入完整紀錄之確認欄位（雜湊欄位「確認」群組）。 */
export interface ConfirmationRecord {
  confirmation_outcome: ConfirmationOutcome;
  confirmation_method: string;
  confirmation_requested_at: string;
  confirmation_time: string;
  confirmer_id?: string;
  confirmation_content: Record<string, unknown>;
  confirmation_content_hash: string;
  confirmation_binding_hash: string;
  confirmation_error?: string;
}

export interface ConfirmedRun {
  /** 已確認的參數（唯讀深拷貝）：請以此執行，確保「執行的＝確認的＝記錄的」。 */
  parameters: unknown;
  confirmation: ConfirmationRecord | null;
}

export interface ConfirmedActionOutcome<T> extends RecordedActionOutcome<T> {
  /** 不需確認之類別為 null。 */
  confirmation: ConfirmationRecord | null;
}

const TIMEOUT = Symbol('confirmation-timeout');
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

/** 綁定所用之動作欄位（數字已轉換）。 */
function execFields(intent: ConfirmableIntentInput): Record<string, unknown> {
  return coerceNumbers({
    action_class: intent.action_class,
    tool_name: intent.tool_name,
    endpoint: intent.endpoint,
    amount: intent.amount,
    currency: intent.currency,
    counterparty: intent.counterparty,
    parameters: intent.parameters,
  }) as Record<string, unknown>;
}

const errText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);

/**
 * 高風險動作執行前取得使用者逐筆確認；確認紀錄寫入 intent 之雜湊欄位（confirmation_*），證明書與驗證器據以呈現。
 * 未確認一律不執行並拋 ActionNotConfirmedError；確認通過後 ADR Ledger 不可用時，fail-closed 類別照舊拋 FailClosedError。
 */
export async function requireConfirmation<T>(
  client: LedgerClient,
  intent: ConfirmableIntentInput,
  run: (intent: RecordHandle, attestHeaders: Record<string, string>, confirmed: ConfirmedRun) => Promise<T>,
  opts: RequireConfirmationOptions<T>,
): Promise<ConfirmedActionOutcome<T>> {
  if (typeof opts?.confirm !== 'function') throw new RecordInputError('requireConfirmation: opts.confirm (the confirmation callback) is required');
  const classes = opts.actionClasses ?? DEFAULT_CONFIRM_ACTION_CLASSES;
  const passOpts = { ...(opts.resultOf ? { resultOf: opts.resultOf } : {}), ...(opts.providerResponse !== undefined ? { providerResponse: opts.providerResponse } : {}) };

  if (!classes.includes(intent.action_class)) {
    if (intent.human_in_loop === undefined || intent.approval_kind === undefined) {
      throw new RecordInputError(`action_class ${intent.action_class} does not require confirmation: give human_in_loop and approval_kind`);
    }
    const r = await recordedAction(client, intent as IntentInput, (h, hdr) => run(h, hdr, { parameters: intent.parameters, confirmation: null }), passOpts);
    return { ...r, confirmation: null };
  }
  for (const f of Object.keys(intent.fields ?? {})) {
    if ((CONFIRMATION_FIELDS as readonly string[]).includes(f)) throw new RecordInputError(`fields.${f} is set by requireConfirmation`);
  }
  if (intent.approval_kind !== undefined && !['ui_confirmation', 'authz_grant', 'none'].includes(intent.approval_kind)) {
    // pre_approved_batch 與逐筆確認互斥；不默默改寫客戶的申報
    throw new RecordInputError(`approval_kind ${intent.approval_kind} conflicts with a per-action confirmation (use ui_confirmation, or authz_grant when an authorization server also issued a grant)`);
  }

  // 1. 由實際參數產生綁定與建議顯示內容（輸入不合規格 → RecordInputError，什麼都沒記、回呼不會被呼叫）
  const exec = deepFreeze(execFields(intent));
  const binding = confirmationBinding(exec);
  const bindingHash = canonicalHash(binding);
  const content: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(binding)) if (k !== 'parameters_hash') content[k] = v;
  if (opts.summary !== undefined) content.summary = opts.summary;
  const requestedAt = client.currentTime().toISOString();
  const req: ConfirmationRequest = deepFreeze({
    action_class: intent.action_class,
    tool_name: intent.tool_name,
    content: { ...content },
    parameters: exec.parameters,
    requested_at: requestedAt,
    ...(intent.trace_id !== undefined ? { trace_id: intent.trace_id } : {}),
    ...(intent.session_id !== undefined ? { session_id: intent.session_id } : {}),
  });

  // 2. 呼叫確認回呼（逾時、例外、回傳格式錯誤皆＝未確認）
  let outcome: ConfirmationOutcome;
  let shown: Record<string, unknown> = content;
  let method = opts.method ?? 'callback';
  let confirmerId: string | undefined;
  let error: string | undefined;
  let cause: unknown;
  const ms = opts.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => opts.confirm(req)),
      new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), ms);
      }),
    ]);
    if (raw === TIMEOUT) {
      outcome = 'timeout';
      error = `no decision within ${ms} ms`;
    } else {
      const d: ConfirmationDecision | undefined = typeof raw === 'boolean' ? { approved: raw } : isPlain(raw) && typeof raw.approved === 'boolean' ? raw : undefined;
      if (!d) {
        outcome = 'error';
        error = 'confirmation callback returned neither a boolean nor { approved: boolean }';
      } else {
        if (typeof d.method === 'string' && d.method) method = d.method;
        if (typeof d.confirmer_id === 'string' && d.confirmer_id) confirmerId = d.confirmer_id;
        if (d.shown !== undefined) {
          if (!isPlain(d.shown)) throw new RecordInputError('decision.shown must be an object');
          shown = coerceNumbers(d.shown) as Record<string, unknown>;
        }
        if (!d.approved) {
          outcome = 'rejected';
        } else {
          // 3. 綁定檢查：畫面內容 ↔ 執行參數；確認期間參數被改 → 不符
          const probs = confirmationContentProblems(shown, binding).map((p) =>
            p.kind === 'missing' ? `${p.field} not shown (executed ${p.executed})` : `${p.field} shown ${p.shown} but executed ${p.executed}`,
          );
          let live: string;
          try {
            live = canonicalHash(confirmationBinding(execFields(intent)));
          } catch (e) {
            live = `unhashable: ${errText(e)}`;
          }
          if (live !== bindingHash) probs.push('action parameters changed while waiting for confirmation');
          if (probs.length) {
            outcome = 'mismatch';
            error = probs.join('; ');
          } else {
            outcome = 'approved';
          }
        }
      }
    }
  } catch (e) {
    outcome = 'error';
    error = errText(e);
    cause = e;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const confirmation: ConfirmationRecord = {
    confirmation_outcome: outcome,
    confirmation_method: method,
    confirmation_requested_at: requestedAt,
    confirmation_time: client.currentTime().toISOString(),
    ...(confirmerId !== undefined ? { confirmer_id: confirmerId } : {}),
    confirmation_content: shown,
    confirmation_content_hash: canonicalHash(shown),
    confirmation_binding_hash: bindingHash,
    ...(error !== undefined ? { confirmation_error: error } : {}),
  };
  const keepGrant = intent.approval_kind === 'authz_grant';
  const approved = outcome === 'approved';
  const prepared: IntentInput = {
    ...(intent as IntentInput),
    human_in_loop: approved ? 'approved_this_action' : outcome === 'rejected' || outcome === 'mismatch' ? 'human_present' : 'none',
    approval_kind: keepGrant ? 'authz_grant' : approved ? 'ui_confirmation' : 'none',
    error_correction_offered: 'confirm_step',
    parameters: exec.parameters,
    fields: { ...(intent.fields ?? {}), ...confirmation },
  };

  if (approved) {
    const confirmed: ConfirmedRun = { parameters: exec.parameters, confirmation };
    const r = await recordedAction(client, prepared, (h, hdr) => run(h, hdr, confirmed), passOpts);
    return { ...r, confirmation };
  }

  // 未確認：不執行，照樣記錄（intent＋not_executed）。ADR Ledger 不可用時 fail-closed 類別之 recordIntent 已自動補 not_executed。
  let ih: RecordHandle | null = null;
  let rh: RecordHandle | null = null;
  try {
    ih = await client.recordIntent(withProviderIds(prepared, opts.providerResponse));
    rh = await client.recordResult(ih, { result_status: 'not_executed', error: `confirmation_${outcome}`, trace_id: intent.trace_id, session_id: intent.session_id });
  } catch (e) {
    if (!(e instanceof FailClosedError)) throw e;
    ih = e.handle;
    rh = e.blockedResult;
  }
  throw new ActionNotConfirmedError(
    `action ${intent.tool_name} (${intent.action_class}) was not confirmed (${outcome}${error ? `: ${error}` : ''}); it was NOT executed`,
    outcome as Exclude<ConfirmationOutcome, 'approved'>,
    ih,
    rh,
    error ?? outcome,
    cause,
  );
}
