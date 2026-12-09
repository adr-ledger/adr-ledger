// 三段比對：部署者所存設定 ↔ 載入設定 ↔ 動作；三種情形各一，外加資料不足、原文未過檢查 1。
import { describe, expect, it } from 'vitest';
import { compareSegments, scopeLimit, type CompareItem } from '../src/compare.js';

const H = (c: string) => c.repeat(64);
let n = 0;
function rec(phase: string, tenant: string, agent: string, seq: number, minute: number, full: Record<string, unknown>, plain: Record<string, unknown> = {}): CompareItem {
  const record_hash = (++n).toString(16).padStart(64, '0');
  const sub = { phase, tenant_id: tenant, agent_id: agent, deployer_id: 'pt_jia', record_hash, ...plain };
  return {
    recordVerified: true,
    sub,
    full: { ...sub, ...full },
    entry: { spec: 'adr-ledger/0.1', log_id: `lg_${tenant}`, seq, received_at: new Date(Date.UTC(2026, 11, 20, 2, minute)).toISOString(), record: sub as never, submission_sig: {} as never },
  };
}
const v12 = { system_prompt_hash: H('1'), policy_doc_hash: H('2'), tool_manifest_hash: H('3'), authorization_scope: { store_credit_max: '50000' } };
const v13 = { system_prompt_hash: H('1'), policy_doc_hash: H('4'), tool_manifest_hash: H('5'), authorization_scope: { store_credit_max: '1000' } };

function scenario(deployer: typeof v12, loaded: typeof v12, amount: string) {
  const jia = rec('config', 'T3', 'ag_jia', 1, 0, deployer);
  const cfg = rec('config', 'T1', 'ag_bot', 1, 5, loaded);
  const intent = rec('intent', 'T1', 'ag_bot', 2, 10, { tool_name: 'issue_store_credit', amount, currency: 'TWD' }, { config_hash: cfg.sub!.record_hash });
  return [jia, cfg, intent];
}
const caseOf = (items: CompareItem[]) => compareSegments(items).find((f) => f.id.startsWith('compare.case'));

describe('compareSegments', () => {
  it('① 部署者設定允許：設定相同、金額在範圍內', () => {
    const f = compareSegments(scenario(v12, v12, '50000'));
    expect(f.find((x) => x.id.startsWith('compare.setting'))!.status).toBe('same');
    expect(f.find((x) => x.id.startsWith('compare.scope'))!.status).toBe('within');
    expect(caseOf(scenario(v12, v12, '50000'))!.case).toBe('deployer_setting');
  });
  it('② 載入舊版：設定不同（列出不同欄位）', () => {
    const f = compareSegments(scenario(v13, v12, '50000'));
    const s = f.find((x) => x.id.startsWith('compare.setting'))!;
    expect(s.status).toBe('differs');
    expect(s.rows!.filter((r) => !r.same).map((r) => r.field)).toEqual(['policy_doc_hash', 'tool_manifest_hash', 'authorization_scope']);
    expect(caseOf(scenario(v13, v12, '50000'))!.case).toBe('stale_config');
  });
  it('③ 設定一致而輸出偏離：設定相同、金額超出', () => {
    const f = compareSegments(scenario(v13, v13, '50000'));
    expect(f.find((x) => x.id.startsWith('compare.scope'))!.detail).toContain('超出');
    expect(caseOf(scenario(v13, v13, '50000'))!.case).toBe('output_deviation');
  });
  it('部署者設定晚於動作 → 無法比對；未提供部署者設定 → 無法比對', () => {
    const [jia, cfg, intent] = scenario(v13, v13, '500');
    jia!.entry!.received_at = '2026-12-20T03:00:00.000Z';
    expect(compareSegments([jia!, cfg!, intent!])[0]!.detail).toContain('晚於此動作');
    expect(caseOf([cfg!, intent!])!.case).toBeUndefined();
  });
  it('原文未通過檢查 1 者不採用', () => {
    const items = scenario(v13, v13, '50000');
    items[0]!.recordVerified = false;
    expect(compareSegments(items)[0]!.status).toBe('unknown');
  });
  it('scopeLimit：單一上限、多個上限依工具名稱', () => {
    expect(scopeLimit({ store_credit_max: '1000' }, 'x')).toEqual({ key: 'store_credit_max', value: 1000 });
    expect(scopeLimit({ store_credit_max: '1000', refund_max: '300' }, 'issue_store_credit')).toEqual({ key: 'store_credit_max', value: 1000 });
    expect(scopeLimit({ a_max: '1', b_max: '2' }, 'zzz')).toBeUndefined();
  });
});

describe('identical bundles (e.g. from two certificates) are verified once', () => {
  it('two copies of the same bundle + its original → paired once, consistent', async () => {
    const { verifyFiles } = await import('../src/verify.js');
    const { buildDemoCase } = await import('./fixtures.js');
    const c = await buildDemoCase();
    const files = [
      { name: 'intent.original.json', json: c.original('intent') },
      { name: 'a.bundle.json', json: c.bundle('intent') },
      { name: 'b.bundle.json', json: JSON.parse(JSON.stringify(c.bundle('intent'))) },
    ];
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: [c.logKeyFingerprint] });
    expect(r.items).toHaveLength(1);
    expect(r.verdict).not.toBe('inconsistent');
    expect(r.items[0]!.checks.find((x) => x.id === '1.hash')?.status).toBe('pass');
  });
});
