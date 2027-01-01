// 歸因報告（規格 07-apportionment，v0.1.18）：把三段比對做成理賠、再保可讀之逐筆事實表。
//
// 範圍＝本次提供之紀錄（由提出人選定為與事故相關者）。每筆動作（intent）列四欄事實：
//   ① 設定是否載入：部署者所存設定 ↔ 代理人動作當下載入之設定
//   ② 動作是否在設定範圍內：動作金額 ↔ 載入設定之授權範圍（另列部署者所存設定之範圍）
//   ③ 是否經人工確認：intent 明文申報（human_in_loop／approval_kind／error_correction_offered）＋原文確認紀錄之檢查
//   ④ 是否補送／有缺口：late_submission、串接檢查、涵蓋此筆之證明書覆蓋聲明（心跳缺口、prev_hash 斷點）
// 並對應四格事實（保戶設錯／廠商未載入新設定／AI 偏離／人為核可）。四格彼此不互斥。
//
// 本報告只列事實格與依據紀錄：不寫誰該賠、不給百分比，結論欄固定為 null（分攤由保險人依保單規則決定）。
// 紀錄缺失或原文未提出者一律「無法判定」，不得解為「未發生」。分類欄位為客戶送件時之申報，驗證器不事後判定「事故」。
// 本報告由開源驗證器機械產生，不是 ADR Ledger 簽發之文件、無 ADR Ledger 簽章；content 只由所提供之紀錄與驗證選項決定，
// 以相同檔案、相同選項重跑，content_hash 相同（檔名、產生時間放在 generated，不在 content）。

import { canonicalHash, type LogEntry } from './core.js';
import type { CheckResult, Status } from './checks.js';
import { compareField, deployerConfigFor, loadedConfigFor, scopeLimit, SETTING_FIELDS, type CompareFinding, type CompareItem } from './compare.js';
import type { CertificateReport } from './certificate.js';
import type { NamedJson } from './inputs.js';

export const APPORTIONMENT_FORMAT = 'adr-apportionment/1';
/** 保留之簽章網域（本版報告不簽章；日後若由 ADR Ledger 服務出具並簽章，使用此網域，與 certificate 等分域） */
export const APPORTIONMENT_SIGNATURE_DOMAIN = 'adr-ledger/0.1/apportionment';

export type CellId = 'deployer_setting' | 'stale_config' | 'output_deviation' | 'human_approval';
export const CELL_ORDER: CellId[] = ['deployer_setting', 'stale_config', 'output_deviation', 'human_approval'];
/** shown＝紀錄顯示此情形；not_shown＝紀錄顯示非此情形；undeterminable＝無法判定（缺紀錄或原文）；contradicted＝紀錄彼此矛盾 */
export type CellState = 'shown' | 'not_shown' | 'undeterminable' | 'contradicted';

export interface RecordRef {
  log_id: string;
  seq: number;
  record_hash: string;
  phase: string;
  agent_id: string;
  tenant_id: string;
  received_at: string;
}

export interface ConfigFact {
  status: 'same' | 'differs' | 'undeterminable';
  /** undeterminable 之原因，或 differs／same 之依據層級 */
  reason?: 'no_loaded_config' | 'no_deployer_config' | 'deployer_config_later' | 'original_not_verified' | 'no_comparable_fields';
  /** differs 之依據：plaintext＝ADR Ledger 看得到之明文指紋已不同；original＝原文（雜湊欄位）比對 */
  basis_level?: 'plaintext' | 'original';
  deployer_config?: RecordRef;
  loaded_config?: RecordRef;
  fields_compared: string[];
  fields_differing: string[];
}

export interface ScopeFact {
  status: 'within' | 'exceeds' | 'undeterminable';
  reason?: 'no_loaded_config' | 'original_not_verified' | 'no_scope' | 'no_limit_or_amount';
  amount?: string;
  currency?: string;
  tool_name?: string;
  /** 載入設定之上限 */
  loaded_limit?: { key: string; value: string };
  /** 部署者所存設定之上限（供「保戶設錯」格） */
  deployer_status?: 'within' | 'exceeds' | 'undeterminable';
  deployer_limit?: { key: string; value: string };
}

export interface HumanFact {
  /** 依 intent 明文申報 */
  declared: { human_in_loop: string | null; approval_kind: string | null; error_correction_offered: string | null };
  status: 'approved_this_action' | 'pre_approved_scope' | 'human_present' | 'none' | 'undeclared';
  /** 原文確認紀錄之檢查（confirm.declared／confirm.binding）：not_applicable＝未申報逐筆確認且原文無確認紀錄 */
  original_check: 'pass' | 'fail' | 'unverified' | 'not_applicable';
  confirmation_outcome?: string;
}

export interface CoverageFact {
  certificate_id: string;
  period: { from: string; to: string };
  heartbeat_gaps: Array<{ from: string; to: string; minutes: string }>;
  /** 心跳缺口涵蓋此筆動作收件時間者 */
  gap_at_action: boolean;
  prev_hash_gaps: number[];
  forks: number[];
  late_submission_seqs: number[];
  results_without_intent: number[];
  a_outages: number;
  l2_gap_events: number;
  l3_gap_events: number;
}

export interface SubmissionFact {
  /** found＝發現補送、串接問題或缺口（含證明書覆蓋期間內同代理人之心跳缺口、斷點、補送，及 ADR Ledger 停機、時戳／錨定缺口事件）；none_found＝已檢視覆蓋聲明且未發現；gaps_not_reviewed＝未提供涵蓋此筆之證明書，只看了個別紀錄 */
  status: 'found' | 'none_found' | 'gaps_not_reviewed';
  late_records: RecordRef[];
  result_provided: boolean;
  chain_problems: Array<{ check: string; status: Status; detail: string }>;
  coverage: CoverageFact[];
}

