// 歸因報告（規格 07-apportionment，v0.1.18）：四格事實、無法判定、矛盾、補送、內容雜湊可重現、不寫責任與比例。
import { describe, expect, it } from 'vitest';
import { buildApportionment, formatApportionmentText, type ApportionmentInput, type ApportionmentItem, type CellId } from '../src/apportionment.js';
import { renderApportionmentHtml } from '../src/apportionment-render.js';
import type { CheckResult } from '../src/checks.js';

const H = (c: string) => c.repeat(64);
let n = 0;
function rec(
  phase: string,
  tenant: string,
  agent: string,
  seq: number,
  minute: number,
  full: Record<string, unknown>,
  plain: Record<string, unknown> = {},
  checks: CheckResult[] = [],
): ApportionmentItem {
  const record_hash = (++n).toString(16).padStart(64, '0');
  const sub = { phase, tenant_id: tenant, agent_id: agent, deployer_id: 'dp_jia', record_hash, ...plain };
  return {
    recordVerified: true,
    sub,
    full: { ...sub, ...full },
    entry: { spec: 'adr-ledger/0.1', log_id: `lg_${tenant}`, seq, received_at: new Date(Date.UTC(2026, 11, 20, 2, minute)).toISOString(), record: sub as never, submission_sig: {} as never },
    checks,
  };
}
const v12 = { system_prompt_hash: H('1'), policy_doc_hash: H('2'), authorization_scope: { store_credit_max: '50000' } };
const v13 = { system_prompt_hash: H('1'), policy_doc_hash: H('4'), authorization_scope: { store_credit_max: '1000' } };
const TM = { v12: H('3'), v13: H('5') };
const INTENT_PLAIN = { action_class: 'payment', risk_tier: 3, human_in_loop: 'pre_approved_scope', approval_kind: 'pre_approved_batch' };

function scenario(dv: 'v12' | 'v13', lv: 'v12' | 'v13', amount: string, intentPlain: Record<string, unknown> = {}, intentFull: Record<string, unknown> = {}, intentChecks: CheckResult[] = []) {
  const jia = rec('config', 'T3', 'ag_jia', 1, 0, dv === 'v12' ? v12 : v13, { tool_manifest_hash: TM[dv] });
  const cfg = rec('config', 'T1', 'ag_bot', 1, 5, lv === 'v12' ? v12 : v13, { tool_manifest_hash: TM[lv] });
  const intent = rec('intent', 'T1', 'ag_bot', 2, 10, { tool_name: 'issue_store_credit', amount, currency: 'TWD', ...intentFull }, { ...INTENT_PLAIN, config_hash: cfg.sub!.record_hash, tool_manifest_hash: TM[lv], ...intentPlain }, intentChecks);
  const result = rec('result', 'T1', 'ag_bot', 3, 11, {}, { action_class: 'payment', intent_hash: intent.sub!.record_hash });
  return [jia, cfg, intent, result];
}
function input(items: ApportionmentItem[], extra: Partial<ApportionmentInput> = {}): ApportionmentInput {
  return {
    items,
    chain: [],
    comparison: [],
    certificates: [],
    verification: { verdict: 'consistent', not_covered: [], strict: true, bitcoin_network: 'mainnet', demo: false, a_key_fingerprints: [] },
    spec: 'adr-ledger/0.1',
    verifier: { name: 'adr-verify', version: 'test' },
    inputs: [],
    now: () => new Date('2027-01-01T00:00:00.000Z'),
    ...extra,
  };
}
const cellsOf = (items: ApportionmentItem[], extra: Partial<ApportionmentInput> = {}) => {
  const rep = buildApportionment(input(items, extra));
  return Object.fromEntries(rep.content.rows[0]!.cells.map((c) => [c.cell, c.state])) as Record<CellId, string>;
};
const chk = (id: string, status: CheckResult['status']): CheckResult => ({ id, group: 'confirmation', title: id, status, detail: '', required: false });

describe('歸因報告：三種情形之四格事實', () => {
  it('① 保戶設錯：部署者所存 v12＝載入 v12、金額在上限內', () => {
    expect(cellsOf(scenario('v12', 'v12', '50000'))).toEqual({ deployer_setting: 'shown', stale_config: 'not_shown', output_deviation: 'not_shown', human_approval: 'not_shown' });
  });
  it('② 廠商未載入新設定：部署者所存 v13 ≠ 載入 v12；金額在 v12 內、超出 v13', () => {
    const rep = buildApportionment(input(scenario('v13', 'v12', '50000')));
    const row = rep.content.rows[0]!;
    expect(row.facts.config_loaded.status).toBe('differs');
    expect(row.facts.config_loaded.fields_differing).toEqual(['policy_doc_hash', 'tool_manifest_hash', 'authorization_scope']);
    expect(row.facts.in_scope).toMatchObject({ status: 'within', deployer_status: 'exceeds', loaded_limit: { value: '50000' }, deployer_limit: { value: '1000' } });
    expect(cellsOf(scenario('v13', 'v12', '50000'))).toEqual({ deployer_setting: 'not_shown', stale_config: 'shown', output_deviation: 'not_shown', human_approval: 'not_shown' });
  });
  it('③ AI 偏離：設定一致（v13）、金額超出', () => {
    expect(cellsOf(scenario('v13', 'v13', '50000'))).toEqual({ deployer_setting: 'not_shown', stale_config: 'not_shown', output_deviation: 'shown', human_approval: 'not_shown' });
  });
  it('四格不互斥：載入舊版且超出舊版上限 → 廠商未載入＋AI 偏離皆「是」', () => {
    const c = cellsOf(scenario('v13', 'v12', '90000'));
    expect(c.stale_config).toBe('shown');
    expect(c.output_deviation).toBe('shown');
  });
});

