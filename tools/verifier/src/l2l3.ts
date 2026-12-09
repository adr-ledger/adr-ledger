// L2（RFC 3161 時戳）與 L3（OpenTimestamps 錨定）之驗證介面。
//
// 驗證函式由錨定元件提供（packages/anchor-verify：Rfc3161TimestampVerifier、OtsAnchorVerifier），
// 12-08 起 defaultExternalVerifiers() 預設接上；呼叫端仍可於 verifyFiles(…, { external }) 注入。
// 外部實作的「未驗」絕不算通過。
//
// 證明包中的位置（docs/spec/04-proof-bundle.md §2）：
//   bundle.timestamps[i] = {
//     sth_tree_size: number,      // 此符記所蓋之 STH（必須是證明包內任一已驗 STH：bundle.sth 或 consistency[].sth）
//     tsa: string,                // 供應商代碼（例 "freetsa"、"twca"）
//     token: base64url,           // DER TimeStampToken（RFC 3161 §2.4.2）
//     chain: base64url[],         // TSA 憑證鏈 DER，葉在前
//   }
//   → 送進 TimestampVerifier 的 imprint ＝ 該 STH 之 root_hash 位元組（32 bytes；hashAlgorithm = SHA-256）。
//
//   bundle.anchors[i] = {
//     kind: "opentimestamps",
//     region_head: RegionHead,    // 見下；驗證器自行驗證（log_head 葉 → 區域總樹根），不需錨定元件
//     ots: base64url,             // .ots 檔位元組
//     bitcoin_block_height: number,
//   }
//   → 送進 AnchorVerifier 的 digest ＝ region_head.region_root 位元組（OTS 所承諾之摘要）。

import {
  allAttestations,
  checkHeadersAgainstCheckpoints,
  MAINNET_CHECKPOINTS,
  MAINNET_CHECKPOINTS_META,
  OtsAnchorVerifier,
  parseBlockHeader,
  parseCertificate,
  parseOts,
  pemToDerList,
  Rfc3161TimestampVerifier,
  snapshotRangeFor,
} from '../../../packages/anchor-verify/src/index.js';

export type ExternalStatus = 'pass' | 'fail' | 'unverified';

export interface TimestampCheckInput {
  /** 供應商代碼（bundle.timestamps[i].tsa） */
  tsa: string;
  /** DER TimeStampToken */
  token: Uint8Array;
  /** TSA 憑證鏈 DER，葉在前（可為空：由驗證器使用內建信任錨） */
  chain: Uint8Array[];
  /** 預期 message imprint：被蓋時戳之 STH root_hash（32 bytes） */
  imprint: Uint8Array;
  imprintAlg: 'sha-256';
}

export interface TimestampCheckResult {
  status: ExternalStatus;
  /** 人可讀說明（繁體中文） */
  reason: string;
  /** TSTInfo.genTime，RFC 3339；只證「不晚於」 */
  gen_time?: string;
  serial?: string;
  tsa_subject?: string;
}

export interface TimestampVerifier {
  readonly id: string;
  verify(input: TimestampCheckInput): Promise<TimestampCheckResult>;
}

export interface AnchorCheckInput {
  kind: 'opentimestamps';
  /** .ots 檔位元組 */
  ots: Uint8Array;
  /** OTS 所承諾之摘要：region_head.region_root（32 bytes） */
  digest: Uint8Array;
  /** 證明包宣稱之區塊高度（僅供比對，不採信） */
  claimed_block_height: number | undefined;
  /** 使用者自備之比特幣區塊頭（高度 → 80 bytes hex），無則由實作決定（內附快照或回 unverified） */
  block_headers?: Record<number, string>;
}

export interface AnchorCheckResult {
  status: ExternalStatus;
  reason: string;
  bitcoin_block_height?: number;
  /** 區塊時間（RFC 3339）；只證「不晚於」 */
  block_time?: string;
  confirmations_assumed?: number;
}

export interface AnchorVerifier {
  readonly id: string;
  verify(input: AnchorCheckInput): Promise<AnchorCheckResult>;
}

