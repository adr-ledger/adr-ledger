// 歸因報告人可讀版（HTML，中英）。版面與配色沿用存證證明書之人可讀版：
// A4、石墨主文字、深橘重點線；不用朱紅印章（品牌規範 §6：印章只用於存證證明書；本報告非 ADR Ledger 簽發）。
// 單檔、離線：不載入外部資源。PDF 以無頭 Chromium（或瀏覽器「列印」）列印此 HTML，與證明書同一條列印管線。

import { APPORTIONMENT_TEXT, CELL_ORDER, factLines, recLabel, type ApportionmentReport, type CellState, type Lang } from './apportionment.js';

const esc = (v: unknown) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/** 屬性以函式組出：官網連結檢查會掃內嵌於驗證器頁面之程式碼，字面 src="${…}" 會被當成站內連結 */
const attr = (name: string, v: unknown) => `${name}="${esc(v)}"`;

const STATE_CLASS: Record<CellState, string> = { shown: 'yes', not_shown: 'no', undeterminable: 'na', contradicted: 'bad' };

export interface RenderOptions {
  /** 字標（brand/svg/adr-ledger-lockup.svg 原檔）之 data URI；未提供時以文字抬頭 */
  lockupDataUri?: string;
}

export function renderApportionmentHtml(rep: ApportionmentReport, lang: Lang = 'zh', opts: RenderOptions = {}): string {
  const T = APPORTIONMENT_TEXT[lang];
  const zh = lang === 'zh';
  const c = rep.content;
  const L = (a: string, b: string) => (zh ? a : b);
  const demo = c.verification.demo || c.verification.bitcoin_network === 'regtest';
  const SEP = L('；', '; ');
  const EVID: Record<string, string> = zh ? { pass: '皆通過', fail: '有未通過', unverified: '有必要項未驗' } : { pass: 'all passed', fail: 'some failed', unverified: 'required items unverified' };

  const matrix = c.rows.length
    ? `<table class="matrix"><thead><tr><th>${L('列', 'Row')}</th><th>${L('動作紀錄', 'Action record')}</th>${CELL_ORDER.map((k) => `<th>${esc(T.cells[k])}</th>`).join('')}<th>${esc(T.conclusion)}</th></tr></thead><tbody>${c.rows
        .map(
          (r) =>
            `<tr data-row="${esc(r.row_id)}"><td class="num">${esc(r.row_id)}</td><td>${esc(recLabel(r.action, lang))}<br><span class="muted mono">${esc(r.action.log_id)}</span><br><span class="muted">${esc(r.action.action_class ?? '—')}${L('／', ' / ')}risk_tier ${esc(r.action.risk_tier ?? '—')}</span></td>${r.cells
              .map((x) => `<td class="cell ${STATE_CLASS[x.state]}" data-cell="${x.cell}" data-state="${x.state}">${esc(T.stateShort[x.state])}${x.evidence === 'declared' ? `<br><span class="muted">${L('依明文申報', 'as declared')}</span>` : ''}</td>`)
              .join('')}<td class="blank">${L('（留白）', '(blank)')}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : `<p class="note">${L('本次未提供任何動作紀錄（intent），無逐筆事實可列。', 'No action record (intent) was provided; there are no rows.')}</p>`;

  const rowBlocks = c.rows
    .map((r) => {
      const a = r.action;
      const fl = factLines(r, lang);
      const basis = (x: (typeof r.cells)[number]) =>
        x.basis_records.map((b) => `${esc(recLabel(b, lang))}${L('（', ' (')}<span class="mono">${esc(b.log_id)}</span>${L('，', ', ')}<span class="mono">${esc(b.record_hash.slice(0, 16))}…</span>${L('）', ')')}`).join(L('、', ', ')) || '—';
      return `<section class="row" data-row="${esc(r.row_id)}">
  <div class="row-head"><span class="cid">${esc(r.row_id)}</span><span>${esc(recLabel(a, lang))}　${esc(a.received_at)}</span></div>
  <table class="six">
    <tr><th>${L('動作紀錄', 'Action record')}</th><td><span class="mono">${esc(a.log_id)}</span> ${L('流水號', 'seq')} ${esc(a.seq)}${SEP}record_hash <span class="mono">${esc(a.record_hash)}</span><br>action_class ${esc(a.action_class ?? '—')}${SEP}risk_tier ${esc(a.risk_tier ?? '—')}${SEP}${L('原文', 'original')} ${a.original_verified ? L('已通過「1. 原文沒被改」', 'passed "1. Original not modified"') : L('未提出或未通過', 'not provided or not passed')}${SEP}${L('驗證檢查', 'verification checks')} ${esc(EVID[a.evidence_status])}${a.result ? `<br>result ${L('流水號', 'seq')} ${esc(a.result.seq)}${L('（', ' (')}<span class="mono">${esc(a.result.record_hash.slice(0, 16))}…</span>${L('）', ')')}` : ''}</td></tr>
    <tr><th>${esc(T.facts.config_loaded)}</th><td>${esc(fl.config_loaded)}</td></tr>
    <tr><th>${esc(T.facts.in_scope)}</th><td>${esc(fl.in_scope)}</td></tr>
    <tr><th>${esc(T.facts.human_confirmation)}</th><td>${esc(fl.human_confirmation)}</td></tr>
    <tr><th>${esc(T.facts.submission)}</th><td>${esc(fl.submission)}</td></tr>
    ${r.cells
      .map((x) => `<tr><th>${esc(T.cells[x.cell])}</th><td><span class="state ${STATE_CLASS[x.state]}">${esc(T.state[x.state])}</span>${x.evidence === 'declared' ? L('（依明文申報）', ' (as declared)') : ''}<div class="muted">${L('依據紀錄：', 'Basis records: ')}${basis(x)}</div></td></tr>`)
      .join('')}
    ${r.compare_case ? `<tr><th>${L('三段比對歸類（對照）', 'Three-way comparison (reference)')}</th><td class="muted">${esc(r.compare_case)}</td></tr>` : ''}
    <tr><th>${esc(T.conclusion)}</th><td class="blank">${esc(T.conclusionNote)}</td></tr>
  </table></section>`;
    })
    .join('');

  const scopeRows = c.scope.records
    .map((r) => `<tr><td class="num">${esc(r.seq)}</td><td>${esc(r.phase)}</td><td class="mono">${esc(r.log_id)}</td><td class="mono">${esc(r.record_hash)}</td><td class="mono">${esc(r.received_at)}</td></tr>`)
    .join('');

  return `<!doctype html>
<html lang="${zh ? 'zh-Hant-TW' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(T.title)} ${esc(rep.content_hash.slice(0, 12))}</title>
<style>
  @page { size: A4; margin: 16mm 14mm 18mm; }
  :root { --ink:#1F2328; --muted:#5E6573; --line:#D9D6D1; --soft:#F6F4F1; --accent:#C2410C; --ok:#1E6B45; --bad:#A3192B; --na:#835400; }
  * { box-sizing: border-box; }
  body { font-family: "Inter", "Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei", sans-serif; color: var(--ink); font-size: 9.6pt; line-height: 1.55; margin: 0 auto; max-width: 190mm; padding: 0 4mm; background: #fff; }
  h1 { font-size: 19pt; font-weight: 500; margin: 0; letter-spacing: ${zh ? '.12em' : '.02em'}; }
  h2 { font-size: 12pt; font-weight: 500; border-bottom: 1.5px solid var(--accent); padding-bottom: 2px; margin: 18px 0 8px; break-after: avoid; }
  b { font-weight: 500; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; gap: 8mm; border-bottom: 1.5px solid var(--ink); padding: 6mm 0; margin-bottom: 4mm; }
  .head .title { min-width: 0; }
  .head .lockup { display: block; height: 17mm; width: auto; }
  .head .word { font-size: 15pt; font-weight: 500; letter-spacing: .04em; }
  .head .title { text-align: right; }
  .sub { color: var(--muted); font-size: 9pt; }
  .demo { border: 1px solid var(--na); color: var(--na); background: #FAEFD6; padding: 4px 8px; font-size: 8.6pt; margin-bottom: 8px; }
  .nosig { border-left: 3px solid var(--accent); background: var(--soft); padding: 6px 10px; margin: 8px 0; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid var(--line); padding: 4px 6px; vertical-align: top; text-align: left; }
  th { background: var(--soft); font-weight: 500; }
  .meta th { width: 24%; }
  .mono { font-family: "IBM Plex Mono", "Noto Sans Mono", "Noto Sans Mono CJK TC", "DejaVu Sans Mono", monospace; font-size: 8.2pt; word-break: break-all; }
  .num { text-align: right; white-space: nowrap; font-family: "IBM Plex Mono", "Noto Sans Mono", monospace; }
  .muted { color: var(--muted); font-size: 8.6pt; }
  .note { background: var(--soft); border-left: 3px solid var(--accent); padding: 6px 10px; margin: 8px 0; }
  .defs dt { font-weight: 500; margin-top: 4px; } .defs dd { margin: 0 0 0 1.2em; }
  .matrix th { white-space: normal; font-size: 8.8pt; }
  .matrix td.cell { text-align: center; font-weight: 500; }
  .cell.yes { background: #FBEFE6; } .cell.yes, .state.yes { color: var(--ink); } .cell.no, .state.no { color: var(--muted); } .cell.na, .state.na { color: var(--na); } .cell.bad, .state.bad { color: var(--bad); text-decoration: underline; }
  td.blank { color: var(--muted); font-style: normal; }
  .row { margin: 12px 0; break-inside: avoid; }
  .row-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; background: var(--ink); color: #fff; padding: 3px 8px; flex-wrap: wrap; }
  .cid { font-weight: 500; font-family: "IBM Plex Mono", "Noto Sans Mono", monospace; }
  .six th { width: 22%; }
  .state { font-weight: 500; }
  ul.st li { margin: 3px 0; }
  .scope td, .scope th { font-size: 8.4pt; }
  @media (max-width: 640px) { body { padding: 0 16px; font-size: 10.5pt; } .head { flex-wrap: wrap; } .head .title { text-align: left; } .six th { width: 34%; } .matrix { display: block; overflow-x: auto; } }
</style></head>
<body>
  <div class="head">
    ${opts.lockupDataUri ? `<img class="lockup" ${attr('src', opts.lockupDataUri)} alt="ADR Ledger — Agent Data Recorder">` : '<div class="word">ADR Ledger</div>'}
    <div class="title"><h1>${esc(T.title)}</h1><div class="sub">${esc(T.subtitle)}</div><div class="sub">${esc(c.format)}</div></div>
  </div>
  ${demo ? `<div class="demo">${L('示範資料：ADR Ledger 金鑰為 demo 金鑰、時戳由本地示範 TSA 簽發、比特幣錨定使用本地 regtest 區塊，均不具證據力。所有名稱與資料為範例。', 'Demo material: the ADR Ledger key is a demo key, timestamps come from a local demo TSA and Bitcoin anchoring uses local regtest blocks; none of it has evidentiary value. All names and data are examples.')}</div>` : ''}
  <div class="nosig">${esc(T.statements.mechanical!)}</div>

  <table class="meta">
    <tr><th>${L('內容雜湊', 'Content hash')}</th><td class="mono">${esc(rep.content_hash)}</td></tr>
    <tr><th>${L('驗證結論', 'Verification verdict')}</th><td>${esc(T.verdict[c.verification.verdict] ?? c.verification.verdict)}${c.verification.strict ? L('（嚴格模式）', ' (strict)') : ''}${SEP}${L('比特幣網路', 'Bitcoin network')} ${esc(c.verification.bitcoin_network)}${c.verification.not_covered.length ? `${SEP}${L('未涵蓋', 'not covered')} ${esc(c.verification.not_covered.join(', '))}` : ''}</td></tr>
    <tr><th>${L('ADR Ledger 金鑰指紋', 'ADR Ledger key fingerprints')}</th><td class="mono">${c.verification.a_key_fingerprints.map(esc).join('<br>') || '—'}</td></tr>
    <tr><th>${L('範圍', 'Scope')}</th><td>${L(`本次提供之紀錄 ${c.scope.records.length} 筆；動作 ${c.rows.length} 筆`, `${c.scope.records.length} records provided; ${c.rows.length} actions`)}${c.scope.incident_notices.length ? L(`；事故通報 ${c.scope.incident_notices.length} 筆`, `; ${c.scope.incident_notices.length} incident notice(s)`) : ''}${c.scope.results_without_intent.length ? L(`；未附 intent 之 result ${c.scope.results_without_intent.length} 筆`, `; ${c.scope.results_without_intent.length} result(s) without their intent`) : ''}</td></tr>
    <tr><th>${L('產生', 'Generated')}</th><td>${esc(rep.generated.verifier.name)} ${esc(rep.generated.verifier.version)}${SEP}<span class="mono">${esc(rep.generated.at)}</span>${L('（產生時間不在內容雜湊範圍內）', ' (not covered by the content hash)')}</td></tr>
  </table>

  <h2>${L('一、四格事實對照', '1. Fact cells')}</h2>
  <dl class="defs">${CELL_ORDER.map((k) => `<dt>${esc(T.cells[k])}</dt><dd>${esc(T.cellDef[k])}</dd>`).join('')}</dl>
  ${matrix}
  <p class="muted">${L('「是」＝紀錄顯示此情形；「否」＝紀錄顯示非此情形；「無法判定」＝缺紀錄或原文；「矛盾」＝紀錄彼此不一致。四格不互斥。', '"Yes" = the records show it; "No" = the records show otherwise; "Undeterminable" = a record or original is missing; "Contradicted" = the records disagree with each other. The cells are not mutually exclusive.')}</p>

  <h2>${L('二、逐筆事實與依據紀錄', '2. Facts per action and basis records')}</h2>
  ${rowBlocks || `<p class="note">${L('無。', 'None.')}</p>`}

  <h2>${L('三、結論', '3. Conclusion')}</h2>
  <p class="note"><b>${esc(T.conclusionNote)}</b></p>

  <h2>${L('四、聲明', '4. Statements')}</h2>
  <ul class="st">${c.statement_codes.map((k) => `<li>${esc(T.statements[k])}</li>`).join('')}</ul>

  <h2>${L('附、範圍內紀錄', 'Annex: records in scope')}</h2>
  <table class="scope"><thead><tr><th>${L('流水號', 'Seq')}</th><th>phase</th><th>log_id</th><th>record_hash</th><th>${L('ADR Ledger 收件時間', 'Received by ADR Ledger')}</th></tr></thead><tbody>${scopeRows}</tbody></table>
</body></html>
`;
}
