// 本機開發用 ADR Ledger 的「假服務」後端：sdks/typescript/test/fake-ledger 的 FakeLedger（記憶體，免資料庫）。
// 依 openapi 收件與驗證順序、以 demo 日誌金鑰簽真 Ed25519 收據與 STH、RFC 6962 包含／一致性證明、
// 兩條寫入路徑對帳報表（簡化版）。只綁 127.0.0.1，不連外網、不錨定。不具證據力，只供開發與測試。
import { randomBytes } from 'node:crypto';
import { SoftwareEd25519Signer, keyFingerprint, toB64url } from '@adr-ledger/core';
import { FakeLedger } from '../../sdks/typescript/test/fake-ledger/server.js';
import { DEFAULT_DEV_PORT, DEV_LOG_KEY_ID, DEV_LOG_SECRET, type DevAgent, type DevConfig, type DevLedger, type StartOptions } from './dev-ledger.js';

export async function startFakeDevLedger(o: StartOptions = {}): Promise<DevLedger> {
  const log = o.log ?? (() => {});
  const signer = new SoftwareEd25519Signer(DEV_LOG_KEY_ID, DEV_LOG_SECRET);
  const f = new FakeLedger('tw', { signer });
  const { apiUrl } = await f.start(o.port ?? DEFAULT_DEV_PORT);
  log(`假服務（記憶體）啟動於 ${apiUrl}`);
  const port = Number(new URL(apiUrl).port);
  const admin = async (path: string, body: object) => {
    const r = await fetch(apiUrl + path, { method: 'POST', headers: { authorization: `Bearer ${f.adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status >= 300) throw new Error(`POST ${path} → ${r.status} ${(await r.text()).slice(0, 300)}`);
    return (await r.json()) as Record<string, any>;
  };
  try {
    const tenant = await admin('/v1/admin/tenants', { label: '本機開發租戶（範例）' });
    await admin(`/v1/admin/tenants/${tenant.tenant_id}/reconcile`, { allow_reconcile_tag: true });
    const newAgent = async (label: string, writerKind?: 'mcp_interceptor'): Promise<DevAgent> => {
      const k = SoftwareEd25519Signer.generate('tmp');
      const a = await admin(`/v1/admin/tenants/${tenant.tenant_id}/agents`, { public_key: toB64url(k.publicKey), label });
      if (writerKind) await admin(`/v1/admin/agents/${a.agent_id}/writer-kind`, { writer_kind: writerKind });
      return { agentId: a.agent_id, keyId: a.key_id, secretKey: toB64url(k.exportSecret()) };
    };
    const agent = await newAgent('範例代理人（本機開發）');
    const interceptor = await newAgent('MCP 攔截器（本機開發）', 'mcp_interceptor');
    const httpAgent = await newAgent('純 HTTP 範例代理人（本機開發）');
    const config: DevConfig = {
      format: 'adrl-dev/1',
      note: '本機開發用假服務：demo 日誌金鑰、資料只在記憶體，不具證據力；停止即消失。Local development fake ledger — demo log key, in-memory only, not evidence.',
      baseUrl: apiUrl,
      apiToken: tenant.api_token,
      tenantId: tenant.tenant_id,
      logId: tenant.log_id,
      homeRegion: 'tw',
      ...agent,
      ledgerKeys: [{ key_id: signer.keyId, public_key: toB64url(signer.publicKey) }],
      ledgerKeyFingerprint: keyFingerprint(signer.publicKey),
      interceptor,
      httpAgent,
      reconcileKey: toB64url(randomBytes(32)),
    };
    return {
      config,
      baseUrl: apiUrl,
      port,
      publishSth: async () => {}, // 假服務每次查詢即時簽目前樹大小的 STH
      newAgent,
      backend: 'fake',
      pids: { runner: process.pid, postmaster: undefined },
      stop: async () => {
        await f.stop();
        return ['關閉假服務（記憶體資料一併消失）'];
      },
    };
  } catch (e) {
    await f.stop();
    throw e;
  }
}