export interface ExternalVerifiers {
  timestamp: TimestampVerifier;
  anchor: AnchorVerifier;
}

export const STUB_REASON_TSA = '時戳驗證函式尚未接上，本項未驗；不得視為通過';
export const STUB_REASON_OTS = '比特幣錨定驗證函式尚未接上，本項未驗；不得視為通過';

/** 可替換的 stub：一律回「未驗」（測試或刻意停用 L2／L3 時使用）。 */
export class UnverifiedTimestampVerifier implements TimestampVerifier {
  readonly id = 'stub-unverified';
  async verify(): Promise<TimestampCheckResult> {
    return { status: 'unverified', reason: STUB_REASON_TSA };
  }
}

export class UnverifiedAnchorVerifier implements AnchorVerifier {
  readonly id = 'stub-unverified';
  async verify(): Promise<AnchorCheckResult> {
    return { status: 'unverified', reason: STUB_REASON_OTS };
  }
}

export type BitcoinNetwork = 'mainnet' | 'regtest';

export interface ExternalVerifierOptions {
  /** 使用者另行指定信任之 TSA 根憑證（DER）；內建根恆在 */
  extraTsaRoots?: Uint8Array[];
  /** 預設 mainnet；regtest 僅供示範，報告須標示不具證據力 */
  bitcoinNetwork?: BitcoinNetwork;
}

/** 錨定元件實作（packages/anchor-verify）。預設只信內建 TSA 根、只認比特幣主網、6 確認。 */
export function defaultExternalVerifiers(opts: ExternalVerifierOptions = {}): ExternalVerifiers {
  return {
    timestamp: new Rfc3161TimestampVerifier({ extraTrustAnchors: opts.extraTsaRoots ?? [] }),
    anchor: new OtsAnchorVerifier({ network: opts.bitcoinNetwork ?? 'mainnet', minConfirmations: MIN_CONFIRMATIONS }),
  };
}

export const MIN_CONFIRMATIONS = 6;

/**
 * 錨定時間不得早於被錨定紀錄（12-08 增補）。時戳／區塊時間只證「不晚於」，因此它必然晚於（或約等於）
 * 被蓋之 STH／區域樹根時間；早於即不合邏輯（倒填、時鐘錯誤或 STH 時間造假）。容許誤差：
 *   - TSA genTime：±2 分鐘（ADR Ledger 與 TSA 時鐘誤差）；
 *   - 比特幣區塊時間：±2 小時（共識規則：區塊時間可比網路調整時間早／晚約 2 小時）。
 */
export const TSA_CLOCK_SKEW_MS = 2 * 60_000;
export const BITCOIN_TIME_TOLERANCE_MS = 2 * 3600_000;
export const TIME_ORDER_MESSAGE = '錨定時間早於被錨定紀錄，不合邏輯';

/** 錨定時間早於被錨定紀錄時間（扣除容許誤差）→ 回傳說明；否則 undefined。時間無法解析時不判定。 */
export function anchorTimeOrderProblem(anchorTime: string | undefined, recordTime: string | undefined, toleranceMs: number): string | undefined {
  if (!anchorTime || !recordTime) return undefined;
  const a = Date.parse(anchorTime);
  const r = Date.parse(recordTime);
  if (!Number.isFinite(a) || !Number.isFinite(r)) return undefined;
  if (a >= r - toleranceMs) return undefined;
  const mins = Math.round((r - a) / 60000);
  return `${TIME_ORDER_MESSAGE}：錨定時間 ${anchorTime} 比被錨定之樹根時間 ${recordTime} 早 ${mins} 分鐘（容許誤差 ${toleranceMs / 60000} 分鐘）`;
}

