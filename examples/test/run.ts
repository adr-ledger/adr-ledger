// 範例測試（examples/run-tests.mjs 呼叫）：起一個 dev ledger（後端見 dev-ledger/dev-ledger.ts：真服務或記憶體假服務），
// 每個範例各用新的代理人身分跑一次，斷言送件成功、收據回寫動作、驗證器結論；並做故障注入。
// 每項印 PASS／FAIL／SKIP。全程禁止連外：globalThis.fetch 只放行 127.0.0.1（框架 SDK 皆換上錄製回應的 fetch／transport）。
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { startDevLedger, type DevConfig } from '../dev-ledger/dev-ledger.js';
import { ROOT, exportForVerifier, openClient, runVerifier, waitForSth } from '../_shared/kit.js';
import { TOOLS, unreachableFetch, type RunLog } from '../_shared/shop.js';
import { firstRecord } from '../quickstart/first-record.js';
import { runAnthropicAgent } from '../anthropic-tool-use/agent.js';
import { runOpenAIAgent } from '../openai-agents/agent.js';
import { runLangGraphAgent } from '../langgraph/agent.js';
import { reconcileReport, runMcpAgent } from '../mcp/agent.js';

// ------------------------------------------------------------------ no external network
const outbound: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    outbound.push(url.href);
    return Promise.reject(new Error(`examples test: outbound request blocked ${url.href}`));
  }
  return realFetch(input, init);
}) as typeof fetch;

/** 非同步子行程：dev ledger 跑在本測試行程內，spawnSync 會卡住事件迴圈、子行程連不到 ledger。 */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => p.kill('SIGTERM'), 120_000);
    p.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

