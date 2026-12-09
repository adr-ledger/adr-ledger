#!/usr/bin/env node
// Pre-publication scan for the open-source tree. Any hit -> exit 1.
//
//   node scripts/oss/scan.mjs [dir]                       # generic rules only (what public CI runs)
//   node scripts/oss/scan.mjs [dir] --config <rules.json> # plus extra rules kept outside the public tree
//   node scripts/oss/scan.mjs [dir] --list                # print every hit, including allowed ones
//
// Generic rules: private keys (PEM, raw 32-byte hex / base64url secrets), API tokens, .env files,
// absolute home-directory paths, and references to paths that do not exist in this tree.
// A raw key is allowed only when the file says it is a demo / test key (the word "demo" or "test"
// appears within 3 lines, or the file is under a test/ or tests/ directory and contains "demo").
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && args[i - 1] !== '--list'));
const ROOT = resolve(positional[0] ?? process.cwd());
const LIST = args.includes('--list');

const BINARY = new Set(['.png', '.ico', '.jpg', '.jpeg', '.gif', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.cer', '.crt', '.der', '.tsq', '.tsr', '.tst', '.ots', '.sqlite', '.tgz', '.whl']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '__pycache__', '.pytest_cache', 'build', '.venv', 'venv']);

/** Generic rules (safe to publish). `scope`: 'line' (default) or 'path' (matched against the relative path). */
const GENERIC = [
  { id: 'pem-private-key', re: /-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----/ },
  { id: 'adrl-api-token', re: /\badrl_[tcsv]_[A-Za-z0-9_-]{16,}/ },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/ },
  { id: 'openai-key', re: /\bsk-(proj-)?[A-Za-z0-9]{32,}/ },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { id: 'slack-token', re: /\bxox[abpr]-[A-Za-z0-9-]{10,}/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  {
    id: 'raw-secret-key',
    re: /(secret|private|priv_?key|seed)[A-Za-z_]*["']?\s*[:=]\s*["'`]?([0-9a-fA-F]{64}|[A-Za-z0-9_-]{43})["'`]?(?![A-Za-z0-9_-])/i,
    allowNearby: /\b(demo|test|tests|example|fixture|placeholder|vector|vectors|RFC ?\d{4})\b|示範|測試/i,
  },
  { id: 'dotenv-file', scope: 'path', re: /(^|\/)\.env(\.(?!example$)[^/]+)?$/ },
  { id: 'key-file', scope: 'path', re: /\.(pem|key|p12|pfx)$/ },
  { id: 'home-path', re: /\/home\/[a-z_][a-z0-9_-]*\/|\/Users\/[A-Za-z][^/\s]*\/|\/mnt\/[a-z]\/Users\/|[A-Z]:\\\\Users\\\\/ },
];

/** 設定檔的逐行豁免：{file, contains, why} */
const EXTRA_ALLOW = [];
async function loadExtra() {
  const p = opt('--config');
  if (!p) return [];
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  EXTRA_ALLOW.push(...(cfg.allow ?? []));
  const out = (cfg.rules ?? []).map((r) => ({ ...r, re: new RegExp(r.re, r.flags ?? ''), allowNearby: r.allowNearby ? new RegExp(r.allowNearby, 'i') : undefined, files: r.files ? new RegExp(r.files) : undefined }));
  // Reuse regex lists exported by other scripts (module path relative to the config file).
  for (const imp of cfg.importPatterns ?? []) {
    const mod = await import(new URL(imp.module, `file://${resolve(p)}`).href);
    mod[imp.export].forEach((re, i) => out.push({ id: `${imp.id}#${i}`, re }));
  }
  return out;
}

/** Repo-relative paths mentioned in text that must exist in this tree (catches links to private files). */
const PATH_REF = /(?<![\w./-])((?:services|infra|demo|site|brand|docs|packages|sdks|tools|examples|scripts)\/[A-Za-z0-9_.\-/]*[A-Za-z0-9_])/g;
const MISSING_ALLOW = [/^tools\/(call|list)$/, /^examples\/(adrl-|\.adrl-|node_modules)/, /^docs\/guide\//, /^sdks\/python\/(build|dist)/, /\/dist\//, /\/node_modules\//, /\*\*/, /\{/];

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    if (SKIP_DIRS.has(f)) continue;
    const p = join(dir, f);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const rules = [...GENERIC, ...(await loadExtra())];
const hits = [];
const files = walk(ROOT);
/** 樹內所有檔案與目錄（相對路徑） */
const ALL_PATHS = new Set();
for (const f of files) {
  const parts = relative(ROOT, f).split(/[\\/]/);
  for (let i = 1; i <= parts.length; i++) ALL_PATHS.add(parts.slice(0, i).join('/'));
}
for (const f of files) {
  const rel = relative(ROOT, f).split('\\').join('/');
  if (f === SELF) continue;
  for (const r of rules.filter((x) => x.scope === 'path')) if (r.re.test(rel)) hits.push({ rule: r.id, file: rel, line: 0, text: rel });
  if (BINARY.has(extname(f).toLowerCase())) continue;
  if (rel.endsWith('package-lock.json')) continue; // generated by npm; registry URLs + integrity hashes only
  const st = statSync(f);
  if (st.size > 4 << 20) continue;
  const lines = readFileSync(f, 'utf8').split('\n');
  const lineRules = rules.filter((r) => r.scope !== 'path' && (!r.files || r.files.test(rel)));
  lines.forEach((line, i) => {
    if (line.length > 4000) return; // minified bundle / embedded data
    for (const r of lineRules) {
      if (!r.re.test(line)) continue;
      const near = lines.slice(Math.max(0, i - 3), i + 4).join('\n');
      // 測試向量與測試檔（路徑即標示）或鄰近 3 行標明 demo／test／vector 者允許
      const allowed =
        !!(r.allowNearby && (r.allowNearby.test(near) || /(^|\/)(tests?|test-vectors|testdata)\//.test(rel))) ||
        EXTRA_ALLOW.some((a) => a.file === rel && line.includes(a.contains));
      hits.push({ rule: r.id, file: rel, line: i + 1, text: line.trim().slice(0, 160), allowed });
    }
    if (opt('--no-path-check') === undefined && !args.includes('--no-path-check')) {
      for (const m of line.matchAll(PATH_REF)) {
        const ref = m[1].replace(/[.)]+$/, '');
        if (/^[-.]?[*{<]/.test(line.slice(m.index + m[0].length))) continue; // glob（examples/adrl-*-out、record.*.schema.json）
        if (MISSING_ALLOW.some((re) => re.test(ref))) continue;
        if (ALL_PATHS.has(ref) || [...ALL_PATHS].some((p) => p.endsWith('/' + ref))) continue; // 相對某子目錄的寫法
        // 相對 repo 根、檔案所在目錄、或所屬套件根（最近的 package.json／pyproject.toml）皆可
        const pkgRoots = [];
        for (let d = dirname(f); d.startsWith(ROOT); d = dirname(d)) {
          if (existsSync(join(d, 'package.json')) || existsSync(join(d, 'pyproject.toml'))) pkgRoots.push(d);
          if (d === ROOT) break;
        }
        const candidates = [join(ROOT, ref), join(dirname(f), ref), ...pkgRoots.flatMap((d) => [join(d, ref), join(d, 'examples', ref)])];
        if (!candidates.some((c) => existsSync(c))) hits.push({ rule: 'missing-path', file: rel, line: i + 1, text: ref });
      }
    }
  });
}

const bad = hits.filter((h) => !h.allowed);
for (const h of hits) if (LIST || !h.allowed) console.log(`${h.allowed ? 'ALLOW' : 'FAIL '} [${h.rule}] ${h.file}:${h.line}  ${h.text}`);
const byRule = {};
for (const h of bad) byRule[h.rule] = (byRule[h.rule] ?? 0) + 1;
console.log(`${bad.length ? 'FAIL' : 'PASS'} oss scan: ${files.length} files, ${rules.length} rules, ${bad.length} hit(s)${bad.length ? ' ' + JSON.stringify(byRule) : ''}${hits.length - bad.length ? `, ${hits.length - bad.length} allowed` : ''}`);
process.exit(bad.length ? 1 : 0);
