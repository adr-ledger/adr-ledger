// A7（v0.1.19，spec 01 §9）SDK 遮蔽選項：送件前依規則把雜湊欄位中的個資換成固定字串，遮蔽清單寫入雜湊欄位
// `redaction_manifest`，其 SHA-256(JCS) 寫入 `redaction_manifest_hash`；驗證器照列（不影響結論）。
// 用在只存指紋之開發者層：原文（本地原文庫）裡就沒有被遮蔽的值，之後交出原文也不含個資。與託管互不干擾。
// Python：adr_ledger.redaction（同一規則；跨語言向量 sdks/testdata/redaction.json）。
//
// 規則（rules）：以點分隔之路徑，作用於紀錄之雜湊欄位（不含明文分類欄位）；`*` 配對物件任一鍵或陣列任一元素；
// 鍵本身含點者不支援。被配對到之值（任何型別）整個換成 replacement（預設 "[REDACTED]"）。
// 摘要雜湊以遮蔽後之值計算：`ext.input_summary` → `input_summary_hash`、`ext.result_payload` → `result_payload_hash`。
import { canonicalize, sha256Hex } from '@adr-ledger/core';
import { contentHash } from './hashing.js';
import { RecordInputError } from './errors.js';

export const REDACTION_FORMAT = 'adr-redaction/1';
export const DEFAULT_REDACTION_REPLACEMENT = '[REDACTED]';

export interface RedactionOptions {
  /** Dotted paths into the hashed fields, e.g. `parameters.email`, `counterparty`, `ext.input_summary`, `parameters.items.*.phone`. */
  rules: string[];
  /** Replacement value (default "[REDACTED]"). */
  replacement?: string;
}

export interface RedactionManifest {
  format: typeof REDACTION_FORMAT;
  replacement: string;
  rules: string[];
  /** Concrete paths that were replaced (arrays of keys / indexes as strings), sorted by the UTF-8 bytes of their JCS. */
  redacted: string[][];
}

const DIGEST_OF: Array<[string, string]> = [
  ['input_summary', 'input_summary_hash'],
  ['result_payload', 'result_payload_hash'],
];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

export function checkRedactionOptions(o: RedactionOptions | undefined): RedactionOptions | undefined {
  if (o === undefined) return undefined;
  if (!Array.isArray(o.rules) || !o.rules.length || o.rules.some((r) => typeof r !== 'string' || !r || r.split('.').some((s) => !s)))
    throw new RecordInputError('redaction.rules must be non-empty dotted paths');
  for (const r of o.rules) {
    if (r.split('.')[0] === 'redaction_manifest' || r.split('.')[0] === 'redaction_manifest_hash') throw new RecordInputError('redaction.rules cannot target redaction_manifest');
  }
  if (o.replacement !== undefined && typeof o.replacement !== 'string') throw new RecordInputError('redaction.replacement must be a string');
  return o;
}

function walk(node: unknown, segs: string[], at: string[], hits: string[][]): unknown {
  if (!segs.length) {
    hits.push(at);
    return undefined; // marker: replace
  }
  const [head, ...rest] = segs;
  if (Array.isArray(node)) {
    const idx = head === '*' ? node.map((_, i) => i) : /^\d+$/.test(head!) && Number(head) < node.length ? [Number(head)] : [];
    for (const i of idx) walk(node[i], rest, [...at, String(i)], hits);
  } else if (isObj(node)) {
    const keys = head === '*' ? Object.keys(node) : Object.prototype.hasOwnProperty.call(node, head!) ? [head!] : [];
    for (const k of keys) walk(node[k], rest, [...at, k], hits);
  }
  return node;
}

function setAt(root: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: any = root;
  for (let i = 0; i < path.length - 1; i++) cur = cur[Array.isArray(cur) ? Number(path[i]) : path[i]!];
  const last = path[path.length - 1]!;
  if (Array.isArray(cur)) cur[Number(last)] = value;
  else cur[last] = value;
}

/**
 * Applies the rules to a copy of the hashed fields. Returns the new hashed fields with `redaction_manifest` and
 * `redaction_manifest_hash` added (also when nothing matched: the manifest then states the rules that were applied).
 */
export function applyRedaction(hashed: Record<string, unknown>, o: RedactionOptions): Record<string, unknown> {
  const replacement = o.replacement ?? DEFAULT_REDACTION_REPLACEMENT;
  const out = structuredClone(hashed) as Record<string, unknown>;
  const hits: string[][] = [];
  for (const rule of o.rules) walk(out, rule.split('.'), [], hits);
  const uniq = new Map<string, string[]>();
  for (const p of hits) uniq.set(JSON.stringify(p), p);
  // parents first so a nested hit under an already-replaced subtree is dropped
  const sorted = [...uniq.values()].sort((a, b) => a.length - b.length);
  const applied: string[][] = [];
  for (const p of sorted) {
    if (applied.some((q) => q.length < p.length && q.every((s, i) => s === p[i]))) continue;
    setAt(out, p, replacement);
    applied.push(p);
  }
  applied.sort((a, b) => compareBytes(canonicalize(a), canonicalize(b))); // UTF-8 bytes of JCS
  for (const [extKey, digest] of DIGEST_OF) {
    if (applied.some((p) => p[0] === 'ext' && p[1] === extKey) && isObj(out.ext) && out.ext[extKey] !== undefined && out[digest] !== undefined) {
      out[digest] = contentHash(out.ext[extKey]);
    }
  }
  const manifest: RedactionManifest = { format: REDACTION_FORMAT, replacement, rules: [...o.rules], redacted: applied };
  out.redaction_manifest = manifest;
  out.redaction_manifest_hash = redactionManifestHash(manifest);
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

/** SHA-256(JCS(manifest)), lowercase hex. */
export function redactionManifestHash(m: RedactionManifest): string {
  return sha256Hex(canonicalize(m));
}
