// 驗證核心：完全離線、不呼叫 ADR Ledger 的任何線上服務。CLI 與網頁共用本檔。
//
// 檢查分組（texts.ts GROUPS）：
//   0 format    檔案格式與版本
//   1 record    原文沒被改（record_hash 重算、明文欄位一致、代理人簽章）
//   2 inclusion 紀錄在當批總指紋內（葉雜湊、inclusion proof、consistency）
//   3 signature ADR Ledger 簽發（STH、收據簽章、金鑰快照、金鑰指紋釘選）
//   4 timestamp 時間點（RFC 3161）
//   5 anchor    連 ADR Ledger 都改不了（region_head 由本檔驗；OTS 由錨定元件介面）
//   ＋ chain    設定／輸入／輸出串接（多筆時）
//
// 結論三態：任一 fail → 不一致；否則任一「必要」項未驗 → 無法驗證；否則一致。
// 檢查 4、5 預設非必要（strict 時為必要）；未驗時結論附「不及時間點／錨定」。未驗永不算通過。

import { compareSegments, type CompareFinding } from './compare.js';
import {
  canonicalizeToString,
  computeRecordHash,
  entryLeafHashHex,
  fromB64url,
  fromHex,
  keyFingerprint,
  leafHash,
  canonicalize,
  toHex,
  verifyConsistencyHex,
  verifyInclusionHex,
  verifyObject,
  SPEC_ID,
  SCHEMA_VERSION,
  sha256,
  CANONICALIZATION,
  NON_PREIMAGE_FIELDS,
  COMMON_OPTIONAL,
  COMMON_REQUIRED,
  PHASE_FIELDS,
  PHASES,
  RECONCILE_TAG_FIELD,
  RECONCILE_TAG_PHASES,
  type Phase,
  type LogEntry,
  type Receipt,
  type Sth,
  parseSchemaId,
} from './core.js';
import {
  anchorTimeOrderProblem,
  blockTimeOf,
  BITCOIN_TIME_TOLERANCE_MS,
  TSA_CLOCK_SKEW_MS,
  chooseHeaders,
  defaultExternalVerifiers,
  type BitcoinNetwork,
  type ExternalVerifiers,
  type RegionHead,
} from './l2l3.js';
import { classify, pairInputs, parseOriginal, type NamedJson, type ParsedOriginal, type SecretOverride } from './inputs.js';
import { CASE_GROUPS, GROUP_ORDER, type GroupId } from './texts.js';
import { KNOWN_A_KEYS_VERSION, type KeyTrust } from './trust.js';
import { DUPLICATE_KEY_PROBLEM } from './strict-json.js';
import { crossChecks, parseMirror, type RegionRootClaim, type SthNode } from './crosscheck.js';
import { verifyCertificateDoc, type CertificateReport } from './certificate.js';
import { certificateVersions, type CertificateVersion } from './versions.js';
import { confirmationChecks, upstreamIds, type UpstreamId } from './confirmation.js';
import { buildApportionment, type ApportionmentReport } from './apportionment.js';
import { redactionListings, type RedactionListing } from './redaction.js';

export const VERIFIER_NAME = 'adr-verify';
export const VERIFIER_VERSION = '0.1.0';

export type { Status, Reason, CheckResult } from './checks.js';
import { Collector, pinCheck, type CheckResult, type Reason, type Status } from './checks.js';

export interface GroupSummary {
  group: GroupId;
  status: Status;
}

export interface ItemReport {
  label: string;
  original_file?: string;
  bundle_file?: string;
  phase?: string;
  record_hash?: string;
  log_id?: string;
  seq?: number;
  salt_source?: 'salt' | 'm';
  checks: CheckResult[];
  groups: GroupSummary[];
}

export type Verdict = 'consistent' | 'inconsistent' | 'unverifiable';

export interface CaseReport {
  verifier: {
    name: string;
    version: string;
    spec: string;
    external: { timestamp: string; anchor: string };
    /** 比特幣網路；regtest 僅示範，不具證據力 */
    bitcoin_network: BitcoinNetwork;
    /** 使用者另行指定之 TSA 根憑證指紋（SHA-256(DER) hex） */
    extra_tsa_roots: string[];
  };
  verdict: Verdict;
  /** 未驗而未計入結論之檢查組（預設：時間點、錨定） */
  not_covered: GroupId[];
  items: ItemReport[];
  chain: CheckResult[];
  /** 本次驗證實際用到的 ADR Ledger 金鑰指紋（SHA-256(原始公鑰) hex），供與 ADR Ledger 公開之指紋比對 */
  a_key_fingerprints: Array<{ key_id: string; fingerprint: string }>;
  /** ADR Ledger 金鑰信任判定：內建清單版本、每把金鑰之狀態、是否用到 demo 金鑰 */
  trust: {
    builtin_version: string;
    keys: KeyTrust[];
    /** 使用者以 --trust-key 指定之指紋（原樣、小寫） */
    user_fingerprints: string[];
    /** 任一已釘選金鑰為 demo 金鑰：報告開頭與結論標示「demo 金鑰，不具證據力」 */
    demo: boolean;
  };
  /** 證明書（certificate）：ADR Ledger 簽章、保管鏈頭錨定（spec 06-certificate §6、05-anchoring §2.2） */
  certificates: CertificateReport[];
  /** 跨證明包與鏡像之 STH 比對 */
  crosscheck: CheckResult[];
  /** 三段比對：部署者所存設定 ↔ 載入設定 ↔ 動作；不影響 verdict */
  comparison: CompareFinding[];
  /** 證明書版本鏈（spec 06-certificate §9）：本次提供之證明書依出具時間排列，標示取代關係；不影響 verdict（除非版本關聯本身不符） */
  certificate_versions: CertificateVersion[];
  /** v0.1.8：通過檢查 1 之原文所載上游請求編號（provider_request_id／provider_response_id）；ADR Ledger 不向上游查證，不影響 verdict */
  upstream_ids: UpstreamId[];
  /** v0.1.19（01 §8）：通過檢查 1 之原文所載遮蔽清單（只列出、不影響結論）。 */
  redactions: RedactionListing[];
  ignored_inputs: Array<{ name: string; reason: string }>;
  /** v0.1.18 歸因報告（規格 07-apportionment）：只在 VerifyOptions.apportionment 時產生；不影響 verdict */
  apportionment?: ApportionmentReport;
}

export interface VerifyOptions {
  external?: ExternalVerifiers;
  /** 時間點、錨定未驗時亦判「無法驗證」 */
  strict?: boolean;
  /** 信任之 ADR Ledger 金鑰指紋（hex）；提供時，簽章所用金鑰必須在其中 */
  trustedKeyFingerprints?: string[];
  /** 使用者自備比特幣區塊頭，轉交 AnchorVerifier（優先於證明包內附快照） */
  blockHeaders?: Record<number, string>;
  /** 另行信任之 TSA 根憑證（DER）；未注入 external 時用於預設時戳驗證 */
  extraTsaRoots?: Uint8Array[];
  /** 預設 mainnet；regtest 僅供示範（報告與結論標示不具證據力） */
  bitcoinNetwork?: BitcoinNetwork;
  /** 公開樹根鏡像快照（adrl-mirror/1 之 keys.json、sth/*.json 等），參與跨證明包比對 */
  mirror?: NamedJson[];
  /** v0.1.18：另產生歸因報告（CaseReport.apportionment）；不影響 verdict */
  apportionment?: boolean;
  /** 歸因報告 generated.at 之時鐘（測試用） */
  now?: () => Date;
}

