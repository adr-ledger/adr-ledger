#!/usr/bin/env node
// 打包冒煙測試：把可發布的四個 npm 套件與 Python 套件實際打包，裝進乾淨目錄後以使用者的方式使用。不發布、不連 ledger 服務。
// 另含框架外掛（integrations/：@adr-ledger/langchain、@adr-ledger/vercel-ai、Python adr-ledger-langchain；未發布）：本腳本自行以 tsc 建置後打包安裝。
//   node scripts/pack-smoke.mjs                 # 需先 npm run build:all（用現有 dist/）
//   node scripts/pack-smoke.mjs --out <目錄>    # 另把 .tgz／.whl／.tar.gz 複製一份到 <目錄>
//   node scripts/pack-smoke.mjs --skip-python
// 環境變數：ADRL_PACK_PYTHON＝有 `build` 模組的 Python（預設 ~/.cache/adr-ledger/venv-p2pack/bin/python；
//           不存在時以 python3 建一個 venv 並安裝 build）；ADRL_PACK_TMP＝暫存根目錄（預設 ~/.cache/adr-ledger/scratch/）。
// npm 安裝一律 --prefer-offline（相依多半已在 npm 快取；不會發布任何東西）。暫存目錄於結束時刪除（自己建立的）。
// 每項印 PASS／FAIL（scripts/test-all.mjs 的 passfail 格式），任何 FAIL → exit 1。
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const OUT = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const SKIP_PY = args.includes('--skip-python');
const VERSION = '0.1.0-preview.2';
const PY_VERSION = '0.1.0rc0';
const PKGS = [
  { dir: 'packages/core', name: '@adr-ledger/core', lib: true },
  { dir: 'sdks/typescript', name: '@adr-ledger/sdk', lib: true },
  { dir: 'packages/mcp-interceptor', name: '@adr-ledger/mcp-interceptor', lib: true, bin: 'adrl-mcp-proxy' },
  { dir: 'tools/verifier', name: '@adr-ledger/verifier', lib: false, bin: 'adr-verify' },
];
const FORBIDDEN = [/(^|\/)tests?\//, /(^|\/)test-integration\//, /(^|\/)\.env/, /\.sqlite/, /\.pem$/, /\.key$/, /(^|\/)keys\//, /\.map$/, /(^|\/)src\//, /(^|\/)node_modules\//, /secret[^/]*\.(json|txt|hex|b64)$/i, /\.(tgz|whl)$/];

let fails = 0;
const check = (ok, msg, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
  if (!ok) {
    fails++;
    if (detail) console.log(String(detail).split('\n').slice(-25).map((l) => '     ' + l).join('\n'));
  }
  return ok;
};
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts, env: { ...process.env, NO_COLOR: '1', ...(opts.env ?? {}) } });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), stdout: r.stdout ?? '' };
};

const tmpRoot = process.env.ADRL_PACK_TMP ?? join(homedir(), '.cache/adr-ledger/scratch');
mkdirSync(tmpRoot, { recursive: true });
const TMP = mkdtempSync(join(tmpRoot, 'adrl-pack-smoke-'));
const TGZ = join(TMP, 'tgz');
mkdirSync(TGZ);
const artifacts = [];

