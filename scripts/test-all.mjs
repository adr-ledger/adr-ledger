#!/usr/bin/env node
// npm test — every test suite in this repository. Runs the build first (examples and the verifier CLI need dist/).
//   npm test                          # everything (Python is skipped with a notice if no suitable interpreter is found)
//   npm test -- --skip-build          # reuse existing dist/
//   npm test -- --only core,python    # selected suites: core, anchor-verify, sdk, mcp, verifier, examples, python
// Python: ADRL_PYTHON, else ./.venv/bin/python, else python3 — it needs `pip install -e "sdks/python[test]"`.
// Set ADRL_REQUIRE_PYTHON=1 (CI does) to fail instead of skipping when no interpreter is available.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const only = (() => {
  const i = args.indexOf('--only');
  return i >= 0 ? new Set(args[i + 1].split(',')) : null;
})();

function findPython() {
  const cands = [process.env.ADRL_PYTHON, join(ROOT, '.venv/bin/python'), 'python3'].filter(Boolean);
  for (const c of cands) {
    if (c.includes('/') && !existsSync(c)) continue;
    const r = spawnSync(c, ['-c', 'import adr_ledger, pytest, cryptography'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PYTHONPATH: join(ROOT, 'sdks/python/src') } });
    if (r.status === 0) return c;
  }
  return null;
}

const npmWs = (ws, script) => ['npm', ['run', script, '--silent', ...(ws.startsWith('@') ? ['-w', ws] : ['--prefix', ws])]];
const SUITES = [
  { id: 'core', name: 'packages/core', cmd: npmWs('@adr-ledger/core', 'test') },
  { id: 'anchor-verify', name: 'packages/anchor-verify', cmd: npmWs('@adr-ledger/anchor-verify', 'test') },
  { id: 'sdk', name: 'sdks/typescript', cmd: npmWs('@adr-ledger/sdk', 'test') },
  { id: 'mcp', name: 'packages/mcp-interceptor', cmd: npmWs('@adr-ledger/mcp-interceptor', 'test') },
  { id: 'verifier', name: 'tools/verifier', cmd: npmWs('tools/verifier', 'test') },
  { id: 'examples', name: 'examples (fake ledger)', cmd: ['node', ['examples/run-tests.mjs']], kind: 'passfail' },
  { id: 'python', name: 'sdks/python (pytest)', kind: 'pytest', python: true },
];

function run(cmd, argv, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env } });
    let out = '';
    const tee = (s) => (d) => {
      out += d;
      s.write(d);
    };
    p.stdout.on('data', tee(process.stdout));
    p.stderr.on('data', tee(process.stderr));
    p.on('close', (code) => resolve({ code, out }));
  });
}

function counts(kind, out) {
  if (kind === 'pytest') {
    const m = [...out.matchAll(/(\d+) (passed|failed|error|errors|skipped)/g)];
    const pick = (k) => m.filter((x) => x[2].startsWith(k)).reduce((a, x) => a + Number(x[1]), 0);
    return { passed: pick('passed'), failed: pick('failed') + pick('error'), skipped: pick('skipped') };
  }
  if (kind === 'passfail') {
    return { passed: (out.match(/^PASS /gm) ?? []).length, failed: (out.match(/^FAIL /gm) ?? []).length, skipped: (out.match(/^SKIP /gm) ?? []).length };
  }
  const line = out.split('\n').filter((l) => /^\s*Tests\s/.test(l)).pop() ?? '';
  const n = (re) => Number(line.match(re)?.[1] ?? 0);
  return { passed: n(/(\d+) passed/), failed: n(/(\d+) failed/), skipped: n(/(\d+) skipped/) };
}

if (!args.includes('--skip-build')) {
  const b = spawnSync('node', ['scripts/build-all.mjs'], { cwd: ROOT, stdio: 'inherit' });
  if (b.status !== 0) process.exit(1);
}

const rows = [];
for (const s of SUITES) {
  if (only && !only.has(s.id)) continue;
  console.log(`\n━━━━ ${s.name} ━━━━`);
  const t = Date.now();
  let cmd = s.cmd;
  if (s.python) {
    const py = findPython();
    if (!py) {
      const msg = 'no Python with adr_ledger + pytest + cryptography (python3 -m venv .venv && .venv/bin/pip install -e "sdks/python[test]")';
      if (process.env.ADRL_REQUIRE_PYTHON === '1') {
        rows.push({ ...s, code: 1, passed: 0, failed: 1, skipped: 0, secs: 0 });
        console.log(`FAIL ${msg}`);
      } else {
        rows.push({ ...s, code: 0, passed: 0, failed: 0, skipped: 1, secs: 0, note: 'skipped: ' + msg });
        console.log(`SKIP ${msg}`);
      }
      continue;
    }
    cmd = [py, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'sdks/python/tests']];
  }
  const { code, out } = await run(cmd[0], cmd[1], s.python ? { PYTHONPATH: join(ROOT, 'sdks/python/src') } : {});
  rows.push({ ...s, code, ...counts(s.kind, out), secs: (Date.now() - t) / 1000 });
}

console.log('\n══════ test results ══════');
let tp = 0;
let tf = 0;
for (const r of rows) {
  const ok = r.code === 0 && r.failed === 0;
  tp += r.passed;
  tf += r.failed + (r.code !== 0 && r.failed === 0 ? 1 : 0);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(30)} ${String(r.passed).padStart(4)} passed  ${String(r.failed).padStart(3)} failed${r.skipped ? `  ${r.skipped} skipped` : ''}  ${r.secs.toFixed(0)} s${r.code !== 0 ? `  exit ${r.code}` : ''}${r.note ? `  (${r.note})` : ''}`);
}
console.log(`total ${tp} passed, ${tf} failed`);
process.exit(rows.every((r) => r.code === 0 && r.failed === 0) ? 0 : 1);
