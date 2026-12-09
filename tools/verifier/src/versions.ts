// 證明書版本鏈（spec 06-certificate §9，2026-12-09）。
//
// 證據狀態更新（例：比特幣錨定完成）後重新出具之證明書，於 ADR Ledger 簽章範圍內之 payload.issuance.supersedes
// 載明它取代的前版（編號、內容雜湊、出具時間）。舊版不作廢、簽章仍可驗證，只是「已被取代」。
// 驗證器只看得到使用者提供的檔案：
//   - 前版也有提供 → 比對 cert.supersedes（編號、內容雜湊、出具時間、同一日誌同一批紀錄、先後）；不符為 ✗；
//   - 前版沒提供 → 該項「未驗」但不影響結論（不必提供舊版也能驗新版）；
//   - 只提供舊版 → 驗證器無從得知是否已有新版，版本清單如實寫「是否另有新版請向 ADR Ledger 查詢」。

import type { CheckResult } from './checks.js';
import { Collector } from './checks.js';
import type { NamedJson } from './inputs.js';

export type CertificateVersionStatus = 'current' | 'superseded';

export interface CertificateVersion {
  certificate_id: string;
  file: string;
  issued_at: string | null;
  content_hash: string | null;
  /** 本版宣稱取代之前版編號（payload.issuance.supersedes） */
  supersedes: string | null;
  /** 本次提供之檔案中，取代本版者（未提供新版時為 null，不代表 ADR Ledger 沒有新版） */
  superseded_by: string | null;
  /** superseded：本次提供之檔案中有新版取代本版；current：本次提供之檔案中最新（是否另有新版須向 ADR Ledger 查詢） */
  status: CertificateVersionStatus;
  /** 本版宣稱之前版未提供 */
  predecessor_provided: boolean | null;
}

export const VERSION_NOTE =
  '同一批紀錄在證據狀態更新後（例：比特幣錨定完成）可重新出具證明書，新版載明取代哪一版；舊版不作廢、簽章仍可驗證，但以新版為準。驗證器只看得到本次提供的檔案：標「目前最新」只表示本次提供的檔案中沒有更新的版本，是否另有新版請向 ADR Ledger 查詢。';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const short = (h: unknown) => (typeof h === 'string' && h.length > 16 ? `${h.slice(0, 12)}…` : String(h));

interface Doc {
  file: string;
  id: string;
  issuedAt: string | null;
  contentHash: string | null;
  logId: string | null;
  seqs: string;
  tenantId: string | null;
  sup: Record<string, unknown> | null;
  sigOk: boolean;
}

function docOf(f: NamedJson, checks: CheckResult[]): Doc | null {
  const j = f.json;
  if (!isObj(j) || !isObj(j.payload)) return null;
  const p = j.payload;
  if (typeof p.certificate_id !== 'string') return null;
  const iss = isObj(p.issuance) ? p.issuance : {};
  const subject = isObj(p.content) && isObj(p.content.subject) ? p.content.subject : {};
  const recs = Array.isArray(subject.records) ? subject.records : [];
  return {
    file: f.name,
    id: p.certificate_id,
    issuedAt: typeof iss.issued_at === 'string' ? iss.issued_at : null,
    contentHash: typeof p.content_hash === 'string' ? p.content_hash : null,
    logId: typeof subject.log_id === 'string' ? subject.log_id : null,
    tenantId: typeof subject.tenant_id === 'string' ? subject.tenant_id : null,
    seqs: recs
      .map((r) => (isObj(r) ? Number(r.seq) : NaN))
      .sort((a, b) => a - b)
      .join(','),
    sup: isObj(iss.supersedes) ? iss.supersedes : iss.supersedes === undefined || iss.supersedes === null ? null : { invalid: true },
    sigOk: checks.some((c) => c.id === 'cert.sig' && c.status === 'pass'),
  };
}

/**
 * 依提供之證明書建立版本清單，並為每份宣稱取代前版者產生 cert.supersedes 檢查（加入各證明書報告之 checks）。
 * `docs[i]` 與 `reports[i]` 為同一份證明書。
 */
