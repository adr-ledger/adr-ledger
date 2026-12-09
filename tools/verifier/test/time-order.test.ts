// 修正 C（12-08）：錨定時間早於被錨定紀錄 → ✗。TSA genTime 容許 ±2 分鐘；比特幣區塊時間容許 ±2 小時。
// 外部驗證器以假實作注入（正常、早於、邊界），另以真實 OTS 驗證路徑（regtest 區塊頭重挖成較早時間）驗一次。

import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { verifyFiles, type CaseReport, type CheckResult } from '../src/verify.js';
import { pemToDerList, parseBlockHeader, fromHex } from '../../../packages/anchor-verify/src/index.js';
import { mineRegtestChain } from '../../../packages/anchor-verify/test/regtest.js';
import {
  anchorTimeOrderProblem,
  BITCOIN_TIME_TOLERANCE_MS,
  TIME_ORDER_MESSAGE,
  TSA_CLOCK_SKEW_MS,
  type ExternalVerifiers,
} from '../src/l2l3.js';
import { buildDemoCase, DEMO_L2L3_DIR, type DemoCase } from './fixtures.js';

let demo: DemoCase;
beforeAll(async () => {
  demo = await buildDemoCase();
});

type N = 'config' | 'intent' | 'result';
const files = () => (['config', 'intent', 'result'] as N[]).flatMap((n) => [
  { name: `${n}.original.json`, json: demo.original(n) },
  { name: `${n}.bundle.json`, json: demo.bundle(n) },
]);
const all = (r: CaseReport): CheckResult[] => [...r.items.flatMap((i) => i.checks), ...r.chain];
const checks = (r: CaseReport, prefix: string) => all(r).filter((c) => c.id.startsWith(prefix));
const iso = (ms: number) => new Date(ms).toISOString();

/** 假外部驗證器：時戳一律通過、genTime 由測試指定；錨定一律通過、區塊時間由測試指定（無區塊頭）。 */
function fakeExt(genTime: (sthTime: string) => string, blockTime: (sthTime: string) => string): ExternalVerifiers {
  return {
    timestamp: { id: 'fake', verify: async () => ({ status: 'pass', reason: '', gen_time: genTime(demo.sth.payload.timestamp) }) },
    anchor: { id: 'fake', verify: async () => ({ status: 'pass', reason: '', bitcoin_block_height: 900000, block_time: blockTime(demo.laterSth.payload.timestamp) }) },
  };
}
const shift = (deltaMs: number) => (t: string) => iso(Date.parse(t) + deltaMs);

describe('anchorTimeOrderProblem（純函式）', () => {
  const rec = '2026-12-08T02:00:00.000Z';
  it('正常：晚於紀錄 → 無問題', () => {
    expect(anchorTimeOrderProblem('2026-12-08T02:00:05.000Z', rec, TSA_CLOCK_SKEW_MS)).toBeUndefined();
  });
  it('邊界：恰早於容許誤差 → 無問題；再早 1 毫秒 → 不合邏輯', () => {
    expect(anchorTimeOrderProblem(iso(Date.parse(rec) - TSA_CLOCK_SKEW_MS), rec, TSA_CLOCK_SKEW_MS)).toBeUndefined();
    expect(anchorTimeOrderProblem(iso(Date.parse(rec) - TSA_CLOCK_SKEW_MS - 1), rec, TSA_CLOCK_SKEW_MS)).toContain(TIME_ORDER_MESSAGE);
  });
  it('時間無法解析 → 不判定', () => {
    expect(anchorTimeOrderProblem('not a time', rec, TSA_CLOCK_SKEW_MS)).toBeUndefined();
    expect(anchorTimeOrderProblem(undefined, rec, TSA_CLOCK_SKEW_MS)).toBeUndefined();
  });
});

