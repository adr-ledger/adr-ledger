#!/usr/bin/env node
// npm run build — builds every package in dependency order.
// (`npm run build --workspaces` runs alphabetically, so mcp-interceptor would compile before sdk/dist exists.)
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ORDER = [
  '@adr-ledger/core',
  '@adr-ledger/anchor-verify',
  '@adr-ledger/sdk',
  '@adr-ledger/mcp-interceptor',
  'tools/verifier', // not a workspace (MIT, stand-alone): dist/adr-verify.mjs + dist/adr-verify.html
];

const t0 = Date.now();
for (const ws of ORDER) {
  const t = Date.now();
  const argv = ws.startsWith('@') ? ['run', 'build', '--silent', '-w', ws] : ['run', 'build', '--silent', '--prefix', ws];
  const r = spawnSync('npm', argv, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) {
    console.error(`build ✗ ${ws} (exit ${r.status})`);
    process.exit(1);
  }
  console.log(`build ✓ ${ws} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
}
console.log(`build done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
