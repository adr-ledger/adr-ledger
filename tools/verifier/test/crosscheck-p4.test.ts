// （備份還原演練）：跨證明包 STH 比對須抓到「資料庫還原到較舊時點後重新簽發」——
// 同大小不同根（分叉）、較大的樹先簽而較小的樹後簽（STH 回退），且不得把「同一小樹分別延伸到兩棵大樹」當成同一歷史。
import { describe, expect, it } from 'vitest';
import { crossChecks, type SthNode } from '../src/crosscheck.js';

const LOG = 'lg_aaaaaaaaaaaaaaaa';
const R = (c: string) => c.repeat(64);
const node = (tree_size: number, root: string, timestamp: string, source: string): SthNode => ({ log_id: LOG, tree_size, root_hash: R(root), timestamp, key_id: 'adrl-tw-1', source });
const run = (items: Array<{ sths: SthNode[]; links: Array<[number, number]>; source: string }>) => crossChecks({ items, regionRoots: [] }).checks.find((c) => c.id === `x.sth[${LOG}]`)!;

describe('跨證明包 STH 比對', () => {
  it('還原後重新簽發：較大的樹（200）先簽、較小的樹（160）後簽 → ✗ STH 回退', () => {
    const x = run([
      { sths: [node(200, 'a', '2026-12-09T01:00:00.000Z', 'old.bundle.json sth')], links: [], source: 'old.bundle.json' },
      { sths: [node(160, 'b', '2026-12-09T02:00:00.000Z', 'new.bundle.json sth')], links: [], source: 'new.bundle.json' },
    ]);
    expect(x.status).toBe('fail');
    expect(x.detail).toContain('STH 回退');
    expect(x.detail).toContain('大小 200');
    expect(x.detail).toContain('大小 160');
  });

  it('還原後重新簽發到同一大小、內容不同 → ✗ 分叉證據（既有規則）', () => {
    const x = run([
      { sths: [node(200, 'a', '2026-12-09T01:00:00.000Z', 'old')], links: [], source: 'old' },
      { sths: [node(200, 'c', '2026-12-09T02:00:00.000Z', 'new')], links: [], source: 'new' },
    ]);
    expect(x.status).toBe('fail');
    expect(x.detail).toContain('ADR Ledger 分叉證據');
  });

  it('同一小樹（100）各自延伸到 150 與 200，150→200 無證明 → 未驗（先前誤判為通過）', () => {
    const x = run([
      { sths: [node(100, 'a', '2026-12-09T01:00:00.000Z', 'x'), node(150, 'b', '2026-12-09T01:10:00.000Z', 'x')], links: [[100, 150]], source: 'x' },
      { sths: [node(100, 'a', '2026-12-09T01:00:00.000Z', 'y'), node(200, 'c', '2026-12-09T01:20:00.000Z', 'y')], links: [[100, 200]], source: 'y' },
    ]);
    expect(x).toMatchObject({ status: 'unverified', reason: 'not_linked', required: true });
    expect(x.detail).toContain('大小 150');
  });

  it('串成一條（100→150、150→200）或匯到同一棵大樹（100→300、200→300）→ 通過', () => {
    expect(
      run([
        { sths: [node(100, 'a', '2026-12-09T01:00:00.000Z', 'x'), node(150, 'b', '2026-12-09T01:10:00.000Z', 'x')], links: [[100, 150]], source: 'x' },
        { sths: [node(150, 'b', '2026-12-09T01:10:00.000Z', 'y'), node(200, 'c', '2026-12-09T01:20:00.000Z', 'y')], links: [[150, 200]], source: 'y' },
      ]).status,
    ).toBe('pass');
    expect(
      run([
        { sths: [node(100, 'a', '2026-12-09T01:00:00.000Z', 'x'), node(300, 'd', '2026-12-09T01:30:00.000Z', 'x')], links: [[100, 300]], source: 'x' },
        { sths: [node(200, 'c', '2026-12-09T01:20:00.000Z', 'y'), node(300, 'd', '2026-12-09T01:30:00.000Z', 'y')], links: [[200, 300]], source: 'y' },
      ]).status,
    ).toBe('pass');
  });

  it('時間相同、大小遞增（同一毫秒簽出兩個 STH）不算回退', () => {
    const x = run([
      { sths: [node(100, 'a', '2026-12-09T01:00:00.000Z', 'x'), node(120, 'b', '2026-12-09T01:00:00.000Z', 'x')], links: [[100, 120]], source: 'x' },
      { sths: [node(120, 'b', '2026-12-09T01:00:00.000Z', 'y')], links: [], source: 'y' },
    ]);
    expect(x.status).toBe('pass');
  });
});
