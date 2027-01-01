// 離線網頁版：與 CLI 共用 verify.ts／format.ts／texts.ts。不發任何網路請求。

import { REDACTION_NOTE, redactionLine } from '../redaction.js';
import { verifyFiles, VERIFIER_VERSION, type CaseReport, type CheckResult } from '../verify.js';
import { allChecks, caseStatus, COMPARE_MARK, headerWarnings, upstreamLine, verdictExplanation, verdictHeadline } from '../format.js';
import { UPSTREAM_NOTE } from '../confirmation.js';
import { COMPARE_NOTE } from '../compare.js';
import { hasVersionLinks, VERSION_NOTE } from '../versions.js';
import { parseHeadersJson, parseTsaRootFile } from '../l2l3.js';
import { classify, type NamedJson } from '../inputs.js';
import { GROUPS, REASON_TEXT, STATUS_MARK, type GroupId } from '../texts.js';
import { parseJsonStrict } from '../strict-json.js';
import { escrowChecks, openEscrowInputs, parseEscrowKey, type EscrowOpened } from '../escrow.js';
import { authorizationFailed, inspectAuthorization, isAuthorization, type AuthorizationReport } from '../authorization.js';
import { controlReportFailed, inspectControlReport, isControlReport, type ControlReportCheckReport } from '../control-report.js';
import { DEMO_KEY_LABEL } from '../trust.js';
import { KEY_PROTECTION_NOTE } from '../certificate.js';
import { APPORTIONMENT_TEXT, CELL_ORDER, type ApportionmentReport } from '../apportionment.js';
import { renderApportionmentHtml } from '../apportionment-render.js';
import { LOCKUP_URI } from '../brand.js';

interface Loaded {
  name: string;
  json: unknown;
  duplicateKeys?: string[];
  error?: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const loaded: Loaded[] = [];
/** 進階選項：另行信任之 TSA 根憑證、區塊頭（與 CLI --tsa-root／--block-headers 同義） */
let tsaRoots: Array<{ name: string; ders: Uint8Array[] }> = [];
let blockHeaders: { name: string; map: Record<number, string> } | undefined;
/** 公開鏡像快照檔（adrl-mirror/1） */
let mirrorFiles: NamedJson[] = [];
/** 託管：信封／釋出包與私鑰。私鑰只留在記憶體（不寫入任何儲存），清除時歸零。 */
let escrowEnvelopes: NamedJson[] = [];
let escrowKey: { name: string; key: Uint8Array } | undefined;
let escrowOpened: EscrowOpened[] = [];
const escrowErrors: string[] = [];
const optErrors: string[] = [];
let lastReport: CaseReport | undefined;

function el(tag: string, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) e.append(k);
  return e;
}

const KIND_TEXT: Record<string, string> = {
  bundle: '證明包',
  original: '原文包',
  record: '完整紀錄',
  certificate: '證明書',
  mirror: '公開鏡像',
  escrow: '託管信封或釋出包（請於「解密託管」提供私鑰）',
  authorization: '釋出授權書（檢視開啟依據）',
  unknown: '無法辨識',
};

function readStrict(name: string, text: string): Loaded {
  try {
    const { json, duplicateKeys } = parseJsonStrict(text);
    return { name, json, ...(duplicateKeys.length ? { duplicateKeys } : {}) };
  } catch (e) {
    return { name, json: undefined, error: (e as Error).message };
  }
}

function renderFiles() {
  const ul = $('files');
  ul.replaceChildren();
  loaded.forEach((f, i) => {
    const kind = f.error ? '讀取錯誤' : f.duplicateKeys?.length ? '含重複鍵' : KIND_TEXT[classify(f.json)];
    const rm = el('button', { type: 'button', 'aria-label': `移除 ${f.name}` }, '×');
    rm.addEventListener('click', () => {
      loaded.splice(i, 1);
      void refresh();
    });
    ul.append(el('li', {}, el('span', {}, f.name), el('span', { class: 'k' }, `（${kind}）`), rm));
  });
}

async function addFiles(list: FileList | File[]) {
  for (const f of Array.from(list)) {
    const text = await f.text();
    const i = loaded.findIndex((x) => x.name === f.name);
    const entry = readStrict(f.name, text);
    if (i >= 0) loaded[i] = entry;
    else loaded.push(entry);
  }
  await refresh();
}