// ---------------------------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;
const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const isNat = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** 該 phase 之明文欄位名（送件紀錄可有之欄位，不含 record_hash／late_submission），同 SDK plaintextFields。 */
export function plaintextFieldsOf(phase: string): string[] {
  if (!(PHASES as readonly string[]).includes(phase)) return [];
  const pf = PHASE_FIELDS[phase as Phase];
  const names = new Set<string>([...COMMON_REQUIRED, ...COMMON_OPTIONAL, ...pf.required, ...pf.optional]);
  if ((RECONCILE_TAG_PHASES as readonly string[]).includes(phase)) names.add(RECONCILE_TAG_FIELD);
  for (const f of NON_PREIMAGE_FIELDS) names.delete(f);
  return [...names];
}

function canonEq(a: unknown, b: unknown): boolean {
  try {
    return canonicalizeToString(a) === canonicalizeToString(b);
  } catch {
    return JSON.stringify(a) === JSON.stringify(b);
  }
}

function short(h: unknown): string {
  return typeof h === 'string' && h.length > 16 ? `${h.slice(0, 12)}…` : String(h);
}

/** 列出證明包缺漏或型別錯誤之欄位路徑。 */
function bundleProblems(b: Record<string, unknown>): string[] {
  const p: string[] = [];
  const need = (cond: boolean, path: string) => {
    if (!cond) p.push(path);
  };
  const entry = b.entry;
  need(isObj(entry), 'entry');
  if (isObj(entry)) {
    const li = entry.leaf_input;
    need(isObj(li), 'entry.leaf_input');
    need(isHex64(entry.leaf_hash), 'entry.leaf_hash');
    if (isObj(li)) {
      need(typeof li.log_id === 'string', 'entry.leaf_input.log_id');
      need(isNat(li.seq), 'entry.leaf_input.seq');
      need(typeof li.received_at === 'string', 'entry.leaf_input.received_at');
      need(isObj(li.record), 'entry.leaf_input.record');
      if (isObj(li.record)) need(isHex64(li.record.record_hash), 'entry.leaf_input.record.record_hash');
      need(isObj(li.submission_sig), 'entry.leaf_input.submission_sig');
    }
  }
  for (const k of ['receipt', 'sth'] as const) {
    const s = b[k];
    need(isObj(s) && isObj(s.payload), `${k}.payload`);
    need(isObj(s) && isObj(s.signature), `${k}.signature`);
  }
  const inc = b.inclusion;
  need(isObj(inc), 'inclusion');
  if (isObj(inc)) {
    need(isNat(inc.seq), 'inclusion.seq');
    need(isNat(inc.tree_size), 'inclusion.tree_size');
    need(Array.isArray(inc.audit_path) && inc.audit_path.every(isHex64), 'inclusion.audit_path');
  }
  if (isObj(b.sth) && isObj(b.sth.payload)) {
    need(isNat(b.sth.payload.tree_size), 'sth.payload.tree_size');
    need(isHex64(b.sth.payload.root_hash), 'sth.payload.root_hash');
  }
  const keys = b.keys;
  need(isObj(keys), 'keys');
  if (isObj(keys)) {
    need(Array.isArray(keys.a_log_keys) && keys.a_log_keys.length > 0, 'keys.a_log_keys');
    need(isObj(keys.agent_key), 'keys.agent_key');
  }
  if ('consistency' in b) need(Array.isArray(b.consistency), 'consistency');
  if ('timestamps' in b) need(Array.isArray(b.timestamps), 'timestamps');
  if ('anchors' in b) need(Array.isArray(b.anchors), 'anchors');
  return p;
}

interface KeyInfo {
  key_id: string;
  pk: Uint8Array;
  not_before?: string;
  not_after?: string;
}

function loadLogKeys(raw: unknown[]): { keys: Map<string, KeyInfo>; bad: string[] } {
  const keys = new Map<string, KeyInfo>();
  const bad: string[] = [];
  raw.forEach((k, i) => {
    if (!isObj(k) || typeof k.key_id !== 'string' || typeof k.public_key !== 'string') {
      bad.push(`a_log_keys[${i}] 欄位缺漏`);
      return;
    }
    if (k.alg !== 'Ed25519') {
      bad.push(`${k.key_id}：演算法 ${String(k.alg)} 不支援`);
      return;
    }
    try {
      const pk = fromB64url(k.public_key);
      if (pk.length !== 32) throw new Error('length');
      const info: KeyInfo = { key_id: k.key_id, pk };
      if (typeof k.not_before === 'string') info.not_before = k.not_before;
      if (typeof k.not_after === 'string') info.not_after = k.not_after;
      keys.set(k.key_id, info);
    } catch {
      bad.push(`${k.key_id}：公鑰格式錯誤`);
    }
  });
  return { keys, bad };
}

function withinValidity(k: KeyInfo, t: string): boolean {
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return false;
  if (k.not_before && ms < Date.parse(k.not_before)) return false;
  if (k.not_after && ms > Date.parse(k.not_after)) return false;
  return true;
}

interface KnownSth {
  tree_size: number;
  root_hash: string;
  timestamp: string;
  source: string;
  key_id: string;
}

interface ItemContext {
  report: ItemReport;
  /** 原文已通過 record_hash 重算（可信任其雜湊欄位） */
  recordVerified: boolean;
  full?: Record<string, unknown>;
  sub?: Record<string, unknown>;
  entry?: LogEntry;
  usedKeys: Map<string, string>;
  /** 本證明包中簽章已驗之 STH（跨證明包比對用） */
  sths: SthNode[];
  /** 已驗之一致性證明（小 → 大） */
  links: Array<[number, number]>;
  /** 證明包所附區域總樹根（anchors[].region_head；跨鏡像比對用） */
  regionRoots: RegionRootClaim[];
  trust: KeyTrust[];
}

// ---------------------------------------------------------------------------------------------