try {
  // ── 1. npm pack ＋ tarball 內容 ──────────────────────────────────────────
  const tarballs = {};
  for (const p of PKGS) {
    const need = p.lib ? ['dist/index.js', 'dist/index.d.ts', 'dist/cjs/index.cjs', 'dist/cjs/index.d.cts'] : ['dist/adr-verify.mjs'];
    if (!need.every((f) => existsSync(join(ROOT, p.dir, f)))) {
      check(false, `${p.name}：dist 未建置（先跑 npm run build:all）`);
      continue;
    }
    const r = run('npm', ['pack', '--json', '--pack-destination', TGZ], { cwd: join(ROOT, p.dir) });
    let info;
    try {
      info = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0];
    } catch {
      check(false, `${p.name}：npm pack`, r.out);
      continue;
    }
    tarballs[p.name] = join(TGZ, info.filename);
    artifacts.push(tarballs[p.name]);
    const files = info.files.map((f) => f.path);
    const bad = files.filter((f) => FORBIDDEN.some((re) => re.test(f)));
    check(r.code === 0 && info.version === VERSION, `${p.name}：npm pack → ${info.filename}（${files.length} 檔，${(info.size / 1024).toFixed(0)} KiB）`, r.out);
    check(bad.length === 0, `${p.name}：tarball 不含 test／src／.env／*.sqlite／金鑰／sourcemap`, bad.join('\n'));
    const must = ['package.json', 'README.md', 'LICENSE', ...need];
    const miss = must.filter((f) => !files.includes(f));
    check(miss.length === 0, `${p.name}：tarball 含 ${must.join('、')}`, miss.join('\n'));
    const pj = JSON.parse(readFileSync(join(ROOT, p.dir, 'package.json'), 'utf8'));
    const internal = Object.entries(pj.dependencies ?? {}).filter(([k]) => k.startsWith('@adr-ledger/'));
    check(
      !pj.private && pj.publishConfig?.access === 'public' && !!pj.license && internal.every(([, v]) => v === VERSION),
      `${p.name}：package.json 可發布（無 private、access public、license ${pj.license}、內部相依＝${VERSION}）`,
    );
  }

  // ── 2. 乾淨目錄安裝 ──────────────────────────────────────────────────────
  const APP = join(TMP, 'app');
  mkdirSync(APP);
  run('npm', ['init', '-y'], { cwd: APP });
  const all = Object.values(tarballs);
  let inst = run('npm', ['install', '--offline', '--no-audit', '--no-fund', ...all, 'typescript@5.9.3', '@types/node@22'], { cwd: APP });
  const offline = inst.code === 0;
  if (!offline) inst = run('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', ...all, 'typescript@5.9.3', '@types/node@22'], { cwd: APP });
  check(inst.code === 0, `乾淨目錄以本機 tgz 安裝四個套件（${offline ? '--offline' : '--prefer-offline'}）`, inst.out);
  const lsr = run('npm', ['ls', '--all', '--json'], { cwd: APP });
  const tree = JSON.parse(lsr.stdout || '{}');
  const dupCore = JSON.stringify(tree).split('"@adr-ledger/core"').length - 1;
  check(lsr.code === 0 && tree.dependencies?.['@adr-ledger/core']?.version === VERSION, `相依樹完整，@adr-ledger/core 解析到本機 ${VERSION}（npm ls 共出現 ${dupCore} 次）`, lsr.out);

  // 共同功能測試（ESM／CJS 同內容）：向量、離線 fail-closed／fail-open、原文庫、攔截器分類
  const vectors = JSON.parse(readFileSync(join(ROOT, 'docs/spec/test-vectors/canonicalization.json'), 'utf8')).ok;
  writeFileSync(join(APP, 'vectors.json'), JSON.stringify(vectors));
  const body = (mod) => `
  const fs = ${mod === 'esm' ? "await import('node:fs')" : "require('node:fs')"};
  const os = ${mod === 'esm' ? "await import('node:os')" : "require('node:os')"};
  const path = ${mod === 'esm' ? "await import('node:path')" : "require('node:path')"};
  const out = [];
  const ok = (c, m) => out.push((c ? 'ok ' : 'NG ') + m);
  ok(sdk.SDK_VERSION === 'ts/0.1.0', 'SDK_VERSION ' + sdk.SDK_VERSION);
  ok(typeof sdk.LedgerClient === 'function' && typeof sdk.recordedAction === 'function', 'LedgerClient／recordedAction');
  ok(sdk.contentHash('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'contentHash(abc)');
  const vec = JSON.parse(fs.readFileSync('vectors.json', 'utf8'));
  const dec = new TextDecoder();
  ok(vec.every((v) => dec.decode(core.canonicalize(v.input)) === v.canonical), 'core.canonicalize 對 ' + vec.length + ' 筆規格向量');
  ok(typeof mcp.McpLedgerInterceptor === 'function' && typeof mcp.interceptServer === 'function' && mcp.TRACE_META_KEY === 'dev.adr-ledger/trace_id', '攔截器匯出');
  // 離線：ledger 不可用（fetch 一律失敗）→ 付款 fail-closed、寄信 fail-open 入佇列；原文庫 0600
  const dir = fs.mkdtempSync(path.join(process.cwd(), 'store-'));
  fs.chmodSync(dir, 0o700);
  const client = await sdk.LedgerClient.open({
    baseUrl: 'http://127.0.0.1:9', apiToken: 'tok', tenantId: 'tn_smokesmokesmokes', agentId: 'ag_smokesmokesmokes', homeRegion: 'tw',
    signer: { keyId: 'ak_smokesmokesmokes', secretKey: new Uint8Array(32).fill(7) }, storePath: path.join(dir, 'o.sqlite'),
    fetch: async () => { throw new TypeError('fetch failed (smoke: ledger offline)'); },
    heartbeatIntervalMs: 0, flushIntervalMs: 0, timeoutMs: 200,
  });
  await client.recordConfig({ tool_manifest: [{ name: 'issue_coupon' }, { name: 'send_email' }], capture_policy: { v: 1 } });
  let blocked = false;
  try {
    await client.recordIntent({ action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'pre_approved_batch', tool_name: 'issue_coupon', amount: '500', currency: 'TWD' });
  } catch (e) { blocked = e instanceof sdk.FailClosedError && e.reason === 'unavailable'; }
  ok(blocked, '付款 intent 在 ledger 不可用時拋 FailClosedError（instanceof 同一份建置）');
  const h = await client.recordIntent({ action_class: 'send_message', risk_tier: 1, human_in_loop: 'none', approval_kind: 'none', tool_name: 'send_email' });
  ok(h.status === 'queued', '寄信 intent fail-open → queued');
  ok(client.queueDepth() >= 4, '佇列 ' + client.queueDepth() + ' 筆（config、付款 intent＋自動 not_executed、寄信）');
  const orig = client.exportOriginal(h.record_hash);
  ok(orig.type === 'original' && typeof orig.salt === 'string' && !('record_secret' in orig), 'exportOriginal：原文包含 salt、不含 m');
  await client.close();
  ok((fs.statSync(path.join(dir, 'o.sqlite')).mode & 0o777) === 0o600, '原文庫檔權限 0600');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(out.join('\\n'));
  if (out.some((l) => l.startsWith('NG'))) process.exitCode = 1;
`;
  writeFileSync(join(APP, 'esm.mjs'), `import * as sdk from '@adr-ledger/sdk';\nimport * as core from '@adr-ledger/core';\nimport * as mcp from '@adr-ledger/mcp-interceptor';\n${body('esm')}`);
  writeFileSync(join(APP, 'cjs.cjs'), `const sdk = require('@adr-ledger/sdk');\nconst core = require('@adr-ledger/core');\nconst mcp = require('@adr-ledger/mcp-interceptor');\n(async () => {${body('cjs')}})().catch((e) => { console.error(e); process.exitCode = 1; });`);
  for (const [f, label] of [['esm.mjs', 'ESM import'], ['cjs.cjs', 'CommonJS require']]) {
    const r = run(process.execPath, ['--no-warnings', f], { cwd: APP });
    check(r.code === 0 && !/^NG /m.test(r.out), `${label}：三個函式庫可載入且離線行為正確`, r.out);
    if (r.code === 0) for (const l of r.out.trim().split('\n')) console.log(`     ${l}`);
  }
  const cjsResolved = run(process.execPath, ['-p', "require.resolve('@adr-ledger/sdk') + ' ' + require.resolve('@adr-ledger/core')"], { cwd: APP });
  check(/dist\/cjs\/index\.cjs .*dist\/cjs\/index\.cjs/.test(cjsResolved.out), 'require() 解析到真正的 CJS 建置（dist/cjs/index.cjs），非 require(esm) 備援', cjsResolved.out);

  // TypeScript 型別（nodenext：ESM 與 CJS 兩種檔案）
  writeFileSync(
    join(APP, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', target: 'es2023', strict: true, noEmit: true, types: ['node'], skipLibCheck: false }, include: ['types-*.mts', 'types-*.cts'] }),
  );
  const tsBody = `
const client: LedgerClient = await LedgerClient.open({ baseUrl: 'x', apiToken: 't', tenantId: 'tn', agentId: 'ag', homeRegion: 'tw', signer: { keyId: 'k', secretKey: new Uint8Array(32) }, storePath: '/tmp/x.sqlite' });
const h: RecordHandle = await client.recordIntent({ action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'pre_approved_batch', tool_name: 't' });
const s: 'submitted' | 'queued' | 'rejected' = h.status;
const headers: Record<string, string> = client.attestHeaders(h);
// @ts-expect-error unknown action_class must not type-check
await client.recordIntent({ action_class: 'not_a_class', risk_tier: 3, human_in_loop: 'none', approval_kind: 'none', tool_name: 't' });
const bytes: Uint8Array = canonicalize({ a: 1 });
const ic: Promise<McpLedgerInterceptor> = McpLedgerInterceptor.create({ ledger: client, position: 'server' });
void s; void headers; void bytes; void ic;
`;
  writeFileSync(join(APP, 'types-esm.mts'), `import { LedgerClient, type RecordHandle } from '@adr-ledger/sdk';\nimport { canonicalize } from '@adr-ledger/core';\nimport { McpLedgerInterceptor } from '@adr-ledger/mcp-interceptor';\n${tsBody}\nexport {};\n`);
  writeFileSync(
    join(APP, 'types-cjs.cts'),
    `import sdk = require('@adr-ledger/sdk');\nimport core = require('@adr-ledger/core');\nimport mcp = require('@adr-ledger/mcp-interceptor');\ntype LedgerClient = sdk.LedgerClient; type RecordHandle = sdk.RecordHandle; type McpLedgerInterceptor = mcp.McpLedgerInterceptor;\nconst { LedgerClient } = sdk; const { canonicalize } = core; const { McpLedgerInterceptor } = mcp;\nasync function main() {${tsBody}}\nvoid main;\n`,
  );
  const tsc = run(process.execPath, [join(APP, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: APP });
  check(tsc.code === 0, 'TypeScript（module nodenext，skipLibCheck=false）：ESM .mts 與 CJS .cts 型別檢查通過（含 @ts-expect-error 反例）', tsc.out);

  // CLI
  const help = run(join(APP, 'node_modules/.bin/adr-verify'), ['--help'], { cwd: APP });
  check(help.code === 0 && help.out.includes('adr-verify'), 'npx adr-verify --help（bin 可執行）', help.out);
  const fp = readFileSync(join(ROOT, 'tools/verifier/examples/demo/trusted-keys.txt'), 'utf8').trim().split(/\s+/)[1];
  const demo = readdirSync(join(ROOT, 'tools/verifier/examples/demo')).filter((f) => f.endsWith('.json')).map((f) => join(ROOT, 'tools/verifier/examples/demo', f));
  const v = run(join(APP, 'node_modules/.bin/adr-verify'), [...demo, '--trust-key', fp, '--json'], { cwd: APP });
  let concl = '';
  try {
    const j = JSON.parse(v.stdout);
    concl = j.conclusion ?? j.verdict ?? JSON.stringify(j).match(/"conclusion":"([^"]+)"/)?.[1] ?? '';
  } catch {}
  check(v.code === 0, `已安裝之 adr-verify 驗 examples/demo（demo 金鑰）→ exit 0${concl ? `（${concl}）` : ''}`, v.out);
  const pj = JSON.parse(readFileSync(join(APP, 'node_modules/@adr-ledger/verifier/package.json'), 'utf8'));
  check(!pj.dependencies || Object.keys(pj.dependencies).length === 0, '@adr-ledger/verifier 無執行期相依（單檔）');
  const proxy = run(join(APP, 'node_modules/.bin/adrl-mcp-proxy'), [], { cwd: APP });
  check(existsSync(join(APP, 'node_modules/.bin/adrl-mcp-proxy')) && !/Cannot find module|ERR_MODULE_NOT_FOUND/.test(proxy.out), 'adrl-mcp-proxy bin 存在且可啟動（未給設定 → 印用法）', proxy.out);

  // ── 3. Python ────────────────────────────────────────────────────────────
  if (!SKIP_PY) {
    let PYB = process.env.ADRL_PACK_PYTHON ?? join(homedir(), '.cache/adr-ledger/venv-p2pack/bin/python');
    if (!existsSync(PYB)) {
      const vdir = join(TMP, 'venv-build');
      run('python3', ['-m', 'venv', vdir]);
      PYB = join(vdir, 'bin/python');
      run(PYB, ['-m', 'pip', 'install', '-q', 'build']);
    }
    const SRC = join(TMP, 'py-src');
    cpSync(join(ROOT, 'sdks/python'), SRC, { recursive: true, filter: (s) => !/(__pycache__|\.egg-info|\/build$|\.pytest_cache)/.test(s) });
    const PYD = join(TMP, 'pydist');
    const b = run(PYB, ['-m', 'build', '--outdir', PYD, SRC]);
    const built = existsSync(PYD) ? readdirSync(PYD) : [];
    const whl = built.find((f) => f.endsWith('.whl'));
    const sdist = built.find((f) => f.endsWith('.tar.gz'));
    check(b.code === 0 && !!whl && !!sdist && whl.includes(PY_VERSION), `python -m build → ${whl ?? '（無 wheel）'}、${sdist ?? '（無 sdist）'}`, b.out);
    if (whl && sdist) {
      artifacts.push(join(PYD, whl), join(PYD, sdist));
      const wl = run(PYB, ['-m', 'zipfile', '-l', join(PYD, whl)]).out;
      const sl = run('tar', ['tzf', join(PYD, sdist)]).out;
      check(wl.includes('adr_ledger/py.typed') && wl.includes('licenses/LICENSE') && !/tests?\/|\.sqlite|\.lock/.test(wl), 'wheel 含 py.typed、LICENSE，不含測試／鎖版檔');
      check(sl.includes('README.md') && sl.includes('/LICENSE') && !/\/tests\/|\/scripts\/|requirements.*\.lock|\.sqlite/.test(sl), 'sdist 含 README、LICENSE，不含 tests／scripts／鎖版檔');
      const VENV = join(TMP, 'venv-app');
      run('python3', ['-m', 'venv', VENV]);
      const PY = join(VENV, 'bin/python');
      const pi = run(PY, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', join(PYD, whl)]);
      check(pi.code === 0, '乾淨 venv 以 pip 安裝 wheel（cryptography 取自 pip 快取或 PyPI）', pi.out);
      writeFileSync(join(TMP, 'vectors.json'), JSON.stringify(vectors));
      const pyCheck = `
import json, os, socket, tempfile, importlib.metadata as md, importlib.resources as rs
import adr_ledger as a
out = []
ok = lambda c, m: out.append(("ok " if c else "NG ") + m)
ok(a.SDK_VERSION == "py/0.1.0", "SDK_VERSION " + a.SDK_VERSION)
ok(md.version("adr-ledger-sdk") == "${PY_VERSION}", "distribution version " + md.version("adr-ledger-sdk"))
ok(rs.files("adr_ledger").joinpath("py.typed").is_file(), "py.typed")
ok(a.content_hash("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "content_hash(abc)")
vec = json.load(open(${JSON.stringify(join(TMP, 'vectors.json'))}, encoding="utf-8"))
ok(all(a.canonicalize_to_string(v["input"]) == v["canonical"] for v in vec), "canonicalize 對 %d 筆規格向量" % len(vec))
s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()   # 無人監聽之埠 → 連線拒絕
d = tempfile.mkdtemp(dir=os.getcwd()); os.chmod(d, 0o700)
c = a.LedgerClient(base_url="http://127.0.0.1:%d" % port, api_token="tok", tenant_id="tn_smokesmokesmokes", agent_id="ag_smokesmokesmokes", home_region="tw",
                   signer=a.Ed25519Signer(key_id="ak_smokesmokesmokes", secret_key=bytes([7]) * 32), store_path=os.path.join(d, "o.sqlite"),
                   heartbeat_interval=0, flush_interval=0, timeout=0.5)
c.record_config(tool_manifest=[{"name": "issue_coupon"}], capture_policy={"v": 1})
try:
    c.record_intent("payment", risk_tier=3, human_in_loop="none", approval_kind="pre_approved_batch", tool_name="issue_coupon", amount="500", currency="TWD")
    ok(False, "付款 intent 應 fail-closed")
except a.FailClosedError as e:
    ok(getattr(e, "reason", None) == "unavailable", "付款 intent 在 ledger 不可用時拋 FailClosedError")
h = c.record_intent("send_message", risk_tier=1, human_in_loop="none", approval_kind="none", tool_name="send_email")
ok(h.status == "queued", "寄信 intent fail-open → queued")
c.close()
ok((os.stat(os.path.join(d, "o.sqlite")).st_mode & 0o777) == 0o600, "原文庫檔權限 0600")
print("\\n".join(out))
raise SystemExit(1 if any(l.startswith("NG") for l in out) else 0)
`;
      writeFileSync(join(TMP, 'py_check.py'), pyCheck);
      const pr = run(PY, [join(TMP, 'py_check.py')], { cwd: TMP });
      check(pr.code === 0, 'Python：import、版本、py.typed、規格向量、離線 fail-closed／fail-open', pr.out);
      if (pr.code === 0) for (const l of pr.out.trim().split('\n')) console.log(`     ${l}`);

      // 外掛：adr-ledger-langchain（Python）wheel，裝進同一個 venv（langchain-core 取自 pip 快取或 PyPI）
      const LSRC = join(TMP, 'py-lc-src');
      cpSync(join(ROOT, 'integrations/langchain/python'), LSRC, { recursive: true, filter: (s) => !/(__pycache__|\.egg-info|\/build$|\.pytest_cache)/.test(s) });
      const LPYD = join(TMP, 'pydist-lc');
      const lb = run(PYB, ['-m', 'build', '--wheel', '--outdir', LPYD, LSRC]);
      const lwhl = existsSync(LPYD) ? readdirSync(LPYD).find((f) => f.endsWith('.whl')) : undefined;
      check(lb.code === 0 && !!lwhl && lwhl.includes(PY_VERSION), `外掛 adr-ledger-langchain：python -m build → ${lwhl ?? '（無 wheel）'}`, lb.out);
      if (lwhl) {
        artifacts.push(join(LPYD, lwhl));
        const lwl = run(PYB, ['-m', 'zipfile', '-l', join(LPYD, lwhl)]).out;
        check(lwl.includes('adr_ledger_langchain/py.typed') && !/tests?\//.test(lwl), '外掛 wheel 含 py.typed、不含測試');
        const li = run(PY, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', join(LPYD, lwhl)]);
        check(li.code === 0, '外掛 wheel 以 pip 安裝（相依 adr-ledger-sdk 用已裝之 wheel、langchain-core 取自快取或 PyPI）', li.out);
        writeFileSync(join(TMP, 'py_lc_check.py'), `
import os, socket, tempfile
import adr_ledger as a, adr_ledger_langchain as L
from langchain_core.tools import tool
ran = []
@tool
def pay(amount: str) -> str:
    '''pay'''
    ran.append(amount)
    return "paid"
s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
d = tempfile.mkdtemp(dir=os.getcwd())
c = a.LedgerClient(base_url="http://127.0.0.1:%d" % port, api_token="t", tenant_id="tn_smokesmokesmokes", agent_id="ag_smokesmokesmokes", home_region="tw",
                   signer=a.Ed25519Signer(key_id="ak_smokesmokesmokes", secret_key=bytes([7]) * 32), store_path=os.path.join(d, "o.sqlite"), heartbeat_interval=0, flush_interval=0, timeout=0.5)
c.record_config(tool_manifest=[{"name": "pay"}], capture_policy={"v": 1})
w = L.with_adr_ledger(pay, c, dict(action_class="payment", risk_tier=3, human_in_loop="none", approval_kind="pre_approved_batch"))
m = w.invoke({"type": "tool_call", "id": "c1", "name": "pay", "args": {"amount": "5"}})
assert ran == [] and m.content.startswith("blocked:"), (ran, m)
try:
    L.AdrLedgerCallbackHandler(c, {"pay": dict(action_class="payment", risk_tier=3, human_in_loop="none", approval_kind="none")})
    raise SystemExit("callback should refuse a fail-closed client")
except ValueError:
    pass
c.close()
print("ok adr_ledger_langchain %s：離線付款被擋、callback 拒絕 fail-closed client" % L.__version__)
`);
        const lc = run(PY, [join(TMP, 'py_lc_check.py')], { cwd: TMP });
        check(lc.code === 0, '外掛 Python：import、離線 fail-closed 擋下工具、callback 拒絕 fail-closed client', lc.out);
        if (lc.code === 0) console.log(`     ${lc.out.trim()}`);
      }
    }
  }

  // ── 4. 框架外掛（TS，未發布）：tsc 建置 → npm pack → 裝進同一個乾淨目錄（peer：已裝之 @adr-ledger/sdk） ──
  const PLUGINS = [
    { dir: 'integrations/langchain', name: '@adr-ledger/langchain', version: '0.1.0-preview.1' },
    { dir: 'integrations/vercel-ai', name: '@adr-ledger/vercel-ai', version: '0.1.0-preview.1' },
  ];
  const pluginTgz = [];
  for (const p of PLUGINS) {
    rmSync(join(ROOT, p.dir, 'dist'), { recursive: true, force: true });
    const b = run(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', join(ROOT, p.dir, 'tsconfig.json')]);
    if (!check(b.code === 0 && existsSync(join(ROOT, p.dir, 'dist/index.js')), `${p.name}：tsc 建置 dist/`, b.out)) continue;
    const r = run('npm', ['pack', '--json', '--pack-destination', TGZ], { cwd: join(ROOT, p.dir) });
    let info;
    try {
      info = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0];
    } catch {
      check(false, `${p.name}：npm pack`, r.out);
      continue;
    }
    const files = info.files.map((f) => f.path);
    check(
      info.version === p.version && ['package.json', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'].every((f) => files.includes(f)) && !files.some((f) => FORBIDDEN.some((re) => re.test(f))),
      `${p.name}：npm pack → ${info.filename}（${files.length} 檔；含 dist、README、LICENSE，不含 src／test）`,
      files.join('\n'),
    );
    pluginTgz.push(join(TGZ, info.filename));
    artifacts.push(join(TGZ, info.filename));
  }
  if (pluginTgz.length === PLUGINS.length) {
    const pi = run('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--legacy-peer-deps', ...pluginTgz], { cwd: APP });
    check(pi.code === 0, '外掛 tgz 裝進乾淨目錄（不帶 @langchain/core、ai：執行期不需要）', pi.out);
    writeFileSync(
      join(APP, 'plugins.mjs'),
      `
import * as sdk from '@adr-ledger/sdk';
import * as lc from '@adr-ledger/langchain';
import * as va from '@adr-ledger/vercel-ai';
import fs from 'node:fs'; import path from 'node:path';
const out = []; const ok = (c, m) => out.push((c ? 'ok ' : 'NG ') + m);
const dir = fs.mkdtempSync(path.join(process.cwd(), 'pstore-'));
const client = await sdk.LedgerClient.open({ baseUrl: 'http://127.0.0.1:9', apiToken: 't', tenantId: 'tn_smokesmokesmokes', agentId: 'ag_smokesmokesmokes', homeRegion: 'tw',
  signer: { keyId: 'ak_smokesmokesmokes', secretKey: new Uint8Array(32).fill(7) }, storePath: path.join(dir, 'o.sqlite'),
  fetch: async () => { throw new TypeError('fetch failed (smoke)'); }, heartbeatIntervalMs: 0, flushIntervalMs: 0, timeoutMs: 200 });
await client.recordConfig({ tool_manifest: [{ name: 'pay' }], capture_policy: { v: 1 } });
const pol = { action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'pre_approved_batch' };
let ran = 0;
const fakeTool = { name: 'pay', async _call() { ran++; return 'paid'; } };
const w = lc.withAdrLedger(fakeTool, client, pol);
const r1 = await w._call({ amount: '5' }, undefined, { toolCall: { id: 'c1' } });
ok(ran === 0 && String(r1).startsWith('blocked:') && Object.getPrototypeOf(w) === fakeTool, 'langchain withAdrLedger：離線付款被擋、包裝繼承原工具');
let refused = false; try { new lc.AdrLedgerCallbackHandler(client, { pay: pol }); } catch { refused = true; }
ok(refused, 'langchain AdrLedgerCallbackHandler 拒絕 fail-closed client');
const tools = va.withAdrLedger({ pay: { description: 'pay', execute: async () => { ran++; return 'paid'; } }, ui: { description: 'client-side' } }, client, { pay: pol });
const r2 = await tools.pay.execute({ amount: '5' }, { toolCallId: 't1', messages: [] });
ok(ran === 0 && r2.blocked === true && tools.ui.execute === undefined, 'vercel-ai withAdrLedger：離線付款被擋、無 execute 之工具原樣保留');
await client.close(); fs.rmSync(dir, { recursive: true, force: true });
console.log(out.join('\\n')); if (out.some((l) => l.startsWith('NG'))) process.exitCode = 1;
`,
    );
    const pr = run(process.execPath, ['--no-warnings', 'plugins.mjs'], { cwd: APP });
    check(pr.code === 0 && !/^NG /m.test(pr.out), '外掛 ESM import（@adr-ledger/langchain、@adr-ledger/vercel-ai）與離線行為', pr.out);
    if (pr.code === 0) for (const l of pr.out.trim().split('\n')) console.log(`     ${l}`);
  }
  for (const p of PLUGINS) rmSync(join(ROOT, p.dir, 'dist'), { recursive: true, force: true });

  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    for (const f of artifacts) cpSync(f, join(OUT, f.split('/').pop()));
    console.log(`產出已複製到 ${OUT}：${artifacts.map((f) => f.split('/').pop()).join('、')}`);
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
console.log(`pack-smoke：${fails === 0 ? '全部通過' : `${fails} 項失敗`}（暫存目錄已刪除）`);
process.exit(fails === 0 ? 0 : 1);