function markEl(c: Pick<CheckResult, 'status' | 'reason'>, cls: string) {
  const t = c.status === 'unverified' ? STATUS_MARK.unverified : STATUS_MARK[c.status];
  return el('span', { class: `${cls} ${c.status}`, title: c.reason ? REASON_TEXT[c.reason] ?? '' : '' }, t);
}

function checkLi(c: CheckResult) {
  const why = c.status === 'unverified' && c.reason ? `（${REASON_TEXT[c.reason]}）` : '';
  return el('li', { 'data-check': c.id, 'data-status': c.status }, markEl(c, 'mk'), el('span', {}, el('b', {}, c.title + why), ' ', el('span', { class: 'd' }, c.detail)));
}

const CASE_PLAIN: Record<string, string> = {
  deployer_setting: '三段比對指向情形①：部署者所存的設定本來就允許這個動作（部署者設定問題）。',
  stale_config: '三段比對指向情形②：AI 載入的設定與部署者所存的設定不同（廠商未載入最新設定）。',
  output_deviation: '三段比對指向情形③：設定一致，但 AI 的動作超出設定範圍（AI 偏離設定）。',
};

/** 給非技術讀者的一句話結論（細節見逐項檢查）。 */
function plainSummary(r: CaseReport): string {
  const kase = r.comparison?.find((f) => f.case)?.case;
  const tail = kase ? CASE_PLAIN[kase] : '';
  if (r.verdict === 'consistent') return `這些紀錄自交付存證以來沒有被修改：原文算出的指紋、ADR Ledger 的收據與簽章全部對得上。${tail}`;
  if (r.verdict === 'inconsistent') return '至少有一項對不上：原文可能在存證後被修改，或放入的檔案不屬於同一筆紀錄。請看下方標示「✗」的項目。';
  return '目前還不能下結論：可能缺少必要檔案、檔案格式不符，或尚未在「第一步」填入 ADR Ledger 金鑰指紋。這不代表紀錄有問題。';
}