async function verifyItem(
  original: ParsedOriginal | undefined,
  bundleIn: NamedJson | undefined,
  opts: VerifyOptions,
  ext: ExternalVerifiers,
): Promise<ItemContext> {
  const c = new Collector();
  const report: ItemReport = { label: '', checks: c.checks, groups: [] };
  const ctx: ItemContext = { report, recordVerified: false, usedKeys: new Map(), sths: [], links: [], regionRoots: [], trust: [] };
  if (original) {
    report.original_file = original.name;
    if (original.saltSource) report.salt_source = original.saltSource;
    if (original.record) ctx.full = original.record;
  }
  if (bundleIn) report.bundle_file = bundleIn.name;
  const strict = !!opts.strict;

  // ---- 0 format ------------------------------------------------------------------------------
  if (original && original.problems.length) {
    const unsupported = original.problems.some((p) => p.includes('不支援'));
    c.add('format', '0.original', '原文檔格式', 'unverified', original.problems.join('；'), {
      reason: unsupported ? 'unsupported' : 'malformed',
    });
  } else if (original) {
    c.add('format', '0.original', '原文檔格式', 'pass', `完整紀錄＋${original.saltSource === 'm' ? '主秘密 m（已衍生鹽）' : '鹽'}`);
  } else {
    c.skip('format', '0.original', '原文檔格式', '未提供原文檔：檢查 1 無法進行（其餘檢查仍可驗證 ADR Ledger 端證據）', 'not_provided');
  }

  const b = bundleIn?.json;
  let bundleOk = false;
  if (!bundleIn) {
    c.skip('format', '0.bundle', '證明包格式', '未提供證明包', 'not_provided');
  } else if (bundleIn.duplicateKeys?.length) {
    c.skip('format', '0.bundle', '證明包格式', DUPLICATE_KEY_PROBLEM(bundleIn.duplicateKeys), 'malformed');
  } else if (!isObj(b)) {
    c.skip('format', '0.bundle', '證明包格式', '證明包不是 JSON 物件', 'malformed');
  } else if (b.spec !== SPEC_ID || b.type !== 'proof_bundle') {
    c.skip('format', '0.bundle', '證明包格式', `證明包版本 ${String(b.spec)}／類型 ${String(b.type)} 不支援（本驗證器支援 ${SPEC_ID} proof_bundle）`, 'unsupported');
  } else {
    const probs = bundleProblems(b);
    if (probs.length) c.skip('format', '0.bundle', '證明包格式', `證明包欄位缺漏或型別錯誤：${probs.join('、')}`, 'malformed');
    else {
      const li = (b.entry as Record<string, unknown>).leaf_input as Record<string, unknown>;
      const rec = li.record as Record<string, unknown>;
      if (li.spec !== SPEC_ID || rec.schema_version !== SCHEMA_VERSION || rec.canonicalization !== CANONICALIZATION) {
        c.skip(
          'format',
          '0.bundle',
          '證明包格式',
          `日誌項目版本不支援：spec=${String(li.spec)}、schema_version=${String(rec.schema_version)}、canonicalization=${String(rec.canonicalization)}`,
          'unsupported',
        );
      } else {
        bundleOk = true;
        c.add('format', '0.bundle', '證明包格式', 'pass', `${SPEC_ID}；schema ${SCHEMA_VERSION}；${CANONICALIZATION}`);
      }
    }
  }

  const GROUPS_AFTER: Array<[GroupId, string, string]> = [
    ['record', '1.hash', '重算 record_hash'],
    ['record', '1.fields', '明文欄位與原文一致'],
    ['record', '1.agent_sig', '代理人簽章'],
    ['inclusion', '2.leaf', '葉雜湊'],
    ['inclusion', '2.path', 'inclusion proof → STH 根'],
    ['signature', '3.sth', 'STH 簽章（ADR Ledger）'],
    ['signature', '3.receipt', '收據簽章與內容（ADR Ledger）'],
    ['signature', '3.pin', 'ADR Ledger 金鑰與公開指紋相符'],
    ['timestamp', '4.tsa', 'RFC 3161 時戳'],
    ['anchor', '5.ots', '比特幣錨定'],
  ];
  if (!bundleOk) {
    for (const [g, id, t] of GROUPS_AFTER) {
      c.skip(g, id, t, '證明包無法使用', 'dependency', g === 'timestamp' || g === 'anchor' ? strict : true);
    }
    finalizeGroups(report);
    return ctx;
  }

  const bundle = b as Record<string, unknown>;
  const entry = (bundle.entry as Record<string, unknown>).leaf_input as unknown as LogEntry;
  const sub = entry.record as unknown as Record<string, unknown>;
  const receipt = bundle.receipt as Receipt;
  const sth = bundle.sth as Sth;
  const inclusion = bundle.inclusion as { seq: number; tree_size: number; audit_path: string[] };
  const keysObj = bundle.keys as { a_log_keys: unknown[]; agent_key: Record<string, unknown> };
  ctx.entry = entry;
  ctx.sub = sub;
  report.phase = String(sub.phase);
  report.record_hash = String(sub.record_hash);
  report.log_id = entry.log_id;
  report.seq = entry.seq;

  // ---- 1 record ------------------------------------------------------------------------------
  const originalUsable = !!original && !original.problems.length && !!original.record && !!original.salt;
  if (!originalUsable) {
    const why = original ? '原文檔無法使用（見檢查 0）' : '未提供原文與鹽';
    c.skip('record', '1.hash', '重算 record_hash', why, original ? 'dependency' : 'not_provided');
    c.skip('record', '1.fields', '明文欄位與原文一致', why, original ? 'dependency' : 'not_provided');
  } else {
    const full = original!.record!;
    let recomputed: string | undefined;
    let err: string | undefined;
    try {
      recomputed = computeRecordHash(full, original!.salt!);
    } catch (e) {
      err = (e as Error).message;
    }
    if (err) {
      c.add('record', '1.hash', '重算 record_hash', 'fail', `原文無法依 ${CANONICALIZATION} 正規化：${err}`);
    } else if (recomputed === sub.record_hash) {
      ctx.recordVerified = true;
      c.add('record', '1.hash', '重算 record_hash', 'pass', `SHA-256(JCS(原文) ‖ 鹽) = ${recomputed}，與 ADR Ledger 收到者相同`);
    } else {
      c.add(
        'record',
        '1.hash',
        '重算 record_hash',
        'fail',
        `重算得 ${recomputed}，ADR Ledger 收到的是 ${String(sub.record_hash)}：原文被改過，或鹽／主秘密 m 不對`,
      );
    }
    // 雙向比對：送件之每個欄位須在原文中同值；原文中該 phase 之每個明文欄位亦須出現在送件中。
    const mism: string[] = [];
    for (const [k, v] of Object.entries(sub)) {
      if ((NON_PREIMAGE_FIELDS as readonly string[]).includes(k)) continue;
      if (!(k in full)) mism.push(`${k}（原文缺）`);
      else if (!canonEq(full[k], v)) mism.push(`${k}（原文 ${JSON.stringify(full[k])}，送件 ${JSON.stringify(v)}）`);
    }
    const plain = plaintextFieldsOf(String(full.phase ?? sub.phase));
    for (const k of plain) {
      if (k in full && !(k in sub)) mism.push(`${k}（原文有 ${JSON.stringify(full[k])}，送件缺）`);
    }
    const compared = new Set([...Object.keys(sub).filter((k) => !(NON_PREIMAGE_FIELDS as readonly string[]).includes(k)), ...plain.filter((k) => k in full)]);
    if (mism.length) c.add('record', '1.fields', '明文欄位與原文一致', 'fail', `不一致：${mism.join('、')}`);
    else c.add('record', '1.fields', '明文欄位與原文一致', 'pass', `${compared.size} 個明文欄位（送件與原文雙向）皆相同`);
  }

  // agent signature
  {
    const ak = keysObj.agent_key;
    const sig = entry.submission_sig;
    const problems: string[] = [];
    let pk: Uint8Array | undefined;
    try {
      if (ak.alg !== 'Ed25519') problems.push(`代理人金鑰演算法 ${String(ak.alg)} 不支援`);
      pk = fromB64url(String(ak.public_key));
      if (pk.length !== 32) problems.push('代理人公鑰長度錯誤');
    } catch {
      problems.push('代理人公鑰格式錯誤');
    }
    if (problems.length || !pk) {
      c.skip('record', '1.agent_sig', '代理人簽章', problems.join('；'), 'malformed');
    } else if (sig.key_id !== ak.key_id || receipt.payload.signer_key_id !== ak.key_id) {
      c.add(
        'record',
        '1.agent_sig',
        '代理人簽章',
        'fail',
        `金鑰代號不一致：簽章 ${String(sig.key_id)}、收據 ${String(receipt.payload.signer_key_id)}、快照 ${String(ak.key_id)}`,
      );
    } else if (verifyObject(pk, 'submission', sub, sig)) {
      c.add('record', '1.agent_sig', '代理人簽章', 'pass', `送件紀錄由代理人金鑰 ${sig.key_id}（指紋 ${short(keyFingerprint(pk))}）簽署`);
    } else {
      c.add('record', '1.agent_sig', '代理人簽章', 'fail', '代理人簽章無效：送件紀錄在簽署後被改動，或金鑰不符');
    }
  }

  // ---- 2 inclusion ---------------------------------------------------------------------------
  let leafHex: string | undefined;
  let leafOk = false;
  try {
    leafHex = entryLeafHashHex(entry);
  } catch (e) {
    c.add('inclusion', '2.leaf', '葉雜湊', 'fail', `日誌項目無法正規化：${(e as Error).message}`);
  }
  if (leafHex !== undefined) {
    const declared = (bundle.entry as Record<string, unknown>).leaf_hash;
    if (leafHex !== declared) {
      c.add('inclusion', '2.leaf', '葉雜湊', 'fail', `重算葉雜湊 ${short(leafHex)}，證明包宣稱 ${short(declared)}：日誌項目被改過`);
    } else if (leafHex !== receipt.payload.leaf_hash) {
      c.add('inclusion', '2.leaf', '葉雜湊', 'fail', `收據上的葉雜湊 ${short(receipt.payload.leaf_hash)} 與日誌項目 ${short(leafHex)} 不同`);
    } else {
      leafOk = true;
      c.add('inclusion', '2.leaf', '葉雜湊', 'pass', `SHA-256(0x00 ‖ 日誌項目) = ${leafHex}`);
    }
  }

  const known: KnownSth[] = [];
  {
    const pos: string[] = [];
    if (inclusion.seq !== entry.seq) pos.push(`inclusion.seq ${inclusion.seq} ≠ 日誌項目 seq ${entry.seq}`);
    if (inclusion.tree_size !== sth.payload.tree_size) pos.push(`inclusion.tree_size ${inclusion.tree_size} ≠ STH tree_size ${sth.payload.tree_size}`);
    if (sth.payload.log_id !== entry.log_id) pos.push(`STH 日誌 ${sth.payload.log_id} ≠ 日誌項目 ${entry.log_id}`);
    if (!(entry.seq < sth.payload.tree_size)) pos.push(`seq ${entry.seq} 不在大小 ${sth.payload.tree_size} 的樹內`);
    if (pos.length) {
      c.add('inclusion', '2.path', 'inclusion proof → STH 根', 'fail', pos.join('；'));
    } else if (!leafOk || leafHex === undefined) {
      c.skip('inclusion', '2.path', 'inclusion proof → STH 根', '葉雜湊未通過');
    } else if (verifyInclusionHex(leafHex, inclusion.seq, inclusion.tree_size, inclusion.audit_path, sth.payload.root_hash)) {
      c.add(
        'inclusion',
        '2.path',
        'inclusion proof → STH 根',
        'pass',
        `第 ${entry.seq} 筆經 ${inclusion.audit_path.length} 個節點算至大小 ${inclusion.tree_size} 之樹根 ${short(sth.payload.root_hash)}`,
      );
    } else {
      c.add('inclusion', '2.path', 'inclusion proof → STH 根', 'fail', '由葉沿 audit_path 算出的根與 STH 根不同：證明路徑被竄改或紀錄不在此樹');
    }
  }

  // ---- 3 signature ---------------------------------------------------------------------------
  const { keys, bad } = loadLogKeys(keysObj.a_log_keys);
  const sigCheck = (kind: 'sth' | 'receipt', obj: { payload: unknown; signature: { key_id: string; alg: string; value: string } }, at: string) => {
    const k = keys.get(obj.signature.key_id);
    if (!k) return { ok: false, msg: `簽章金鑰 ${obj.signature.key_id} 不在證明包的 ADR Ledger 金鑰快照中` };
    if (!withinValidity(k, at)) return { ok: false, msg: `金鑰 ${k.key_id} 於 ${at} 不在有效期間（${k.not_before ?? '—'}～${k.not_after ?? '—'}）` };
    const ok = verifyObject(k.pk, kind, obj.payload, obj.signature as never);
    if (ok) ctx.usedKeys.set(k.key_id, keyFingerprint(k.pk));
    return { ok, msg: ok ? `金鑰 ${k.key_id}（指紋 ${short(keyFingerprint(k.pk))}）` : `以金鑰 ${k.key_id} 驗證失敗：內容在簽署後被改動或簽章偽造` };
  };
  const sthPayloadOk = sth.payload.spec === SPEC_ID && sth.payload.type === 'sth';
  let sthSigOk = false;
  {
    const r = sthPayloadOk ? sigCheck('sth', sth, sth.payload.timestamp) : { ok: false, msg: 'STH 類型或版本錯誤' };
    sthSigOk = r.ok;
    c.add('signature', '3.sth', 'STH 簽章（ADR Ledger）', r.ok ? 'pass' : 'fail', (r.ok ? `大小 ${sth.payload.tree_size}、時間 ${sth.payload.timestamp}；` : '') + r.msg + (bad.length ? `（另有金鑰快照問題：${bad.join('；')}）` : ''));
    if (r.ok) known.push({ tree_size: sth.payload.tree_size, root_hash: sth.payload.root_hash, timestamp: sth.payload.timestamp, source: 'sth', key_id: sth.signature.key_id });
  }
  {
    const rp = receipt.payload;
    const diffs: string[] = [];
    if (rp.spec !== SPEC_ID || rp.type !== 'receipt') diffs.push('收據類型或版本錯誤');
    if (rp.log_id !== entry.log_id) diffs.push(`log_id ${rp.log_id} ≠ ${entry.log_id}`);
    if (rp.seq !== entry.seq) diffs.push(`seq ${rp.seq} ≠ ${entry.seq}`);
    if (rp.record_hash !== sub.record_hash) diffs.push(`record_hash ${short(rp.record_hash)} ≠ ${short(sub.record_hash)}`);
    if (rp.agent_id !== sub.agent_id) diffs.push(`agent_id ${rp.agent_id} ≠ ${String(sub.agent_id)}`);
    if (rp.received_at !== entry.received_at) diffs.push(`received_at ${rp.received_at} ≠ ${entry.received_at}`);
    if (rp.tree_size !== entry.seq + 1) diffs.push(`收據 tree_size ${rp.tree_size} ≠ seq+1`);
    if (rp.tree_size > sth.payload.tree_size) diffs.push('STH 不涵蓋收據之樹');
    if (isObj(bundle) && typeof bundle.region === 'string' && bundle.region !== sub.home_region) {
      diffs.push(`證明包地區 ${bundle.region} ≠ 紀錄 home_region ${String(sub.home_region)}`);
    }
    const r = sigCheck('receipt', receipt, rp.received_at);
    if (!r.ok) diffs.push(r.msg);
    c.add('signature', '3.receipt', '收據簽章與內容（ADR Ledger）', diffs.length ? 'fail' : 'pass', diffs.length ? diffs.join('；') : `收據與日誌項目一致；${r.msg}`);
  }

  // consistency chain (optional)
  const consistency = Array.isArray(bundle.consistency) ? (bundle.consistency as unknown[]) : [];
  if (consistency.length) {
    let prev: KnownSth | undefined = sthSigOk ? known[0] : undefined;
    const problems: string[] = [];
    consistency.forEach((step, i) => {
      if (!isObj(step) || !isNat(step.first) || !isNat(step.second) || !Array.isArray(step.proof) || !isObj(step.sth)) {
        problems.push(`consistency[${i}] 欄位缺漏`);
        return;
      }
      const s2 = step.sth as unknown as Sth;
      if (!isObj(s2.payload) || !isObj(s2.signature)) {
        problems.push(`consistency[${i}].sth 欄位缺漏`);
        return;
      }
      if (!prev) {
        problems.push(`consistency[${i}]：前一個 STH 未通過`);
        return;
      }
      if (step.first !== prev.tree_size || s2.payload.tree_size !== step.second || s2.payload.log_id !== entry.log_id) {
        problems.push(`consistency[${i}]：大小或日誌對不上（${step.first}→${step.second}）`);
        prev = undefined;
        return;
      }
      const r = s2.payload.type === 'sth' ? sigCheck('sth', s2, s2.payload.timestamp) : { ok: false, msg: '類型錯誤' };
      if (!r.ok) {
        problems.push(`consistency[${i}].sth 簽章：${r.msg}`);
        prev = undefined;
        return;
      }
      if (Date.parse(s2.payload.timestamp) < Date.parse(prev.timestamp)) problems.push(`consistency[${i}]：STH 時間倒退`);
      if (!verifyConsistencyHex(step.first, step.second, step.proof as string[], prev.root_hash, s2.payload.root_hash)) {
        problems.push(`consistency[${i}]：一致性證明不成立（${step.first}→${step.second}），日誌可能被改寫`);
        prev = undefined;
        return;
      }
      const k: KnownSth = { tree_size: step.second, root_hash: s2.payload.root_hash, timestamp: s2.payload.timestamp, source: `consistency[${i}]`, key_id: s2.signature.key_id };
      ctx.links.push([prev.tree_size, k.tree_size]);
      known.push(k);
      prev = k;
    });
    c.add(
      'inclusion',
      '2.consistency',
      '一致性證明（較大的樹延續本樹）',
      problems.length ? 'fail' : 'pass',
      problems.length ? problems.join('；') : `本樹（${sth.payload.tree_size}）→ ${known.slice(1).map((k) => k.tree_size).join(' → ')}：只增未改`,
    );
  }

  // key pinning：金鑰須在內建正式清單或使用者信任清單；否則必要項未驗 → 無法驗證
  ctx.trust = pinCheck(c, 'signature', '3.pin', ctx.usedKeys, typeof bundle.region === 'string' ? bundle.region : undefined, opts.trustedKeyFingerprints);
  for (const k of known) ctx.sths.push({ log_id: entry.log_id, tree_size: k.tree_size, root_hash: k.root_hash, timestamp: k.timestamp, key_id: k.key_id, source: `${bundleIn!.name} ${k.source}` });

  // ---- 4 timestamp ---------------------------------------------------------------------------
  const sthBySize = new Map(known.map((k) => [k.tree_size, k]));
  const timestamps = Array.isArray(bundle.timestamps) ? (bundle.timestamps as unknown[]) : [];
  if (!timestamps.length) {
    c.skip('timestamp', '4.tsa', 'RFC 3161 時戳', '證明包未附時戳符記（L2 未提供）', 'not_provided', strict);
  } else {
    for (const [i, t] of timestamps.entries()) {
      const id = `4.tsa[${i}]`;
      const title = `RFC 3161 時戳 #${i + 1}`;
      if (!isObj(t) || !isNat(t.sth_tree_size) || typeof t.token !== 'string' || typeof t.tsa !== 'string') {
        c.skip('timestamp', id, title, `timestamps[${i}] 欄位缺漏`, 'malformed', strict);
        continue;
      }
      const target = sthBySize.get(t.sth_tree_size);
      if (!target) {
        c.add('timestamp', id, title, 'fail', `符記所蓋之 STH（大小 ${t.sth_tree_size}）不在證明包已驗證的 STH 中`);
        continue;
      }
      let token: Uint8Array;
      let chain: Uint8Array[];
      try {
        token = fromB64url(t.token);
        chain = (Array.isArray(t.chain) ? t.chain : []).map((x) => fromB64url(String(x)));
      } catch {
        c.skip('timestamp', id, title, `timestamps[${i}] 不是 base64url`, 'malformed', strict);
        continue;
      }
      const r = await ext.timestamp.verify({ tsa: t.tsa, token, chain, imprint: fromHex(target.root_hash), imprintAlg: 'sha-256' });
      const where = `TSA ${t.tsa}，蓋於大小 ${t.sth_tree_size} 之樹根 ${short(target.root_hash)}`;
      const tsaOrder = r.status === 'pass' ? anchorTimeOrderProblem(r.gen_time, target.timestamp, TSA_CLOCK_SKEW_MS) : undefined;
      if (tsaOrder) c.add('timestamp', id, title, 'fail', `${where}；${tsaOrder}`);
      else if (r.status === 'pass') c.add('timestamp', id, title, 'pass', `${where}；不晚於 ${r.gen_time ?? '?'}${r.reason ? `；${r.reason}` : ''}`);
      else if (r.status === 'fail') c.add('timestamp', id, title, 'fail', `${where}；${r.reason}`);
      else c.add('timestamp', id, title, 'unverified', `${where}；${r.reason}`, { reason: ext.timestamp.id.startsWith('stub') ? 'stub' : 'not_trusted', required: strict });
    }
  }

  // ---- 5 anchor ------------------------------------------------------------------------------
  const anchors = Array.isArray(bundle.anchors) ? (bundle.anchors as unknown[]) : [];
  if (!anchors.length) {
    c.skip('anchor', '5.ots', '比特幣錨定', '證明包未附錨定證明（L3 未提供）', 'not_provided', strict);
  } else {
    for (const [i, a] of anchors.entries()) {
      const title = `區域總樹包含 #${i + 1}`;
      if (!isObj(a) || a.kind !== 'opentimestamps' || !isObj(a.region_head) || typeof a.ots !== 'string') {
        c.skip('anchor', `5.region[${i}]`, title, `anchors[${i}] 欄位缺漏或 kind 不支援`, 'malformed', strict);
        continue;
      }
      const rh = a.region_head as unknown as RegionHead;
      const probs: string[] = [];
      let rhOk = false;
      if (
        !isObj(rh.leaf_input) ||
        !isObj(rh.inclusion) ||
        !isHex64(rh.region_root) ||
        !isHex64(rh.leaf_hash) ||
        !isNat(rh.inclusion.index) ||
        !isNat(rh.inclusion.tree_size) ||
        !Array.isArray(rh.inclusion.audit_path) ||
        !rh.inclusion.audit_path.every(isHex64)
      ) {
        c.skip('anchor', `5.region[${i}]`, title, 'region_head 欄位缺漏', 'malformed', strict);
      } else {
        const li = rh.leaf_input;
        const target = sthBySize.get(li.tree_size);
        if (li.type !== 'log_head' || li.spec !== SPEC_ID) probs.push('葉類型不是 log_head');
        if (li.log_id !== entry.log_id) probs.push(`log_id ${li.log_id} ≠ ${entry.log_id}`);
        if (!target) probs.push(`總樹葉所記之樹（大小 ${li.tree_size}）不在證明包已驗證的 STH 中`);
        else if (target.root_hash !== li.root_hash || target.timestamp !== li.sth_timestamp) probs.push('總樹葉所記之樹根或時間與已驗 STH 不同');
        let lh: string | undefined;
        try {
          lh = toHex(leafHash(canonicalize(li)));
        } catch {
          probs.push('總樹葉無法正規化');
        }
        if (lh !== undefined && lh !== rh.leaf_hash) probs.push('總樹葉雜湊不符');
        if (!probs.length && !verifyInclusionHex(rh.leaf_hash, rh.inclusion.index, rh.inclusion.tree_size, rh.inclusion.audit_path, rh.region_root)) {
          probs.push('總樹 inclusion proof 不成立');
        }
        rhOk = !probs.length;
        if (rhOk) {
          ctx.regionRoots.push({
            region: typeof bundle.region === 'string' ? bundle.region : String(sub.home_region),
            tree_size: rh.inclusion.tree_size,
            root_hash: rh.region_root,
            source: `${bundleIn!.name} anchors[${i}]`,
            ...(isObj((rh as unknown as Record<string, unknown>).region_sth) ? { region_sth: (rh as unknown as Record<string, unknown>).region_sth } : {}),
          });
        }
        c.add(
          'anchor',
          `5.region[${i}]`,
          title,
          rhOk ? 'pass' : 'fail',
          rhOk ? `本日誌大小 ${li.tree_size} 之樹根併入區域總樹根 ${short(rh.region_root)}` : probs.join('；'),
        );
      }
      const otsTitle = `比特幣錨定 #${i + 1}`;
      if (!rhOk) {
        c.skip('anchor', `5.ots[${i}]`, otsTitle, '區域總樹包含未通過', 'dependency', strict);
        continue;
      }
      let ots: Uint8Array;
      try {
        ots = fromB64url(a.ots);
      } catch {
        c.skip('anchor', `5.ots[${i}]`, otsTitle, 'ots 不是 base64url', 'malformed', strict);
        continue;
      }
      // 區塊頭來源（l2l3.chooseHeaders）：使用者自備優先；主網不以快照為唯一來源
      const choice = chooseHeaders(ots, opts.blockHeaders, a.bitcoin_headers, opts.bitcoinNetwork ?? 'mainnet');
      const headers = choice.headers;
      const headerNote = choice.note;
      const input = {
        kind: 'opentimestamps' as const,
        ots,
        digest: fromHex(rh.region_root),
        claimed_block_height: isNat(a.bitcoin_block_height) ? a.bitcoin_block_height : undefined,
        ...(headers ? { block_headers: headers } : {}),
      };
      const r = await ext.anchor.verify(input);
      // 含證明之區塊（H）時間優先；無區塊頭時（注入之外部實作）退用其回報之「不晚於」時間
      const blockTime = blockTimeOf(headers, r.bitcoin_block_height, opts.bitcoinNetwork ?? 'mainnet') ?? r.block_time;
      const otsOrder = r.status === 'pass' ? anchorTimeOrderProblem(blockTime, rh.leaf_input.sth_timestamp, BITCOIN_TIME_TOLERANCE_MS) : undefined;
      if (otsOrder) c.add('anchor', `5.ots[${i}]`, otsTitle, 'fail', `${headerNote}區塊 #${r.bitcoin_block_height ?? '?'}；${otsOrder}`);
      else if (r.status === 'pass') c.add('anchor', `5.ots[${i}]`, otsTitle, 'pass', `${headerNote}區塊 #${r.bitcoin_block_height ?? '?'}；不晚於 ${r.block_time ?? '?'}${r.reason ? `；${r.reason}` : ''}`);
      else if (r.status === 'fail') c.add('anchor', `5.ots[${i}]`, otsTitle, 'fail', headerNote + r.reason);
      else
        c.add('anchor', `5.ots[${i}]`, otsTitle, 'unverified', headerNote + r.reason, {
          reason: ext.anchor.id.startsWith('stub') ? 'stub' : choice.needsHeaders ? 'needs_headers' : 'not_confirmed',
          required: strict,
        });
    }
  }

  // ---- 6 逐筆確認（v0.1.8；只在明文申報或原文有確認紀錄時） ----------------------------------------
  confirmationChecks(c, sub, ctx.full, ctx.recordVerified, !!original);

  finalizeGroups(report);
  return ctx;
}

