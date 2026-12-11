// 逐筆確認（高風險動作執行前，由使用者在介面上確認）與上游請求編號（規格 v0.1.8 增補，01 §7、§8）。只新增。
//
// 確認只是「使用者在介面上按了確認」，不是授權：、IETF draft-ietf-wimse-aims-00 §10.7
// （"the agent MUST NOT treat local UI confirmation alone as sufficient authorization"）。因此確認紀錄放在獨立的
// 「確認」雜湊欄位群組（confirmation_*），不寫入「授權」群組（approver_id、grant_ref …）；明文只用既有列舉
// approval_kind = "ui_confirmation"、human_in_loop、error_correction_offered = "confirm_step" 申報。
//
// 綁定（防「確認的和執行的不同」）：確認當下由實際要執行的參數算出 binding，其雜湊存於 confirmation_binding_hash；
// 顯示給使用者的內容存於 confirmation_content（及其雜湊）。驗證器持有原文時重算 binding，比對：
//   ① confirmation_content_hash = canonicalHash(confirmation_content)
//   ② confirmation_binding_hash = canonicalHash(confirmationBinding(紀錄中實際執行之參數))
//   ③ 確認內容所列之金額、幣別、對象等與 binding 相同（金額、幣別、對象若有，畫面必須顯示）
// SDK（TS／Python）、驗證器、證明書共用本檔規則；Python 版 adr_ledger.confirmation 逐位元相同（sdks/testdata/cross-lang.json）。

import { sha256Hex } from './hash.js';
import { canonicalize, canonicalizeToString } from './jcs.js';

/** 確認結果（雜湊欄位 confirmation_outcome）。只有 approved 會執行動作；其餘一律不執行，且照樣記錄。 */
export const CONFIRMATION_OUTCOMES = ['approved', 'rejected', 'timeout', 'error', 'mismatch'] as const;
export type ConfirmationOutcome = (typeof CONFIRMATION_OUTCOMES)[number];

/** 綁定之動作欄位（雜湊欄位，皆在完整紀錄頂層）；另加 parameters_hash。 */
export const CONFIRMATION_BOUND_FIELDS = ['action_class', 'tool_name', 'endpoint', 'amount', 'currency', 'counterparty'] as const;
/** 動作有這些欄位時，確認畫面內容必須列出（且值相同）。 */
export const CONFIRMATION_REQUIRED_DISPLAY = ['amount', 'currency', 'counterparty'] as const;

/** 「確認」群組之雜湊欄位名（v0.1.8）。 */
export const CONFIRMATION_FIELDS = [
  'confirmation_outcome',
  'confirmation_method',
  'confirmation_requested_at',
  'confirmation_time',
  'confirmer_id',
  'confirmation_content',
  'confirmation_content_hash',
  'confirmation_binding_hash',
  'confirmation_error',
] as const;

/**
 * v2 使用者端收據（確認按鈕移入 ADR Ledger iframe）預留之名稱——**保留，未啟用**（spec 01 §7.4；將隨 schema_version 0.2 定義）。
 * 現行列舉與 schema 不含這些值，送件出現即拒收；SDK 不允許 user_confirm_hash 出現於完整紀錄。
 * v2 之 user_confirm_hash 預定沿用 canonicalHash(確認內容)（＝本版 confirmation_content_hash 之算法）與本版確認內容鍵名。
 */
export const RESERVED_CONFIRMATION_NAMES = {
  approval_kind: 'adr_widget_confirmation',
  phase: 'user_confirm',
  hashed_field: 'user_confirm_hash',
} as const;

/** 上游請求編號（v0.1.8，「脈絡」群組之雜湊欄位）。ADR Ledger 不向上游查證，只固定此編號不晚於何時已被記錄。 */
export const PROVIDER_ID_FIELDS = ['provider_request_id', 'provider_response_id'] as const;

