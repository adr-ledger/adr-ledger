// 本機開發用 ADR Ledger（examples／快速上手共用）。兩種後端，介面相同（adrl-dev/1）：
//   fake — 假服務（sdks/typescript/test/fake-ledger）：記憶體、免資料庫；依 openapi 收件、真 Ed25519 收據與 STH、
//          RFC 6962 證明、兩條寫入路徑對帳報表（簡化版）。開源版只有這個後端。
//   real — 真的 ADR Ledger 服務＋拋棄式 PostgreSQL（real-backend.ts，需要服務端原始碼）。
// 預設 auto：有 real-backend.ts 就用 real，否則 fake；可用 ADRL_DEV_BACKEND=fake|real 或 startDevLedger({ backend }) 指定。
// 兩者都用公開的 demo 日誌金鑰簽章：不具證據力。要對正式服務送件，請改用 ADR Ledger 帳戶的 API token 與 base URL。
import { chmodSync, writeFileSync } from 'node:fs';
import { sha256, utf8 } from '@adr-ledger/core';

/** 公開字串衍生的 demo 日誌金鑰（與 demo／驗證器內建清單相同）：任何人都能用它簽，不具證據力。 */
export const DEV_LOG_KEY_ID = 'adrl-tw-demo';
export const DEV_LOG_SECRET = sha256(utf8('adr-ledger demo log key'));
export const DEFAULT_DEV_PORT = 8791;

export interface DevAgent {
  agentId: string;
  keyId: string;
  /** Ed25519 私鑰（32 bytes，base64url） */
  secretKey: string;
}

/** adrl-dev.json 的內容（格式 adrl-dev/1）。 */
export interface DevConfig extends DevAgent {
  format: 'adrl-dev/1';
  note: string;
  baseUrl: string;
  apiToken: string;
  tenantId: string;
  logId: string;
  homeRegion: 'tw';
  /** 釘選的日誌公鑰（LedgerClient.open 的 ledgerKeys） */
  ledgerKeys: Array<{ key_id: string; public_key: string }>;
  /** 驗證器 --trust-key 用的指紋（demo 金鑰） */
  ledgerKeyFingerprint: string;
  /** 第二寫入路徑：MCP 攔截器自己的代理人與金鑰（writer_kind=mcp_interceptor） */
  interceptor: DevAgent;
  /** 純 HTTP（curl）範例用的代理人：該範例自己維護鏈頭，與 SDK 原文庫分開，所以用另一個身分 */
  httpAgent: DevAgent;
  /** 租戶對帳金鑰（base64url，32 bytes）：只在客戶端，ADR Ledger 不持有；租戶已開 allow_reconcile_tag */
  reconcileKey: string;
}

export interface DevLedger {
  config: DevConfig;
  baseUrl: string;
  port: number;
  /** 立即對所有日誌簽 STH（背景每 500 ms 也會簽；測試要確定性時呼叫） */
  publishSth(): Promise<void>;
  /** 用 admin API 再建一個代理人（同租戶）；writerKind='mcp_interceptor' 標為第二寫入路徑 */
  newAgent(label: string, writerKind?: 'mcp_interceptor'): Promise<DevAgent>;
  /** real＝ADR Ledger 服務＋PostgreSQL（只在私有 repo）；fake＝假服務（記憶體，見 fake-backend.ts） */
  backend: 'real' | 'fake';
  pids: { runner: number; postmaster: number | undefined };
  stop(): Promise<string[]>;
}

export interface StartOptions {
  port?: number;
  log?: (s: string) => void;
  label?: string;
  backend?: 'auto' | 'real' | 'fake';
}

export async function startDevLedger(o: StartOptions = {}): Promise<DevLedger> {
  const want = o.backend ?? (process.env.ADRL_DEV_BACKEND as StartOptions['backend']) ?? 'auto';
  if (want !== 'fake') {
    // 以變數指定模組：開源版沒有 real-backend.ts，型別檢查與載入都不能依賴它
    const realModule = './real-backend.js';
    let real: { startRealDevLedger(o: StartOptions): Promise<DevLedger> } | undefined;
    try {
      real = (await import(realModule)) as typeof real;
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' && String((e as Error).message).includes('real-backend');
      if (want === 'real' || !missing) throw new Error(`real 後端無法載入${missing ? '（開源版不含 ADR Ledger 服務端）' : ''}：${(e as Error).message}`);
    }
    if (real) return real.startRealDevLedger(o);
  }
  const { startFakeDevLedger } = await import('./fake-backend.js');
  return startFakeDevLedger(o);
}

/** 以 0600 寫出 adrl-dev.json（含代理人私鑰）。 */
export function writeDevConfig(path: string, cfg: DevConfig): void {
  writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}