describe('歸因報告：人為核可', () => {
  it('明文 approved_this_action、原文確認檢查通過 → 是（原文）', () => {
    const items = scenario('v13', 'v13', '50000', { human_in_loop: 'approved_this_action', approval_kind: 'ui_confirmation', error_correction_offered: 'confirm_step' }, { confirmation_outcome: 'approved' }, [chk('confirm.declared', 'pass'), chk('confirm.binding', 'pass')]);
    const row = buildApportionment(input(items)).content.rows[0]!;
    expect(row.cells.find((c) => c.cell === 'human_approval')).toMatchObject({ state: 'shown', evidence: 'original' });
    expect(row.facts.human_confirmation).toMatchObject({ status: 'approved_this_action', original_check: 'pass', confirmation_outcome: 'approved' });
  });
  it('原文確認內容與執行參數不符 → 矛盾', () => {
    const items = scenario('v13', 'v13', '50000', { human_in_loop: 'approved_this_action', approval_kind: 'ui_confirmation', error_correction_offered: 'confirm_step' }, {}, [chk('confirm.declared', 'pass'), chk('confirm.binding', 'fail')]);
    expect(cellsOf(items).human_approval).toBe('contradicted');
  });
  it('原文未提出：依明文申報（是，標「依明文申報」）', () => {
    const items = scenario('v13', 'v13', '50000', { human_in_loop: 'approved_this_action', approval_kind: 'ui_confirmation' }, {}, [chk('confirm.declared', 'unverified'), chk('confirm.binding', 'unverified')]);
    items[2]!.recordVerified = false;
    const row = buildApportionment(input(items)).content.rows[0]!;
    expect(row.cells.find((c) => c.cell === 'human_approval')).toMatchObject({ state: 'shown', evidence: 'declared' });
    // 原文未過：金額、設定內容都在原文 → 範圍無法判定；明文 tool_manifest_hash 相同不足以說「相同」
    expect(row.facts.in_scope.status).toBe('undeterminable');
    expect(row.cells.find((c) => c.cell === 'output_deviation')!.state).toBe('undeterminable');
  });
});

describe('歸因報告：缺紀錄一律無法判定', () => {
  it('未提供部署者設定 → 保戶設錯、廠商未載入皆無法判定', () => {
    const [, cfg, intent, result] = scenario('v13', 'v13', '50000');
    const rep = buildApportionment(input([cfg!, intent!, result!]));
    const row = rep.content.rows[0]!;
    expect(row.facts.config_loaded).toMatchObject({ status: 'undeterminable', reason: 'no_deployer_config' });
    expect(cellsOf([cfg!, intent!, result!])).toMatchObject({ deployer_setting: 'undeterminable', stale_config: 'undeterminable', output_deviation: 'shown' });
  });
  it('部署者設定原文未提出，但明文工具清單指紋已不同 → 不同（依明文）', () => {
    const items = scenario('v13', 'v12', '50000');
    items[0]!.recordVerified = false;
    const row = buildApportionment(input(items)).content.rows[0]!;
    expect(row.facts.config_loaded).toMatchObject({ status: 'differs', basis_level: 'plaintext', fields_differing: ['tool_manifest_hash'] });
    expect(row.facts.in_scope.deployer_status).toBe('undeterminable');
  });
  it('部署者設定晚於動作 → 無法判定（原因：晚於）', () => {
    const items = scenario('v13', 'v13', '50000');
    items[0]!.entry!.received_at = '2026-12-20T03:00:00.000Z';
    expect(buildApportionment(input(items)).content.rows[0]!.facts.config_loaded.reason).toBe('deployer_config_later');
  });
});