function aggregate(checks: CheckResult[]): Status {
  if (checks.some((c) => c.status === 'fail')) return 'fail';
  // 組內任何未驗即顯示未驗：避免「錨定 ✓」但 OTS 其實未驗；「ADR Ledger 簽發 ✓」但金鑰未釘選
  if (checks.some((c) => c.status === 'unverified')) return 'unverified';
  return checks.some((c) => c.status === 'pass') ? 'pass' : 'unverified';
}

function finalizeGroups(report: ItemReport) {
  report.groups = GROUP_ORDER.filter((g) => !CASE_GROUPS.includes(g))
    .map((g) => ({ group: g, checks: report.checks.filter((c) => c.group === g) }))
    .filter((x) => x.checks.length)
    .map((x) => ({ group: x.group, status: aggregate(x.checks) }));
}

// ---------------------------------------------------------------------------------------------
// 設定／輸入／輸出串接

/** intent 引用 config 時，兩邊必須相同的設定雜湊欄位 */
export const CONFIG_LINK_FIELDS = ['system_prompt_hash', 'policy_doc_hash', 'tool_manifest_hash', 'capture_policy_hash'] as const;
/** intent 直接引用 config 紀錄之 record_hash 的欄位名（雜湊欄位；名稱待 SDK／整合對齊） */
export const CONFIG_REF_FIELDS = ['config_hash', 'config_record_hash'] as const;