function renderReport(r: CaseReport) {
  const out = $('out');
  out.replaceChildren();
  for (const w of headerWarnings(r)) {
    const id = w.includes('regtest') ? 'regtest-banner' : w.startsWith('未釘選') ? 'unpinned-banner' : w.includes(DEMO_KEY_LABEL) ? 'demo-banner' : '';
    out.append(el('div', { class: id === 'unpinned-banner' ? 'banner alert' : 'banner', ...(id ? { id } : {}) }, w.replaceAll('以 --trust-key 指定', '填入上方「第一步」之信任指紋欄')));
  }
  const v = el('div', { id: 'verdict', class: r.verdict, 'data-verdict': r.verdict }, el('h2', {}, verdictHeadline(r)));
  v.append(el('p', { class: 'plain' }, plainSummary(r)));
  const all = allChecks(r);
  const n = (st: string) => all.filter((c) => c.status === st).length;
  v.append(
    el(
      'ul',
      { class: 'tally', 'aria-label': '檢查項目統計' },
      el('li', {}, `通過 ${n('pass')} 項`),
      el('li', {}, `未通過 ${n('fail')} 項`),
      el('li', {}, `未驗 ${n('unverified')} 項`),
    ),
  );
  const why = el('details', { class: 'why', ...(r.verdict === 'consistent' ? {} : { open: '' }) }, el('summary', {}, '結論的依據'));
  for (const s of verdictExplanation(r)) {
    why.append(
      el(
        'p',
        {},
        s
          .replaceAll('以 --trust-key 指定', '填入上方「第一步」之信任指紋欄')
          .replaceAll('（--trust-key）', '（上方「第一步」之信任指紋欄）')
          .replace('（可用 --block-headers 自備區塊頭取代快照）', '（可於進階選項自備區塊頭取代快照）')
          .replace('（--block-headers；取自自有 Bitcoin Core 或兩個公開來源交叉比對）', '（進階選項「比特幣區塊頭」；取自自有 Bitcoin Core 或兩個公開來源交叉比對）'),
      ),
    );
  }
  v.append(why);
  const dl = el('button', { type: 'button', id: 'dl' }, '下載 JSON 報告');
  dl.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: 'adr-verify-report.json' }) as HTMLAnchorElement;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  v.append(el('p', {}, dl));
  out.append(v);
  if (r.verifier.external.timestamp.startsWith('stub')) {
    out.append(el('p', { class: 'note' }, '注意：時戳（檢查 4）與比特幣錨定（檢查 5 後半）之驗證函式尚未接上，相關項目一律顯示「未驗」。'));
  }
  for (const x of r.ignored_inputs) out.append(el('p', { class: 'note' }, `略過 ${x.name}：${x.reason}`));

  if (r.comparison?.length) {
    const card = el('article', { class: 'item compare', 'data-item': 'comparison' });
    card.append(el('header', {}, el('h3', {}, '三段比對：部署者所存設定 ↔ 代理人載入設定 ↔ 動作'), el('div', { class: 'note' }, COMPARE_NOTE)));
    const ul = el('ul', { class: 'checks' });
    for (const f of r.comparison) {
      const li = el('li', { 'data-compare': f.id, 'data-status': f.status, ...(f.case ? { 'data-case': f.case } : {}) });
      li.append(el('span', { class: `cmp cmp-${f.status}` }, COMPARE_MARK[f.status]), el('span', {}, el('b', {}, f.title), ' ', el('span', { class: 'd' }, f.detail)));
      ul.append(li);
    }
    card.append(ul);
    card.style.marginBottom = '16px';
    out.append(card);
  }
  if (r.apportionment?.content.rows.length) out.append(apportionmentCard(r.apportionment));
  if (r.upstream_ids?.length) {
    const card = el('article', { class: 'item upstream', 'data-item': 'upstream_ids' });
    card.append(el('header', {}, el('h3', {}, '上游請求編號（供向模型／平台供應商調閱比對）'), el('div', { class: 'note' }, UPSTREAM_NOTE)));
    const ul = el('ul', { class: 'checks' });
    for (const u of r.upstream_ids) ul.append(el('li', { 'data-upstream': u.record }, el('span', { class: 'd mono' }, upstreamLine(u))));
    card.append(ul);
    card.style.marginBottom = '16px';
    out.append(card);
  }
  if (r.redactions?.length) {
    const card = el('article', { class: 'item redactions', 'data-item': 'redactions' });
    card.append(el('header', {}, el('h3', {}, '遮蔽清單（送件前由 SDK 遮蔽之欄位）'), el('div', { class: 'note' }, REDACTION_NOTE)));
    const ul = el('ul', { class: 'checks' });
    for (const x of r.redactions) ul.append(el('li', { 'data-redaction': x.record }, el('span', { class: 'd mono' }, redactionLine(x))));
    card.append(ul);
    card.style.marginBottom = '16px';
    out.append(card);
  }
  if (hasVersionLinks(r.certificate_versions)) {
    const card = el('article', { class: 'item versions', 'data-item': 'certificate_versions' });
    card.append(el('header', {}, el('h3', {}, '證明書版本（舊 → 新）'), el('div', { class: 'note' }, VERSION_NOTE)));
    const ol = el('ol', { class: 'versions' });
    for (const v of r.certificate_versions) {
      const li = el('li', { 'data-version': v.certificate_id, 'data-status': v.status });
      li.append(
        el('span', { class: `vbadge v-${v.status}` }, v.status === 'superseded' ? '已被取代' : '目前最新'),
        el(
          'span',
          {},
          el('b', { class: 'mono' }, v.certificate_id),
          ' ',
          el('span', { class: 'd' }, `出具於 ${v.issued_at ?? '不明'}；${v.file}`),
          v.superseded_by ? el('div', { class: 'd' }, `由 ${v.superseded_by} 取代，請以新版為準（本版簽章仍可驗證）`) : '',
          v.supersedes ? el('div', { class: 'd' }, `取代 ${v.supersedes}${v.predecessor_provided ? '' : '（前版未提供，無法比對）'}`) : '',
          v.status === 'current' ? el('div', { class: 'd' }, '本次提供的檔案中沒有更新的版本；是否另有新版請向 ADR Ledger 查詢') : '',
        ),
      );
      ol.append(li);
    }
    card.append(ol);
    card.style.marginBottom = '16px';
    out.append(card);
  }
  const nItems = r.items.length + r.certificates.length + (r.chain.length ? 1 : 0) + (r.crosscheck.length ? 1 : 0);
  const tech = el('details', { class: 'tech', id: 'tech', ...(r.verdict === 'consistent' ? {} : { open: '' }) }, el('summary', {}, el('span', {}, '逐項檢查（技術細節）', ' ', el('small', {}, `共 ${nItems} 組：原文指紋、日誌收據、簽章、時戳、錨定、串接`))));
  for (const [idx, it] of r.items.entries()) {
    const card = el('article', { class: 'item', 'data-item': it.label });
    const files = [it.original_file, it.bundle_file].filter(Boolean).join(' ＋ ');
    card.append(
      el(
        'header',
        {},
        el('h3', {}, it.label),
        el('div', { class: 'hash' }, it.record_hash ? `record_hash ${it.record_hash}` : ''),
        el('div', { class: 'note' }, files + (it.salt_source === 'm' ? '（以主秘密 m 衍生鹽）' : '')),
      ),
    );
    for (const g of it.groups) {
      const G = GROUPS[g.group];
      const sec = el('section', { class: 'group', 'data-group': g.group, 'data-status': g.status });
      sec.append(el('div', { class: 'group-h' }, markEl(g, 'mark'), el('span', { class: 't' }, `${G.no}. ${G.title}`)));
      if (g.group !== 'format') {
        // 說明只在第一筆展開，其餘收合，避免多筆時頁面過長
        const d = el('details', { class: 'explain', ...(idx === 0 ? { open: '' } : {}) }, el('summary', {}, '這項證明什麼、不證明什麼'));
        d.append(el('b', {}, '證明：'), G.proves, el('br'), el('b', {}, '不證明：'), G.notProves);
        sec.append(d);
      }
      const ul = el('ul', { class: 'checks' });
      for (const c of it.checks.filter((x) => x.group === g.group)) ul.append(checkLi(c));
      sec.append(ul);
      card.append(sec);
    }
    tech.append(card);
  }
  for (const cert of r.certificates) {
    const card = el('article', { class: 'item', 'data-item': `certificate:${cert.file}` });
    const head = el('header', {}, el('h3', {}, `證明書 ${cert.certificate_id ?? ''}`), el('div', { class: 'note' }, cert.file));
    // stated key protection level — listed, not checked, not part of the verdict
    if (cert.key_protection)
      head.append(el('div', { class: 'note kp', 'data-field': 'key_protection' }, el('b', {}, '金鑰保護等級：'), cert.key_protection.label, el('br', {}), KEY_PROTECTION_NOTE));
    card.append(head);
    for (const g of ['certificate', 'custody'] as const) {
      const cs = cert.checks.filter((x) => x.group === g);
      if (cs.length) card.append(caseSection(g, cs));
    }
    tech.append(card);
  }
  for (const [g, cs] of [['chain', r.chain], ['crosscheck', r.crosscheck]] as const) {
    if (!cs.length) continue;
    const card = el('article', { class: 'item', 'data-item': g });
    card.append(el('header', {}, el('h3', {}, GROUPS[g].title)));
    card.append(caseSection(g, cs));
    tech.append(card);
  }
  out.append(tech);

}

