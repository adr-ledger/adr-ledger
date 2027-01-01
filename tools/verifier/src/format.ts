// 人可讀報告（CLI 文字輸出；網頁共用結論說明）。

import { CASE_GROUPS, GROUP_ORDER, GROUPS, REASON_TEXT, STATUS_MARK, VERDICT_TEXT, type GroupId } from './texts.js';
import { MAINNET_NO_HEADERS, MAINNET_SNAPSHOT_NOTE, REGTEST_LABEL, SNAPSHOT_NOTE } from './l2l3.js';
import { DEMO_KEY_LABEL } from './trust.js';
import { KEY_PROTECTION_NOTE } from './certificate.js';
import type { CaseReport, CheckResult } from './verify.js';
import { COMPARE_NOTE, type CompareStatus } from './compare.js';
import { hasVersionLinks, VERSION_NOTE, VERSION_STATUS_TEXT, type CertificateVersion } from './versions.js';
import { UPSTREAM_NOTE, type UpstreamId } from './confirmation.js';
import { REDACTION_NOTE, redactionLine } from './redaction.js';

/** 上游請求編號一行（v0.1.8） */
export function upstreamLine(u: UpstreamId): string {
  const ids = [u.provider_request_id ? `請求編號 ${u.provider_request_id}` : '', u.provider_response_id ? `回應編號 ${u.provider_response_id}` : ''].filter(Boolean).join('、');
  return `${u.record}${u.model_provider ? `（${u.model_provider}）` : ''}：${ids}；ADR Ledger 收件 ${u.received_at}`;
}

/** 三段比對之標示（不是檢查結果：不用 ✓／✗，以免與驗證結論混淆） */
export const COMPARE_MARK: Record<CompareStatus, string> = { same: '＝相同', differs: '≠不同', within: '≤範圍內', exceeds: '＞超出', unknown: '？無法比對' };

export function markOf(c: Pick<CheckResult, 'status' | 'reason'>): string {
  if (c.status !== 'unverified') return STATUS_MARK[c.status];
  return `${STATUS_MARK.unverified}${c.reason ? `（${REASON_TEXT[c.reason] ?? c.reason}）` : ''}`;
}

const groupLabel = (g: GroupId) => (CASE_GROUPS.includes(g) ? GROUPS[g].title : `${GROUPS[g].no}. ${GROUPS[g].title}`);

/** 結論旁之標示：demo 金鑰、regtest 示範（皆不具證據力）。 */
export function evidenceLabels(r: Pick<CaseReport, 'trust' | 'verifier'>): string[] {
  const out: string[] = [];
  if (r.trust.demo) out.push(DEMO_KEY_LABEL);
  if (r.verifier.bitcoin_network === 'regtest') out.push(REGTEST_LABEL);
  return out;
}

/** 結論標題（demo 金鑰、regtest 示範時於結論旁標示不具證據力）。 */
export function verdictHeadline(r: CaseReport): string {
  const l = evidenceLabels(r);
  return `結論：${VERDICT_TEXT[r.verdict]}${l.length ? `（${l.join('；')}）` : ''}`;
}

/** 所有檢查（單筆＋串接＋證明書＋跨證明包比對）。 */
export function allChecks(r: CaseReport): CheckResult[] {
  return [...r.items.flatMap((i) => i.checks), ...r.chain, ...r.certificates.flatMap((c) => c.checks), ...r.crosscheck];
}

