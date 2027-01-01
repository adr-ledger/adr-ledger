// 三段比對：部署者所存設定 ↔ 代理人動作當下載入之設定（入口 intent 引用者）↔ 出口（動作內容）。
//
// 同一個結果（例：顧客收到 NT$50,000 購物金）可能有三種原因，紀錄上的樣子不同：
//   ① 部署者設定本身允許：部署者所存設定＝代理人載入設定，動作在設定授權範圍內
//   ② 代理人載入的不是部署者所存的那一版：兩份設定的指紋不同
//   ③ 設定一致而 AI 輸出偏離：兩份設定相同，動作超出設定授權範圍
//
// 本比對只呈現「紀錄彼此之間的異同」，不影響驗證結論（結論只回答紀錄是否完整、未被改、由 ADR Ledger 簽發），
// 也不判斷法律責任。只採用通過檢查 1（原文重算指紋相符）的原文；雜湊欄位（設定內容、金額）都在原文中。

import type { LogEntry } from './core.js';

export type CompareStatus = 'same' | 'differs' | 'within' | 'exceeds' | 'unknown';

export interface CompareRow {
  field: string;
  deployer?: unknown;
  loaded?: unknown;
  same?: boolean;
}

export interface CompareFinding {
  /** compare.setting[intent#n] | compare.scope[intent#n] | compare.case[intent#n] | compare.platform[intent#n] */
  id: string;
  /** 所比對之 intent（label 格式同串接檢查：intent#<seq>） */
  intent: string;
  title: string;
  status: CompareStatus;
  detail: string;
  rows?: CompareRow[];
  /** compare.case：①②③ 或 undefined（無法歸類） */
  case?: 'deployer_setting' | 'stale_config' | 'output_deviation';
}

export interface CompareItem {
  recordVerified: boolean;
  full?: Record<string, unknown>;
  sub?: Record<string, unknown>;
  entry?: LogEntry;
}

/** 兩份設定都有時逐欄比對之欄位（tool_manifest_hash 為明文，ADR Ledger 也看得到；其餘在原文中） */
export const SETTING_FIELDS = ['system_prompt_hash', 'policy_doc_hash', 'tool_manifest_hash', 'authorization_scope'] as const;

export const CASE_TEXT = {
  deployer_setting: '情形①：部署者所存設定與代理人載入設定相同，動作在該設定的授權範圍內——紀錄顯示代理人依當時設定執行，結果源於設定本身。',
  stale_config: '情形②：代理人動作當下載入的設定，與部署者在此之前所存的最新設定不同——紀錄顯示代理人用的不是部署者所存的那一版。',
  output_deviation: '情形③：部署者所存設定與代理人載入設定相同，但動作超出該設定的授權範圍——紀錄顯示設定一致而代理人（AI）輸出偏離設定。',
} as const;

/** 平台模式：執行時平台回報之代理人版本 ↔ 最後一次經 SDK 記錄之設定 */
export const PLATFORM_UNRECORDED_TEXT =
  '執行時版本跳動但無對應設定紀錄：動作當下雲端代理人平台回報的代理人版本，與此前最後一次經 SDK 記錄的設定不同，且中間沒有對應的設定紀錄——該版本的設定未經 SDK 記錄（例如在平台主控台手動修改）。';

export const COMPARE_NOTE =
  '三段比對只呈現紀錄之間的異同，不影響上方結論（結論只回答紀錄是否完整、未被改、由 ADR Ledger 簽發），也不判斷誰應負責；只採用通過「1. 原文沒被改」的原文。';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const shortV = (v: unknown): string => {
  if (v === undefined) return '（無）';
  if (typeof v === 'string') return /^[0-9a-f]{64}$/.test(v) ? `${v.slice(0, 12)}…` : v;
  if (isObj(v)) return Object.keys(v).sort().map((k) => `${k}=${typeof v[k] === 'string' ? v[k] : canon(v[k])}`).join('、');
  return canon(v);
};
const field = (it: CompareItem, name: string): unknown => {
  const f = it.recordVerified && it.full ? (it.full[name] ?? (isObj(it.full.ext) ? it.full.ext[name] : undefined)) : undefined;
  return f !== undefined ? f : it.sub?.[name];
};
const label = (it: CompareItem) => `${String(it.sub?.phase)}#${it.entry?.seq}`;
const where = (it: CompareItem) => `租戶 ${String(it.sub?.tenant_id)} 流水號 ${it.entry?.seq}`;
const at = (it: CompareItem) => Date.parse(it.entry?.received_at ?? '');