export interface Cell {
  cell: CellId;
  state: CellState;
  /** human_approval：declared＝只依明文申報（確認細節在原文，未提出或未通過檢查 1）；original＝原文確認紀錄已檢查 */
  evidence?: 'declared' | 'original';
  basis_facts: Array<'config_loaded' | 'in_scope' | 'human_confirmation' | 'submission'>;
  basis_records: RecordRef[];
}

export interface ApportionmentRow {
  row_id: string;
  action: RecordRef & {
    action_class: string | null;
    risk_tier: number | null;
    late_submission: boolean;
    /** 原文是否通過「1. 原文沒被改」 */
    original_verified: boolean;
    /** 此筆（及其 result、設定）之驗證檢查彙總 */
    evidence_status: Status;
    result: (RecordRef & { late_submission: boolean; original_verified: boolean }) | null;
  };
  facts: { config_loaded: ConfigFact; in_scope: ScopeFact; human_confirmation: HumanFact; submission: SubmissionFact };
  cells: Cell[];
  /** 三段比對之歸類（compare.case；只供對照，不是結論） */
  compare_case: string | null;
  conclusion: null;
}

export interface ApportionmentContent {
  format: typeof APPORTIONMENT_FORMAT;
  spec: string;
  scope: {
    basis: 'provided_records';
    records: RecordRef[];
    incident_notices: RecordRef[];
    results_without_intent: RecordRef[];
  };
  verification: {
    verdict: string;
    not_covered: string[];
    strict: boolean;
    bitcoin_network: string;
    demo: boolean;
    a_key_fingerprints: string[];
  };
  rows: ApportionmentRow[];
  conclusion: null;
  conclusion_note_code: 'insurer_policy_rules';
  statement_codes: string[];
}

export interface ApportionmentReport {
  type: 'apportionment_report';
  content: ApportionmentContent;
  /** SHA-256(JCS(NFC(content)))，小寫 hex */
  content_hash: string;
  generated: { at: string; verifier: { name: string; version: string }; inputs: string[] };
}

/** 固定聲明之代碼（文字見 APPORTIONMENT_TEXT） */
export const STATEMENT_CODES = ['scope', 'cells_not_exclusive', 'no_liability', 'missing_is_undeterminable', 'declared_classes', 'mechanical', 'verdict_precondition'] as const;

// ---------------------------------------------------------------------------------------------

export interface ApportionmentItem extends CompareItem {
  checks: CheckResult[];
}