/** 報告開頭之警示行（CLI 與網頁共用）。 */
export function headerWarnings(r: CaseReport): string[] {
  const out: string[] = [];
  if (r.trust.demo) {
    out.push(`ADR Ledger 金鑰為 demo 金鑰——${DEMO_KEY_LABEL}（私鑰公開，任何人都能簽；只用於示範流程）。`);
  }
  if (r.verifier.bitcoin_network === 'regtest') out.push(`比特幣網路為 regtest——${REGTEST_LABEL}。`);
  const unpinned = r.trust.keys.filter((k) => k.state === 'unknown' || k.state === 'demo_unconfirmed');
  if (unpinned.length) {
    out.push(
      `未釘選 ADR Ledger 金鑰：${unpinned.map((k) => `${k.key_id}（${k.fingerprint}）`).join('、')}——無法確認由 ADR Ledger 簽發，結論不得為「一致」。請先與 ADR Ledger 公開之金鑰指紋比對，相符後以 --trust-key 指定。`,
    );
  }
  return out;
}

/** 結論之白話說明（一至數句）。 */
export function verdictExplanation(r: CaseReport): string[] {
  const all = allChecks(r);
  const out: string[] = [];
  if (r.trust.demo) {
    out.push(`【${DEMO_KEY_LABEL}】ADR Ledger 簽章所用金鑰為示範金鑰（私鑰公開，任何人都能用它簽出收據與 STH），本結論只用於示範流程。`);
  }
  if (r.verifier.bitcoin_network === 'regtest') {
    out.push(`【${REGTEST_LABEL}】比特幣錨定以 regtest（本地測試鏈）區塊頭驗證，只用於示範流程；真實證據必須以比特幣主網區塊頭驗證。`);
  }
  if (r.verdict === 'inconsistent') {
    const f = all.filter((c) => c.status === 'fail');
    const groups = [...new Set(f.map((c) => c.group))].map(groupLabel);
    out.push(`有 ${f.length} 項檢查不通過（${groups.join('、')}）：證據與原文或彼此之間對不上，見標 ✗ 之項目。`);
  } else if (r.verdict === 'unverifiable') {
    const u = all.filter((c) => c.status === 'unverified' && c.required);
    const reasons = [...new Set(u.map((c) => (c.reason ? REASON_TEXT[c.reason] : '未驗')))];
    out.push(
      r.items.length
        ? `沒有發現不一致，但有 ${u.length} 項必要檢查無法進行（${reasons.join('、')}）：不能下「一致」的結論。`
        : '沒有可驗證的輸入。',
    );
  } else {
    const covered = GROUP_ORDER.filter((g) => !r.not_covered.includes(g) && all.some((c) => c.group === g && c.status === 'pass'));
    out.push(`已驗之檢查全部通過：${covered.map(groupLabel).join('、')}。`);
  }
  if (r.not_covered.length && r.verdict !== 'inconsistent') {
    out.push(`未驗而不計入結論：${r.not_covered.map(groupLabel).join('、')}——本結論不及於這些項目所證明的事（未驗不等於通過）。`);
  }
  const unpinned = r.trust.keys.filter((k) => k.purpose === 'log' && (k.state === 'unknown' || k.state === 'demo_unconfirmed'));
  if (unpinned.length) {
    out.push(
      `未釘選 ADR Ledger 金鑰：ADR Ledger 簽章所用金鑰不在驗證器內建清單，亦未以 --trust-key 指定，無法排除「整包連金鑰一起偽造」。請將下列指紋與 ADR Ledger 公開之指紋（官網、公開鏡像、證明書）比對，相符後以 --trust-key 指定：${unpinned.map((k) => `${k.key_id} = ${k.fingerprint}`).join('、')}`,
    );
  }
  const userPinned = r.trust.keys.filter((k) => k.state === 'pinned' && k.source === 'user' && !k.demo);
  if (userPinned.length) {
    out.push(
      `所釘選之金鑰指紋由使用者指定（--trust-key）：${userPinned.map((k) => `${k.key_id} = ${k.fingerprint}`).join('、')}。本結論只在這些指紋確為 ADR Ledger 公開之指紋時才有意義——以偽造者提供之指紋釘選，任何偽造的證明包都會「一致」。`,
    );
  }
  if (all.some((c) => (c.group === 'anchor' || c.group === 'custody') && c.status !== 'fail' && c.detail.includes(SNAPSHOT_NOTE))) {
    out.push(`${SNAPSHOT_NOTE}（可用 --block-headers 自備區塊頭取代快照）。`);
  }
  if (all.some((c) => (c.group === 'anchor' || c.group === 'custody') && c.status !== 'fail' && c.detail.includes(MAINNET_SNAPSHOT_NOTE))) {
    out.push(
      `比特幣${MAINNET_SNAPSHOT_NOTE}：快照中的區塊一路連回驗證器內建之比特幣難度期檢查點（取自兩個公開來源交叉比對），每塊難度也與所屬期相符，要偽造須付出比特幣網路等級的算力；仍可再以自有節點核對（可用 --block-headers 自備區塊頭取代快照）。`,
    );
  }
  if (all.some((c) => c.reason === 'needs_headers')) {
    out.push(`${MAINNET_NO_HEADERS}。證明包所附之區塊頭快照在主網只有能鏈回內建檢查點時才採用。`);
  }
  if (all.some((c) => c.group === 'crosscheck' && c.status === 'fail' && c.detail.includes('ADR Ledger 分叉證據'))) {
    out.push('出現「ADR Ledger 分叉證據」：同一日誌（或區域總樹）在同一大小有兩個 ADR Ledger 簽的不同樹根，表示 ADR Ledger 對不同對象出示了不同的歷史。請保全全部檔案。');
  }
  const cases = (r.comparison ?? []).filter((f) => f.id.startsWith('compare.case') && f.case);
  if (cases.length) {
    out.push(`三段比對（見下方，不影響本結論）：${cases.map((f) => `${f.intent} → ${f.detail.split('：')[0]}`).join('；')}。`);
  }
  if (r.verifier.extra_tsa_roots.length) {
    out.push(`時戳另信任使用者指定之 TSA 根憑證（SHA-256 指紋 ${r.verifier.extra_tsa_roots.join('、')}）：時間點結論的可信度取決於這些根憑證的來源。`);
  }
  return out;
}

