// 釋出授權書（spec 06-escrow §7.5 /1、§7.15 /2、§7.16 insurer_claim）之檢視：開啟依據、來源文件指紋、紀錄、申請人金鑰，以及
// 公開開啟紀錄所載之 authorization_sha256（＝SHA-256(JCS(整份授權書))，可與公開紀錄比對）。CLI 與網頁共用、不連網。
//
//   /2：顯示 trigger（AI 廠商同意／保險理賠／法院命令／仲裁判斷）與 source_document_sha256（法院、仲裁＝紙本掃描檔指紋；
//       AI 廠商同意＝同意事件雜湊；保險理賠＝通知事件雜湊）；若一併提供含 ADR Ledger 日誌公鑰之證明包，驗 attestation 之
//       ADR 簽章並判定該金鑰是否受信任（內建正式清單或 --trust-key）。保管鏈事件是否存在、是否仍有效，需 ADR Ledger 之資料，
//       驗證器不判斷（標示「本機無法查核」）。
//   /1：標示「舊格式（v0.1.13 以前；已停收）」，只列欄位，不驗憑證鏈。

import { canonicalizeToString, escrowKeyId, fromB64url, keyFingerprint, sha256Hex, utf8, verifyObject, type SignatureKind } from './core.js';
import type { NamedJson } from './inputs.js';
import { judgeKey, type KeyTrust } from './trust.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;

export const AUTHORIZATION_TRIGGER_LABELS: Record<string, string> = {
  owner_consent: 'AI 廠商同意',
  insurer_claim: '保險理賠',
  court_letter: '法院命令（紙本發函）',
  arbitral_letter: '仲裁判斷（紙本發函）',
  court: '法院命令（舊格式）',
  arbitration: '仲裁判斷（舊格式）',
  mutual_consent: '雙方同意（舊格式）',
};
export const SOURCE_LABELS: Record<string, string> = {
  owner_consent: 'AI 廠商同意事件之雜湊（保管紀錄）',
  insurer_claim: '理賠調閱通知事件之雜湊（保管紀錄）',
  court_letter: '法院文書掃描檔之 SHA-256',
  arbitral_letter: '仲裁文書掃描檔之 SHA-256',
};
const ATTESTATION_LABELS: Record<string, string> = {
  'adr-account/1': 'ADR 帳號系統證明（二階段驗證＋本人電子郵件確認）',
  'adr-insurer/1': 'ADR 帳號系統證明（保險人連結＋另一人提交＋範圍異議期屆滿）',
  'adr-approver-verified/1': '核准人人工核對紙本後簽章',
};

export function isAuthorization(json: unknown): boolean {
  return isObj(json) && isObj(json.document) && typeof json.document.format === 'string' && json.document.format.startsWith('adr-release-authorization/');
}

export interface AuthorizationReport {
  source: string;
  format: string;
  /** /1：v0.1.13 以前之舊格式（已停收） */
  legacy: boolean;
  trigger: string | null;
  trigger_label: string;
  source_document_sha256: string | null;
  source_label: string | null;
  records: number;
  record_hashes: string[];
  requester_key_id: string | null;
  issued_at: string | null;
  /** 公開開啟紀錄 escrow_release_logged.core.authorization_sha256 應等於此值 */
  authorization_sha256: string;
  attestation_kind: string | null;
  attestation_label: string | null;
  /** ADR 日誌金鑰對 attestation 之簽章 */
  signature: { status: 'pass' | 'fail' | 'not_checked' | 'not_applicable'; detail: string; key?: KeyTrust };
  problems: string[];
}

/** ADR Ledger 日誌公鑰：自一併提供之證明包（keys.a_log_keys）取得。 */
function logKeysFrom(files: NamedJson[]): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const f of files) {
    const j = f.json;
    const keys = isObj(j) && isObj(j.keys) && Array.isArray(j.keys.a_log_keys) ? (j.keys.a_log_keys as unknown[]) : [];
    for (const k of keys) {
      if (!isObj(k) || typeof k.key_id !== 'string' || typeof k.public_key !== 'string' || k.alg !== 'Ed25519') continue;
      try {
        const pk = fromB64url(k.public_key);
        if (pk.length === 32) out.set(k.key_id, pk);
      } catch {
        /* ignore malformed */
      }
    }
  }
  return out;
}