function caseSection(g: GroupId, cs: CheckResult[]) {
  const G = GROUPS[g];
  const st = caseStatus(cs);
  const sec = el('section', { class: 'group', 'data-group': g, 'data-status': st });
  sec.append(el('div', { class: 'group-h' }, markEl({ status: st }, 'mark'), el('span', { class: 't' }, G.title)));
  const d = el('details', { class: 'explain', open: '' }, el('summary', {}, '這項證明什麼、不證明什麼'));
  d.append(el('b', {}, '證明：'), G.proves, el('br'), el('b', {}, '不證明：'), G.notProves);
  sec.append(d);
  const ul = el('ul', { class: 'checks' });
  for (const c of cs) ul.append(checkLi(c));
  sec.append(ul);
  return sec;
}

/** v0.1.15：釋出授權書之檢視（開啟依據、來源文件指紋、ADR 簽章）；不進證據鏈驗證。 */
function authorizationSection(rs: AuthorizationReport[]): HTMLElement {
  const sec = el('section', { class: 'group', id: 'authorizations' }, el('h3', {}, '釋出授權書'));
  for (const r of rs) {
    const box = el('div', { class: 'auth', 'data-auth': r.source });
    box.append(el('p', {}, el('b', {}, r.source), r.legacy ? el('span', { class: 'tag legacy' }, '舊格式（v0.1.13 以前，已停收）') : el('span', { class: 'k' }, `（${r.format}）`)));
    const dl = el('dl', { class: 'kv' });
    const row = (k: string, v: string, mono = false) => dl.append(el('dt', {}, k), el('dd', mono ? { class: 'mono' } : {}, v));
    row('開啟依據', r.trigger_label);
    if (r.source_document_sha256) row(`來源文件指紋${r.source_label ? `（${r.source_label}）` : ''}`, r.source_document_sha256, true);
    row('紀錄', `${r.records} 筆`);
    if (r.requester_key_id) row('申請人一次性金鑰', `${r.requester_key_id.slice(0, 16)}…`, true);
    if (r.attestation_label) row('證明方式', r.attestation_label);
    row('授權書雜湊（應與公開開啟紀錄相同）', r.authorization_sha256, true);
    box.append(dl);
    const ul = el('ul', { class: 'checks' });
    const icon = { pass: '✓', fail: '✗', not_checked: '－', not_applicable: '－' }[r.signature.status];
    ul.append(el('li', { class: r.signature.status === 'pass' ? 'pass' : r.signature.status === 'fail' ? 'fail' : 'na' }, `${icon} ADR 簽章：${r.signature.detail}`));
    if (!r.legacy) ul.append(el('li', { class: 'na' }, '－ 保管紀錄中之同意／通知事件是否存在、是否仍有效：需 ADR Ledger 之資料，本機無法查核'));
    for (const p of r.problems) ul.append(el('li', { class: 'fail' }, `✗ ${p}`));
    box.append(ul);
    sec.append(box);
  }
  return sec;
}

