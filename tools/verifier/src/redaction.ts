// A7（v0.1.19，規格 01 §9）遮蔽清單之呈現：原文（通過檢查 1 者）所載 redaction_manifest 照列——遮蔽規則、被換掉之路徑、
// 以及 redaction_manifest_hash 是否等於 SHA-256(JCS(清單))。不是檢查、不影響結論（清單本身在已驗證之原文內，改了檢查 1 就會 ✗）。
import { canonicalHash, type LogEntry } from './core.js';

export const REDACTION_NOTE = '送件前由 SDK 依規則遮蔽之欄位（值已換成固定字串，原值不在原文內、無法還原）；清單在原文之雜湊欄位，只列出、不影響結論。';

export interface RedactionListing {
  record: string;
  record_hash: string;
  format: string;
  replacement: string;
  rules: string[];
  redacted: string[];
  manifest_hash_matches: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function redactionListings(items: Array<{ recordVerified: boolean; full?: Record<string, unknown>; sub?: Record<string, unknown>; entry?: LogEntry }>): RedactionListing[] {
  const out: RedactionListing[] = [];
  for (const it of items) {
    if (!it.recordVerified || !it.full || !it.sub || !it.entry) continue;
    const m = it.full.redaction_manifest;
    if (!isObj(m)) continue;
    const arr = (v: unknown) => (Array.isArray(v) ? v : []);
    out.push({
      record: `${String(it.sub.phase)}#${it.entry.seq}`,
      record_hash: String(it.sub.record_hash),
      format: String(m.format),
      replacement: String(m.replacement),
      rules: arr(m.rules).map(String),
      redacted: arr(m.redacted).map((p) => arr(p).map(String).join('.')),
      manifest_hash_matches: typeof it.full.redaction_manifest_hash === 'string' && it.full.redaction_manifest_hash === canonicalHash(m),
    });
  }
  return out;
}

export function redactionLine(x: RedactionListing): string {
  const what = x.redacted.length ? `遮蔽 ${x.redacted.join('、')}` : '規則未配對到任何欄位';
  return `${x.record}：${what}（規則 ${x.rules.join('、')}；替換為「${x.replacement}」；清單雜湊${x.manifest_hash_matches ? '相符' : '不符'}）`;
}
