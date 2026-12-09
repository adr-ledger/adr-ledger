// 主網區塊頭之最低工作量下限與難度期檢查點。

import { describe, expect, it } from 'vitest';
import {
  checkHeadersAgainstCheckpoints,
  difficultyOfBits,
  MAINNET_CHECKPOINTS,
  mainnetWorkFloorProblem,
  parseBlockHeader,
  RETARGET_INTERVAL,
  type HeaderCheckpoint,
} from '../src/index.js';
import { mineRegtestChain } from './regtest.js';
import { GENESIS_HEADER } from './mainnet-samples.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { MAINNET_CHECKPOINTS_META, snapshotRangeFor, verifyOts, type HeaderMap } from '../src/index.js';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));
const fxJson = <T>(n: string): T => JSON.parse(fx(n).toString('utf8')) as T;

describe('主網最低工作量下限', () => {
  it('創世區塊頭：主網工作量合格、難度 1', () => {
    const g = parseBlockHeader(GENESIS_HEADER, 'mainnet');
    expect(g.powValid).toBe(true);
    expect(g.hash).toBe('000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f');
    expect(difficultyOfBits(g.bits)).toBe(1);
  });
  it('難度 1 區塊頭冒充高度 870000 → 低於下限；高度 0 → 不適用下限', () => {
    expect(mainnetWorkFloorProblem(870000, 0x1d00ffff)).toMatch(/below the mainnet floor/);
    expect(mainnetWorkFloorProblem(0, 0x1d00ffff)).toBeUndefined();
    expect(mainnetWorkFloorProblem(40000, 0x1d00ffff)).toMatch(/below/);
  });
  it('真實量級之難度（約 1e14）通過下限', () => {
    // 0x17030ecd ≈ 難度 9.2e13（2024 年量級）
    expect(difficultyOfBits(0x17030ecd)).toBeGreaterThan(5e13);
    expect(mainnetWorkFloorProblem(870000, 0x17030ecd)).toBeUndefined();
  });
  it('檢查點表涵蓋之高度：難度 1 區塊頭以 nBits 不符被擋（檢查點為主，不再只靠下限）', () => {
    const r = checkHeadersAgainstCheckpoints({ 870000: GENESIS_HEADER });
    expect(r.checkpointed).toBe(true);
    expect(r.problems.join()).toMatch(/differs from its period/);
  });
});

describe('難度期檢查點（以 regtest 鏈與自訂表測演算法）', () => {
  const start = 4 * RETARGET_INTERVAL; // 8064：期起點
  const chain = mineRegtestChain(new Map(), start, 8);
  const p = (h: number) => parseBlockHeader(chain[h]!, 'regtest');
  const table: HeaderCheckpoint[] = [{ height: start, hash: p(start).hash, bits: 0x207fffff }];
  const opts = { network: 'regtest' as const, checkpoints: table };

  it('自檢查點起以 prev-hash 相連、nBits 符合所屬期 → 無問題', () => {
    const sub = Object.fromEntries([start + 1, start + 2, start + 3].map((h) => [h, chain[h]!]));
    const r = checkHeadersAgainstCheckpoints(sub, opts);
    expect(r).toEqual({ problems: [], checkpointed: true, linked: true });
  });
  it('未接到檢查點（中間缺塊）→ 問題', () => {
    const sub = Object.fromEntries([start + 3, start + 4].map((h) => [h, chain[h]!]));
    expect(checkHeadersAgainstCheckpoints(sub, opts).problems.join()).toMatch(/do not connect to any checkpoint/);
  });
  it('nBits 與所屬期不同 → 問題', () => {
    const bad = [{ ...table[0]!, bits: 0x1d00ffff }];
    const sub = { [start + 1]: chain[start + 1]! };
    expect(checkHeadersAgainstCheckpoints(sub, { network: 'regtest', checkpoints: bad }).problems.join()).toMatch(/differs from its period/);
  });
  it('所屬期無檢查點 → 問題', () => {
    const other = mineRegtestChain(new Map(), start + RETARGET_INTERVAL, 1);
    expect(checkHeadersAgainstCheckpoints(other, opts).problems.join()).toMatch(/no checkpoint for its difficulty period/);
  });
  it('檢查點高度之雜湊不符 → 問題', () => {
    const forged = mineRegtestChain(new Map([[start, new Uint8Array(32).fill(7)]]), start, 1);
    expect(checkHeadersAgainstCheckpoints(forged, opts).problems.join()).toMatch(/differs from checkpoint/);
  });
});

