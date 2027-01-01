// 保戶 AI 控制報告（spec 07-control-report，v0.1.16）之驗章：ADR Ledger 簽章（網域 adr-ledger/0.1/control_report）、
// content_hash、報表所載公鑰之指紋，以及該金鑰是否受信任（內建正式清單或 --trust-key）。CLI 與網頁共用、不連網。
//
// 報表是彙總數字，驗證器只確認「這份報表自 ADR Ledger 出具後未被改動、且由受信任之 ADR Ledger 金鑰簽署」；
// 數字本身之正確性（例如筆數與實際紀錄相符）須以同期之證明包、連續性報表另行核對，驗證器不判斷。

import { CONTROL_REPORT_SIGNATURE_DOMAIN, verifyControlReport, type ControlReport } from './core.js';
import type { NamedJson } from './inputs.js';
import { judgeKey, type KeyTrust } from './trust.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isControlReport(json: unknown): boolean {
  return isObj(json) && isObj(json.payload) && json.payload.type === 'control_report' && 'signature' in json;
}

export interface ControlReportCheckReport {
  source: string;
  report_id: string | null;
  period: { from: string | null; to: string | null };
  tenant_id: string | null;
  agents: number;
  issued_at: string | null;
  content_hash: string | null;
  signature_domain: string;
  /** pass：簽章與內容雜湊正確且金鑰受信任；not_checked：正確但金鑰未釘選；fail：不符 */
  signature: { status: 'pass' | 'fail' | 'not_checked'; detail: string; key?: KeyTrust };
  problems: string[];
  note: string;
}

export const CONTROL_REPORT_NOTE =
  '控制報告為事實彙總（不評分、不建議承保或費率）；驗證器只確認報表出具後未被改動、由受信任之 ADR Ledger 金鑰簽署，數字之正確性須以同期證明包另行核對';

export function inspectControlReport(f: NamedJson, opts: { trustedKeyFingerprints?: string[] } = {}): ControlReportCheckReport {
  const j = f.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const p = (isObj(j?.payload) ? j.payload : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = (isObj(p.content) ? p.content : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const iss = (isObj(p.issuance) ? p.issuance : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const problems: string[] = [];
  if (f.duplicateKeys?.length) problems.push(`含重複鍵：${f.duplicateKeys.join('、')}`);
  const r = verifyControlReport(j as ControlReport);
  let signature: ControlReportCheckReport['signature'];
  if (r.problems.includes('shape')) {
    signature = { status: 'fail', detail: '報表格式不符（payload.spec／type／content／issuance）' };
  } else if (r.problems.length) {
    const why: string[] = [];
    if (r.problems.includes('signature')) why.push('ADR Ledger 簽章無效：報表在簽署後被改動，或不是所載金鑰簽的');
    if (r.problems.includes('content_hash')) why.push('content_hash 與 content 不符');
    if (r.problems.includes('signer_key')) why.push('issuance.signer 之公鑰缺漏或與所載指紋不同');
    signature = { status: 'fail', detail: why.join('；') };
  } else {
    const region = typeof c.subject?.region === 'string' ? c.subject.region : undefined;
    const key = judgeKey(String(j.signature?.key_id ?? ''), r.fingerprint!, 'log', region, new Set((opts.trustedKeyFingerprints ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean)));
    if (key.state === 'rejected') signature = { status: 'fail', detail: `簽章正確，但金鑰 ${key.key_id}（指紋 ${key.fingerprint}）不在信任清單（--trust-key）亦不在內建 ADR Ledger 金鑰清單`, key };
    else if (key.state === 'pinned') signature = { status: 'pass', detail: `ADR Ledger 日誌金鑰簽章與內容雜湊正確，金鑰已信任${key.demo ? '（demo 金鑰，不具證據力）' : ''}`, key };
    else
      signature = {
        status: 'not_checked',
        detail: `簽章與內容雜湊正確，但金鑰 ${key.key_id}（指紋 ${key.fingerprint}）未釘選${key.demo ? '（內建清單之 demo 金鑰，須以 --trust-key 明示）' : ''}：請與 ADR Ledger 公開之指紋比對後以 --trust-key 指定`,
        key,
      };
  }
  if (typeof iss.signer?.signature_domain === 'string' && iss.signer.signature_domain !== CONTROL_REPORT_SIGNATURE_DOMAIN) problems.push(`issuance.signer.signature_domain 應為 ${CONTROL_REPORT_SIGNATURE_DOMAIN}`);
  return {
    source: f.name,
    report_id: typeof p.report_id === 'string' ? p.report_id : null,
    period: { from: c.period?.from ?? null, to: c.period?.to ?? null },
    tenant_id: c.subject?.tenant_id ?? null,
    agents: Array.isArray(c.subject?.agents) ? c.subject.agents.length : 0,
    issued_at: typeof iss.issued_at === 'string' ? iss.issued_at : null,
    content_hash: typeof p.content_hash === 'string' ? p.content_hash : null,
    signature_domain: CONTROL_REPORT_SIGNATURE_DOMAIN,
    signature,
    problems,
    note: CONTROL_REPORT_NOTE,
  };
}

export function formatControlReportText(rs: ControlReportCheckReport[]): string {
  const out: string[] = ['', '── AI 控制報告 ──'];
  for (const r of rs) {
    out.push(`${r.source}：${r.report_id ?? '—'}（紀錄帳戶 ${r.tenant_id ?? '—'}；${r.agents} 個代理人；期間 ${r.period.from ?? '—'} → ${r.period.to ?? '—'}；出具 ${r.issued_at ?? '—'}）`);
    out.push(`  內容雜湊：${r.content_hash ?? '—'}；簽章網域 ${r.signature_domain}`);
    const mark = { pass: '✓', fail: '✗', not_checked: '－' }[r.signature.status];
    out.push(`  ${mark} ${r.signature.detail}`);
    for (const p of r.problems) out.push(`  ✗ ${p}`);
    out.push(`  － ${r.note}`);
  }
  return out.join('\n');
}

export const controlReportFailed = (r: ControlReportCheckReport) => r.signature.status === 'fail' || r.problems.length > 0;