/** v0.1.16：保戶 AI 控制報告（只驗 ADR 簽章與內容雜湊，不進證據鏈驗證）。 */
function controlReportSection(rs: ControlReportCheckReport[]): HTMLElement {
  const sec = el('section', { class: 'group', id: 'control-reports' }, el('h3', {}, 'AI 控制報告'));
  for (const r of rs) {
    const box = el('div', { class: 'auth', 'data-control-report': r.source });
    box.append(el('p', {}, el('b', {}, r.source), el('span', { class: 'k' }, `（${r.report_id ?? '—'}）`)));
    const dl = el('dl', { class: 'kv' });
    const row = (k: string, v: string, mono = false) => dl.append(el('dt', {}, k), el('dd', mono ? { class: 'mono' } : {}, v));
    row('期間', `${r.period.from ?? '—'} → ${r.period.to ?? '—'}`, true);
    row('紀錄帳戶／代理人', `${r.tenant_id ?? '—'}／${r.agents} 個`);
    row('內容雜湊', r.content_hash ?? '—', true);
    box.append(dl);
    const ul = el('ul', { class: 'checks' });
    const icon = { pass: '✓', fail: '✗', not_checked: '－' }[r.signature.status];
    ul.append(el('li', { class: r.signature.status === 'pass' ? 'pass' : r.signature.status === 'fail' ? 'fail' : 'na' }, `${icon} ${r.signature.detail}`));
    for (const p of r.problems) ul.append(el('li', { class: 'fail' }, `✗ ${p}`));
    ul.append(el('li', { class: 'na' }, `－ ${r.note}`));
    box.append(ul);
    sec.append(box);
  }
  return sec;
}

