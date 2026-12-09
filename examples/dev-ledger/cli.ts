// 本機開發用 ADR Ledger：npm run dev-ledger --prefix examples [-- --port 8791 --out adrl-dev.json]
// 起本機 dev ledger（真服務或記憶體假服務，見 dev-ledger.ts），寫出 adrl-dev.json（0600），Ctrl-C／SIGTERM 收乾淨。
import { dirname, join, resolve } from 'node:path';
import { rmSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULT_DEV_PORT, startDevLedger, writeDevConfig, type DevLedger } from './dev-ledger.js';

const { values } = parseArgs({
  options: { port: { type: 'string', default: process.env.PORT ?? String(DEFAULT_DEV_PORT) }, out: { type: 'string', default: 'adrl-dev.json' } },
});
const port = Number(values.port);
if (port === 8790) {
  console.error('8790 是互動示範的埠，請改用其他埠（預設 8791）。');
  process.exit(64);
}
const out = resolve(values.out!);
let dev: DevLedger | undefined;
let stopping = false;
async function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  console.log('\n收拾中…');
  for (const d of (await dev?.stop()) ?? []) console.log(`  ✓ ${d}`);
  rmSync(out, { force: true });
  rmSync(join(dirname(out), '.adrl-stores'), { recursive: true, force: true }); // 輸出資料夾（adrl-*-out）留給你，自行刪除
  console.log(`  ✓ 刪除 ${out} 與 .adrl-stores/（本次各代理人的原文庫）`);
  console.log('已收乾淨。');
  // embedded-postgres keeps an async exit hook; give it a moment, then leave
  setTimeout(() => process.exit(code), 1500).unref();
}

try {
  dev = await startDevLedger({ port, log: (s) => console.log(`  ${s}`) });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.removeAllListeners(sig); // embedded-postgres installs its own; ours stops everything in order
    process.on(sig, () => void shutdown(0));
  }
  writeDevConfig(out, dev.config);
  const c = dev.config;
  console.log(`
ADR Ledger 本機開發伺服器：${dev.baseUrl}（${dev.backend === 'fake' ? '假服務' : '真服務'}，行程 PID ${process.pid}）
  租戶 ${c.tenantId}　日誌 ${c.logId}　代理人 ${c.agentId}（金鑰 ${c.keyId}）
  連線資訊已寫入 ${out}（0600，含代理人私鑰；停止時刪除）
  日誌金鑰：demo 金鑰（不具證據力），驗證器指紋 ${c.ledgerKeyFingerprint}

下一步（另開終端機，在 repo 根目錄）：
  npx tsx examples/quickstart/first-record.ts ${out}
  node tools/verifier/dist/adr-verify.mjs ${join(dirname(out), 'adrl-quickstart-out')}/*.json --trust-key ${c.ledgerKeyFingerprint}

Ctrl-C 停止（${dev.backend === 'fake' ? '假服務：記憶體資料隨之消失' : '並刪除資料庫'}）。`);
} catch (e) {
  console.error(`啟動失敗：${(e as Error).message}`);
  await shutdown(1);
}