/** 區塊頭之區塊時間（RFC 3339）；無此高度或無法解析 → undefined。 */
export function blockTimeOf(headers: Record<number, string> | undefined, height: number | undefined, network: BitcoinNetwork): string | undefined {
  if (!headers || height === undefined || headers[height] === undefined) return undefined;
  try {
    return new Date(parseBlockHeader(headers[height]!, network).time * 1000).toISOString();
  } catch {
    return undefined;
  }
}
export const REGTEST_LABEL = 'regtest 示範，不具證據力';
export const SNAPSHOT_NOTE = '區塊頭取自證明包，已驗工作量；建議以公開來源核對';
/** 主網快照通過檢查點時之報告標示。 */
export const MAINNET_SNAPSHOT_NOTE = '區塊頭取自證明包，已對照內建檢查點';
/**
 * 主網快照採用條件：單一區塊頭之工作量只證明「花了多少雜湊」，難度 1 之假主網區塊頭在筆電上即可挖出
 * （高度、時間、merkle root 任意）。因此主網快照必須以 prev-hash 鏈回內建難度期檢查點（packages/anchor-verify
 * MAINNET_CHECKPOINTS，兩個公開來源交叉比對），且每塊 nBits 符合所屬期，才可採用；否則未驗、須自備區塊頭。
 */
export const MAINNET_SNAPSHOT_REFUSED =
  '主網之證明包區塊頭快照須一路連回驗證器內建之難度期檢查點、且每塊難度與所屬期相符方可採用（快照本身只證明花了多少運算，低難度的假區塊頭可低成本偽造）';
export const MAINNET_NO_HEADERS = '主網錨定須自備比特幣區塊頭（--block-headers；取自自有 Bitcoin Core 或兩個公開來源交叉比對），或證明包附能鏈回內建檢查點之區塊頭快照';

/** 內建檢查點表版本說明（報告用）。 */
export function checkpointTableLabel(): string {
  const m = MAINNET_CHECKPOINTS_META;
  return `檢查點表 ${m.version}，${m.count} 期，至高度 ${MAINNET_CHECKPOINTS.at(-1)?.height ?? '?'}`;
}

export interface HeaderChoice {
  headers?: Record<number, string>;
  /** 報告前綴說明（【…】） */
  note: string;
  /** 主網缺可採用之區塊頭：原因標「須自備區塊頭」 */
  needsHeaders: boolean;
}

/**
 * 選擇區塊頭來源（CLI、網頁、證明書保管鏈頭共用）：
 *   使用者自備（--block-headers）優先：每塊須通過該網路工作量檢查；主網另對照內建檢查點（寬鬆：表涵蓋之期 nBits
 *     須符合、檢查點高度雜湊須相同；最新檢查點之後不得比難度調整規則容許更容易；未涵蓋之舊期退用最低工作量下限）。
 *     不通過 → 整份不採用、未驗。
 *   未自備：regtest 採證明包快照（須 6 個相連區塊頭，報告標示取自證明包）；主網只在快照通過嚴格檢查點檢查
 *     （每塊 nBits 符合所屬期、以 prev-hash 鏈回檢查點）時採用，報告標示「區塊頭取自證明包，已對照內建檢查點」；
 *     否則未驗「須自備區塊頭」。
 */
export function chooseHeaders(ots: Uint8Array, user: Record<number, string> | undefined, snapshot: unknown, network: BitcoinNetwork): HeaderChoice {
  if (user) {
    const why = headersPowProblem(user, network) ?? headersCheckpointProblem(user, network, 'lenient');
    if (why) return { note: `【使用者所給區塊頭未採用：${why}】`, needsHeaders: network === 'mainnet' };
    return { headers: user, note: '', needsHeaders: false };
  }
  if (network === 'mainnet') {
    if (snapshot === undefined) return { note: `【${MAINNET_NO_HEADERS}】`, needsHeaders: true };
    if (!MAINNET_CHECKPOINTS.length) return { note: `【${MAINNET_SNAPSHOT_REFUSED}；本版無內建檢查點】`, needsHeaders: true };
    const snap = headerSnapshotUsable(ots, snapshot, network);
    if (!snap.ok) return { note: `【${MAINNET_SNAPSHOT_REFUSED}；本快照未採用：${snap.why}】`, needsHeaders: true };
    const cp = headersCheckpointProblem(snap.headers, network, 'strict');
    if (cp) {
      const hint = snapshotHint(ots);
      return { note: `【${MAINNET_SNAPSHOT_REFUSED}；本快照未採用：${cp}${hint}】`, needsHeaders: true };
    }
    return { headers: snap.headers, note: `【${MAINNET_SNAPSHOT_NOTE}（${checkpointTableLabel()}）】`, needsHeaders: false };
  }
  if (snapshot !== undefined) {
    const snap = headerSnapshotUsable(ots, snapshot, network);
    if (snap.ok) return { headers: snap.headers, note: `【${SNAPSHOT_NOTE}】`, needsHeaders: false };
    return { note: `【證明包附之區塊頭快照未採用：${snap.why}】`, needsHeaders: false };
  }
  return { note: '', needsHeaders: false };
}

