// 逐筆確認（規格 01 §7，v0.1.8）與上游請求編號（01 §8）之驗證器呈現。
//
// 逐筆確認：intent 明文申報逐筆確認（approval_kind = ui_confirmation 或 error_correction_offered = confirm_step），
// 或原文中有確認紀錄（confirmation_*）時，加兩項檢查（組「6. 逐筆確認」）：
//   confirm.declared  明文申報 ↔ 原文之確認結果（已確認卻申報未確認、未確認卻申報已確認 → ✗）
//   confirm.binding   確認畫面內容 ↔ 紀錄中實際執行之參數（確認結果為 approved 而不符 → ✗；未確認者照實說明、不判 ✗）
// 兩項都需原文（雜湊欄位）；無原文時「未驗」但不列入必要項（required: false）——結論仍由檢查 1 決定是否「無法驗證」。
//
// 上游請求編號：只列出通過檢查 1 之原文所載 provider_request_id／provider_response_id，供持有人向上游調閱比對；
// ADR Ledger 不向上游查證，本驗證器亦不連線，因此不是檢查、不影響結論。

import {
  canonicalHash,
  confirmationBinding,
  confirmationContentProblems,
  confirmationDeclaredProblems,
  CONFIRMATION_OUTCOMES,
  declaresConfirmation,
  type LogEntry,
} from './core.js';
import type { Collector } from './checks.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const DECLARED_TITLE = '明文申報與確認紀錄相符';
export const BINDING_TITLE = '確認畫面內容與執行參數相符';

const OUTCOME_ZH: Record<string, string> = {
  approved: '使用者已確認',
  rejected: '使用者拒絕',
  timeout: '確認逾時',
  error: '確認程序出錯',
  mismatch: '確認內容與執行參數不符（未執行）',
};
const FIELD_ZH: Record<string, string> = {
  action_class: '動作類別',
  tool_name: '工具',
  endpoint: '端點',
  amount: '金額',
  currency: '幣別',
  counterparty: '對象',
  parameters_hash: '參數雜湊',
};

