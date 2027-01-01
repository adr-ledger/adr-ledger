#!/usr/bin/env node
// 範例測試入口：node examples/run-tests.mjs（或 npm test --prefix examples）。每項印 PASS／FAIL／SKIP。
// 需要 repo 根目錄已 npm install＋npm run build:all（驗證器 dist、各套件 dist）。examples/ 不是 workspace，
// 有自己的 package-lock.json；缺 node_modules 時自動 npm ci --prefix examples（框架套件：@openai/agents、openai、@anthropic-ai/sdk、@langchain/*、ai）。
// 全程離線：框架 SDK 換上錄製回應，測試行程內攔截任何非 127.0.0.1 的 fetch。dev ledger 後端見 dev-ledger/dev-ledger.ts
// （ADRL_DEV_BACKEND=fake|real）；真服務的 embedded PostgreSQL 結束時停止並刪除，中斷後執行 npm run test-pg:cleanup。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EX = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(EX, '..');
if (!existsSync(join(EX, 'node_modules', '@openai', 'agents')) || !existsSync(join(EX, 'node_modules', 'ai', 'package.json'))) {
  console.log('examples/node_modules 不存在或缺套件（lockfile 更新）→ npm ci --prefix examples');
  const r = spawnSync('npm', ['ci', '--prefix', EX, '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    console.log('FAIL npm ci --prefix examples');
    process.exit(1);
  }
}
if (!existsSync(join(ROOT, 'tools/verifier/dist/adr-verify.mjs'))) {
  console.log('FAIL 驗證器未建置：先在 repo 根目錄執行 npm run build:all');
  process.exit(1);
}
const r = spawnSync(process.execPath, ['--import', 'tsx', join(EX, 'test/run.ts')], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
process.exit(r.status ?? 1);