/** 快照應涵蓋之高度範圍提示（依 .ots 之比特幣證明高度）。 */
function snapshotHint(ots: Uint8Array): string {
  try {
    const hs = allAttestations(parseOts(ots).timestamp)
      .map((x) => x.attestation)
      .filter((a): a is Extract<typeof a, { kind: 'bitcoin' }> => a.kind === 'bitcoin')
      .map((a) => a.height);
    const ranges = hs.map((h) => snapshotRangeFor(h, MIN_CONFIRMATIONS)).filter((r): r is { from: number; to: number } => !!r);
    if (ranges.length) return `（可鏈回檢查點之快照須涵蓋高度 ${ranges[0]!.from}–${ranges[0]!.to}）`;
    if (hs.length) return `（高度 ${hs[0]} 尚無內建檢查點，須自備區塊頭或更新驗證器）`;
  } catch {
    /* .ots 無法解析：由錨定驗證回報 */
  }
  return '';
}

/**
 * 主網區塊頭對照內建難度期檢查點（packages/anchor-verify checkpoints）；regtest 不適用。
 * strict：證明包快照（每塊所屬期須有檢查點、須以 prev-hash 鏈回檢查點）；lenient：使用者自備（只擋與表矛盾者）。
 */
export function headersCheckpointProblem(headers: Record<number, string>, network: BitcoinNetwork, mode: 'strict' | 'lenient' = 'strict'): string | undefined {
  if (network !== 'mainnet') return undefined;
  const r = checkHeadersAgainstCheckpoints(headers, { network, mode });
  if (!r.problems.length) return undefined;
  return `未通過主網難度期檢查點（${checkpointTableLabel()}）${mode === 'lenient' ? '或最低工作量下限' : ''}：${r.problems.slice(0, 2).join('；')}${r.problems.length > 2 ? `（另 ${r.problems.length - 2} 項）` : ''}`;
}

/** TSA 根憑證檔（PEM，可多張；或單張 DER）→ DER 清單；不是 X.509 憑證即拋錯。CLI 與網頁共用。 */
export function parseTsaRootFile(bytes: Uint8Array): Uint8Array[] {
  const ders = pemToDerList(bytes);
  if (!ders.length) throw new Error('檔內沒有憑證');
  for (const d of ders) {
    try {
      parseCertificate(d);
    } catch (e) {
      throw new Error(`不是有效的 X.509 憑證（${(e as Error).message}）`);
    }
  }
  return ders;
}

/** 區塊頭 JSON：{ "<高度>": "<160 位 hex>" }。 */
export function parseHeadersJson(text: string): Record<number, string> {
  const j = JSON.parse(text) as unknown;
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new Error('須為 { "<高度>": "<區塊頭 hex>" } 物件');
  const out: Record<number, string> = {};
  for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
    const h = Number(k);
    if (!Number.isSafeInteger(h) || h < 0) throw new Error(`高度 ${k} 不是非負整數`);
    if (typeof v !== 'string' || !/^[0-9a-fA-F]{160}$/.test(v)) throw new Error(`高度 ${k} 之區塊頭須為 160 位 hex（80 bytes）`);
    out[h] = v.toLowerCase();
  }
  return out;
}