/** 檢查組之彙總狀態（任一 ✗ → ✗；任一未驗 → 未驗；否則 ✓）。 */
export function caseStatus(cs: Array<Pick<CheckResult, 'status'>>): CheckResult['status'] {
  if (cs.some((c) => c.status === 'fail')) return 'fail';
  if (cs.some((c) => c.status === 'unverified')) return 'unverified';
  return cs.length ? 'pass' : 'unverified';
}

/** 版本鏈一行（舊 → 新）：「ct_a（2026-…）已被取代 → ct_b（…）目前最新」 */
export function versionLine(v: CertificateVersion): string {
  const parts = [`${v.certificate_id}（${v.issued_at ?? '出具時間不明'}；${v.file}）${VERSION_STATUS_TEXT[v.status]}`];
  if (v.superseded_by) parts.push(`新版 ${v.superseded_by}`);
  if (v.supersedes) parts.push(`取代 ${v.supersedes}${v.predecessor_provided ? '' : '（前版未提供）'}`);
  return parts.join('；');
}

export function formatText(r: CaseReport, opts: { legend?: boolean } = {}): string {
  const L: string[] = [];
  L.push(`ADR Ledger 驗證器 ${r.verifier.name} ${r.verifier.version}（規格 ${r.verifier.spec}；離線執行，未連線 ADR Ledger）`);
  for (const w of headerWarnings(r)) L.push(`注意：${w}`);
  if (r.verifier.external.timestamp.startsWith('stub') || r.verifier.external.anchor.startsWith('stub')) {
    L.push('注意：時戳（檢查 4）與比特幣錨定（檢查 5 後半）之驗證函式尚未接上，相關項目一律顯示「未驗」。');
  }
  L.push('');
  for (const it of r.items) {
    const files = [it.original_file, it.bundle_file].filter(Boolean).join(' ＋ ');
    L.push(`■ ${it.label}${it.record_hash ? `  record_hash ${it.record_hash}` : ''}`);
    if (files) L.push(`  檔案：${files}${it.salt_source === 'm' ? '（以主秘密 m 衍生鹽）' : ''}`);
    for (const g of it.groups) {
      L.push(`  [${groupLabel(g.group)}] ${markOf({ status: g.status })}`);
      for (const c of it.checks.filter((x) => x.group === g.group)) {
        L.push(`      ${markOf(c)} ${c.title} — ${c.detail}`);
      }
    }
    L.push('');
  }
  for (const cert of r.certificates) {
    L.push(`■ 證明書 ${cert.certificate_id ?? ''}  檔案：${cert.file}`);
    if (cert.key_protection) L.push(`  金鑰保護等級：${cert.key_protection.label}（${KEY_PROTECTION_NOTE}）`);
    for (const g of ['certificate', 'custody'] as const) {
      const cs = cert.checks.filter((x) => x.group === g);
      if (!cs.length) continue;
      L.push(`  [${groupLabel(g)}] ${markOf({ status: caseStatus(cs) })}`);
      for (const c of cs) L.push(`      ${markOf(c)} ${c.title} — ${c.detail}`);
    }
    L.push('');
  }
  if (hasVersionLinks(r.certificate_versions)) {
    L.push('■ 證明書版本（舊 → 新）');
    L.push(`  ${VERSION_NOTE}`);
    for (const v of r.certificate_versions) L.push(`      ${v.status === 'superseded' ? '⇢' : '●'} ${versionLine(v)}`);
    L.push('');
  }
  for (const [g, cs] of [['chain', r.chain], ['crosscheck', r.crosscheck]] as const) {
    if (!cs.length) continue;
    L.push(`■ ${GROUPS[g].title}`);
    for (const c of cs) L.push(`      ${markOf(c)} ${c.title} — ${c.detail}`);
    L.push('');
  }
  if (r.comparison?.length) {
    L.push('■ 三段比對（部署者所存設定 ↔ 代理人載入設定 ↔ 動作）');
    L.push(`  ${COMPARE_NOTE}`);
    for (const f of r.comparison) L.push(`      ${COMPARE_MARK[f.status]} ${f.title} — ${f.detail}`);
    L.push('');
  }
  if (r.upstream_ids?.length) {
    L.push('■ 上游請求編號（供向模型／平台供應商調閱比對）');
    L.push(`  ${UPSTREAM_NOTE}`);
    for (const u of r.upstream_ids) L.push(`      ${upstreamLine(u)}`);
    L.push('');
  }
  if (r.redactions?.length) {
    L.push('■ 遮蔽清單（送件前由 SDK 遮蔽之欄位）');
    L.push(`  ${REDACTION_NOTE}`);
    for (const x of r.redactions) L.push(`      ${redactionLine(x)}`);
    L.push('');
  }
  for (const x of r.ignored_inputs) L.push(`（略過 ${x.name}：${x.reason}）`);
  L.push(verdictHeadline(r));
  for (const s of verdictExplanation(r)) L.push(`  ${s}`);
  if (opts.legend !== false) {
    L.push('');
    L.push('各項檢查證明什麼、不證明什麼：');
    for (const g of GROUP_ORDER) {
      if (g === 'format') continue;
      if (g === 'chain' && !r.chain.length) continue;
      if (g === 'confirmation' && !r.items.some((i) => i.checks.some((c) => c.group === 'confirmation'))) continue;
      if (g === 'crosscheck' && !r.crosscheck.length) continue;
      if ((g === 'certificate' || g === 'custody') && !r.certificates.length) continue;
      L.push(`  ${groupLabel(g)}`);
      L.push(`    證明：${GROUPS[g].proves}`);
      L.push(`    不證明：${GROUPS[g].notProves}`);
    }
  }
  return L.join('\n');
}