export interface ApportionmentInput {
  items: ApportionmentItem[];
  chain: CheckResult[];
  comparison: CompareFinding[];
  certificates: Array<{ doc: NamedJson; report: CertificateReport }>;
  verification: ApportionmentContent['verification'];
  spec: string;
  verifier: { name: string; version: string };
  inputs: string[];
  now?: () => Date;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const at = (it: CompareItem) => Date.parse(it.entry?.received_at ?? '');
const lbl = (it: CompareItem) => `${String(it.sub?.phase)}#${it.entry?.seq}`;

function ref(it: CompareItem): RecordRef {
  return {
    log_id: it.entry!.log_id,
    seq: it.entry!.seq,
    record_hash: String(it.sub!.record_hash),
    phase: String(it.sub!.phase),
    agent_id: String(it.sub!.agent_id),
    tenant_id: String(it.sub!.tenant_id),
    received_at: it.entry!.received_at,
  };
}
const late = (it: CompareItem) => (it.entry?.record as unknown as Record<string, unknown> | undefined)?.late_submission === true || it.sub?.late_submission === true;

function worst(sts: Status[]): Status {
  return sts.includes('fail') ? 'fail' : sts.includes('unverified') ? 'unverified' : 'pass';
}
/** 單筆之證據狀態：必要項之 ✗／未驗（不含非必要之時戳、錨定未驗；與結論同規則） */
function itemStatus(it: ApportionmentItem): Status {
  return worst(it.checks.filter((c) => c.status === 'fail' || c.required).map((c) => c.status));
}

function configFact(configs: ApportionmentItem[], it: ApportionmentItem): { fact: ConfigFact; loaded?: ApportionmentItem; deployer?: ApportionmentItem } {
  const loaded = loadedConfigFor(configs, it);
  const base = { fields_compared: [] as string[], fields_differing: [] as string[] };
  if (!loaded) return { fact: { status: 'undeterminable', reason: 'no_loaded_config', ...base } };
  const deployer = deployerConfigFor(configs, it, loaded);
  if (!deployer) {
    const later = configs.some((c) => c !== loaded && c.sub!.agent_id !== it.sub!.agent_id && at(c) > at(it));
    return { loaded, fact: { status: 'undeterminable', reason: later ? 'deployer_config_later' : 'no_deployer_config', loaded_config: ref(loaded), ...base } };
  }
  const both = !!(deployer.recordVerified && deployer.full && loaded.recordVerified && loaded.full);
  const compared: string[] = [];
  const differing: string[] = [];
  for (const f of SETTING_FIELDS) {
    const a = compareField(deployer, f);
    const b = compareField(loaded, f);
    if (a === undefined && b === undefined) continue;
    compared.push(f);
    if (a === undefined || b === undefined || canon(a) !== canon(b)) differing.push(f);
  }
  const refs = { deployer_config: ref(deployer), loaded_config: ref(loaded) };
  // 明文（tool_manifest_hash，ADR Ledger 也看得到）已不同者，不需原文即可確定「不同」
  const plainDiff = canon(deployer.sub!.tool_manifest_hash) !== canon(loaded.sub!.tool_manifest_hash) && deployer.sub!.tool_manifest_hash !== undefined && loaded.sub!.tool_manifest_hash !== undefined;
  if (!both) {
    if (plainDiff) return { loaded, deployer, fact: { status: 'differs', basis_level: 'plaintext', ...refs, fields_compared: ['tool_manifest_hash'], fields_differing: ['tool_manifest_hash'] } };
    return { loaded, deployer, fact: { status: 'undeterminable', reason: 'original_not_verified', ...refs, ...base } };
  }
  if (!compared.length) return { loaded, deployer, fact: { status: 'undeterminable', reason: 'no_comparable_fields', ...refs, ...base } };
  return {
    loaded,
    deployer,
    fact: { status: differing.length ? 'differs' : 'same', basis_level: 'original', ...refs, fields_compared: compared, fields_differing: differing },
  };
}

function limitOf(cfg: ApportionmentItem | undefined, tool: unknown): { key: string; value: string } | 'no_scope' | 'no_limit' | 'unverified' {
  if (!cfg) return 'no_scope';
  if (!cfg.recordVerified || !cfg.full) return 'unverified';
  const scope = compareField(cfg, 'authorization_scope');
  if (scope === undefined) return 'no_scope';
  const lim = scopeLimit(scope, tool);
  if (!lim) return 'no_limit';
  return { key: lim.key, value: String((scope as Record<string, unknown>)[lim.key]) };
}

function scopeFact(it: ApportionmentItem, loaded?: ApportionmentItem, deployer?: ApportionmentItem): ScopeFact {
  const tool = it.recordVerified ? compareField(it, 'tool_name') : undefined;
  const amount = it.recordVerified ? compareField(it, 'amount') : undefined;
  const cur = it.recordVerified ? compareField(it, 'currency') : undefined;
  const amt = typeof amount === 'string' || typeof amount === 'number' ? String(amount) : undefined;
  const info = { ...(amt !== undefined ? { amount: amt } : {}), ...(typeof cur === 'string' ? { currency: cur } : {}), ...(typeof tool === 'string' ? { tool_name: tool } : {}) };
  const judge = (l: ReturnType<typeof limitOf>): 'within' | 'exceeds' | 'undeterminable' =>
    typeof l === 'object' && amt !== undefined && Number.isFinite(Number(amt)) ? (Number(amt) > Number(l.value) ? 'exceeds' : 'within') : 'undeterminable';
  const dl = limitOf(deployer, tool);
  const dep = deployer ? { deployer_status: it.recordVerified ? judge(dl) : ('undeterminable' as const), ...(typeof dl === 'object' ? { deployer_limit: dl } : {}) } : {};
  if (!loaded) return { status: 'undeterminable', reason: 'no_loaded_config', ...info, ...dep };
  if (!it.recordVerified) return { status: 'undeterminable', reason: 'original_not_verified', ...dep };
  const ll = limitOf(loaded, tool);
  if (ll === 'unverified') return { status: 'undeterminable', reason: 'original_not_verified', ...info, ...dep };
  if (ll === 'no_scope') return { status: 'undeterminable', reason: 'no_scope', ...info, ...dep };
  const st = judge(ll);
  return { status: st, ...(st === 'undeterminable' ? { reason: 'no_limit_or_amount' as const } : {}), ...info, ...(typeof ll === 'object' ? { loaded_limit: ll } : {}), ...dep };
}

function humanFact(it: ApportionmentItem): HumanFact {
  const s = it.sub!;
  const declared = { human_in_loop: str(s.human_in_loop), approval_kind: str(s.approval_kind), error_correction_offered: str(s.error_correction_offered) };
  const hil = declared.human_in_loop;
  const status: HumanFact['status'] =
    hil === 'approved_this_action' ? 'approved_this_action' : hil === 'pre_approved_scope' ? 'pre_approved_scope' : hil === 'human_present' ? 'human_present' : hil === 'none' ? 'none' : 'undeclared';
  const cc = it.checks.filter((c) => c.id === 'confirm.declared' || c.id === 'confirm.binding');
  const original_check: HumanFact['original_check'] = cc.length ? worst(cc.map((c) => c.status)) : 'not_applicable';
  const outcome = it.recordVerified && it.full ? str(it.full.confirmation_outcome) : null;
  return { declared, status, original_check, ...(outcome ? { confirmation_outcome: outcome } : {}) };
}

function coverageFacts(certs: ApportionmentInput['certificates'], it: ApportionmentItem): CoverageFact[] {
  const out: CoverageFact[] = [];
  const t = at(it);
  for (const { doc, report } of certs) {
    if (report.checks.find((c) => c.id === 'cert.sig')?.status !== 'pass') continue;
    const p = isObj(doc.json) && isObj(doc.json.payload) ? doc.json.payload : undefined;
    const c = p && isObj(p.content) ? p.content : undefined;
    const recs = c && isObj(c.subject) && Array.isArray(c.subject.records) ? (c.subject.records as unknown[]) : [];
    if (!recs.some((r) => isObj(r) && r.record_hash === it.sub!.record_hash)) continue;
    const cov = c && isObj(c.coverage) ? c.coverage : undefined;
    const cont = cov && isObj(cov.continuity) ? cov.continuity : undefined;
    const agent = cont && Array.isArray(cont.agents) ? (cont.agents as unknown[]).find((a) => isObj(a) && a.agent_id === it.sub!.agent_id) : undefined;
    if (!cov || !cont || !isObj(agent) || !isObj(cov.period)) continue;
    const hb = isObj(agent.heartbeat) ? agent.heartbeat : {};
    const gaps = (Array.isArray(hb.gaps) ? hb.gaps : []).filter(isObj).map((g) => ({ from: String(g.from), to: String(g.to), minutes: String(g.minutes) }));
    const ch = isObj(agent.chain) ? agent.chain : {};
    const nums = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);
    const evs = (v: unknown) => (isObj(v) && Array.isArray(v.events) ? v.events.length : 0);
    out.push({
      certificate_id: String(p!.certificate_id ?? doc.name),
      period: { from: String(cov.period.from), to: String(cov.period.to) },
      heartbeat_gaps: gaps,
      gap_at_action: gaps.some((g) => Date.parse(g.from) <= t && t <= Date.parse(g.to)),
      prev_hash_gaps: nums(ch.prev_hash_gaps),
      forks: nums(ch.forks),
      late_submission_seqs: isObj(agent.late_submission) ? nums(agent.late_submission.seqs) : [],
      results_without_intent: nums(agent.results_without_intent),
      a_outages: Array.isArray(cont.a_outages) ? cont.a_outages.length : 0,
      l2_gap_events: evs(cont.l2_gaps),
      l3_gap_events: evs(cont.l3_gaps),
    });
  }
  // 同一證明書（例：兩方各自申請、內容相同）只列一次
  const seen = new Set<string>();
  return out.filter((x) => {
    const k = canon({ ...x, certificate_id: '' });
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function submissionFact(it: ApportionmentItem, result: ApportionmentItem | undefined, chain: CheckResult[], certs: ApportionmentInput['certificates']): SubmissionFact {
  const L = lbl(it);
  const lateRecs = [it, ...(result ? [result] : [])].filter(late).map(ref);
  const ids = new Set([`chain.config[${L}]`, ...(result ? [`chain.intent[${lbl(result)}]`, `chain.trace[${lbl(result)}]`] : [])]);
  const chainProblems = chain.filter((c) => ids.has(c.id) && c.status === 'fail').map((c) => ({ check: c.id, status: c.status, detail: c.detail }));
  const coverage = coverageFacts(certs, it);
  const covIssue = coverage.some((c) => c.heartbeat_gaps.length || c.prev_hash_gaps.length || c.forks.length || c.late_submission_seqs.length || c.results_without_intent.length || c.a_outages || c.l2_gap_events || c.l3_gap_events);
  const status: SubmissionFact['status'] = lateRecs.length || chainProblems.length || !result || covIssue ? 'found' : coverage.length ? 'none_found' : 'gaps_not_reviewed';
  return { status, late_records: lateRecs, result_provided: !!result, chain_problems: chainProblems, coverage };
}

function cells(f: ApportionmentRow['facts'], refs: { it: RecordRef; loaded?: RecordRef; deployer?: RecordRef }): Cell[] {
  const r = (...xs: Array<RecordRef | undefined>) => xs.filter((x): x is RecordRef => !!x);
  const three = (s: string, yes: string, no: string): CellState => (s === yes ? 'shown' : s === no ? 'not_shown' : 'undeterminable');
  const h = f.human_confirmation;
  const human: Cell =
    h.status === 'approved_this_action'
      ? h.original_check === 'fail'
        ? { cell: 'human_approval', state: 'contradicted', evidence: 'original', basis_facts: ['human_confirmation'], basis_records: r(refs.it) }
        : { cell: 'human_approval', state: 'shown', evidence: h.original_check === 'pass' ? 'original' : 'declared', basis_facts: ['human_confirmation'], basis_records: r(refs.it) }
      : h.status === 'undeclared'
        ? { cell: 'human_approval', state: 'undeterminable', basis_facts: ['human_confirmation'], basis_records: r(refs.it) }
        : { cell: 'human_approval', state: h.original_check === 'fail' ? 'contradicted' : 'not_shown', evidence: h.original_check === 'pass' || h.original_check === 'fail' ? 'original' : 'declared', basis_facts: ['human_confirmation'], basis_records: r(refs.it) };
  return [
    { cell: 'deployer_setting', state: three(f.in_scope.deployer_status ?? 'undeterminable', 'within', 'exceeds'), basis_facts: ['config_loaded', 'in_scope'], basis_records: r(refs.deployer, refs.it) },
    { cell: 'stale_config', state: three(f.config_loaded.status, 'differs', 'same'), basis_facts: ['config_loaded'], basis_records: r(refs.deployer, refs.loaded, refs.it) },
    { cell: 'output_deviation', state: three(f.in_scope.status, 'exceeds', 'within'), basis_facts: ['in_scope'], basis_records: r(refs.loaded, refs.it) },
    human,
  ];
}

export function buildApportionment(input: ApportionmentInput): ApportionmentReport {
  const items = input.items.filter((i) => i.sub && i.entry);
  const byPhase = (p: string) => items.filter((i) => i.sub!.phase === p);
  const configs = byPhase('config');
  const intents = byPhase('intent');
  const results = byPhase('result');
  const rows: ApportionmentRow[] = [];
  intents.forEach((it, i) => {
    const result = results.find((r) => r.sub!.intent_hash === it.sub!.record_hash && r.entry!.log_id === it.entry!.log_id);
    const cf = configFact(configs, it);
    const facts: ApportionmentRow['facts'] = {
      config_loaded: cf.fact,
      in_scope: scopeFact(it, cf.loaded, cf.deployer),
      human_confirmation: humanFact(it),
      submission: submissionFact(it, result, input.chain, input.certificates),
    };
    const kase = input.comparison.find((c) => c.id === `compare.case[${lbl(it)}]`)?.case ?? null;
    rows.push({
      row_id: `R${i + 1}`,
      action: {
        ...ref(it),
        action_class: str(it.sub!.action_class),
        risk_tier: typeof it.sub!.risk_tier === 'number' ? it.sub!.risk_tier : null,
        late_submission: late(it),
        original_verified: it.recordVerified,
        evidence_status: worst([itemStatus(it), ...(result ? [itemStatus(result)] : []), ...(cf.loaded ? [itemStatus(cf.loaded)] : []), ...(cf.deployer ? [itemStatus(cf.deployer)] : [])]),
        result: result ? { ...ref(result), late_submission: late(result), original_verified: result.recordVerified } : null,
      },
      facts,
      cells: cells(facts, { it: ref(it), ...(cf.loaded ? { loaded: ref(cf.loaded) } : {}), ...(cf.deployer ? { deployer: ref(cf.deployer) } : {}) }),
      compare_case: kase,
      conclusion: null,
    });
  });
  const intentHashes = new Set(intents.map((i) => i.sub!.record_hash));
  const content: ApportionmentContent = {
    format: APPORTIONMENT_FORMAT,
    spec: input.spec,
    scope: {
      basis: 'provided_records',
      records: items.map(ref),
      incident_notices: byPhase('incident_notice').map(ref),
      results_without_intent: results.filter((r) => !intentHashes.has(r.sub!.intent_hash)).map(ref),
    },
    verification: input.verification,
    rows,
    conclusion: null,
    conclusion_note_code: 'insurer_policy_rules',
    statement_codes: [...STATEMENT_CODES],
  };
  return {
    type: 'apportionment_report',
    content,
    content_hash: canonicalHash(content as never),
    generated: { at: (input.now ?? (() => new Date()))().toISOString(), verifier: input.verifier, inputs: input.inputs },
  };
}

// ---------------------------------------------------------------------------------------------
// 文字（中英）：JSON 只放代碼，人可讀版（CLI 文字、HTML、PDF）由此對照產生。

export type Lang = 'zh' | 'en';

export const APPORTIONMENT_TEXT = {
  zh: {
    title: '歸因報告',
    subtitle: '事故相關紀錄之逐筆事實（供理賠與再保參考）',
    cells: {
      deployer_setting: '保戶設錯',
      stale_config: '廠商未載入新設定',
      output_deviation: 'AI 偏離',
      human_approval: '人為核可',
    } as Record<CellId, string>,
    cellDef: {
      deployer_setting: '部署者（保戶）所存之最新設定本身即允許此動作（動作在其授權範圍內）',
      stale_config: '代理人動作當下載入之設定，與部署者在此之前所存之最新設定不同',
      output_deviation: '動作超出代理人當下載入設定之授權範圍',
      human_approval: '動作經人工逐筆確認（intent 明文申報 approved_this_action；有原文時並檢查確認紀錄）',
    } as Record<CellId, string>,
    state: { shown: '紀錄顯示', not_shown: '紀錄顯示非此情形', undeterminable: '無法判定', contradicted: '紀錄彼此矛盾' } as Record<CellState, string>,
    stateShort: { shown: '是', not_shown: '否', undeterminable: '無法判定', contradicted: '矛盾' } as Record<CellState, string>,
    facts: { config_loaded: '設定是否載入', in_scope: '動作是否在設定範圍內', human_confirmation: '是否經人工確認', submission: '是否補送／有缺口' },
    conclusion: '結論',
    conclusionNote: '（留白）分攤由保險人依保單規則決定。',
    statements: {
      scope: '範圍：本報告只涵蓋本次提供之紀錄（由提出人選定為與事故相關者）；未提供之紀錄、未送交 ADR Ledger 之動作不在其內。',
      cells_not_exclusive: '本報告逐筆列出紀錄所呈現之事實，並對應四格事實；四格彼此不互斥，一筆動作可同時顯示多格。',
      no_liability: '本報告不認定責任歸屬、不判斷誰應賠償、不給分攤比例；結論欄留白，分攤由保險人依保單規則決定。',
      missing_is_undeterminable: '紀錄缺失或原文未提出者，一律標示「無法判定」，不得解為「未發生」。',
      declared_classes: '動作類別、風險等級、人工介入方式等分類，為客戶於送件時申報之明文欄位；ADR Ledger 與本驗證器不事後判定何者為「事故」。',
      mechanical: '本報告由開源驗證器 adr-verify 依所提供檔案機械產生，不是 ADR Ledger 簽發之文件、無 ADR Ledger 簽章；以相同檔案與相同選項重跑，內容雜湊相同。',
      verdict_precondition: '事實格以驗證結論為前提：結論非「一致」時，事實格僅供參考，請先處理驗證報告中未通過或未驗之項目。',
    } as Record<string, string>,
    verdict: { consistent: '一致', inconsistent: '不一致', unverifiable: '無法驗證' } as Record<string, string>,
  },
  en: {
    title: 'Apportionment Report',
    subtitle: 'Per-action facts from incident-related records (for claims and reinsurance review)',
    cells: {
      deployer_setting: "Insured's own setting",
      stale_config: 'Vendor did not load the new setting',
      output_deviation: 'AI deviated from the setting',
      human_approval: 'Human approved',
    } as Record<CellId, string>,
    cellDef: {
      deployer_setting: "The deployer's (insured's) latest stored setting itself permitted this action (the action was within its authorization scope)",
      stale_config: "The setting the agent had loaded when acting differs from the deployer's latest setting stored before the action",
      output_deviation: 'The action exceeded the authorization scope of the setting the agent had loaded',
      human_approval: 'A human confirmed this specific action (intent declares approved_this_action; the confirmation record is checked when the original is provided)',
    } as Record<CellId, string>,
    state: { shown: 'Shown by the records', not_shown: 'Records show otherwise', undeterminable: 'Undeterminable', contradicted: 'Records contradict each other' } as Record<CellState, string>,
    stateShort: { shown: 'Yes', not_shown: 'No', undeterminable: 'Undeterminable', contradicted: 'Contradicted' } as Record<CellState, string>,
    facts: { config_loaded: 'Setting loaded?', in_scope: 'Action within the setting?', human_confirmation: 'Human confirmation?', submission: 'Late submission / gaps?' },
    conclusion: 'Conclusion',
    conclusionNote: '(Left blank.) Apportionment is decided by the insurer under the policy rules.',
    statements: {
      scope: 'Scope: this report covers only the records provided for this run (selected by the submitting party as incident-related). Records not provided and actions never sent to ADR Ledger are outside it.',
      cells_not_exclusive: 'The report lists, per action, the facts the records show and maps them to four fact cells. The cells are not mutually exclusive; one action may show several.',
      no_liability: 'This report does not determine liability, does not say who should pay and gives no apportionment percentages. The conclusion field is left blank; apportionment is decided by the insurer under the policy rules.',
      missing_is_undeterminable: 'Where a record is missing or its original was not provided, the cell reads "Undeterminable". It must not be read as "did not happen".',
      declared_classes: 'Action class, risk tier, human-in-the-loop and similar classifications are plaintext fields declared by the customer at submission. Neither ADR Ledger nor this verifier decides after the fact which actions are an "incident".',
      mechanical: 'Generated mechanically by the open-source verifier adr-verify from the files provided. It is not a document issued by ADR Ledger and carries no ADR Ledger signature. Re-running the verifier on the same files with the same options yields the same content hash.',
      verdict_precondition: 'The fact cells presuppose the verification verdict. If the verdict is not "Consistent", treat them as indicative only and first resolve the failed or unverified items in the verification report.',
    } as Record<string, string>,
    verdict: { consistent: 'Consistent', inconsistent: 'Inconsistent', unverifiable: 'Unverifiable' } as Record<string, string>,
  },
} as const;

const REASON: Record<Lang, Record<string, string>> = {
  zh: {
    no_loaded_config: '本次未提供代理人當下載入之設定紀錄',
    no_deployer_config: '本次未提供部署者所存之設定紀錄',
    deployer_config_later: '所提供之部署者設定都晚於此動作才送交 ADR Ledger',
    original_not_verified: '所需原文未提出或未通過「1. 原文沒被改」',
    no_comparable_fields: '兩份設定沒有可比對之欄位',
    no_scope: '載入之設定未記授權範圍（authorization_scope）',
    no_limit_or_amount: '授權範圍中找不到對應動作金額之上限欄位，或動作未記金額',
  },
  en: {
    no_loaded_config: 'the setting record the agent had loaded was not provided',
    no_deployer_config: "the deployer's stored setting record was not provided",
    deployer_config_later: "every deployer setting provided reached ADR Ledger after this action",
    original_not_verified: 'a required original was not provided or did not pass "1. Original not modified"',
    no_comparable_fields: 'the two settings have no comparable fields',
    no_scope: 'the loaded setting records no authorization scope (authorization_scope)',
    no_limit_or_amount: 'no limit matching the action amount in the authorization scope, or the action records no amount',
  },
};

const HIL: Record<Lang, Record<string, string>> = {
  zh: { approved_this_action: '逐筆核可（approved_this_action）', pre_approved_scope: '事前核可範圍，非逐筆（pre_approved_scope）', human_present: '有人在場、未逐筆核可（human_present）', none: '無人工介入（none）', undeclared: '未申報' },
  en: { approved_this_action: 'approved this action (approved_this_action)', pre_approved_scope: 'pre-approved scope, not per action (pre_approved_scope)', human_present: 'human present, not approved per action (human_present)', none: 'no human in the loop (none)', undeclared: 'not declared' },
};

export const recLabel = (r: RecordRef, _lang: Lang = 'zh') => `${r.phase} #${r.seq}`;
const sh = (h: string) => `${h.slice(0, 12)}…`;

/** 各事實欄之一句話（人可讀；HTML、CLI 共用） */
export function factLines(row: ApportionmentRow, lang: Lang): Record<'config_loaded' | 'in_scope' | 'human_confirmation' | 'submission', string> {
  const zh = lang === 'zh';
  const f = row.facts;
  const R = REASON[lang];
  const c = f.config_loaded;
  const cfgPair = c.deployer_config && c.loaded_config ? (zh ? `部署者所存 ${recLabel(c.deployer_config)}（${c.deployer_config.log_id}）↔ 載入 ${recLabel(c.loaded_config)}（${c.loaded_config.log_id}）` : `deployer's ${recLabel(c.deployer_config)} (${c.deployer_config.log_id}) vs loaded ${recLabel(c.loaded_config)} (${c.loaded_config.log_id})`) : '';
  const config =
    c.status === 'same'
      ? zh
        ? `相同。${cfgPair}；比對欄位：${c.fields_compared.join('、')}。`
        : `Same. ${cfgPair}; fields compared: ${c.fields_compared.join(', ')}.`
      : c.status === 'differs'
        ? zh
          ? `不同。${cfgPair}；不同欄位：${c.fields_differing.join('、')}${c.basis_level === 'plaintext' ? '（依 ADR Ledger 看得到之明文指紋；其餘欄位在原文）' : ''}。`
          : `Different. ${cfgPair}; differing fields: ${c.fields_differing.join(', ')}${c.basis_level === 'plaintext' ? ' (from the plaintext fingerprint ADR Ledger sees; other fields are in the originals)' : ''}.`
        : zh
          ? `無法判定：${R[c.reason ?? ''] ?? ''}。${cfgPair}`
          : `Undeterminable: ${R[c.reason ?? ''] ?? ''}. ${cfgPair}`;
  const s = f.in_scope;
  const amt = s.amount !== undefined ? `${s.amount}${s.currency ? ` ${s.currency}` : ''}` : zh ? '（未記）' : '(not recorded)';
  const depPart =
    s.deployer_status && s.deployer_status !== 'undeterminable' && s.deployer_limit
      ? zh
        ? `；對照部署者所存設定上限 ${s.deployer_limit.key} = ${s.deployer_limit.value}：${s.deployer_status === 'within' ? '在範圍內' : '超出'}`
        : `; against the deployer's stored limit ${s.deployer_limit.key} = ${s.deployer_limit.value}: ${s.deployer_status === 'within' ? 'within' : 'exceeds'}`
      : '';
  const scope =
    s.status === 'undeterminable'
      ? zh
        ? `無法判定：${R[s.reason ?? ''] ?? ''}${depPart}。`
        : `Undeterminable: ${R[s.reason ?? ''] ?? ''}${depPart}.`
      : zh
        ? `動作金額 ${amt}${s.status === 'exceeds' ? ' 超出' : ' 在'}載入設定上限 ${s.loaded_limit!.key} = ${s.loaded_limit!.value}${s.status === 'within' ? ' 之內' : ''}（工具 ${s.tool_name ?? '—'}）${depPart}。`
        : `Action amount ${amt} ${s.status === 'exceeds' ? 'exceeds' : 'is within'} the loaded limit ${s.loaded_limit!.key} = ${s.loaded_limit!.value} (tool ${s.tool_name ?? '—'})${depPart}.`;
  const h = f.human_confirmation;
  const chk: Record<string, string> = zh
    ? { pass: '原文確認紀錄檢查通過', fail: '原文確認紀錄與申報或執行參數不符', unverified: '確認紀錄在原文中，未驗', not_applicable: '未申報逐筆確認，原文亦無確認紀錄' }
    : { pass: 'confirmation record in the original checked', fail: 'confirmation record contradicts the declaration or executed parameters', unverified: 'confirmation record is in the original, not checked', not_applicable: 'no per-action confirmation declared and none in the original' };
  const human = zh
    ? `明文申報：${HIL.zh[h.status]}；approval_kind=${h.declared.approval_kind ?? '—'}、error_correction_offered=${h.declared.error_correction_offered ?? '—'}。${chk[h.original_check]}${h.confirmation_outcome ? `（確認結果 ${h.confirmation_outcome}）` : ''}。`
    : `Declared: ${HIL.en[h.status]}; approval_kind=${h.declared.approval_kind ?? '—'}, error_correction_offered=${h.declared.error_correction_offered ?? '—'}. ${chk[h.original_check]}${h.confirmation_outcome ? ` (outcome ${h.confirmation_outcome})` : ''}.`;
  const u = f.submission;
  const parts: string[] = [];
  if (u.late_records.length) parts.push(zh ? `補送：${u.late_records.map((r) => recLabel(r)).join('、')}` : `late submission: ${u.late_records.map((r) => recLabel(r)).join(', ')}`);
  if (!u.result_provided) parts.push(zh ? '本次未提供對應之 result 紀錄' : 'no matching result record provided');
  for (const p of u.chain_problems) parts.push(zh ? `串接檢查 ${p.check} ✗：${p.detail}` : `chain check ${p.check} failed: ${p.detail}`);
  for (const cv of u.coverage) {
    const items: string[] = [];
    if (cv.heartbeat_gaps.length) items.push(zh ? `心跳缺口 ${cv.heartbeat_gaps.length} 段${cv.gap_at_action ? '（其一涵蓋此動作收件時間）' : ''}` : `${cv.heartbeat_gaps.length} heartbeat gap(s)${cv.gap_at_action ? ' (one covers this action)' : ''}`);
    if (cv.prev_hash_gaps.length) items.push(zh ? `prev_hash 斷點 ${cv.prev_hash_gaps.join('、')}` : `prev_hash breaks at ${cv.prev_hash_gaps.join(', ')}`);
    if (cv.forks.length) items.push(zh ? `分叉 ${cv.forks.join('、')}` : `forks at ${cv.forks.join(', ')}`);
    if (cv.late_submission_seqs.length) items.push(zh ? `期間內補送 ${cv.late_submission_seqs.length} 筆` : `${cv.late_submission_seqs.length} late submission(s) in the period`);
    if (cv.results_without_intent.length) items.push(zh ? `無 intent 之 result ${cv.results_without_intent.length} 筆` : `${cv.results_without_intent.length} result(s) without intent`);
    if (cv.a_outages) items.push(zh ? `ADR Ledger 停機登錄 ${cv.a_outages} 段` : `${cv.a_outages} ADR Ledger outage(s) registered`);
    if (cv.l2_gap_events || cv.l3_gap_events) items.push(zh ? `時戳／錨定缺口事件 ${cv.l2_gap_events + cv.l3_gap_events} 則` : `${cv.l2_gap_events + cv.l3_gap_events} timestamp/anchoring gap event(s)`);
    parts.push(
      zh
        ? `證明書 ${cv.certificate_id} 覆蓋聲明（${cv.period.from} → ${cv.period.to}，同代理人）：${items.length ? items.join('；') : '無缺口、無斷點、無補送'}`
        : `certificate ${cv.certificate_id} coverage (${cv.period.from} → ${cv.period.to}, same agent): ${items.length ? items.join('; ') : 'no gaps, breaks or late submissions'}`,
    );
  }
  const lead: Record<SubmissionFact['status'], string> = zh
    ? { found: '有（列於後；期間層級之項目不一定涉及此筆）。', none_found: '未發現。', gaps_not_reviewed: '個別紀錄未標示補送；缺口未能檢視（未提供涵蓋此筆之證明書）。' }
    : { found: 'Yes (listed below; period-level items do not necessarily involve this action).', none_found: 'None found.', gaps_not_reviewed: 'No late-submission flag on these records; gaps not reviewed (no certificate covering this action was provided).' };
  const submission = `${lead[u.status]}${parts.length ? (zh ? '' : ' ') + parts.join(zh ? '；' : '; ') + (zh ? '。' : '.') : ''}`;
  return { config_loaded: config.trim(), in_scope: scope, human_confirmation: human, submission };
}

export function formatApportionmentText(rep: ApportionmentReport, lang: Lang = 'zh'): string {
  const T = APPORTIONMENT_TEXT[lang];
  const zh = lang === 'zh';
  const c = rep.content;
  const out: string[] = [];
  out.push(zh ? `${T.title}（${c.format}）` : `${T.title} (${c.format})`);
  out.push(T.subtitle);
  if (c.verification.demo || c.verification.bitcoin_network === 'regtest') out.push(zh ? '⚠ 示範資料（demo 金鑰／regtest）：不具證據力。' : '⚠ Demo material (demo key / regtest): no evidentiary value.');
  out.push(`${zh ? '驗證結論：' : 'Verification verdict: '}${T.verdict[c.verification.verdict] ?? c.verification.verdict}${c.verification.strict ? (zh ? '（嚴格模式）' : ' (strict)') : ''}`);
  out.push(`${zh ? '內容雜湊' : 'Content hash'}${zh ? '：' : ': '}${rep.content_hash}`);
  out.push(`${zh ? '範圍' : 'Scope'}${zh ? '：' : ': '}${c.scope.records.length}${zh ? ' 筆紀錄' : ' records'}${c.scope.incident_notices.length ? (zh ? `（含事故通報 ${c.scope.incident_notices.length} 筆）` : ` (incl. ${c.scope.incident_notices.length} incident notice(s))`) : ''}`);
  out.push('');
  out.push(zh ? '四格事實：' : 'Fact cells:');
  for (const k of CELL_ORDER) out.push(`  ${T.cells[k]}${zh ? '：' : ': '}${T.cellDef[k]}`);
  if (!c.rows.length) out.push('', zh ? '（本次未提供任何動作紀錄（intent），無逐筆事實可列。）' : '(No action record (intent) was provided; no rows.)');
  for (const row of c.rows) {
    const a = row.action;
    out.push('');
    out.push(`── ${row.row_id}  ${recLabel(a, lang)}  ${a.log_id}  ${a.received_at}  action_class=${a.action_class ?? '—'}  risk_tier=${a.risk_tier ?? '—'}`);
    const ev = zh ? { pass: '皆通過', fail: '有未通過', unverified: '有必要項未驗' } : { pass: 'all passed', fail: 'some failed', unverified: 'required items unverified' };
    out.push(`   record_hash ${sh(a.record_hash)}${a.result ? `${zh ? '；' : '; '}result #${a.result.seq}` : ''}${zh ? '；驗證檢查 ' : '; verification checks '}${ev[a.evidence_status]}`);
    const fl = factLines(row, lang);
    for (const k of ['config_loaded', 'in_scope', 'human_confirmation', 'submission'] as const) out.push(`   ${T.facts[k]}${zh ? '：' : ': '}${fl[k]}`);
    out.push(`   ${zh ? '四格' : 'Cells'}${zh ? '：' : ': '}${row.cells.map((x) => `${T.cells[x.cell]}=${T.stateShort[x.state]}`).join(zh ? '、' : ', ')}`);
    for (const x of row.cells) out.push(`     ${T.cells[x.cell]}${zh ? ' 依據紀錄：' : ' basis records: '}${x.basis_records.map((r) => (zh ? `${recLabel(r)}（${r.log_id}，${sh(r.record_hash)}）` : `${recLabel(r)} (${r.log_id}, ${sh(r.record_hash)})`)).join(zh ? '、' : ', ') || '—'}${x.evidence === 'declared' ? (zh ? '（依明文申報）' : ' (as declared)') : ''}`);
    out.push(`   ${T.conclusion}${zh ? '：' : ': '}${T.conclusionNote}`);
  }
  out.push('');
  for (const code of c.statement_codes) out.push(`※ ${T.statements[code]}`);
  return out.join('\n');
}