export function certificateVersions(files: NamedJson[], reports: Array<{ checks: CheckResult[] }>): CertificateVersion[] {
  const docs = files.map((f, i) => docOf(f, reports[i]!.checks));
  const byId = new Map<string, Doc>();
  for (const d of docs) if (d && !byId.has(d.id)) byId.set(d.id, d);
  const successors = new Map<string, string[]>();
  for (const d of byId.values()) {
    const prevId = d.sup && typeof d.sup.certificate_id === 'string' ? d.sup.certificate_id : null;
    if (prevId) successors.set(prevId, [...(successors.get(prevId) ?? []), d.id]);
  }

  docs.forEach((d, i) => {
    if (!d || !d.sup || byId.get(d.id) !== d) return;
    const c = new Collector();
    const title = '版本關聯：本證明書取代之前版';
    const s = d.sup;
    const prevId = typeof s.certificate_id === 'string' ? s.certificate_id : null;
    if (!prevId || typeof s.content_hash !== 'string' || typeof s.issued_at !== 'string') {
      c.add('certificate', 'cert.supersedes', title, 'fail', 'issuance.supersedes 欄位缺漏（須有前版編號、內容雜湊、出具時間）');
    } else {
      const prev = byId.get(prevId);
      const probs: string[] = [];
      const twins = (successors.get(prevId) ?? []).filter((x) => x !== d.id);
      if (twins.length) probs.push(`同一前版 ${prevId} 另被 ${twins.join('、')} 取代：版本應為單線，ADR Ledger 不應對同一前版出具兩份新版`);
      if (!prev) {
        if (probs.length) c.add('certificate', 'cert.supersedes', title, 'fail', probs.join('；'));
        else
          c.add('certificate', 'cert.supersedes', title, 'unverified', `宣稱取代 ${prevId}（內容雜湊 ${short(s.content_hash)}，出具於 ${s.issued_at}）；本次未提供該前版，無法比對（不影響本結論）`, {
            reason: 'not_provided',
            required: false,
          });
      } else {
        if (prev.contentHash !== s.content_hash) probs.push(`所載前版內容雜湊 ${short(s.content_hash)} ≠ 前版檔案之內容雜湊 ${short(prev.contentHash)}`);
        if (prev.issuedAt !== s.issued_at) probs.push(`所載前版出具時間 ${String(s.issued_at)} ≠ 前版檔案之 ${String(prev.issuedAt)}`);
        if (prev.logId !== d.logId || prev.tenantId !== d.tenantId) probs.push('前版與本版不是同一租戶、同一日誌');
        if (prev.seqs !== d.seqs) probs.push(`前版所列紀錄（流水號 ${prev.seqs}）與本版（${d.seqs}）不同`);
        if (prev.issuedAt && d.issuedAt && !(Date.parse(prev.issuedAt) < Date.parse(d.issuedAt))) probs.push('前版出具時間不早於本版');
        if (probs.length) c.add('certificate', 'cert.supersedes', title, 'fail', probs.join('；'));
        else if (!d.sigOk || !prev.sigOk)
          c.add('certificate', 'cert.supersedes', title, 'unverified', '欄位相符，但兩份證明書的 ADR Ledger 簽章須都通過才可信', { reason: 'dependency', required: false });
        else
          c.add(
            'certificate',
            'cert.supersedes',
            title,
            'pass',
            `取代 ${prevId}（${prev.file}）：前版內容雜湊、出具時間、同一批紀錄（流水號 ${d.seqs}）皆相符；本版較晚出具，以本版為準`,
          );
      }
    }
    reports[i]!.checks.push(...c.checks);
  });

  const out: CertificateVersion[] = [];
  for (const d of byId.values()) {
    const prevId = d.sup && typeof d.sup.certificate_id === 'string' ? d.sup.certificate_id : null;
    const next = successors.get(d.id) ?? [];
    out.push({
      certificate_id: d.id,
      file: d.file,
      issued_at: d.issuedAt,
      content_hash: d.contentHash,
      supersedes: prevId,
      superseded_by: next[0] ?? null,
      status: next.length ? 'superseded' : 'current',
      predecessor_provided: prevId ? byId.has(prevId) : null,
    });
  }
  // 依出具時間排序（舊 → 新），便於閱讀版本鏈
  return out.sort((a, b) => (a.issued_at ?? '').localeCompare(b.issued_at ?? '') || a.certificate_id.localeCompare(b.certificate_id));
}

/** 只有出現版本關聯（本次檔案中有任一份宣稱取代前版）時才值得顯示版本鏈 */
export function hasVersionLinks(v: CertificateVersion[] | undefined): boolean {
  return !!v && v.some((x) => x.supersedes !== null);
}

export const VERSION_STATUS_TEXT: Record<CertificateVersionStatus, string> = {
  current: '目前最新（就本次提供的檔案而言）',
  superseded: '已被取代',
};
