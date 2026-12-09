#!/usr/bin/env node
// 比特幣主網難度期檢查點表產生器。
//
// 自兩個（或以上）彼此獨立之公開 Esplora 相容 API 取得每個難度調整期（每 2016 個區塊）起點之區塊，
// 逐筆交叉比對後寫入 packages/anchor-verify/src/mainnet-checkpoints.ts 與本機驗證用之區塊頭錄檔。
//
// 對每個期起點 P，向每個來源要 GET /api/blocks/P（回傳 P、P-1、… 共 10～15 塊之欄位），以欄位重組 80 bytes
// 區塊頭，並且：
//   1. 本機重算雙 SHA-256 → 須等於來源給的區塊雜湊；雜湊須 ≤ nBits 目標（工作量）；
//   2. 各來源之區塊頭（80 bytes）逐位元相同，否則立即停止（exit 2）；
//   3. P 的 prev-hash 須等於 P-1 的雜湊；P-1 的 nBits 須等於上一期之 nBits（同期 nBits 不變）；
//   4. 依 Bitcoin Core 難度調整規則（pow.cpp CalculateNextWorkRequired）由 P-2016 與 P-1 之時間重算 P 之 nBits，
//      須完全相同；並確認相鄰期目標值變化在 ±4 倍內。
// 任何不一致即停止、不寫檔。
//
// 用法（repo 根目錄）：
//   node scripts/checkpoints/fetch-checkpoints.mjs                # 產生／更新表（預設自 697536 起到最新已確認期）
//   node scripts/checkpoints/fetch-checkpoints.mjs --check        # 只比對，不寫檔（現有表與兩來源是否一致）
//   選項：--from <高度>   --min-confirmations <n，預設 100>   --extra <期起點,…，預設 356832,358848>
//         --source name=https://…/api（可重複；預設 mempool、blockstream）  --cache <目錄>  --no-cache
//         --version <版本號，預設 YYYY.MM.DD>  --record <起>-<迄>:<輸出檔>（另錄一段連續區塊頭，供測試）
// 請求速率：全部來源合計每秒至多 2 次；已確認夠深之回應快取於 ~/.cache/adr-ledger/checkpoints-http/。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT_TS = join(ROOT, 'packages/anchor-verify/src/mainnet-checkpoints.ts');
const OUT_HEADERS = join(ROOT, 'packages/anchor-verify/test/fixtures/mainnet-checkpoint-headers.json');
const INTERVAL = 2016;
const TARGET_TIMESPAN = 14 * 24 * 3600;
const POW_LIMIT = 0xffffn << 208n;
const MIN_INTERVAL_MS = 500; // 每秒 ≤ 2 次（全部來源合計）

// ---------------------------------------------------------------------------------------------- 參數
const argv = process.argv.slice(2);
function opt(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
function opts(name) {
  const out = [];
  argv.forEach((a, i) => a === name && out.push(argv[i + 1]));
  return out;
}
const CHECK_ONLY = argv.includes('--check');
const USE_CACHE = !argv.includes('--no-cache');
const FROM = Math.floor(Number(opt('--from', '697536')) / INTERVAL) * INTERVAL;
const MIN_CONF = Number(opt('--min-confirmations', '100'));
const EXTRA = opt('--extra', '356832,358848')
  .split(',')
  .filter(Boolean)
  .map(Number);
const CACHE_DIR = opt('--cache', join(homedir(), '.cache/adr-ledger/checkpoints-http'));
const today = new Date().toISOString().slice(0, 10);
const VERSION = opt('--version', today.replaceAll('-', '.'));
const RECORDS = opts('--record');
const SOURCES = (opts('--source').length ? opts('--source') : ['mempool=https://mempool.space/api', 'blockstream=https://blockstream.info/api']).map((s) => {
  const [name, ...rest] = s.split('=');
  return { name, base: rest.join('=').replace(/\/$/, '') };
});
if (SOURCES.length < 2) die('至少需要兩個彼此獨立之來源（--source 可重複）');
for (const p of EXTRA) if (p % INTERVAL) die(`--extra ${p} 不是期起點（須為 2016 之倍數）`);

function die(msg, code = 1) {
  console.error(`✗ ${msg}`);
  process.exit(code);
}
function mismatch(msg) {
  die(`來源不一致，停止（未寫檔）：${msg}`, 2);
}

// ---------------------------------------------------------------------------------------------- HTTP（限速＋快取）
let lastReq = 0;
let nReq = 0;
let nCache = 0;
async function throttle() {
  const wait = lastReq + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastReq = Date.now();
}
function cachePath(src, path) {
  return join(CACHE_DIR, src.name, path.replace(/[^A-Za-z0-9._-]/g, '_') + '.json');
}
async function getJson(src, path, { cacheable }) {
  const cp = cachePath(src, path);
  if (USE_CACHE && cacheable && existsSync(cp)) {
    nCache++;
    return JSON.parse(readFileSync(cp, 'utf8'));
  }
  for (let attempt = 1; ; attempt++) {
    await throttle();
    nReq++;
    let res;
    try {
      res = await fetch(`${src.base}${path}`, { headers: { accept: 'application/json', 'user-agent': 'adr-ledger-checkpoints/1' }, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
        continue;
      }
      die(`${src.name} ${path}：連線失敗（${e.message}）`);
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 5000 * attempt));
        continue;
      }
    }
    if (!res.ok) die(`${src.name} ${path}：HTTP ${res.status}`);
    const text = await res.text();
    const j = JSON.parse(text);
    if (USE_CACHE && cacheable) {
      mkdirSync(dirname(cp), { recursive: true });
      writeFileSync(cp, text);
    }
    return j;
  }
}