/** 使用者自備區塊頭之基本檢查：每個都須通過該網路之工作量檢查；不通過者整份不採用（報未驗，不當成證據被竄改）。 */
export function headersPowProblem(headers: Record<number, string>, network: BitcoinNetwork): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    let ok = false;
    try {
      ok = parseBlockHeader(v, network).powValid;
    } catch {
      return `高度 ${k} 不是 80 bytes 區塊頭`;
    }
    if (!ok) {
      return `高度 ${k} 之區塊頭未通過${network === 'mainnet' ? '比特幣主網' : network}工作量檢查${network === 'mainnet' ? '（若為本地示範之 regtest 區塊頭，須另加 --bitcoin-network regtest）' : ''}`;
    }
  }
  return undefined;
}

/**
 * 證明包 anchors[i].bitcoin_headers 快照是否可採用：每個區塊頭須通過該網路之工作量檢查，
 * 且 .ots 內至少一個比特幣證明之高度 H 起有 H…H+5 共 6 個以 prev-hash 相連之區塊頭。
 * 只檢查區塊頭本身（與 .ots 是否成立無關；.ots 是否成立由 AnchorVerifier 判定）。
 */
export function headerSnapshotUsable(
  ots: Uint8Array,
  snapshot: unknown,
  network: BitcoinNetwork,
): { ok: true; headers: Record<number, string> } | { ok: false; why: string } {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) return { ok: false, why: 'bitcoin_headers 格式錯誤' };
  const headers: Record<number, string> = {};
  const parsed = new Map<number, ReturnType<typeof parseBlockHeader>>();
  for (const [k, v] of Object.entries(snapshot as Record<string, unknown>)) {
    const h = Number(k);
    if (!Number.isSafeInteger(h) || h < 0 || typeof v !== 'string') return { ok: false, why: `bitcoin_headers 高度 ${k} 格式錯誤` };
    let bh;
    try {
      bh = parseBlockHeader(v, network);
    } catch {
      return { ok: false, why: `bitcoin_headers 高度 ${k} 不是 80 bytes 區塊頭` };
    }
    if (!bh.powValid) return { ok: false, why: `高度 ${k} 之區塊頭未通過${network === 'mainnet' ? '比特幣主網' : network}工作量檢查` };
    parsed.set(h, bh);
    headers[h] = v;
  }
  let heights: number[];
  try {
    heights = allAttestations(parseOts(ots).timestamp)
      .map((x) => x.attestation)
      .filter((a): a is Extract<typeof a, { kind: 'bitcoin' }> => a.kind === 'bitcoin')
      .map((a) => a.height);
  } catch {
    return { ok: false, why: '.ots 無法解析' };
  }
  for (const H of heights) {
    let prev = parsed.get(H);
    let n = prev ? 1 : 0;
    while (prev && n < MIN_CONFIRMATIONS) {
      const next = parsed.get(H + n);
      if (!next || next.prevHash !== prev.hash) break;
      prev = next;
      n++;
    }
    if (n >= MIN_CONFIRMATIONS) return { ok: true, headers };
  }
  return { ok: false, why: `快照不含比特幣證明所在高度起 ${MIN_CONFIRMATIONS} 個相連區塊頭` };
}

// -------------------------------------------------------------------------------------------
// region_head：日誌頭（log_head）在區域總樹中的包含證明。格式依 03-log.md §7 之葉定義；
// 外層欄位為驗證器提案（錨定元件若另定，於合併時對齊）。
//
// region_head = {
//   leaf_input: { spec, type: "log_head", log_id, tree_size, root_hash, sth_timestamp },
//   leaf_hash:  hex,                                  // SHA-256(0x00 || JCS(leaf_input))
//   inclusion:  { index: number, tree_size: number, audit_path: hex[] },
//   region_root: hex                                  // 區域總樹根；OTS 承諾此值
// }
export interface RegionHead {
  leaf_input: {
    spec: string;
    type: 'log_head';
    log_id: string;
    tree_size: number;
    root_hash: string;
    sth_timestamp: string;
  };
  leaf_hash: string;
  inclusion: { index: number; tree_size: number; audit_path: string[] };
  region_root: string;
}