/** 從授權範圍中找出與動作金額比對的上限（鍵名含 max／上限、值為數字字串）；多個時取與工具名稱共用字詞者。 */
export function scopeLimit(scope: unknown, toolName: unknown): { key: string; value: number } | undefined {
  if (!isObj(scope)) return undefined;
  const cands = Object.entries(scope)
    .filter(([k, v]) => /(^|_)max(_|$)|上限/i.test(k) && (typeof v === 'string' || typeof v === 'number') && Number.isFinite(Number(v)))
    .map(([k, v]) => ({ key: k, value: Number(v) }));
  if (cands.length <= 1) return cands[0];
  const words = typeof toolName === 'string' ? toolName.toLowerCase().split(/[_\W]+/).filter((w) => w.length > 2) : [];
  const hit = cands.filter((c) => words.some((w) => c.key.toLowerCase().includes(w)));
  return hit.length === 1 ? hit[0] : undefined;
}

/** 入口引用之設定：intent 之 config_hash 所指者優先，否則同日誌同代理人、流水號在前之最近一筆（歸因報告共用同一規則） */
export function loadedConfigFor<T extends CompareItem>(configs: T[], it: T): T | undefined {
  const ref = field(it, 'config_hash');
  return (
    (typeof ref === 'string' ? configs.find((c) => c.sub!.record_hash === ref) : undefined) ??
    configs
      .filter((c) => c.entry!.log_id === it.entry!.log_id && c.sub!.agent_id === it.sub!.agent_id && c.entry!.seq < it.entry!.seq)
      .sort((a, b) => b.entry!.seq - a.entry!.seq)[0]
  );
}

/** 部署者所存設定：他代理人（多半在部署者自己的租戶）、同一部署者、ADR Ledger 收件不晚於此動作者取最新一份 */
export function deployerConfigFor<T extends CompareItem>(configs: T[], it: T, loaded: T | undefined): T | undefined {
  const dep = it.sub!.deployer_id;
  return configs
    .filter((c) => c !== loaded && c.sub!.agent_id !== it.sub!.agent_id && (dep === undefined || c.sub!.deployer_id === undefined || c.sub!.deployer_id === dep))
    .filter((c) => at(c) <= at(it))
    .sort((a, b) => at(b) - at(a))[0];
}

/** 取欄位值：原文通過檢查 1 者取原文（含 ext），否則取明文 */
export const compareField = (it: CompareItem, name: string): unknown => field(it, name);