// ---------------------------------------------------------------------------------------------- 區塊頭
const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
const rev = (hex) => Buffer.from(hex, 'hex').reverse();
function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}
function targetOf(bits) {
  const exp = bits >>> 24;
  const mant = BigInt(bits & 0x007fffff);
  return exp <= 3 ? mant >> BigInt(8 * (3 - exp)) : mant << BigInt(8 * (exp - 3));
}
/** arith_uint256::GetCompact */
function compactOf(target) {
  let size = 0;
  for (let t = target; t > 0n; t >>= 8n) size++;
  let compact = size <= 3 ? Number(target << BigInt(8 * (3 - size))) : Number(target >> BigInt(8 * (size - 3)));
  if (compact & 0x00800000) {
    compact >>>= 8;
    size++;
  }
  return (compact | (size << 24)) >>> 0;
}
/** pow.cpp CalculateNextWorkRequired（主網）。 */
function nextBits(prevBits, firstTime, lastTime) {
  let span = lastTime - firstTime;
  span = Math.max(TARGET_TIMESPAN / 4, Math.min(TARGET_TIMESPAN * 4, span));
  let t = (targetOf(prevBits) * BigInt(span)) / BigInt(TARGET_TIMESPAN);
  if (t > POW_LIMIT) t = POW_LIMIT;
  return compactOf(t);
}

/** Esplora 區塊欄位 → 80 bytes 區塊頭（本機重算雙 SHA-256 與工作量）。 */
function headerFrom(src, b) {
  for (const k of ['id', 'height', 'version', 'timestamp', 'bits', 'nonce', 'merkle_root', 'previousblockhash']) {
    if (b[k] === undefined) die(`${src.name} 高度 ${b.height}：缺欄位 ${k}`);
  }
  const raw = Buffer.concat([u32(b.version), rev(b.previousblockhash), rev(b.merkle_root), u32(b.timestamp), u32(b.bits), u32(b.nonce)]);
  if (raw.length !== 80) die(`${src.name} 高度 ${b.height}：區塊頭長度 ${raw.length}`);
  const h = sha256d(raw);
  const hash = Buffer.from(h).reverse().toString('hex');
  if (hash !== b.id) mismatch(`${src.name} 高度 ${b.height}：本機重算雜湊 ${hash} ≠ 來源所給 ${b.id}`);
  const hv = BigInt('0x' + hash);
  const target = targetOf(b.bits);
  if ((b.bits & 0x00800000) !== 0 || target <= 0n || target > POW_LIMIT || hv > target) mismatch(`${src.name} 高度 ${b.height}：工作量不合格`);
  return { height: b.height, hash, prevHash: b.previousblockhash, bits: b.bits >>> 0, time: b.timestamp, raw: raw.toString('hex') };
}