function download(name: string, type: string, text: string) {
  const blob = new Blob([text], { type });
  const a = el('a', { href: URL.createObjectURL(blob), download: name }) as HTMLAnchorElement;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** v0.1.18 歸因報告（規格 07-apportionment）：四格事實表＋匯出 JSON／HTML（中英）；HTML 可用瀏覽器列印成 PDF */
function apportionmentCard(ap: ApportionmentReport): HTMLElement {
  const T = APPORTIONMENT_TEXT.zh;
  const card = el('article', { class: 'item apportionment', 'data-item': 'apportionment' });
  card.append(
    el(
      'header',
      {},
      el('h3', {}, '歸因報告：四格事實（保戶設錯／廠商未載入新設定／AI 偏離／人為核可）'),
      el('div', { class: 'note' }, `${T.statements.no_liability} ${T.statements.cells_not_exclusive}`),
    ),
  );
  const ul = el('ul', { class: 'checks' });
  for (const row of ap.content.rows) {
    const li = el('li', { 'data-apportionment-row': row.row_id });
    li.append(
      el(
        'span',
        {},
        el('b', {}, `${row.row_id} ${row.action.phase} #${row.action.seq}（${row.action.action_class ?? '—'}）`),
        ' ',
        el(
          'span',
          { class: 'd' },
          ...CELL_ORDER.map((k) => {
            const c = row.cells.find((x) => x.cell === k)!;
            return el('span', { 'data-cell': k, 'data-state': c.state }, `${T.cells[k]}：${T.stateShort[c.state]}　`);
          }),
          '結論：（留白）',
        ),
      ),
    );
    ul.append(li);
  }
  card.append(ul);
  const opts = LOCKUP_URI ? { lockupDataUri: LOCKUP_URI } : {};
  const bJson = el('button', { type: 'button', id: 'ap-json' }, '下載歸因報告 JSON');
  bJson.addEventListener('click', () => download('apportionment.json', 'application/json', JSON.stringify(ap, null, 2) + '\n'));
  const bZh = el('button', { type: 'button', id: 'ap-html-zh' }, '下載 HTML（中文）');
  bZh.addEventListener('click', () => download('apportionment.zh.html', 'text/html', renderApportionmentHtml(ap, 'zh', opts)));
  const bEn = el('button', { type: 'button', id: 'ap-html-en' }, '下載 HTML（English）');
  bEn.addEventListener('click', () => download('apportionment.en.html', 'text/html', renderApportionmentHtml(ap, 'en', opts)));
  card.append(el('p', {}, bJson, ' ', bZh, ' ', bEn), el('p', { class: 'note' }, `內容雜湊 ${ap.content_hash}。HTML 以瀏覽器「列印」即可存成 PDF。${T.statements.mechanical}`));
  card.style.marginBottom = '16px';
  return card;
}

async function refresh() {
  renderFiles();
  const all = [...loaded.filter((f) => !f.error), ...escrowOpened.map((o) => o.original)];
  const trustFps = ($('trust') as HTMLInputElement).value.split(/[\s,，]+/).filter(Boolean);
  const auths = all.filter((f) => isAuthorization(f.json)).map((f) => inspectAuthorization(f, all, { trustedKeyFingerprints: trustFps }));
  const reports = all.filter((f) => isControlReport(f.json)).map((f) => inspectControlReport(f, { trustedKeyFingerprints: trustFps }));
  const usable = all.filter((f) => !isAuthorization(f.json) && !isControlReport(f.json));
  if (!usable.length) {
    const crBad = reports.some(controlReportFailed);
    const crOk = reports.length && reports.every((r) => r.signature.status === 'pass');
    $('out').replaceChildren(
      ...(auths.length ? [el('div', { id: 'verdict', class: auths.some(authorizationFailed) ? 'inconsistent' : 'unverifiable' }, el('h2', {}, auths.some(authorizationFailed) ? '授權書有問題' : '只檢視釋出授權書')), authorizationSection(auths)] : []),
      ...(reports.length && !auths.length ? [el('div', { id: 'verdict', class: crBad ? 'inconsistent' : crOk ? 'consistent' : 'unverifiable' }, el('h2', {}, crBad ? '控制報告不一致' : crOk ? '控制報告簽章一致' : '控制報告：金鑰未釘選，無法驗證'))] : []),
      ...(reports.length ? [controlReportSection(reports)] : []),
    );
    lastReport = undefined;
    renderOpts();
    return;
  }
  const secretText = ($('secret') as HTMLInputElement).value.trim();
  const kind = (document.querySelector('input[name=sk]:checked') as HTMLInputElement).value;
  const trust = ($('trust') as HTMLInputElement).value.split(/[\s,，]+/).filter(Boolean);
  const strict = ($('strict') as HTMLInputElement).checked;
  const regtest = ($('regtest') as HTMLInputElement).checked;
  try {
    lastReport = await verifyFiles(
      {
        files: usable.map((f) => ({ name: f.name, json: f.json, ...(f.duplicateKeys ? { duplicateKeys: f.duplicateKeys } : {}) })),
        ...(secretText ? { secret: kind === 'm' ? { m: secretText } : { salt: secretText } } : {}),
      },
      {
        strict,
        ...(trust.length ? { trustedKeyFingerprints: trust } : {}),
        extraTsaRoots: tsaRoots.flatMap((x) => x.ders),
        bitcoinNetwork: regtest ? 'regtest' : 'mainnet',
        ...(blockHeaders ? { blockHeaders: blockHeaders.map } : {}),
        ...(mirrorFiles.length ? { mirror: mirrorFiles } : {}),
        apportionment: true,
      },
    );
    renderReport(lastReport);
    if (auths.length) $('out').append(authorizationSection(auths));
    if (reports.length) $('out').append(controlReportSection(reports));
  } catch (e) {
    $('out').replaceChildren(el('div', { id: 'verdict', class: 'unverifiable' }, el('h2', {}, '驗證器內部錯誤'), el('p', {}, String((e as Error).message))));
  }
  for (const f of loaded.filter((x) => x.error)) $('out').prepend(el('p', { class: 'note' }, `${f.name} 不是有效 JSON：${f.error}`));
  renderOpts();
}

function renderOpts() {
  $('tsaroot-list').textContent = tsaRoots.length ? tsaRoots.map((x) => `${x.name}（${x.ders.length} 張）`).join('、') : '未指定';
  $('headers-name').textContent = blockHeaders ? `${blockHeaders.name}（${Object.keys(blockHeaders.map).length} 個區塊頭）` : '未指定';
  $('mirror-list').textContent = mirrorFiles.length ? `${mirrorFiles.length} 個檔（${mirrorFiles.map((f) => f.name).join('、')}）` : '未指定';
  $('opt-err').textContent = optErrors.join('；');
  $('escrow-env-list').textContent = escrowEnvelopes.length ? escrowEnvelopes.map((f) => f.name).join('、') : '未選擇';
  $('escrow-key-name').textContent = escrowKey ? `${escrowKey.name}（已載入記憶體）` : '未載入';
  renderEscrow();
  $('escrow-err').textContent = escrowErrors.join('；');
}

async function addMirror(list: FileList) {
  optErrors.length = 0;
  for (const f of Array.from(list)) {
    const x = readStrict(f.name, await f.text());
    if (x.error) optErrors.push(`${f.name}：${x.error}`);
    else mirrorFiles = [...mirrorFiles.filter((m) => m.name !== f.name), { name: x.name, json: x.json, ...(x.duplicateKeys ? { duplicateKeys: x.duplicateKeys } : {}) }];
  }
  renderOpts();
  await refresh();
}

/** 解密結果與逐筆檢查（承諾比對用目前已放入之證明包／證明書）；每份原文包可另存。 */
function renderEscrow() {
  const box = $('escrow-status');
  box.replaceChildren();
  if (!escrowOpened.length) return;
  const evidence = loaded.filter((f) => !f.error).map((f) => ({ name: f.name, json: f.json }));
  box.append(el('div', {}, `已解密 ${escrowOpened.length} 份原文包，加入驗證`));
  const ul = el('ul', {});
  for (const o of escrowOpened) {
    const li = el('li', { class: 'eo', 'data-escrow': o.source }, el('b', {}, `${o.source} → ${o.original.name}`));
    for (const c of escrowChecks(o, evidence)) {
      li.append(el('span', { class: `ec ${c.status}`, 'data-check': c.id, 'data-status': c.status }, `${STATUS_MARK[c.status]} ${c.title}：${c.detail}`));
    }
    const dl = el('button', { type: 'button', class: 'escrow-dl' }, '下載原文包（含鹽、不含主秘密）');
    dl.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(o.original.json, null, 2)], { type: 'application/json' });
      const a = el('a', { href: URL.createObjectURL(blob), download: `${o.record_hash.slice(0, 16)}.original.json` }) as HTMLAnchorElement;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    li.append(dl);
    ul.append(li);
  }
  box.append(ul);
}

