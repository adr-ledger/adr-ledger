// 範例共用：讀 adrl-dev.json、開 LedgerClient、匯出原文＋證明包、呼叫開源驗證器 CLI。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromB64url } from '@adr-ledger/core';
import { LedgerClient, type LedgerClientOptions } from '@adr-ledger/sdk';
import type { DevConfig } from '../dev-ledger/dev-ledger.js';

export type { DevConfig };
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const VERIFIER = join(ROOT, 'tools/verifier/dist/adr-verify.mjs');

/** 讀 adrl-dev.json（第一個 CLI 參數、ADRL_DEV_CONFIG，或目前目錄的 adrl-dev.json）。 */
export function loadDevConfig(path = process.argv[2] ?? process.env.ADRL_DEV_CONFIG ?? 'adrl-dev.json'): DevConfig {
  const c = JSON.parse(readFileSync(path, 'utf8')) as DevConfig;
  if (c.format !== 'adrl-dev/1') throw new Error(`${path} 不是 adrl-dev/1 格式（先執行 npm run dev-ledger --prefix examples）`);
  return c;
}

/**
 * 原文庫路徑：同一個代理人身分固定用同一個檔（鏈頭在裡面），所以依 agent_id 放在 adrl-dev.json 旁的 .adrl-stores/。
 * 換一個檔＝從頭開新鏈，ledger 會在收據標 chain.fork（同代理人兩個起點）。dev ledger 停止時一併刪除。
 */
export function defaultStorePath(cfg: DevConfig, who: 'agent' | 'interceptor' = 'agent', cfgPath = process.argv[2] ?? process.env.ADRL_DEV_CONFIG ?? 'adrl-dev.json'): string {
  const dir = join(dirname(resolve(cfgPath)), '.adrl-stores');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${(who === 'agent' ? cfg : cfg.interceptor).agentId}.sqlite`);
}

/**
 * 開一個 LedgerClient。who='agent'：代理人自己的身分；'interceptor'：MCP 攔截器的第二身分（另一把金鑰、另一個原文庫）。
 * 範例關掉背景心跳與補送計時器，讓輸出固定；正式環境保留預設（心跳 60 秒、補送 5 秒）。
 */
export function openClient(cfg: DevConfig, storePath: string, extra: Partial<LedgerClientOptions> & { who?: 'agent' | 'interceptor' } = {}) {
  const { who = 'agent', ...rest } = extra;
  const id = who === 'agent' ? cfg : cfg.interceptor;
  return LedgerClient.open({
    baseUrl: cfg.baseUrl,
    apiToken: cfg.apiToken,
    tenantId: cfg.tenantId,
    agentId: id.agentId,
    homeRegion: cfg.homeRegion,
    signer: { keyId: id.keyId, secretKey: fromB64url(id.secretKey) },
    storePath,
    ledgerKeys: cfg.ledgerKeys,
    heartbeatIntervalMs: 0,
    flushIntervalMs: 0,
    timeoutMs: 3000,
    ...rest,
  });
}

/** 取證明包；日誌每 500 ms 簽一次 STH，剛送出的紀錄可能還沒被涵蓋，最多重試約 5 秒。 */
export async function fetchProofBundleWithRetry(client: LedgerClient, recordHash: string): Promise<Record<string, unknown>> {
  let last: unknown;
  for (let i = 0; i < 25; i++) {
    try {
      return await client.fetchProofBundle(recordHash);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw last;
}

/**
 * 等到日誌最新的簽章樹根（STH）涵蓋這幾筆再取證明包：同一批證明包用同一個 STH，驗證器的跨證明包比對才連得起來
 * （SDK 的證明包不附一致性證明；分批取到不同大小的 STH 時，驗證器會標「未驗（無一致性證明相連）」）。
 */
export async function waitForSth(cfg: Pick<DevConfig, 'baseUrl' | 'apiToken'>, client: LedgerClient, hashes: string[]): Promise<void> {
  const rows = hashes.map((h) => client.getRecord(h)).filter((r) => r?.log_id != null && r.seq != null);
  if (!rows.length) return;
  const need = Math.max(...rows.map((r) => r!.seq!)) + 1;
  const logId = rows[0]!.log_id!;
  for (let i = 0; i < 50; i++) {
    const r = await fetch(`${cfg.baseUrl}/v1/logs/${logId}/sth`, { headers: { authorization: `Bearer ${cfg.apiToken}` } });
    if (r.ok && ((await r.json()) as { sth: { payload: { tree_size: number } } }).sth.payload.tree_size >= need) return;
    await new Promise((res) => setTimeout(res, 100));
  }
}

/**
 * 每筆寫 <名稱>.original.json（原文包：完整紀錄＋鹽，m 不匯出）與 <名稱>.bundle.json（證明包）。
 * 這兩份就是出事時交給對方、法院或鑑定人的東西；驗證器只需要它們。
 */
export async function exportForVerifier(cfg: Pick<DevConfig, 'baseUrl' | 'apiToken'>, client: LedgerClient, records: Record<string, string>, dir: string): Promise<string[]> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await waitForSth(cfg, client, Object.values(records));
  const files: string[] = [];
  for (const [name, h] of Object.entries(records)) {
    const o = join(dir, `${name}.original.json`);
    const b = join(dir, `${name}.bundle.json`);
    writeFileSync(o, JSON.stringify(client.exportOriginal(h), null, 2) + '\n', { mode: 0o600 });
    writeFileSync(b, JSON.stringify(await fetchProofBundleWithRetry(client, h), null, 2) + '\n', { mode: 0o600 });
    files.push(o, b);
  }
  return files;
}

export interface VerifierRun {
  code: number | null;
  /** consistent｜inconsistent｜unverifiable */
  verdict: string | undefined;
  stdout: string;
}

/** 開源驗證器 CLI（tools/verifier/dist/adr-verify.mjs，完全離線）。dev ledger 用 demo 金鑰，須以 --trust-key 明示。 */
export function runVerifier(files: string[], trustKey: string): VerifierRun {
  const r = spawnSync(process.execPath, [VERIFIER, ...files, '--trust-key', trustKey, '--json'], { encoding: 'utf8' });
  let verdict: string | undefined;
  try {
    verdict = JSON.parse(r.stdout).verdict;
  } catch {
    /* usage error: no JSON */
  }
  return { code: r.status, verdict, stdout: r.stdout + r.stderr };
}

/** 範例輸出資料夾：預設放在 adrl-dev.json 旁（examples/adrl-<名稱>-out/，已在 .gitignore）。 */
export function defaultOutDir(name: string, cfgPath = process.argv[2] ?? process.env.ADRL_DEV_CONFIG ?? 'adrl-dev.json'): string {
  const given = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined;
  return resolve(given ?? join(dirname(resolve(cfgPath)), `adrl-${name}-out`));
}

/** 給 CLI 用：印出可複製的驗證指令。 */
export function verifierHint(dir: string, fp: string): string {
  return `node tools/verifier/dist/adr-verify.mjs ${dir}/*.json --trust-key ${fp}`;
}
