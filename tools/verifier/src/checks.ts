// 檢查結果型別、收集器與 ADR Ledger 金鑰釘選檢查（verify.ts、certificate.ts、crosscheck.ts 共用）。

import type { GroupId } from './texts.js';
import { judgeKey, type KeyTrust } from './trust.js';

export type Status = 'pass' | 'fail' | 'unverified';
export type Reason =
  | 'not_provided'
  | 'stub'
  | 'malformed'
  | 'dependency'
  | 'unsupported'
  | 'not_pinned'
  | 'not_trusted'
  | 'not_confirmed'
  | 'needs_headers'
  | 'not_linked';

export interface CheckResult {
  id: string;
  group: GroupId;
  title: string;
  status: Status;
  reason?: Reason;
  detail: string;
  /** 未驗時是否使結論成為「無法驗證」 */
  required: boolean;
}

export class Collector {
  checks: CheckResult[] = [];
  add(
    group: GroupId,
    id: string,
    title: string,
    status: Status,
    detail: string,
    opt: { reason?: Reason; required?: boolean } = {},
  ): CheckResult {
    const c: CheckResult = { id, group, title, status, detail, required: opt.required ?? true };
    if (opt.reason) c.reason = opt.reason;
    this.checks.push(c);
    return c;
  }
  skip(group: GroupId, id: string, title: string, why: string, reason: Reason = 'dependency', required = true) {
    return this.add(group, id, title, 'unverified', why, { reason, required });
  }
}

export const PIN_TITLE = 'ADR Ledger 金鑰與公開指紋相符';

export function userFingerprints(list: string[] | undefined): Set<string> {
  return new Set((list ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/**
 * ADR Ledger 金鑰釘選。`used`：key_id → 指紋（簽章已驗通過之金鑰）。
 *   使用者清單非空且金鑰不在其中（亦不在內建正式清單）→ ✗；
 *   金鑰不在內建正式清單、亦未以 --trust-key 指定（含內建 demo 金鑰未明示）→ 必要項「未驗（未釘選 ADR Ledger 金鑰）」；
 *   否則 ✓，並註明來源（內建清單／使用者指定）與 demo 標示。
 */
export function pinCheck(
  c: Collector,
  group: GroupId,
  id: string,
  used: Map<string, string>,
  region: string | undefined,
  trusted: string[] | undefined,
  purpose: 'log' | 'region_sth' = 'log',
): KeyTrust[] {
  if (!used.size) {
    c.skip(group, id, PIN_TITLE, '沒有通過驗證的 ADR Ledger 簽章可比對');
    return [];
  }
  const judged = [...used].map(([kid, fp]) => judgeKey(kid, fp, purpose, region, userFingerprints(trusted)));
  const desc = (j: KeyTrust) => `${j.key_id}（指紋 ${j.fingerprint}）`;
  const rejected = judged.filter((j) => j.state === 'rejected');
  const unknown = judged.filter((j) => j.state === 'unknown');
  const demo = judged.filter((j) => j.state === 'demo_unconfirmed');
  if (rejected.length) {
    c.add(group, id, PIN_TITLE, 'fail', `下列金鑰不在信任清單（--trust-key）亦不在內建 ADR Ledger 金鑰清單：${rejected.map(desc).join('、')}`);
  } else if (unknown.length || demo.length) {
    const parts: string[] = [];
    if (unknown.length) {
      parts.push(
        `未釘選 ADR Ledger 金鑰：${unknown.map(desc).join('、')} 不在驗證器內建之 ADR Ledger 金鑰清單，且未以 --trust-key 指定——無法確認由 ADR Ledger 簽發（任何人都能自產金鑰、自建樹、自簽收據與 STH）。請將指紋與 ADR Ledger 公開者（官網、公開鏡像、證明書）比對相符後以 --trust-key 指定`,
      );
    }
    if (demo.length) {
      parts.push(`${demo.map(desc).join('、')} 為內建清單中之示範（demo）金鑰：私鑰公開、任何人都能簽，不具證據力；示範時須以 --trust-key 明示信任`);
    }
    for (const j of [...unknown, ...demo]) if (j.region_mismatch) parts.push(j.region_mismatch);
    c.add(group, id, PIN_TITLE, 'unverified', parts.join('；'), { reason: 'not_pinned', required: true });
  } else {
    c.add(
      group,
      id,
      PIN_TITLE,
      'pass',
      judged
        .map((j) => `${desc(j)}：${j.source === 'builtin' ? '在內建 ADR Ledger 金鑰清單' : '使用者指定（--trust-key）——請確認與 ADR Ledger 公開之指紋相同'}${j.demo ? '；demo 金鑰，不具證據力' : ''}`)
        .join('、'),
    );
  }
  return judged;
}