/** 以記憶體中之私鑰解密所有已選信封／釋出包；結果（原文包）加入驗證輸入。 */
async function openEscrows() {
  escrowErrors.length = 0;
  escrowOpened = [];
  if (escrowKey) {
    const r = await openEscrowInputs(escrowKey.key, escrowEnvelopes);
    escrowOpened = r.opened;
    for (const f of r.failures) escrowErrors.push(`${f.source}：${f.error}`);
  } else if (escrowEnvelopes.length) escrowErrors.push('請載入私鑰');
  renderOpts();
  await refresh();
}

async function addTsaRoots(list: FileList) {
  optErrors.length = 0;
  for (const f of Array.from(list)) {
    try {
      const ders = parseTsaRootFile(new Uint8Array(await f.arrayBuffer()));
      tsaRoots = [...tsaRoots.filter((x) => x.name !== f.name), { name: f.name, ders }];
    } catch (e) {
      optErrors.push(`${f.name}：${(e as Error).message}`);
    }
  }
  renderOpts();
  await refresh();
}

async function setHeaders(f: File) {
  optErrors.length = 0;
  try {
    blockHeaders = { name: f.name, map: parseHeadersJson(await f.text()) };
  } catch (e) {
    optErrors.push(`${f.name}：${(e as Error).message}`);
  }
  renderOpts();
  await refresh();
}