/** 自所有來源取得高度 top 往下一批（含 top），逐筆交叉比對；回傳 高度 → 區塊頭。 */
async function fetchBatch(top, tip) {
  const per = [];
  for (const src of SOURCES) {
    const arr = await getJson(src, `/blocks/${top}`, { cacheable: top <= tip - MIN_CONF });
    if (!Array.isArray(arr) || !arr.length) die(`${src.name} /blocks/${top}：回應不是陣列`);
    const m = new Map();
    for (const b of arr) m.set(b.height, headerFrom(src, b));
    if (!m.has(top)) mismatch(`${src.name} /blocks/${top} 未含高度 ${top}`);
    per.push(m);
  }
  const out = new Map();
  const [first, ...rest] = per;
  for (const [h, hd] of first) {
    if (!rest.every((m) => m.has(h))) continue; // 各來源回傳筆數不同（10／15），只取共同部分
    for (let i = 0; i < rest.length; i++) {
      const o = rest[i].get(h);
      if (o.raw !== hd.raw) mismatch(`高度 ${h}：${SOURCES[0].name} ${hd.hash} 與 ${SOURCES[i + 1].name} ${o.hash} 之區塊頭不同`);
    }
    out.set(h, hd);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- 主流程
const cache = new Map(); // 高度 → 區塊頭（已交叉比對）
async function headersAt(heights, tip) {
  for (const h of heights) {
    if (cache.has(h)) continue;
    const got = await fetchBatch(h, tip);
    for (const [k, v] of got) cache.set(k, v);
  }
  return heights.map((h) => cache.get(h));
}

async function main() {
  const tips = [];
  for (const src of SOURCES) tips.push(Number(await getJson(src, '/blocks/tip/height', { cacheable: false })));
  const tip = Math.min(...tips);
  if (Math.max(...tips) - tip > 3) mismatch(`各來源最新高度差距過大：${tips.join('／')}`);
  const lastConfirmed = tip - MIN_CONF;
  const lastStart = Math.floor(lastConfirmed / INTERVAL) * INTERVAL;
  const starts = [...new Set([...EXTRA, ...Array.from({ length: (lastStart - FROM) / INTERVAL + 1 }, (_, i) => FROM + i * INTERVAL)])].sort((a, b) => a - b);
  console.log(`來源：${SOURCES.map((s) => `${s.name}（${s.base}）`).join('、')}；最新高度 ${tips.join('／')}；收錄期起點 ${starts.length} 個（${starts[0]}…${starts.at(-1)}，至少 ${MIN_CONF} 確認）`);

  const entries = [];
  for (const P of starts) {
    // /blocks/P 回傳 P、P-1、…：一次取得期起點與上一期最後一塊
    const [cur, last] = await headersAt([P, P - 1], tip);
    const [first] = await headersAt([P - INTERVAL], tip); // 上一期起點（時間與 nBits）
    if (!cur || !last || !first) die(`高度 ${P}：缺區塊頭`);
    if (cur.prevHash !== last.hash) mismatch(`高度 ${P} 之 prev-hash ≠ 高度 ${P - 1} 之雜湊`);
    if (last.bits !== first.bits) mismatch(`高度 ${P - 1} 之 nBits 0x${last.bits.toString(16)} ≠ 其期起點 ${P - INTERVAL} 之 0x${first.bits.toString(16)}`);
    const want = nextBits(first.bits, first.time, last.time);
    if (want !== cur.bits) mismatch(`高度 ${P}：nBits 0x${cur.bits.toString(16)} 不符難度調整規則（應為 0x${want.toString(16)}）`);
    const ratio = Number((targetOf(cur.bits) * 1_000_000n) / targetOf(first.bits)) / 1_000_000;
    if (!(ratio >= 0.25 && ratio <= 4)) mismatch(`高度 ${P}：目標值變化 ${ratio} 倍，超出 ±4 倍`);
    entries.push({ cur, last, first, ratio });
    process.stdout.write(`\r已比對 ${entries.length}/${starts.length}（高度 ${P}；請求 ${nReq}、快取 ${nCache}）`);
  }
  console.log('');

  const table = entries.map((e) => ({ height: e.cur.height, hash: e.cur.hash, bits: e.cur.bits, time: e.cur.time }));
  const fetchedAt = new Date().toISOString();
  const meta = {
    version: VERSION,
    fetchedAt,
    sources: SOURCES.map((s) => s.base),
    tipHeight: tip,
    minConfirmations: MIN_CONF,
    fromHeight: FROM,
    extraPeriodStarts: EXTRA,
    count: table.length,
  };

  if (CHECK_ONLY) {
    const src = existsSync(OUT_TS) ? readFileSync(OUT_TS, 'utf8') : '';
    const missing = table.filter((c) => !src.includes(`height: ${c.height}, hash: '${c.hash}', bits: 0x${c.bits.toString(16).padStart(8, '0')}`));
    if (missing.length) {
      const stale = missing.filter((c) => !src.includes(`height: ${c.height},`));
      const conflict = missing.length - stale.length;
      if (conflict) die(`現有表有 ${conflict} 筆與來源不符：${missing.filter((c) => src.includes(`height: ${c.height},`)).map((c) => c.height).join(', ')}`, 2);
      console.log(`現有表與來源一致；來源另有 ${stale.length} 個較新的期（${stale.map((c) => c.height).join(', ')}），可不加 --check 重跑以更新`);
    } else console.log(`現有表與來源一致（${table.length} 筆）`);
  } else {
    writeFileSync(OUT_TS, renderTs(table, meta));
    const headers = {};
    for (const e of entries) for (const hd of [e.first, e.last, e.cur]) headers[hd.height] = hd.raw;
    writeFileSync(OUT_HEADERS, JSON.stringify({ _comment: `主網檢查點對應之原始區塊頭（期起點、上一期起點與最後一塊），供離線重算雙 SHA-256 與難度調整；產生：scripts/checkpoints/fetch-checkpoints.mjs，${fetchedAt}`, ...meta, headers }, null, 1) + '\n');
    console.log(`✓ 已寫入 ${OUT_TS}（${table.length} 筆，版本 ${VERSION}）與 ${OUT_HEADERS}`);
  }

  for (const r of RECORDS) {
    const m = /^(\d+)-(\d+):(.+)$/.exec(r);
    if (!m) die(`--record 格式：<起>-<迄>:<輸出檔>`);
    const [lo, hi, file] = [Number(m[1]), Number(m[2]), m[3]];
    if (hi > tip - 6) die(`--record ${lo}-${hi}：迄高度須至少 6 確認`);
    const out = {};
    for (let h = hi; h >= lo; ) {
      const got = await fetchBatch(h, tip);
      for (const [k, v] of got) if (k >= lo && k <= hi) out[k] = v;
      h = Math.min(...got.keys()) - 1;
    }
    for (let h = lo + 1; h <= hi; h++) if (out[h].prevHash !== out[h - 1].hash) mismatch(`錄檔高度 ${h} 未以 prev-hash 連到 ${h - 1}`);
    const sorted = Object.fromEntries(Object.keys(out).map(Number).sort((a, b) => a - b).map((h) => [h, out[h].raw]));
    writeFileSync(join(ROOT, file), JSON.stringify(sorted, null, 1) + '\n');
    console.log(`✓ 已錄 ${lo}–${hi}（${hi - lo + 1} 個區塊頭，兩來源一致、prev-hash 相連）→ ${file}`);
  }
  console.log(`HTTP 請求 ${nReq} 次、快取命中 ${nCache} 次`);
}

function renderTs(table, meta) {
  const rows = table.map((c) => `  { height: ${c.height}, hash: '${c.hash}', bits: 0x${c.bits.toString(16).padStart(8, '0')}, time: ${c.time} },`).join('\n');
  return `// 由 scripts/checkpoints/fetch-checkpoints.mjs 產生，請勿手改（更新程序見 docs/checkpoints.md）。
// 比特幣主網難度期檢查點：每期（2016 塊）起點之高度、區塊雜湊、nBits、區塊時間（unix 秒）。
// 來源：${meta.sources.join('、')}（兩來源逐位元交叉比對區塊頭；本機重算雙 SHA-256、工作量、prev-hash 與難度調整）。
// 抓取：${meta.fetchedAt}；當時最新高度 ${meta.tipHeight}；只收至少 ${meta.minConfirmations} 確認之期。

import type { HeaderCheckpoint } from './checkpoints.js';

export const MAINNET_CHECKPOINTS_META = Object.freeze({
  version: '${meta.version}',
  fetchedAt: '${meta.fetchedAt}',
  sources: Object.freeze(${JSON.stringify(meta.sources).replaceAll('"', "'").replaceAll(',', ', ')}) as readonly string[],
  tipHeight: ${meta.tipHeight},
  minConfirmations: ${meta.minConfirmations},
  /** 自此高度起每期皆收錄（連續）；另含 extraPeriodStarts（單獨之歷史期，例：OpenTimestamps 官方 hello-world 範例所在期）。 */
  fromHeight: ${meta.fromHeight},
  extraPeriodStarts: Object.freeze(${JSON.stringify(meta.extraPeriodStarts).replaceAll(',', ', ')}) as readonly number[],
  count: ${meta.count},
});

export const MAINNET_CHECKPOINT_DATA: readonly HeaderCheckpoint[] = Object.freeze([
${rows}
]);
`;
}

main().catch((e) => die(e.stack ?? String(e)));