describe('歸因報告：補送與缺口', () => {
  it('result 補送、串接 ✗ → 有；未附 result → 有；全無＋無證明書 → 缺口未檢視', () => {
    const items = scenario('v13', 'v13', '50000');
    expect(buildApportionment(input(items)).content.rows[0]!.facts.submission.status).toBe('gaps_not_reviewed');
    (items[3]!.entry!.record as unknown as Record<string, unknown>).late_submission = true;
    const chain: CheckResult[] = [{ id: 'chain.intent[result#3]', group: 'chain', title: '', status: 'fail', detail: 'x', required: true }];
    const f = buildApportionment(input(items, { chain })).content.rows[0]!.facts.submission;
    expect(f.status).toBe('found');
    expect(f.late_records.map((r) => r.seq)).toEqual([3]);
    expect(f.chain_problems.map((p) => p.check)).toEqual(['chain.intent[result#3]']);
    const noResult = buildApportionment(input(items.slice(0, 3))).content.rows[0]!.facts.submission;
    expect(noResult).toMatchObject({ status: 'found', result_provided: false });
  });
  it('證明書覆蓋聲明（簽章通過者）：心跳缺口涵蓋動作時間 → 有；無缺口 → 未發現', () => {
    const items = scenario('v13', 'v13', '50000');
    const intent = items[2]!;
    const cert = (gaps: unknown[], sig: 'pass' | 'fail' = 'pass') => ({
      doc: {
        name: 'c.json',
        json: {
          payload: {
            certificate_id: 'ct_test',
            content: {
              subject: { records: [{ seq: 2, record_hash: intent.sub!.record_hash }] },
              coverage: {
                period: { from: '2026-12-20T01:00:00.000Z', to: '2026-12-20T03:00:00.000Z' },
                continuity: { agents: [{ agent_id: 'ag_bot', heartbeat: { gaps }, chain: { prev_hash_gaps: [], forks: [] }, late_submission: { count: 0, seqs: [] }, results_without_intent: [] }], a_outages: [], l2_gaps: { events: [] }, l3_gaps: { events: [] } },
              },
            },
          },
        },
      },
      report: { file: 'c.json', checks: [{ id: 'cert.sig', group: 'certificate' as const, title: '', status: sig, detail: '', required: true }] },
    });
    const gapAt = [{ from: '2026-12-20T02:05:00.000Z', to: '2026-12-20T02:15:00.000Z', minutes: '10' }];
    const f1 = buildApportionment(input(items, { certificates: [cert(gapAt)] })).content.rows[0]!.facts.submission;
    expect(f1.status).toBe('found');
    expect(f1.coverage[0]).toMatchObject({ certificate_id: 'ct_test', gap_at_action: true });
    expect(buildApportionment(input(items, { certificates: [cert([])] })).content.rows[0]!.facts.submission.status).toBe('none_found');
    // 簽章未通過之證明書不採用
    expect(buildApportionment(input(items, { certificates: [cert(gapAt, 'fail')] })).content.rows[0]!.facts.submission.coverage).toEqual([]);
  });
});

describe('歸因報告：格式與中立性', () => {
  it('content 不含檔名與產生時間；相同紀錄、不同檔名與時間 → 內容雜湊相同', () => {
    const items = scenario('v13', 'v12', '50000');
    const a = buildApportionment(input(items, { inputs: ['a.json'], now: () => new Date('2027-01-01T00:00:00Z') }));
    const b = buildApportionment(input(items, { inputs: ['b.json'], now: () => new Date('2027-02-01T00:00:00Z') }));
    expect(a.content_hash).toBe(b.content_hash);
    expect(a.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.generated.inputs).toEqual(['a.json']);
    expect(a.content.conclusion).toBeNull();
    expect(a.content.rows.every((r) => r.conclusion === null)).toBe(true);
  });
  it('人可讀版（中英文字、HTML）：結論留白、註明由保險人依保單規則決定；不出現比例與責任判斷', () => {
    const rep = buildApportionment(input(scenario('v13', 'v12', '50000')));
    const outs = [formatApportionmentText(rep, 'zh'), formatApportionmentText(rep, 'en'), renderApportionmentHtml(rep, 'zh'), renderApportionmentHtml(rep, 'en')];
    expect(outs[0]).toContain('分攤由保險人依保單規則決定');
    expect(outs[1]).toContain('decided by the insurer under the policy rules');
    expect(outs[2]).toContain('分攤由保險人依保單規則決定');
    expect(outs[3]).toContain('decided by the insurer under the policy rules');
    for (const o of outs.map((x) => x.replace(/<style>[\s\S]*?<\/style>/, ''))) {
      expect(o).not.toMatch(/\d+(\.\d+)?\s?%/);
      expect(o).not.toMatch(/應負(全)?責|過失比例|責任比例為|is liable for|is at fault/);
      expect(o).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    }
    expect(outs[2]).toContain('data-cell="stale_config" data-state="shown"');
  });
  it('無 intent：零列，文字說明', () => {
    const [jia, cfg] = scenario('v13', 'v13', '1');
    const rep = buildApportionment(input([jia!, cfg!]));
    expect(rep.content.rows).toEqual([]);
    expect(formatApportionmentText(rep)).toContain('未提供任何動作紀錄');
  });
});