/** 加入逐筆確認兩項檢查（無申報、原文亦無確認紀錄者不加）。 */
export function confirmationChecks(
  c: Collector,
  sub: Record<string, unknown>,
  full: Record<string, unknown> | undefined,
  recordVerified: boolean,
  originalProvided: boolean,
): void {
  const has = recordVerified && !!full && full.confirmation_outcome !== undefined;
  if (!declaresConfirmation(sub) && !has) return;
  const opt = { required: false } as const;
  if (!recordVerified || !full) {
    const why = originalProvided ? '確認紀錄在原文中；原文須先通過「1. 原文沒被改」' : '確認紀錄在原文中（雜湊欄位），ADR Ledger 看不到；需持有人提出原文包';
    const reason = originalProvided ? 'dependency' : 'not_provided';
    c.skip('confirmation', 'confirm.declared', DECLARED_TITLE, `明文申報：human_in_loop=${String(sub.human_in_loop)}、approval_kind=${String(sub.approval_kind)}、error_correction_offered=${String(sub.error_correction_offered)}；${why}`, reason, false);
    c.skip('confirmation', 'confirm.binding', BINDING_TITLE, why, reason, false);
    return;
  }
  if (!has) {
    const why = '明文申報逐筆確認，但原文未記確認紀錄（confirmation_*；非 SDK 確認輔助產生之紀錄）——無從比對確認內容';
    c.skip('confirmation', 'confirm.declared', DECLARED_TITLE, why, 'not_provided', false);
    c.skip('confirmation', 'confirm.binding', BINDING_TITLE, why, 'not_provided', false);
    return;
  }
  const outcome = full.confirmation_outcome;
  const how = `確認結果：${OUTCOME_ZH[String(outcome)] ?? String(outcome)}；方式 ${String(full.confirmation_method ?? '（未記）')}${full.confirmer_id !== undefined ? `；確認者代碼 ${String(full.confirmer_id)}` : ''}；確認時間 ${String(full.confirmation_time ?? '（未記）')}（客戶端時鐘）`;
  if (!(CONFIRMATION_OUTCOMES as readonly unknown[]).includes(outcome)) {
    c.add('confirmation', 'confirm.declared', DECLARED_TITLE, 'fail', `confirmation_outcome ${JSON.stringify(outcome)} 不在規格列舉（${CONFIRMATION_OUTCOMES.join('／')}）`, opt);
  } else {
    const probs = confirmationDeclaredProblems(sub, outcome);
    if (probs.length) c.add('confirmation', 'confirm.declared', DECLARED_TITLE, 'fail', `${how}；明文申報不符：${probs.join('；')}`, opt);
    else c.add('confirmation', 'confirm.declared', DECLARED_TITLE, 'pass', `${how}；明文 human_in_loop=${String(sub.human_in_loop)}、approval_kind=${String(sub.approval_kind)}、error_correction_offered=${String(sub.error_correction_offered)}`, opt);
  }

  // 確認內容 ↔ 執行參數
  const content = full.confirmation_content;
  const probs: string[] = [];
  let binding: Record<string, string> | undefined;
  try {
    binding = confirmationBinding(full);
    if (typeof full.confirmation_content_hash !== 'string' || full.confirmation_content_hash !== canonicalHash(content ?? null)) {
      probs.push('confirmation_content_hash 與所載確認內容不符');
    }
    if (typeof full.confirmation_binding_hash !== 'string' || full.confirmation_binding_hash !== canonicalHash(binding)) {
      probs.push('確認當時綁定之參數（confirmation_binding_hash）與紀錄所載執行參數不同');
    }
    for (const p of confirmationContentProblems(content, binding)) {
      probs.push(p.kind === 'missing' ? `畫面未顯示${FIELD_ZH[p.field] ?? p.field}（執行 ${p.executed}）` : `${FIELD_ZH[p.field] ?? p.field}：畫面 ${p.shown}，執行 ${p.executed}`);
    }
  } catch (e) {
    probs.push(`確認紀錄無法正規化：${(e as Error).message}`);
  }
  const shown = isObj(content)
    ? ['amount', 'currency', 'counterparty'].filter((k) => content[k] !== undefined).map((k) => `${FIELD_ZH[k]} ${String(content[k])}`).join('、')
    : '';
  if (outcome === 'approved') {
    if (probs.length) c.add('confirmation', 'confirm.binding', BINDING_TITLE, 'fail', `紀錄載明使用者已確認，但確認內容與執行參數不一致：${probs.join('；')}`, opt);
    else c.add('confirmation', 'confirm.binding', BINDING_TITLE, 'pass', `一致：確認畫面${shown ? `所列 ${shown}` : '內容'}與紀錄所載執行參數相同，參數雜湊亦相符`, opt);
  } else {
    c.add(
      'confirmation',
      'confirm.binding',
      BINDING_TITLE,
      'pass',
      `紀錄載明未經確認（${OUTCOME_ZH[String(outcome)] ?? String(outcome)}），動作依規未執行；${probs.length ? `比對結果：${probs.join('；')}` : '確認內容與執行參數相同'}${full.confirmation_error !== undefined ? `；SDK 記載：${String(full.confirmation_error)}` : ''}`,
      opt,
    );
  }
}

// ---------------------------------------------------------------------------------------------

export interface UpstreamId {
  /** intent#<seq>／result#<seq> */
  record: string;
  record_hash: string;
  received_at: string;
  model_provider?: string;
  provider_request_id?: string;
  provider_response_id?: string;
}

export const UPSTREAM_NOTE =
  'ADR Ledger 不向上游查證這些編號，本驗證器也不連線。只表示：編號記在原文中、原文通過「1. 原文沒被改」，因此此編號不晚於 ADR Ledger 收件時間（及其後之時戳／錨定時間）即已被記錄、事後無法替換。請持編號向上游（模型或平台供應商）調閱其紀錄交叉比對。';

export function upstreamIds(items: Array<{ recordVerified: boolean; full?: Record<string, unknown>; sub?: Record<string, unknown>; entry?: LogEntry }>): UpstreamId[] {
  const out: UpstreamId[] = [];
  for (const it of items) {
    if (!it.recordVerified || !it.full || !it.sub || !it.entry) continue;
    const req = it.full.provider_request_id;
    const res = it.full.provider_response_id;
    if (typeof req !== 'string' && typeof res !== 'string') continue;
    out.push({
      record: `${String(it.sub.phase)}#${it.entry.seq}`,
      record_hash: String(it.sub.record_hash),
      received_at: it.entry.received_at,
      ...(typeof it.full.model_provider === 'string' ? { model_provider: it.full.model_provider } : {}),
      ...(typeof req === 'string' ? { provider_request_id: req } : {}),
      ...(typeof res === 'string' ? { provider_response_id: res } : {}),
    });
  }
  return out;
}