function init() {
  const rootInput = $('tsaroot') as HTMLInputElement;
  const hdrInput = $('headers') as HTMLInputElement;
  $('tsaroot-pick').addEventListener('click', () => rootInput.click());
  $('headers-pick').addEventListener('click', () => hdrInput.click());
  rootInput.addEventListener('change', () => {
    if (rootInput.files?.length) void addTsaRoots(rootInput.files);
    rootInput.value = '';
  });
  hdrInput.addEventListener('change', () => {
    if (hdrInput.files?.[0]) void setHeaders(hdrInput.files[0]);
    hdrInput.value = '';
  });
  $('tsaroot-clear').addEventListener('click', () => {
    tsaRoots = [];
    optErrors.length = 0;
    renderOpts();
    void refresh();
  });
  $('headers-clear').addEventListener('click', () => {
    blockHeaders = undefined;
    optErrors.length = 0;
    renderOpts();
    void refresh();
  });
  $('regtest').addEventListener('change', () => void refresh());
  const mirrorInput = $('mirror') as HTMLInputElement;
  $('mirror-pick').addEventListener('click', () => mirrorInput.click());
  mirrorInput.addEventListener('change', () => {
    if (mirrorInput.files?.length) void addMirror(mirrorInput.files);
    mirrorInput.value = '';
  });
  $('mirror-clear').addEventListener('click', () => {
    mirrorFiles = [];
    renderOpts();
    void refresh();
  });
  const envInput = $('escrow-env') as HTMLInputElement;
  const keyInput = $('escrow-key') as HTMLInputElement;
  $('escrow-env-pick').addEventListener('click', () => envInput.click());
  $('escrow-key-pick').addEventListener('click', () => keyInput.click());
  envInput.addEventListener('change', async () => {
    for (const f of Array.from(envInput.files ?? [])) {
      const x = readStrict(f.name, await f.text());
      if (x.error) escrowErrors.push(`${f.name}：${x.error}`);
      else escrowEnvelopes = [...escrowEnvelopes.filter((e) => e.name !== f.name), { name: x.name, json: x.json, ...(x.duplicateKeys ? { duplicateKeys: x.duplicateKeys } : {}) }];
    }
    envInput.value = '';
    await openEscrows();
  });
  keyInput.addEventListener('change', async () => {
    const f = keyInput.files?.[0];
    keyInput.value = '';
    if (!f) return;
    try {
      escrowKey?.key.fill(0);
      escrowKey = { name: f.name, key: parseEscrowKey(await f.text()) };
    } catch (e) {
      escrowKey = undefined;
      escrowErrors.length = 0;
      escrowErrors.push(`${f.name}：${(e as Error).message}`);
      renderOpts();
      return;
    }
    await openEscrows();
  });
  $('escrow-clear').addEventListener('click', () => {
    escrowKey?.key.fill(0);
    escrowKey = undefined;
    escrowEnvelopes = [];
    escrowOpened = [];
    escrowErrors.length = 0;
    renderOpts();
    void refresh();
  });
  $('ver').textContent = `v${VERIFIER_VERSION}`;
  const drop = $('drop');
  const input = $('file') as HTMLInputElement;
  $('pick').addEventListener('click', () => input.click());
  $('clear').addEventListener('click', () => {
    loaded.length = 0;
    void refresh();
  });
  input.addEventListener('change', () => {
    if (input.files) void addFiles(input.files);
    input.value = '';
  });
  for (const ev of ['dragenter', 'dragover']) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add('over');
    });
  }
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = (e as DragEvent).dataTransfer?.files;
    if (files?.length) void addFiles(files);
  });
  // 拖到頁面其他地方也不要讓瀏覽器直接開啟檔案
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = (e as DragEvent).dataTransfer?.files;
    if (files?.length && !drop.contains(e.target as Node)) void addFiles(files);
  });
  for (const id of ['secret', 'trust']) $(id).addEventListener('change', () => void refresh());
  $('strict').addEventListener('change', () => void refresh());
  document.querySelectorAll('input[name=sk]').forEach((r) => r.addEventListener('change', () => void refresh()));
  (window as unknown as { __adrVerify: unknown }).__adrVerify = { get report() { return lastReport; } };
}

init();
