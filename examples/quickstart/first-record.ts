// 快速上手：送出第一筆（設定 → 動作前 intent → 動作後 result），匯出給驗證器。
//   終端機 1：npm run dev-ledger --prefix examples          # 寫出 examples/adrl-dev.json
//   終端機 2：npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json [輸出資料夾]
//            node tools/verifier/dist/adr-verify.mjs <輸出資料夾>/*.json --trust-key <adrl-dev.json 的 ledgerKeyFingerprint>
import { mkdirSync } from 'node:fs';
import { defaultOutDir, defaultStorePath, exportForVerifier, loadDevConfig, openClient, verifierHint } from '../_shared/kit.js';

export async function firstRecord(cfgPath: string | undefined, outDir: string, storePath?: string) {
  const cfg = loadDevConfig(cfgPath);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  // 1. 開 client：原文庫（SQLite）是你自己的證據正本——完整紀錄與每筆主秘密都只存在這裡
  const client = await openClient(cfg, storePath ?? defaultStorePath(cfg, 'agent', cfgPath));
  try {
    // 2. 設定紀錄：第一筆動作之前記一次（模型、提示詞、工具清單、授權範圍；全部只送雜湊）
    const config = await client.recordConfig({
      model_provider: 'example',
      model_id: 'scripted-model',
      system_prompt: '你是網路商店的 AI 客服。',
      tool_manifest: [{ name: 'send_email' }],
      capture_policy: { record: 'all_tools' },
    });
    // 3. 動作「前」：intent，同步拿到收據（seq）
    const intent = await client.recordIntent({
      action_class: 'send_message',
      risk_tier: 1,
      human_in_loop: 'none',
      approval_kind: 'none',
      tool_name: 'send_email',
      parameters: { to: 'customer-123', template: 'shipping_delay_apology' },
      trace_id: 'trace-001', // 同一件事的 intent 與 result 用同一個 trace（例如模型的 tool call id）
    });
    // 4. 執行動作，把收據編號帶進去（對方系統也會留下 seq）
    const headers = client.attestHeaders(intent);
    console.log('對外動作帶的標頭：', headers);
    // 5. 動作「後」：result（自動指向 intent）
    const result = await client.recordResult(intent, { result_status: 'success', result: { message_id: 'msg-001' }, trace_id: 'trace-001' });
    for (const [k, h] of Object.entries({ config, intent, result })) console.log(`${k.padEnd(6)} ${h.status}  seq=${h.seq}  ${h.record_hash}`);
    // 6. 匯出：原文包（完整紀錄＋鹽）＋證明包（收據、包含證明、簽章樹根）
    const files = await exportForVerifier(cfg, client, { '1-config': config.record_hash, '2-intent': intent.record_hash, '3-result': result.record_hash }, outDir);
    console.log(`\n已匯出 ${files.length} 個檔到 ${outDir}\n驗證：\n  ${verifierHint(outDir, cfg.ledgerKeyFingerprint)}`);
    return { config, intent, result, files, cfg };
  } finally {
    await client.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await firstRecord(process.argv[2], defaultOutDir('quickstart'));
}