describe('TSA genTime 與 STH 時間（容許 ±2 分鐘）', () => {
  it('正常：genTime 晚於 STH → 通過', async () => {
    const r = await verifyFiles({ files: files() }, { external: fakeExt(shift(5_000), shift(3600_000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    expect(checks(r, '4.tsa').every((c) => c.status === 'pass')).toBe(true);
    expect(r.verdict).toBe('consistent');
  });
  it('早於：genTime 比 STH 早 10 分鐘 → 4.tsa ✗、結論不一致', async () => {
    const r = await verifyFiles({ files: files() }, { external: fakeExt(shift(-10 * 60_000), shift(3600_000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    const t = checks(r, '4.tsa');
    expect(t.length).toBeGreaterThan(0);
    expect(t.every((c) => c.status === 'fail')).toBe(true);
    expect(t[0]!.detail).toContain(TIME_ORDER_MESSAGE);
    expect(r.verdict).toBe('inconsistent');
  });
  it('邊界：恰早 2 分鐘 → 通過；早 2 分 1 秒 → ✗', async () => {
    const ok = await verifyFiles({ files: files() }, { external: fakeExt(shift(-TSA_CLOCK_SKEW_MS), shift(3600_000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    expect(checks(ok, '4.tsa').every((c) => c.status === 'pass')).toBe(true);
    const bad = await verifyFiles({ files: files() }, { external: fakeExt(shift(-TSA_CLOCK_SKEW_MS - 1000), shift(3600_000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    expect(checks(bad, '4.tsa').every((c) => c.status === 'fail')).toBe(true);
  });
});

describe('比特幣區塊時間與總樹葉 STH 時間（容許 ±2 小時）', () => {
  it('正常：區塊時間晚於 STH → 通過', async () => {
    const r = await verifyFiles({ files: files() }, { external: fakeExt(shift(5_000), shift(600_000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    expect(checks(r, '5.ots').every((c) => c.status === 'pass')).toBe(true);
  });
  it('早於：區塊時間比 STH 早 3 小時 → 5.ots ✗', async () => {
    const r = await verifyFiles({ files: files() }, { external: fakeExt(shift(5_000), shift(-3 * 3600_000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    const o = checks(r, '5.ots');
    expect(o.every((c) => c.status === 'fail')).toBe(true);
    expect(o[0]!.detail).toContain(TIME_ORDER_MESSAGE);
    expect(r.verdict).toBe('inconsistent');
  });
  it('邊界：恰早 2 小時 → 通過；早 2 小時 1 秒 → ✗', async () => {
    const ok = await verifyFiles({ files: files() }, { external: fakeExt(shift(5_000), shift(-BITCOIN_TIME_TOLERANCE_MS)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    expect(checks(ok, '5.ots').every((c) => c.status === 'pass')).toBe(true);
    const bad = await verifyFiles({ files: files() }, { external: fakeExt(shift(5_000), shift(-BITCOIN_TIME_TOLERANCE_MS - 1000)), strict: true, trustedKeyFingerprints: [demo.logKeyFingerprint] });
    expect(checks(bad, '5.ots').every((c) => c.status === 'fail')).toBe(true);
  });

  it('真實 OTS 驗證路徑：regtest 區塊頭重挖成早於 STH 1 年（修正 B 之前的示範資料）→ 5.ots ✗', async () => {
    const headers = JSON.parse(readFileSync(DEMO_L2L3_DIR + 'block-headers.regtest.json', 'utf8')) as Record<string, string>;
    const root = parseBlockHeader(fromHex(headers['900000']!), 'regtest').merkleRoot;
    const early = mineRegtestChain(new Map([[900000, root]]), 900000, 6, 1_765_000_000); // 2025-12-06：舊示範時間
    const opts = {
      strict: true,
      extraTsaRoots: pemToDerList(readFileSync(DEMO_L2L3_DIR + 'demo-tsa-root.crt', 'utf8')),
      bitcoinNetwork: 'regtest' as const,
    };
    const good = await verifyFiles({ files: files() }, { ...opts, blockHeaders: headers as unknown as Record<number, string> });
    expect(checks(good, '5.ots').every((c) => c.status === 'pass')).toBe(true);
    const bad = await verifyFiles({ files: files() }, { ...opts, blockHeaders: early });
    const o = checks(bad, '5.ots');
    expect(o.every((c) => c.status === 'fail')).toBe(true);
    expect(o[0]!.detail).toContain(TIME_ORDER_MESSAGE);
    expect(bad.verdict).toBe('inconsistent');
  });
});