export function inspectAuthorization(f: NamedJson, others: NamedJson[], opts: { trustedKeyFingerprints?: string[] } = {}): AuthorizationReport {
  const j = f.json as Record<string, any>;
  const doc = (j.document ?? {}) as Record<string, any>;
  const format = String(doc.format);
  const legacy = format === 'adr-release-authorization/1';
  const problems: string[] = [];
  if (f.duplicateKeys?.length) problems.push(`含重複鍵：${f.duplicateKeys.join('、')}`);
  if (!legacy && format !== 'adr-release-authorization/2') problems.push(`不認得的授權書格式 ${format}`);
  const records = Array.isArray(doc.records) ? (doc.records as Array<Record<string, unknown>>) : [];
  if (!records.length || records.length > 50) problems.push('records 應為 1–50 筆');
  const hashes = records.map((r) => String(r?.record_hash ?? ''));
  if (hashes.some((h) => !HEX64.test(h))) problems.push('records[].record_hash 格式不符');
  let keyId: string | null = null;
  try {
    const pk = fromB64url(String(doc.requester_public_key));
    if (pk.length === 32) keyId = escrowKeyId(pk);
    else problems.push('requester_public_key 不是 X25519 公鑰');
  } catch {
    problems.push('requester_public_key 不是 base64url');
  }
  const trigger = typeof doc.trigger === 'string' ? doc.trigger : null;
  const src = legacy ? null : typeof doc.source_document_sha256 === 'string' ? doc.source_document_sha256 : null;
  if (!legacy && (!src || !HEX64.test(src))) problems.push('source_document_sha256 格式不符');
  const att = isObj(j.attestation) ? j.attestation : undefined;
  let signature: AuthorizationReport['signature'];
  if (legacy) signature = { status: 'not_applicable', detail: '舊格式以公證人或許可憑證簽署；v0.1.14 起停收，本驗證器不驗憑證鏈' };
  else if (!att || !isObj(att.signature)) {
    signature = { status: 'fail', detail: '缺 attestation 或其簽章' };
  } else {
    const s = att.signature as { key_id: string; alg: string; value: string };
    const keys = logKeysFrom(others);
    const pk = keys.get(s.key_id);
    if (!pk) signature = { status: 'not_checked', detail: `未提供金鑰 ${s.key_id} 之公鑰（一併提供同一服務區之證明包即可驗）` };
    else {
      const { signature: _drop, ...rest } = att;
      const ok = verifyObject(pk, 'release_attestation' as unknown as SignatureKind, { document: doc, attestation: rest }, s as never);
      const key = judgeKey(s.key_id, keyFingerprint(pk), 'log', typeof doc.region === 'string' ? doc.region : undefined, new Set((opts.trustedKeyFingerprints ?? []).map((x) => x.trim().toLowerCase())));
      signature = ok
        ? { status: key.state === 'pinned' ? 'pass' : 'not_checked', detail: key.state === 'pinned' ? 'ADR Ledger 日誌金鑰簽章正確，金鑰已信任' : 'ADR Ledger 日誌金鑰簽章正確，但金鑰未在信任清單（以 --trust-key 指定指紋）', key }
        : { status: 'fail', detail: '簽章不符：授權書內容在簽章後被改過，或不是這把金鑰簽的', key };
    }
  }
  return {
    source: f.name,
    format,
    legacy,
    trigger,
    trigger_label: trigger ? (AUTHORIZATION_TRIGGER_LABELS[trigger] ?? trigger) : '—',
    source_document_sha256: src,
    source_label: trigger ? (SOURCE_LABELS[trigger] ?? null) : null,
    records: records.length,
    record_hashes: hashes,
    requester_key_id: keyId,
    issued_at: typeof doc.issued_at === 'string' ? doc.issued_at : null,
    authorization_sha256: sha256Hex(utf8(canonicalizeToString(j))),
    attestation_kind: att && typeof att.kind === 'string' ? att.kind : null,
    attestation_label: att && typeof att.kind === 'string' ? (ATTESTATION_LABELS[att.kind] ?? null) : null,
    signature,
    problems,
  };
}

export function formatAuthorizationText(rs: AuthorizationReport[]): string {
  const out: string[] = ['', '── 釋出授權書 ──'];
  for (const r of rs) {
    out.push(`${r.source}：${r.legacy ? '舊格式（adr-release-authorization/1，v0.1.13 以前；已停收）' : r.format}`);
    out.push(`  開啟依據：${r.trigger_label}`);
    if (r.source_document_sha256) out.push(`  來源文件指紋：${r.source_document_sha256}${r.source_label ? `（${r.source_label}）` : ''}`);
    out.push(`  紀錄：${r.records} 筆；申請人一次性金鑰：${r.requester_key_id ? r.requester_key_id.slice(0, 16) : '—'}…；出具時間：${r.issued_at ?? '—'}`);
    if (r.attestation_label) out.push(`  證明方式：${r.attestation_label}`);
    out.push(`  授權書雜湊（應與公開開啟紀錄 authorization_sha256 相同）：${r.authorization_sha256}`);
    const mark = { pass: '✓', fail: '✗', not_checked: '－', not_applicable: '－' }[r.signature.status];
    out.push(`  ${mark} ADR 簽章：${r.signature.detail}`);
    if (!r.legacy) out.push('  － 保管紀錄中之同意／通知事件是否存在、是否仍有效：需 ADR Ledger 之資料，本機無法查核');
    for (const p of r.problems) out.push(`  ✗ ${p}`);
  }
  return out.join('\n');
}

export const authorizationFailed = (r: AuthorizationReport) => r.signature.status === 'fail' || r.problems.length > 0;