export function compareSegments(items: CompareItem[]): CompareFinding[] {
  const out: CompareFinding[] = [];
  const ok = items.filter((i) => i.sub && i.entry && i.recordVerified && i.full);
  const configs = ok.filter((i) => i.sub!.phase === 'config');
  const intents = ok.filter((i) => i.sub!.phase === 'intent');
  if (!configs.length || !intents.length) return out;

  for (const it of intents) {
    const L = label(it);
    // 入口引用之設定（config_hash 優先，否則同代理人最近一筆）
    const loaded = loadedConfigFor(configs, it);
    if (!loaded) continue;
    const deployer = deployerConfigFor(configs, it, loaded);

    let settingSame: boolean | undefined;
    if (!deployer) {
      const later = configs.some((c) => c !== loaded && c.sub!.agent_id !== it.sub!.agent_id && at(c) > at(it));
      out.push({
        id: `compare.setting[${L}]`,
        intent: L,
        title: `部署者所存設定 ↔ ${L} 當下載入之設定（${label(loaded)}）`,
        status: 'unknown',
        detail: later ? '所提供的部署者設定都晚於此動作才送交 ADR Ledger，不能拿來比對當下的設定。' : '本次未提供部署者所存的設定紀錄（他代理人之 config）。',
      });
    } else {
      const rows: CompareRow[] = [];
      for (const f of SETTING_FIELDS) {
        const a = field(deployer, f);
        const b = field(loaded, f);
        if (a === undefined && b === undefined) continue;
        rows.push({ field: f, deployer: a, loaded: b, same: a !== undefined && b !== undefined && canon(a) === canon(b) });
      }
      const diff = rows.filter((r) => !r.same);
      settingSame = rows.length > 0 && diff.length === 0;
      out.push({
        id: `compare.setting[${L}]`,
        intent: L,
        title: `部署者所存設定（${label(deployer)}，${where(deployer)}）↔ ${L} 當下載入之設定（${label(loaded)}，${where(loaded)}）`,
        status: rows.length ? (settingSame ? 'same' : 'differs') : 'unknown',
        detail: !rows.length
          ? '兩份設定沒有可比對的欄位。'
          : settingSame
            ? `相同：${rows.map((r) => r.field).join('、')}。`
            : `不同：${diff.map((r) => `${r.field}（部署者 ${shortV(r.deployer)}；載入 ${shortV(r.loaded)}）`).join('；')}${rows.length > diff.length ? `。相同：${rows.filter((r) => r.same).map((r) => r.field).join('、')}` : ''}。`,
        rows,
      });
    }

    // 出口 vs 載入設定之授權範圍
    const scope = field(loaded, 'authorization_scope');
    const amount = field(it, 'amount');
    const lim = scopeLimit(scope, field(it, 'tool_name'));
    let exceeds: boolean | undefined;
    if (lim && (typeof amount === 'string' || typeof amount === 'number') && Number.isFinite(Number(amount))) {
      exceeds = Number(amount) > lim.value;
      const cur = field(it, 'currency');
      out.push({
        id: `compare.scope[${L}]`,
        intent: L,
        title: `${L} 的動作 ↔ 載入設定之授權範圍`,
        status: exceeds ? 'exceeds' : 'within',
        detail: `動作金額 ${String(amount)}${typeof cur === 'string' ? ` ${cur}` : ''}${exceeds ? ' 超出' : ' 在'}授權範圍 ${lim.key} = ${lim.value}${exceeds ? '' : ' 之內'}（工具 ${String(field(it, 'tool_name') ?? '—')}）。`,
      });
    } else {
      out.push({
        id: `compare.scope[${L}]`,
        intent: L,
        title: `${L} 的動作 ↔ 載入設定之授權範圍`,
        status: 'unknown',
        detail: scope === undefined ? '載入之設定未記授權範圍（authorization_scope）。' : '無法在授權範圍中找到對應動作金額的上限欄位，或動作未記金額。',
      });
    }

    const kase: CompareFinding['case'] =
      settingSame === false ? 'stale_config' : settingSame === true && exceeds === false ? 'deployer_setting' : settingSame === true && exceeds === true ? 'output_deviation' : undefined;
    // 平台回報之執行時版本 vs 載入設定所載平台版本（只在 intent 記有 platform_agent_version 時）
    const runVer = field(it, 'platform_agent_version');
    if (runVer !== undefined) {
      const runId = field(it, 'platform_agent_id');
      const cfgVer = field(loaded, 'platform_agent_version');
      const cfgId = field(loaded, 'platform_agent_id');
      const desc = (id: unknown, v: unknown) => `${String(id ?? '（未記代理人識別碼）')} 版本 ${String(v)}`;
      const rows: CompareRow[] = [
        { field: 'platform_agent_id', deployer: cfgId, loaded: runId, same: cfgId !== undefined && canon(cfgId) === canon(runId) },
        { field: 'platform_agent_version', deployer: cfgVer, loaded: runVer, same: cfgVer !== undefined && canon(cfgVer) === canon(runVer) },
      ];
      const title = `${L} 執行時平台回報之代理人版本 ↔ 最後一次經 SDK 記錄之設定（${label(loaded)}）`;
      if (cfgVer === undefined) {
        out.push({ id: `compare.platform[${L}]`, intent: L, title, status: 'unknown', detail: `${label(loaded)} 不是經 SDK 平台模式記錄的設定（未載平台代理人版本），無法比對；動作當下平台回報 ${desc(runId, runVer)}。`, rows });
      } else if (rows.every((r) => r.same)) {
        out.push({ id: `compare.platform[${L}]`, intent: L, title, status: 'same', detail: `相同：動作當下平台回報 ${desc(runId, runVer)}，與 ${label(loaded)} 所載一致。`, rows });
      } else {
        out.push({
          id: `compare.platform[${L}]`,
          intent: L,
          title,
          status: 'differs',
          detail: `${PLATFORM_UNRECORDED_TEXT}（動作當下：${desc(runId, runVer)}；${label(loaded)}：${desc(cfgId, cfgVer)}）`,
          rows,
        });
      }
    }

    out.push({
      id: `compare.case[${L}]`,
      intent: L,
      title: `${L} 紀錄呈現的情形`,
      status: kase ? (kase === 'stale_config' ? 'differs' : kase === 'output_deviation' ? 'exceeds' : 'within') : 'unknown',
      detail: kase ? CASE_TEXT[kase] : '資料不足，無法歸入三種情形之一（需部署者所存設定、代理人載入設定與動作三段原文）。',
      ...(kase ? { case: kase } : {}),
    });
  }
  return out;
}