let fails = 0;
let passes = 0;
const check = (ok: boolean, name: string, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? `：${detail}` : ''}`);
  if (ok) passes++;
  else fails++;
};
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    check(false, name, (e as Error).stack ?? String(e));
  }
}

const WORK = join(homedir(), '.cache/adr-ledger', `examples-test-${process.pid}`);
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true, mode: 0o700 });
const dev = await startDevLedger({ port: 0, label: 'examples' });
console.log(`dev ledger 後端：${dev.backend}（${dev.baseUrl}）`);
const t0 = Date.now();
try {
  let n = 0;
  /** 每個範例一個新的代理人身分（新鏈、新原文庫），互不干擾 */
  const fresh = async (label: string): Promise<{ cfg: DevConfig; dir: string; cfgPath: string }> => {
    const dir = join(WORK, `${++n}-${label}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cfg: DevConfig = {
      ...dev.config,
      ...(await dev.newAgent(`測試：${label}`)),
      interceptor: await dev.newAgent(`測試攔截器：${label}`, 'mcp_interceptor'),
      httpAgent: await dev.newAgent(`測試 HTTP：${label}`),
    };
    const cfgPath = join(dir, 'adrl-dev.json');
    writeFileSync(cfgPath, JSON.stringify(cfg), { mode: 0o600 });
    return { cfg, dir, cfgPath };
  };
  const fp = dev.config.ledgerKeyFingerprint;
  const verify = (files: string[]) => runVerifier(files, fp);
  /** 竄改一份原文（改金額或參數）→ 驗證器必須「不一致」exit 1 */
  const tamper = (file: string, out: string) => {
    const o = JSON.parse(readFileSync(file, 'utf8'));
    if (o.record.parameters) o.record.parameters = { ...o.record.parameters, tampered: true };
    else o.record.client_time = '2000-01-01T00:00:00.000Z';
    writeFileSync(out, JSON.stringify(o, null, 2));
  };
  const assertRun = (name: string, cfg: DevConfig, r: { log: RunLog; shop: { calls: Array<{ headers: Record<string, string> }> }; finalText: string }) => {
    const handles = [r.log.config!, ...r.log.tools.flatMap((t) => [t.intent!, t.result!])];
    check(r.log.tools.length === 2 && handles.every((h) => h?.status === 'submitted' && Number.isInteger(h.seq) && h.log_id === cfg.logId), `${name}：config＋2 工具 × intent／result 全部 submitted、有 seq`, JSON.stringify(handles.map((h) => [h?.status, h?.seq])));
    const expected = r.log.tools.map((t) => `${cfg.logId}/${t.intent!.seq}`);
    check(JSON.stringify(r.shop.calls.map((c) => c.headers['X-Attest-Seq'])) === JSON.stringify(expected), `${name}：商店 API 收到 X-Attest-Seq＝intent 收據（${expected.join('、')}）`);
    check(r.finalText.includes('500 元購物金'), `${name}：模型（錄製回應）最後回覆`, r.finalText);
  };
  const verifyRun = async (name: string, cfg: DevConfig, client: Parameters<typeof exportForVerifier>[1], records: Record<string, string>, dir: string) => {
    const files = await exportForVerifier(cfg, client, records, join(dir, 'out'));
    const v = verify(files);
    check(v.code === 0 && v.verdict === 'consistent', `${name}：驗證器結論「一致」exit 0（${files.length} 檔）`, `exit ${v.code} ${v.verdict} ${v.stdout.slice(-800)}`);
    const orig = files.find((f) => f.includes('issue_store_credit-intent.original')) ?? files.find((f) => f.endsWith('.original.json'))!;
    const bad = join(dir, 'tampered');
    mkdirSync(bad, { recursive: true });
    const bf = files.map((f) => {
      const t = join(bad, f.split('/').pop()!);
      if (f === orig) tamper(f, t);
      else copyFileSync(f, t);
      return t;
    });
    const vb = verify(bf);
    check(vb.code === 1 && vb.verdict === 'inconsistent', `${name}：竄改一份原文 → 驗證器「不一致」exit 1`, `exit ${vb.code} ${vb.verdict}`);
  };
  /** fail-closed：ledger 連不到 → 查訂單（fail-open）入佇列、發購物金（付款）被擋、商店 API 只被呼叫一次；恢復後補送、驗證一致 */
  const failClosed = async (name: string, runner: (cfg: DevConfig, store: string, opts: object) => Promise<{ client: any; shop: any; log: RunLog; finalText: string }>) => {
    const { cfg, dir } = await fresh(`${name}-down`);
    const store = join(dir, 'agent.sqlite');
    const r = await runner(cfg, store, { fetch: unreachableFetch, ledgerKeys: cfg.ledgerKeys });
    const [lookup, credit] = r.log.tools;
    check(r.log.config?.status === 'queued' && lookup?.ok === true && lookup.intent?.status === 'queued', `${name}（ledger 停機）：設定與查訂單 fail-open → 入佇列、照常執行`, JSON.stringify([r.log.config?.status, lookup?.intent?.status]));
    check(credit?.blocked === true && r.shop.calls.length === 1 && r.shop.calls[0].tool === 'lookup_order', `${name}（ledger 停機）：發購物金 fail-closed → 未執行（商店 API 只收到查訂單）`, JSON.stringify(r.shop.calls.map((c: any) => c.tool)));
    check(r.finalText.includes('轉請真人'), `${name}（ledger 停機）：模型收到「已擋下」並改口轉真人`, r.finalText);
    const depth = r.client.queueDepth();
    await r.client.close();
    // 恢復：同一原文庫重開、補送（依原順序，標 late_submission）
    const c2 = await openClient(cfg, store);
    try {
      const rep = await c2.flush();
      check(depth >= 4 && c2.queueDepth() === 0 && rep.sent >= 4, `${name}（恢復後）：佇列 ${depth} 筆依原順序補送完畢`, JSON.stringify(rep));
      const blockedIntent = c2.getRecord(credit!.intent?.record_hash ?? '') ?? null;
      const recs: Record<string, string> = { '00-config': r.log.config!.record_hash, '01-lookup-intent': lookup!.intent!.record_hash, '01-lookup-result': lookup!.result!.record_hash };
      const files = await exportForVerifier(cfg, c2, recs, join(dir, 'out'));
      const v = verify(files);
      check(v.code === 0 && v.verdict === 'consistent' && c2.getRecord(lookup!.intent!.record_hash)?.late_submission === true, `${name}（恢復後）：補送紀錄標 late_submission、驗證器「一致」`, `exit ${v.code} ${v.verdict}`);
      void blockedIntent;
    } finally {
      await c2.close();
    }
  };

  // ---------------------------------------------------------------- quickstart
  await test('quickstart', async () => {
    const { dir, cfgPath, cfg } = await fresh('quickstart');
    const q = await firstRecord(cfgPath, join(dir, 'out'), join(dir, 'agent.sqlite'));
    check([q.config, q.intent, q.result].every((h) => h.status === 'submitted') && q.intent.seq === q.config.seq! + 1, 'quickstart：三筆 submitted、seq 連號');
    const v = verify(q.files);
    check(v.code === 0 && v.verdict === 'consistent', 'quickstart：驗證器「一致」exit 0', `exit ${v.code} ${v.verdict}`);
    const bad = join(dir, 'out', '2-intent.original.json');
    tamper(bad, bad);
    const vb = verify(q.files);
    check(vb.code === 1 && vb.verdict === 'inconsistent', 'quickstart：竄改 intent 原文 → 「不一致」exit 1', `exit ${vb.code} ${vb.verdict}`);
    void cfg;
  });

  // ---------------------------------------------------------------- framework examples
  type Runner = (cfg: DevConfig, store: string, opts?: Parameters<typeof runAnthropicAgent>[2]) => ReturnType<typeof runLangGraphAgent>;
  const frameworks: Array<[string, Runner]> = [
    ['anthropic-tool-use', runAnthropicAgent],
    ['openai-agents', runOpenAIAgent],
    ['langgraph', runLangGraphAgent],
  ];
  for (const [name, runner] of frameworks) {
    await test(name, async () => {
      const { cfg, dir } = await fresh(name);
      const r = await runner(cfg, join(dir, 'agent.sqlite'));
      try {
        assertRun(name, cfg, r);
        await verifyRun(name, cfg, r.client, r.log.records(), dir);
      } finally {
        await r.client.close();
      }
    });
    await test(`${name}（fail-closed）`, () => failClosed(name, runner as any));
  }

  // ---------------------------------------------------------------- MCP: server／client 兩種掛法
  for (const mode of ['server', 'client'] as const) {
    await test(`mcp-${mode}`, async () => {
      const { cfg, dir } = await fresh(`mcp-${mode}`);
      const r = await runMcpAgent(cfg, { mode, agentStore: join(dir, 'agent.sqlite'), interceptorStore: join(dir, `ic-${mode}.sqlite`) });
      try {
        assertRun(`mcp-${mode}`, cfg, r);
        const rep = await reconcileReport(cfg);
        const mine = rep.items.filter((i: any) => i.sdk.some((s: any) => s.agent_id === cfg.agentId));
        check(mine.length === 4 && mine.every((i: any) => i.status === 'paired'), `mcp-${mode}：ADR Ledger 端對帳 2 工具 × intent／result 皆 paired（SDK 與攔截器兩路）`, JSON.stringify(mine.map((i: any) => i.status)));
        await waitForSth(cfg, r.icLedger, Object.values(r.interceptorRecords));
        await verifyRun(`mcp-${mode}（代理人 SDK）`, cfg, r.sdk, r.log.records(), join(dir, 'sdk'));
        const icFiles = await exportForVerifier(cfg, r.icLedger, r.interceptorRecords, join(dir, 'ic-out'));
        const v = verify(icFiles);
        check(v.code === 0 && v.verdict === 'consistent' && Object.keys(r.interceptorRecords).length === 5, `mcp-${mode}（攔截器）：設定＋4 筆，驗證器「一致」`, `exit ${v.code} ${v.verdict} n=${Object.keys(r.interceptorRecords).length}`);
      } finally {
        await r.close();
      }
    });
  }
  await test('mcp-server（攔截器連不到 ledger）', async () => {
    const { cfg, dir } = await fresh('mcp-down');
    const r = await runMcpAgent(cfg, { mode: 'server', agentStore: join(dir, 'agent.sqlite'), interceptorStore: join(dir, 'ic.sqlite'), interceptorLedgerOpts: { fetch: unreachableFetch } });
    try {
      const credit = r.log.tools[1];
      check(
        credit?.blocked === true && r.shop.calls.length === 1 && r.shop.calls[0]!.tool === 'lookup_order',
        'mcp-server（攔截器連不到 ledger）：付款工具被攔截器擋下（JSON-RPC -32050），商店 API 未收到發購物金',
        JSON.stringify(r.shop.calls.map((c) => c.tool)),
      );
      const res = r.sdk.exportOriginal(credit!.result!.record_hash).record;
      check(res.result_status === 'not_executed' && r.finalText.includes('轉請真人'), 'mcp-server（攔截器連不到 ledger）：代理人 SDK 記 result not_executed、模型改口轉真人', `${res.result_status} ${r.finalText}`);
    } finally {
      await r.close();
    }
  });

  // ---------------------------------------------------------------- 純 HTTP（curl）
  await test('http-curl', async () => {
    const { cfgPath, dir } = await fresh('http-curl');
    const out = join(dir, 'out');
    const p = await run('bash', [join(ROOT, 'examples/http-curl/run.sh'), cfgPath, out], { cwd: ROOT, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    const posts = (p.stdout.match(/POST \/v1\/records .* HTTP 201 {2}seq=\d+/g) ?? []).length;
    check(p.status === 0 && posts === 3 && p.stdout.includes('結論：一致'), 'http-curl：curl 送三筆 HTTP 201、取證明、驗證器「一致」exit 0', `exit ${p.status} posts=${posts}\n${p.stdout.slice(-600)}${p.stderr.slice(-600)}`);
    const orig = join(out, '2-intent.original.json');
    tamper(orig, orig);
    const v = spawnSync(process.execPath, [join(ROOT, 'tools/verifier/dist/adr-verify.mjs'), join(out, '1-config.original.json'), join(out, '1-config.bundle.json'), orig, join(out, '2-intent.bundle.json'), '--trust-key', fp, '--json'], { encoding: 'utf8' });
    check(v.status === 1 && JSON.parse(v.stdout).verdict === 'inconsistent', 'http-curl：竄改 intent 原文 → 「不一致」exit 1', `exit ${v.status}`);
    // 重送同一份信封：ADR Ledger 回 200 與同一份收據（冪等）
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as DevConfig;
    const env = readFileSync(join(out, '1-config.envelope.json'), 'utf8');
    const rr = await fetch(`${cfg.baseUrl}/v1/records`, { method: 'POST', headers: { authorization: `Bearer ${cfg.apiToken}`, 'content-type': 'application/json' }, body: env });
    const again = (await rr.json()) as { receipt: unknown };
    const first = JSON.parse(readFileSync(join(out, '1-config.receipt.json'), 'utf8'));
    check(rr.status === 200 && JSON.stringify(again.receipt) === JSON.stringify(first.receipt), 'http-curl：同一份信封重送 → HTTP 200、同一份收據', `HTTP ${rr.status}`);
  });

  // ---------------------------------------------------------------- Python（選用：需要裝了 anthropic 的 venv）
  const PY = process.env.ADRL_EXAMPLES_PYTHON ?? join(homedir(), '.cache/adr-ledger/venv-examples/bin/python');
  const pyTools = JSON.parse(readFileSync(join(ROOT, 'examples/python-anthropic/tools.json'), 'utf8'));
  check(JSON.stringify(pyTools) === JSON.stringify(TOOLS), 'python-anthropic：tools.json 與 TS 範例工具清單相同');
  const hasPy = existsSync(PY) && spawnSync(PY, ['-c', 'import anthropic, cryptography'], { encoding: 'utf8' }).status === 0;
  if (!hasPy) {
    console.log(`SKIP python-anthropic：找不到裝了 anthropic 的 Python（${PY}；設 ADRL_EXAMPLES_PYTHON，見 examples/python-anthropic/README.md）`);
  } else {
    await test('python-anthropic', async () => {
      const { cfgPath, dir } = await fresh('python');
      const out = join(dir, 'out');
      const p = await run(PY, [join(ROOT, 'examples/python-anthropic/agent.py'), cfgPath, out], { cwd: ROOT, env: { ...process.env, PYTHONPATH: join(ROOT, 'sdks/python/src') } });
      const ok = p.status === 0 && (p.stdout.match(/intent submitted seq=\d+ {2}result submitted seq=\d+/g) ?? []).length === 2;
      check(ok, 'python-anthropic：Python SDK 送件 2 工具 × intent／result submitted', `exit ${p.status}\n${p.stdout.slice(-500)}${p.stderr.slice(-1500)}`);
      const files = ['00-config', '01-lookup_order-intent', '01-lookup_order-result', '02-issue_store_credit-intent', '02-issue_store_credit-result'].flatMap((n) => [join(out, `${n}.original.json`), join(out, `${n}.bundle.json`)]);
      const v = verify(files);
      check(v.code === 0 && v.verdict === 'consistent', 'python-anthropic：驗證器「一致」exit 0', `exit ${v.code} ${v.verdict}`);
    });
  }

  check(outbound.length === 0, '全程沒有任何對外連線（只連 127.0.0.1）', outbound.join(', '));
} finally {
  const done = await dev.stop();
  rmSync(WORK, { recursive: true, force: true });
  console.log(`\n收拾：${done.length} 步（${done.join('、')}）；刪除 ${WORK}`);
}
console.log(`\nexamples：${passes} 通過、${fails} 失敗（${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
process.exitCode = fails ? 1 : 0;
setTimeout(() => process.exit(fails ? 1 : 0), 1500).unref();
