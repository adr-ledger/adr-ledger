import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SoftwareEd25519Signer, toB64url } from '@adr-ledger/core';
import { FakeLedger } from './fake-ledger/server.js';
import { LedgerClient, type LedgerClientOptions, type LedgerEvent } from '../src/index.js';

export const TOOLS = [
  { name: 'issue_store_credit', params: { customer_ref: 'string', amount: 'string' } },
  { name: 'send_email', params: { to: 'string', body: 'string' } },
  { name: 'delete_account', params: { customer_ref: 'string' } },
];
export const CAPTURE_POLICY = { record: 'all_tools', risk_tiers: [1, 2, 3] };

export interface Env {
  ledger: FakeLedger;
  apiUrl: string;
  tenant: { tenant_id: string; log_id: string; api_token: string };
  agent: { agent_id: string; key_id: string };
  secret: Uint8Array;
  dir: string;
  storePath: string;
  events: LedgerEvent[];
  options(extra?: Partial<LedgerClientOptions>): LedgerClientOptions;
  open(extra?: Partial<LedgerClientOptions>): Promise<LedgerClient>;
  cleanup(): Promise<void>;
}

export async function setup(): Promise<Env> {
  const ledger = new FakeLedger('tw');
  const { apiUrl } = await ledger.start();
  const tenant = ledger.createTenant();
  const signer = SoftwareEd25519Signer.generate('tmp');
  const secret = signer.exportSecret();
  const agent = ledger.registerAgent(tenant.tenant_id, toB64url(signer.publicKey));
  const dir = mkdtempSync(join(tmpdir(), 'adrl-sdk-ts-'));
  const storePath = join(dir, 'originals.sqlite');
  const events: LedgerEvent[] = [];
  const clients: LedgerClient[] = [];
  const env: Env = {
    ledger,
    apiUrl,
    tenant,
    agent,
    secret,
    dir,
    storePath,
    events,
    options: (extra = {}) => ({
      baseUrl: apiUrl,
      apiToken: tenant.api_token,
      tenantId: tenant.tenant_id,
      agentId: agent.agent_id,
      homeRegion: 'tw',
      signer: { keyId: agent.key_id, secretKey: secret },
      storePath,
      ledgerKeys: [{ key_id: ledger.aSigner.keyId, public_key: toB64url(ledger.aSigner.publicKey) }],
      timeoutMs: 800,
      syncRetries: 0,
      heartbeatIntervalMs: 0,
      flushIntervalMs: 0,
      onEvent: (e) => events.push(e),
      ...extra,
    }),
    open: async (extra = {}) => {
      const c = await LedgerClient.open(env.options(extra));
      clients.push(c);
      return c;
    },
    cleanup: async () => {
      for (const c of clients) await c.close();
      await ledger.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  ledger.setHangMs(2000);
  return env;
}

export async function configured(env: Env, extra: Partial<LedgerClientOptions> = {}): Promise<LedgerClient> {
  const c = await env.open(extra);
  await c.recordConfig({
    model_provider: 'example',
    model_id: 'example-model',
    model_version: '2026-12-01',
    system_prompt: 'You are a customer service agent. Never issue credit above 1000 TWD.',
    policy_doc: 'Store credit policy v12',
    tool_manifest: TOOLS,
    capture_policy: CAPTURE_POLICY,
    authorization_scope: { max_credit: '1000', currency: 'TWD' },
  });
  return c;
}

export const payIntent = {
  action_class: 'payment' as const,
  risk_tier: 3 as const,
  human_in_loop: 'none' as const,
  approval_kind: 'pre_approved_batch' as const,
  tool_name: 'issue_store_credit',
  parameters: { customer_ref: 'C-1029', amount: '500', currency: 'TWD' },
  amount: '500',
  currency: 'TWD',
  input_summary: '客戶：我的訂單延遲了，可以補償嗎？',
  trace_id: 'trace-0001',
};

export const mailIntent = {
  action_class: 'send_message' as const,
  risk_tier: 1 as const,
  human_in_loop: 'none' as const,
  approval_kind: 'none' as const,
  tool_name: 'send_email',
  parameters: { to: 'customer@example.com', body: '已為您補發 500 元購物金', temperature: 0.7 },
  trace_id: 'trace-0002',
};