/** SHA-256(JCS(NFC(value)))，小寫 hex。value 須已符合 jcs-1/nfc（SDK 先把浮點轉字串）。 */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/** 綁定值一律為字串：字串照原樣（NFC 由 canonicalHash 處理），其他（整數、布林、物件）取其 JCS 文字。 */
function boundString(v: unknown): string {
  return typeof v === 'string' ? v : canonicalizeToString(v);
}

/**
 * 由紀錄（或即將寫入紀錄之動作欄位）算出確認綁定：{action_class, tool_name, endpoint?, amount?, currency?, counterparty?,
 * parameters_hash?}。值為 undefined／null 之欄位略過；parameters 以 canonicalHash 表示。
 */
export function confirmationBinding(rec: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of CONFIRMATION_BOUND_FIELDS) {
    const v = rec[f];
    if (v !== undefined && v !== null) out[f] = boundString(v);
  }
  if (rec.parameters !== undefined && rec.parameters !== null) out.parameters_hash = canonicalHash(rec.parameters);
  return out;
}

export interface ConfirmationContentProblem {
  field: string;
  kind: 'missing' | 'differs';
  shown?: string;
  executed: string;
}

/**
 * 確認畫面內容 ↔ 綁定之差異。內容中出現之綁定欄位（含 parameters_hash）必須同值；金額、幣別、對象於綁定中存在時，
 * 內容必須列出。內容中之其他鍵（例如 summary）不比對。
 */
export function confirmationContentProblems(content: unknown, binding: Record<string, string>): ConfirmationContentProblem[] {
  const c = typeof content === 'object' && content !== null && !Array.isArray(content) ? (content as Record<string, unknown>) : {};
  const out: ConfirmationContentProblem[] = [];
  for (const [f, executed] of Object.entries(binding)) {
    const v = c[f];
    if (v === undefined || v === null) {
      if ((CONFIRMATION_REQUIRED_DISPLAY as readonly string[]).includes(f)) out.push({ field: f, kind: 'missing', executed });
      continue;
    }
    const shown = boundString(v);
    if (canonicalizeToString(shown) !== canonicalizeToString(executed)) out.push({ field: f, kind: 'differs', shown, executed });
  }
  return out;
}

/** 明文是否申報了逐筆確認（approval_kind = ui_confirmation 或 error_correction_offered = confirm_step）。 */
export function declaresConfirmation(sub: Record<string, unknown> | undefined): boolean {
  return !!sub && sub.phase === 'intent' && (sub.approval_kind === 'ui_confirmation' || sub.error_correction_offered === 'confirm_step');
}

/**
 * 明文申報 ↔ 原文之確認結果：
 *   approved → human_in_loop = approved_this_action、approval_kind ∈ {ui_confirmation, authz_grant}、error_correction_offered = confirm_step；
 *   其他結果 → 不得申報 approval_kind = ui_confirmation 或 human_in_loop = approved_this_action（未經確認卻申報已確認）。
 */
export function confirmationDeclaredProblems(sub: Record<string, unknown>, outcome: unknown): string[] {
  const out: string[] = [];
  if (outcome === 'approved') {
    if (sub.human_in_loop !== 'approved_this_action') out.push(`human_in_loop=${String(sub.human_in_loop)}（已確認應為 approved_this_action）`);
    if (sub.approval_kind !== 'ui_confirmation' && sub.approval_kind !== 'authz_grant') out.push(`approval_kind=${String(sub.approval_kind)}（已確認應為 ui_confirmation，或另有授權伺服器核發時為 authz_grant）`);
    if (sub.error_correction_offered !== 'confirm_step') out.push(`error_correction_offered=${String(sub.error_correction_offered)}（應為 confirm_step）`);
  } else {
    if (sub.approval_kind === 'ui_confirmation') out.push(`approval_kind=ui_confirmation，但確認結果為 ${String(outcome)}`);
    if (sub.human_in_loop === 'approved_this_action') out.push(`human_in_loop=approved_this_action，但確認結果為 ${String(outcome)}`);
  }
  return out;
}