function fieldOf(ctx: ItemContext, name: string): unknown {
  const fromFull = ctx.recordVerified && ctx.full ? ctx.full[name] ?? (isObj(ctx.full.ext) ? ctx.full.ext[name] : undefined) : undefined;
  if (fromFull !== undefined) return fromFull;
  return ctx.sub?.[name];
}

function chainChecks(items: ItemContext[]): CheckResult[] {
  const c = new Collector();
  const withSub = items.filter((i) => i.sub && i.entry);
  if (withSub.length < 2) return c.checks;
  const byPhase = (p: string) => withSub.filter((i) => i.sub!.phase === p);
  const configs = byPhase('config');
  const intents = byPhase('intent');
  const results = byPhase('result');
  const name = (i: ItemContext) => `${String(i.sub!.phase)}#${i.entry!.seq}`;

  // result → intent
  for (const r of results) {
    const target = r.sub!.intent_hash;
    const it = intents.find((i) => i.sub!.record_hash === target);
    const title = `${name(r)} 的 intent_hash 指向 intent`;
    if (!intents.length) {
      c.skip('chain', `chain.intent[${name(r)}]`, title, '本次未提供 intent 紀錄', 'not_provided');
      continue;
    }
    if (!it) {
      c.add('chain', `chain.intent[${name(r)}]`, title, 'fail', `intent_hash ${short(target)} 不是本次任何 intent 的 record_hash`);
      continue;
    }
    const probs: string[] = [];
    if (it.entry!.log_id !== r.entry!.log_id) probs.push('不在同一日誌');
    else if (!(it.entry!.seq < r.entry!.seq)) probs.push(`intent seq ${it.entry!.seq} 不早於 result seq ${r.entry!.seq}`);
    if (r.sub!.intent_seq !== undefined && r.sub!.intent_seq !== it.entry!.seq) probs.push(`intent_seq ${String(r.sub!.intent_seq)} ≠ ${it.entry!.seq}`);
    if (r.sub!.agent_id !== it.sub!.agent_id) probs.push('代理人不同');
    if (r.sub!.action_class !== it.sub!.action_class) probs.push(`action_class ${String(r.sub!.action_class)} ≠ ${String(it.sub!.action_class)}`);
    c.add('chain', `chain.intent[${name(r)}]`, title, probs.length ? 'fail' : 'pass', probs.length ? probs.join('；') : `指向 ${name(it)}（${short(target)}），先後順序正確`);

    // same trace
    const tTitle = `${name(it)} 與 ${name(r)} 同一 trace`;
    if (!it.recordVerified || !r.recordVerified) {
      c.skip('chain', `chain.trace[${name(r)}]`, tTitle, 'trace_id 在原文中；需兩筆原文都通過檢查 1', 'dependency');
    } else {
      const a = fieldOf(it, 'trace_id');
      const b = fieldOf(r, 'trace_id');
      if (a === undefined || b === undefined) c.skip('chain', `chain.trace[${name(r)}]`, tTitle, '原文未記 trace_id', 'not_provided');
      else if (canonEq(a, b)) c.add('chain', `chain.trace[${name(r)}]`, tTitle, 'pass', `trace_id = ${JSON.stringify(a)}`);
      else c.add('chain', `chain.trace[${name(r)}]`, tTitle, 'fail', `trace_id 不同：${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);
    }
  }

  // intent → config
  if (configs.length) {
    for (const it of intents) {
      const title = `${name(it)} 引用的設定與 config 紀錄一致`;
      const sameLog = configs.filter((cf) => cf.entry!.log_id === it.entry!.log_id && cf.sub!.agent_id === it.sub!.agent_id);
      let ref: unknown;
      for (const f of CONFIG_REF_FIELDS) {
        const v = fieldOf(it, f);
        if (v !== undefined) ref = v;
      }
      let cfg: ItemContext | undefined;
      const probs: string[] = [];
      if (ref !== undefined) {
        cfg = configs.find((cf) => cf.sub!.record_hash === ref);
        if (!cfg) probs.push(`引用之 config 雜湊 ${short(ref)} 不是本次任何 config 紀錄的 record_hash`);
      } else {
        cfg = sameLog.filter((cf) => cf.entry!.seq < it.entry!.seq).sort((a, b) => b.entry!.seq - a.entry!.seq)[0];
        if (!cfg) {
          c.skip('chain', `chain.config[${name(it)}]`, title, '本次提供的 config 紀錄都不在此 intent 之前', 'not_provided');
          continue;
        }
      }
      const compared: string[] = [];
      if (cfg) {
        if (cfg.entry!.log_id === it.entry!.log_id && !(cfg.entry!.seq < it.entry!.seq)) probs.push(`config seq ${cfg.entry!.seq} 不早於 intent`);
        for (const f of CONFIG_LINK_FIELDS) {
          const a = fieldOf(cfg, f);
          const b = fieldOf(it, f);
          if (a === undefined || b === undefined) continue;
          compared.push(f);
          if (!canonEq(a, b)) probs.push(`${f}：config ${short(a)} ≠ intent ${short(b)}`);
        }
      }
      if (probs.length) c.add('chain', `chain.config[${name(it)}]`, title, 'fail', probs.join('；'));
      else if (ref === undefined && !compared.length) c.skip('chain', `chain.config[${name(it)}]`, title, '兩筆沒有可比對的設定雜湊欄位', 'not_provided');
      else if (!it.recordVerified || !cfg!.recordVerified) {
        // 明文欄位已比；雜湊欄位需原文通過才可信
        c.add('chain', `chain.config[${name(it)}]`, title, 'unverified', `已比對 ${compared.join('、') || '（無）'}；其餘設定欄位在原文中，需兩筆原文都通過檢查 1`, { reason: 'dependency' });
      } else {
        c.add(
          'chain',
          `chain.config[${name(it)}]`,
          title,
          'pass',
          `${ref !== undefined ? `引用 ${name(cfg!)} 之 record_hash；` : `依序最近之 ${name(cfg!)}；`}相同：${compared.join('、') || '（無共同欄位）'}`,
        );
      }
    }
  }
  return c.checks;
}

// ---------------------------------------------------------------------------------------------

export interface VerifyFilesInput {
  files: NamedJson[];
  /** 只有單一原文時可用：覆寫原文包之鹽／m */
  secret?: SecretOverride;
}

function resolveExternal(opts: VerifyOptions): { ext: ExternalVerifiers; network: BitcoinNetwork } {
  // 注入之錨定驗證器若為 regtest 版（id 含 regtest），未指定網路時視同 regtest（區塊頭檢查與報告標示一致）
  const network: BitcoinNetwork = opts.bitcoinNetwork ?? (opts.external?.anchor.id.includes('regtest') ? 'regtest' : 'mainnet');
  const ext = opts.external ?? defaultExternalVerifiers({ extraTsaRoots: opts.extraTsaRoots ?? [], bitcoinNetwork: network });
  return { ext, network };
}

/** 規格 schema 檔（v0.1.6 起 $id 為 adrledger.com，v0.1～v0.1.5 為 adr-ledger.dev，兩者皆辨識）：是格式定義，不是證據，略過且不影響結論。 */
export const SCHEMA_FILE_NOTE = (legacy: boolean) =>
  `ADR Ledger 規格的 JSON Schema 檔（${legacy ? 'v0.1～v0.1.5 版識別' : 'v0.1.6 起版識別'}）：只是格式定義，不是證據，驗證不需要提供`;

export async function verifyFiles(input: VerifyFilesInput, opts: VerifyOptions = {}): Promise<CaseReport> {
  const originals: ParsedOriginal[] = [];
  const bundles: NamedJson[] = [];
  const certificates: NamedJson[] = [];
  const mirror: NamedJson[] = [...(opts.mirror ?? [])];
  const ignored: Array<{ name: string; reason: string }> = [];
  const origFiles = input.files.filter((f) => ['original', 'record'].includes(classify(f.json)));
  for (const f of input.files) {
    const k = classify(f.json);
    if (k === 'bundle') bundles.push(f);
    else if (k === 'original' || k === 'record') {
      const o = parseOriginal(f.name, f.json, origFiles.length === 1 ? input.secret : undefined);
      if (f.duplicateKeys?.length) o.problems.unshift(DUPLICATE_KEY_PROBLEM(f.duplicateKeys));
      originals.push(o);
    } else if (k === 'certificate') certificates.push(f);
    else if (k === 'mirror') mirror.push(f);
    else if (k === 'escrow') ignored.push({ name: f.name, reason: '託管信封或釋出包：須以私鑰解密後才是原文包（CLI --escrow／--escrow-key；網頁「解密託管」）' });
    else if (isObj(f.json) && isObj(f.json.payload) && f.json.payload.type === 'control_report') ignored.push({ name: f.name, reason: 'AI 控制報告（v0.1.16）：以 inspectControlReport 或 CLI 檢查 ADR 簽章與內容雜湊，不屬證據鏈驗證' });
    else if (isObj(f.json) && parseSchemaId(f.json.$id)) ignored.push({ name: f.name, reason: SCHEMA_FILE_NOTE(parseSchemaId(f.json.$id)!.legacy) });
    else if (f.duplicateKeys?.length) ignored.push({ name: f.name, reason: `無法辨識；且${DUPLICATE_KEY_PROBLEM(f.duplicateKeys)}` });
    else ignored.push({ name: f.name, reason: '無法辨識（不是證明包、原文包、完整紀錄、證明書或公開鏡像檔）' });
  }
  const { ext, network } = resolveExternal(opts);
  const certs = [];
  for (const f of certificates) {
    const r = await verifyCertificateDoc(f, {
      strict: !!opts.strict,
      trusted: opts.trustedKeyFingerprints,
      ...(opts.blockHeaders ? { blockHeaders: opts.blockHeaders } : {}),
      network,
      ext,
    });
    certs.push(r);
    bundles.push(...r.bundles);
  }
  const versions = certificateVersions(certificates, certs.map((c) => c.report));
  // 同一份證明包出現多次（例：雙方各自申請、內容相同之兩份證明書）只驗一次，否則多出之副本會因「未附原文」而無法驗證
  const seen = new Set<string>();
  const unique = bundles.filter((b) => {
    let k: string;
    try {
      k = canonicalizeToString(b.json);
    } catch {
      return true;
    }
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return verifyPairs(pairInputs(originals, unique), { ...opts, mirror }, ignored, certs, versions, certificates, input.files.map((f) => f.name));
}

export async function verifyPairs(
  pairs: Array<{ original: ParsedOriginal | undefined; bundle: NamedJson | undefined }>,
  opts: VerifyOptions = {},
  ignored: Array<{ name: string; reason: string }> = [],
  certs: Awaited<ReturnType<typeof verifyCertificateDoc>>[] = [],
  versions: CertificateVersion[] = [],
  certDocs: NamedJson[] = [],
  inputNames: string[] = [],
): Promise<CaseReport> {
  const { ext, network } = resolveExternal(opts);
  const itemOpts: VerifyOptions = { ...opts, bitcoinNetwork: network };
  const ctxs: ItemContext[] = [];
  for (const p of pairs) ctxs.push(await verifyItem(p.original, p.bundle, itemOpts, ext));
  // order by (log_id, seq) for readability
  ctxs.sort((a, b) => (a.entry && b.entry ? (a.entry.log_id === b.entry.log_id ? a.entry.seq - b.entry.seq : a.entry.log_id < b.entry.log_id ? -1 : 1) : a.entry ? -1 : 1));
  for (const x of ctxs) {
    const r = x.report;
    r.label = r.phase !== undefined ? `${r.phase} #${r.seq}` : r.original_file ?? r.bundle_file ?? '?';
  }
  const chain = chainChecks(ctxs);
  const mirrorSnap = opts.mirror && opts.mirror.length ? parseMirror(opts.mirror) : undefined;
  const cross = crossChecks({
    items: ctxs.filter((x) => x.sths.length).map((x) => ({ sths: x.sths, links: x.links, source: x.report.bundle_file ?? x.report.label })),
    regionRoots: [...ctxs.flatMap((x) => x.regionRoots), ...certs.flatMap((c) => c.regionRoots)],
    ...(mirrorSnap ? { mirror: mirrorSnap } : {}),
    trusted: opts.trustedKeyFingerprints,
  });
  const certReports = certs.map((c) => c.report);
  const all = [...ctxs.flatMap((x) => x.report.checks), ...chain, ...certReports.flatMap((c) => c.checks), ...cross.checks];
  let verdict: Verdict;
  if (!ctxs.length && !certReports.length) verdict = 'unverifiable';
  else if (all.some((c) => c.status === 'fail')) verdict = 'inconsistent';
  else if (all.some((c) => c.status === 'unverified' && c.required)) verdict = 'unverifiable';
  else verdict = 'consistent';
  // cert.supersedes 未驗（前版未提供）只是版本資訊，不代表證明書檢查組未涵蓋
  const notCovered = GROUP_ORDER.filter((g) => all.some((c) => c.group === g && c.status === 'unverified' && !c.required && c.id !== 'cert.supersedes'));
  const fps = new Map<string, string>();
  for (const x of ctxs) for (const [k, v] of x.usedKeys) fps.set(k, v);
  for (const x of certs) for (const [k, v] of x.usedKeys) fps.set(k, v);
  const trustKeys = new Map<string, KeyTrust>();
  for (const t of [...ctxs.flatMap((x) => x.trust), ...certs.flatMap((x) => x.trust), ...cross.trust]) {
    const key = `${t.purpose}|${t.fingerprint}`;
    const prev = trustKeys.get(key);
    // 同一把金鑰在多份證明包中狀態相同；保留最嚴重者（rejected > unknown > demo_unconfirmed > pinned）
    const rank = { rejected: 3, unknown: 2, demo_unconfirmed: 1, pinned: 0 } as const;
    if (!prev || rank[t.state] > rank[prev.state]) trustKeys.set(key, t);
  }
  const keys = [...trustKeys.values()];
  const comparison = compareSegments(ctxs);
  const report: CaseReport = {
    verifier: {
      name: VERIFIER_NAME,
      version: VERIFIER_VERSION,
      spec: SPEC_ID,
      external: { timestamp: ext.timestamp.id, anchor: ext.anchor.id },
      bitcoin_network: ext.anchor.id.includes('regtest') ? 'regtest' : network,
      extra_tsa_roots: (opts.extraTsaRoots ?? []).map((d) => toHex(sha256(d))),
    },
    verdict,
    not_covered: notCovered,
    items: ctxs.map((x) => x.report),
    chain,
    a_key_fingerprints: [...fps].map(([key_id, fingerprint]) => ({ key_id, fingerprint })),
    trust: {
      builtin_version: KNOWN_A_KEYS_VERSION,
      keys,
      user_fingerprints: [...new Set((opts.trustedKeyFingerprints ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean))],
      demo: keys.some((k) => k.demo && k.state === 'pinned'),
    },
    certificates: certReports,
    crosscheck: cross.checks,
    comparison,
    certificate_versions: versions,
    upstream_ids: upstreamIds(ctxs),
    redactions: redactionListings(ctxs),
    ignored_inputs: ignored,
  };
  if (opts.apportionment) {
    report.apportionment = buildApportionment({
      items: ctxs.map((x) => ({ recordVerified: x.recordVerified, ...(x.full ? { full: x.full } : {}), ...(x.sub ? { sub: x.sub } : {}), ...(x.entry ? { entry: x.entry } : {}), checks: x.report.checks })),
      chain,
      comparison,
      certificates: certs.map((c, i) => ({ doc: certDocs[i] ?? { name: c.report.file, json: null }, report: c.report })),
      verification: {
        verdict,
        not_covered: notCovered,
        strict: !!opts.strict,
        bitcoin_network: report.verifier.bitcoin_network,
        demo: report.trust.demo,
        a_key_fingerprints: [...new Set(report.a_key_fingerprints.map((k) => k.fingerprint))].sort(),
      },
      spec: SPEC_ID,
      verifier: { name: VERIFIER_NAME, version: VERIFIER_VERSION },
      inputs: inputNames,
      ...(opts.now ? { now: opts.now } : {}),
    });
  }
  return report;
}

export const EXIT_CODE: Record<Verdict, number> = { consistent: 0, inconsistent: 1, unverifiable: 2 };