describe('檢查點正向鏈接（regtest）', () => {
  const start = 4 * RETARGET_INTERVAL;
  const chain = mineRegtestChain(new Map(), start - 6, 7); // start-6 … start
  const p = (h: number) => parseBlockHeader(chain[h]!, 'regtest');
  const table: HeaderCheckpoint[] = [
    { height: start - RETARGET_INTERVAL, hash: 'ff'.repeat(32), bits: 0x207fffff },
    { height: start, hash: p(start).hash, bits: 0x207fffff },
  ];
  it('區塊頭一路接到下一個期起點檢查點 → 鏈接成立', () => {
    const r = checkHeadersAgainstCheckpoints(chain, { network: 'regtest', checkpoints: table });
    expect(r).toEqual({ problems: [], checkpointed: true, linked: true });
  });
  it('缺最後一塊（接不到檢查點）→ 嚴格模式不採用；寬鬆模式不要求鏈接', () => {
    const { [start]: _drop, ...sub } = chain;
    expect(checkHeadersAgainstCheckpoints(sub, { network: 'regtest', checkpoints: table }).problems.join()).toMatch(/do not connect/);
    const l = checkHeadersAgainstCheckpoints(sub, { network: 'regtest', checkpoints: table, mode: 'lenient' });
    expect(l.problems).toEqual([]);
    expect(l.linked).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// 真實主網資料（scripts/checkpoints/fetch-checkpoints.mjs 自 mempool.space 與 blockstream.info 交叉比對後錄下）

const POW_LIMIT = 0xffffn << 208n;
function targetOf(bits: number): bigint {
  const e = bits >>> 24;
  const m = BigInt(bits & 0x7fffff);
  return e <= 3 ? m >> BigInt(8 * (3 - e)) : m << BigInt(8 * (e - 3));
}
function compactOf(t: bigint): number {
  let size = 0;
  for (let x = t; x > 0n; x >>= 8n) size++;
  let c = size <= 3 ? Number(t << BigInt(8 * (3 - size))) : Number(t >> BigInt(8 * (size - 3)));
  if (c & 0x800000) {
    c >>>= 8;
    size++;
  }
  return (c | (size << 24)) >>> 0;
}
/** Bitcoin Core pow.cpp CalculateNextWorkRequired（主網）。 */
function nextBits(prevBits: number, first: number, last: number): number {
  const T = 14 * 24 * 3600;
  const span = Math.max(T / 4, Math.min(T * 4, last - first));
  let t = (targetOf(prevBits) * BigInt(span)) / BigInt(T);
  if (t > POW_LIMIT) t = POW_LIMIT;
  return compactOf(t);
}

describe('內建主網檢查點表（本機獨立重算）', () => {
  const rec = fxJson<{ headers: Record<string, string>; version: string; sources: string[] }>('mainnet-checkpoint-headers.json');
  const hdr = (h: number) => parseBlockHeader(rec.headers[h]!, 'mainnet');

  it('版本、來源、抓取日期齊備；兩個以上獨立來源', () => {
    expect(MAINNET_CHECKPOINTS_META.version).toMatch(/^\d{4}\.\d{2}\.\d{2}$/);
    expect(MAINNET_CHECKPOINTS_META.sources.length).toBeGreaterThanOrEqual(2);
    expect(new Set(MAINNET_CHECKPOINTS_META.sources.map((u) => new URL(u).host)).size).toBe(MAINNET_CHECKPOINTS_META.sources.length);
    expect(Date.parse(MAINNET_CHECKPOINTS_META.fetchedAt)).toBeGreaterThan(Date.parse('2026-12-01'));
    expect(MAINNET_CHECKPOINTS_META.count).toBe(MAINNET_CHECKPOINTS.length);
    expect(rec.version).toBe(MAINNET_CHECKPOINTS_META.version);
  });

  it('自高度 700000 前之期起點連續涵蓋至抓取時最新已確認期，另含 hello-world 所在期', () => {
    const hs = MAINNET_CHECKPOINTS.map((c) => c.height);
    expect(hs).toEqual([...hs].sort((a, b) => a - b));
    for (const h of hs) expect(h % RETARGET_INTERVAL).toBe(0);
    const from = MAINNET_CHECKPOINTS_META.fromHeight;
    expect(from).toBeLessThanOrEqual(700000);
    const cont = hs.filter((h) => h >= from);
    for (let i = 1; i < cont.length; i++) expect(cont[i]! - cont[i - 1]!).toBe(RETARGET_INTERVAL);
    expect(MAINNET_CHECKPOINTS_META.tipHeight - cont.at(-1)!).toBeLessThan(RETARGET_INTERVAL + MAINNET_CHECKPOINTS_META.minConfirmations);
    expect(hs).toContain(356832);
  });

  it('每個檢查點：錄下之區塊頭重算雙 SHA-256 等於表內雜湊；nBits、時間一致；工作量合格', () => {
    for (const c of MAINNET_CHECKPOINTS) {
      const raw = Buffer.from(rec.headers[c.height]!, 'hex');
      const dsha = createHash('sha256').update(createHash('sha256').update(raw).digest()).digest().reverse().toString('hex');
      expect(dsha, `height ${c.height}`).toBe(c.hash);
      const h = hdr(c.height);
      expect(h.powValid).toBe(true);
      expect(h.bits).toBe(c.bits);
      expect(h.time).toBe(c.time);
    }
  });

  it('相鄰期：上一期最後一塊 prev-hash 相連、nBits 依難度調整規則重算完全相同、變化在 ±4 倍內', () => {
    for (const c of MAINNET_CHECKPOINTS) {
      const P = c.height;
      const cur = hdr(P);
      const last = hdr(P - 1);
      const first = hdr(P - RETARGET_INTERVAL);
      expect(cur.prevHash, `height ${P}`).toBe(last.hash);
      expect(last.bits).toBe(first.bits);
      expect(nextBits(first.bits, first.time, last.time), `height ${P}`).toBe(c.bits);
      const ratio = Number((targetOf(c.bits) * 1000n) / targetOf(first.bits)) / 1000;
      expect(ratio).toBeGreaterThanOrEqual(0.25);
      expect(ratio).toBeLessThanOrEqual(4);
    }
  });

  it('真實主網難度高於下限：下限仍成立但已非主要防線', () => {
    for (const c of MAINNET_CHECKPOINTS) expect(mainnetWorkFloorProblem(c.height, c.bits), `height ${c.height}`).toBeUndefined();
  });
});

describe('真實主網區塊頭對照內建檢查點', () => {
  const hello: Record<string, string> = fxJson('btc-headers-358391-358848.json');
  const recent: Record<string, string> = fxJson('btc-headers-975744-975753.json');
  const helloOts = fx('hello-world.txt.ots');
  const helloDigest = new Uint8Array(createHash('sha256').update(fx('hello-world.txt')).digest());
  const pick = (src: Record<string, string>, from: number, to: number) => Object.fromEntries(Object.entries(src).filter(([k]) => +k >= from && +k <= to));

  it('OTS 官方 hello-world（358391–358396）：正向一路接到檢查點 358848 → 嚴格模式通過，OTS 驗證 pass', () => {
    expect(snapshotRangeFor(358391)).toEqual({ from: 358391, to: 358848 });
    const r = checkHeadersAgainstCheckpoints(hello);
    expect(r).toEqual({ problems: [], checkpointed: true, linked: true });
    const v = verifyOts(helloOts, helloDigest, hello as HeaderMap);
    expect(v.status).toBe('pass');
    expect(v.attestations[0]).toMatchObject({ result: 'verified', height: 358391 });
  });

  it('只有 358391–358396（接不到檢查點）→ 嚴格模式不採用；寬鬆模式（使用者自備）可', () => {
    const six = pick(hello, 358391, 358396);
    expect(checkHeadersAgainstCheckpoints(six).problems.join()).toMatch(/do not connect to any checkpoint/);
    expect(checkHeadersAgainstCheckpoints(six, { mode: 'lenient' }).problems).toEqual([]);
  });

  it('近年真實區塊 975744–975753：自期起點檢查點起 prev-hash 相連 → 通過；去掉起點仍以 prev-hash 接上', () => {
    expect(checkHeadersAgainstCheckpoints(recent)).toEqual({ problems: [], checkpointed: true, linked: true });
    expect(checkHeadersAgainstCheckpoints(pick(recent, 975745, 975753)).linked).toBe(true);
    expect(snapshotRangeFor(975744 + 100)).toEqual({ from: 975744, to: 975849 });
  });

  it('中間抽掉一塊 → 後段接不到檢查點，不採用', () => {
    const { 975748: _x, ...gap } = recent;
    const r = checkHeadersAgainstCheckpoints(gap);
    expect(r.linked).toBe(false);
    expect(r.problems.join()).toMatch(/975749\.\.975753 do not connect/);
  });

  it('改一個位元組（merkle root）→ 雜湊變、下一塊 prev-hash 斷鏈', () => {
    const t = { ...recent };
    const raw = t[975750]!;
    t[975750] = raw.slice(0, 80) + (raw[80] === '0' ? '1' : '0') + raw.slice(81);
    const r = checkHeadersAgainstCheckpoints(t);
    expect(r.linked).toBe(false);
    expect(r.problems.join()).toMatch(/975751: prev-hash does not link/);
  });

  it('難度 1 假區塊頭冒充高度 870000、或 nBits 與所屬期不符 → 不採用', () => {
    expect(checkHeadersAgainstCheckpoints({ 870000: GENESIS_HEADER }).problems.join()).toMatch(/differs from its period/);
    expect(checkHeadersAgainstCheckpoints({ 870000: GENESIS_HEADER }, { mode: 'lenient' }).problems.join()).toMatch(/differs from its period/);
    // 真實 358391 區塊頭冒充近年高度（nBits 不符所屬期）
    expect(checkHeadersAgainstCheckpoints({ 975745: hello[358391]! }).problems.join()).toMatch(/differs from its period/);
  });

  it('最新檢查點之後的高度：嚴格模式不採用；寬鬆模式擋「比難度調整規則容許還容易」之區塊頭', () => {
    const last = MAINNET_CHECKPOINTS.at(-1)!;
    const after = last.height + RETARGET_INTERVAL + 5;
    expect(checkHeadersAgainstCheckpoints({ [after]: recent[975745]! }).problems.join()).toMatch(/no checkpoint for its difficulty period/);
    // 近年真實難度之區塊頭（975745）放在最新檢查點之後 → 寬鬆模式下 nBits 在 4 倍範圍內，不擋
    expect(checkHeadersAgainstCheckpoints({ [after]: recent[975745]! }, { mode: 'lenient' }).problems).toEqual([]);
    // 2015 年之區塊頭（難度低約千倍）放在最新檢查點之後 → 擋
    expect(checkHeadersAgainstCheckpoints({ [after]: hello[358391]! }, { mode: 'lenient' }).problems.join()).toMatch(/easier than the difficulty adjustment rule allows/);
    expect(snapshotRangeFor(after)).toBeUndefined();
  });

  it('未涵蓋之舊期（2009–2021，不在表內）：寬鬆模式仍以最低工作量下限擋難度 1', () => {
    expect(checkHeadersAgainstCheckpoints({ 600000: GENESIS_HEADER }, { mode: 'lenient' }).problems.join()).toMatch(/below the mainnet floor/);
    expect(checkHeadersAgainstCheckpoints({ 600000: GENESIS_HEADER }).problems.join()).toMatch(/no checkpoint/);
  });
});
