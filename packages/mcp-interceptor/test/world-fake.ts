// Test world on the in-memory fake ledger (sdks/typescript/test/fake-ledger): the agent's SDK client, the
// interceptor's own client, and an MCP server reached through one of three placements. Same shape as world.ts
// (which runs against the real service); outages are simulated by the fake's fault injection (HTTP 503).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { SoftwareEd25519Signer, toB64url } from '@adr-ledger/core';
import { LedgerClient, type LedgerClientOptions } from '@adr-ledger/sdk';
import { FakeLedger } from '../../../sdks/typescript/test/fake-ledger/server.js';
import {
  bridgeTransports,
  interceptClient,
  interceptServer,
  McpLedgerInterceptor,
  reconcileFieldsForCall,
  reconcileFieldsForOutcome,
  TRACE_META_KEY,
  withReconcile,
  type InterceptorEvent,
  type InterceptorPosition,
  type McpInterceptorOptions,
} from '../src/index.js';

export const RECONCILE_KEY = new Uint8Array(32).map((_, i) => 200 - i);
export const TOOL_TABLE = { issue_coupon: 'payment', send_email: 'send_message', lookup_order: 'read_personal_data' } as const;

export interface ToolServer {
  server: Server;
  executed: Map<string, number>;
  /** Next response for this tool name is delayed (ms). */
  delay: Map<string, number>;
}

export function makeToolServer(): ToolServer {
  const executed = new Map<string, number>();
  const delay = new Map<string, number>();
  const server = new Server({ name: 'shop-tools', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ['issue_coupon', 'send_email', 'lookup_order', 'rpc_error_tool', 'tool_error'].map((name) => ({ name, inputSchema: { type: 'object' as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const { name, arguments: args = {} } = req.params;
    const d = delay.get(name) ?? (typeof args.delay_ms === 'number' ? args.delay_ms : 0);
    if (d) await new Promise((r) => setTimeout(r, d));
    executed.set(name, (executed.get(name) ?? 0) + 1);
    switch (name) {
      case 'issue_coupon':
        return { content: [{ type: 'text', text: `coupon issued: ${String(args.amount)} TWD to ${String(args.customer_ref)}` }], structuredContent: { coupon_id: `CP-${executed.get(name)}`, amount: String(args.amount) } };
      case 'send_email':
        return { content: [{ type: 'text', text: 'queued' }] };
      case 'lookup_order':
        return { content: [{ type: 'text', text: `order ${String(args.order_id)}: shipped` }] };
      case 'rpc_error_tool':
        throw new McpError(-32602, 'invalid coupon campaign', { campaign: args.campaign });
      case 'tool_error':
        return { content: [{ type: 'text', text: 'coupon service quota exceeded' }], isError: true };
      default:
        throw new McpError(-32602, `Tool ${name} not found`);
    }
  });
  return { server, executed, delay };
}

export interface FakeWorld {
  fake: FakeLedger;
  baseUrl: string;
  tenant: { tenant_id: string; log_id: string; api_token: string };
  sdk: LedgerClient;
  icLedger: LedgerClient;
  ic: McpLedgerInterceptor;
  events: InterceptorEvent[];
  tools: ToolServer;
  client: Client;
  plainClient: () => Promise<Client>;
  sdkStore: string;
  icStore: string;
  sdkAgent: string;
  icAgent: string;
  /** Ledger unavailable: every POST answers 503 until restore(). */
  cut(): void;
  restore(): void;
  agentCall(trace: string, name: string, args: Record<string, unknown>, opts?: { recordArgs?: Record<string, unknown>; via?: Client }): Promise<CallToolResult>;
  report(q?: string): Promise<any>;
  close(): Promise<void>;
}

let shared: { fake: FakeLedger; baseUrl: string; dir: string } | undefined;

export async function sharedFake() {
  if (!shared) {
    const fake = new FakeLedger('tw');
    const { apiUrl } = await fake.start();
    shared = { fake, baseUrl: apiUrl, dir: mkdtempSync(join(tmpdir(), 'adrl-mcp-ic-fake-')) };
  }
  return shared;
}

export async function closeSharedFake() {
  if (!shared) return;
  await shared.fake.stop();
  rmSync(shared.dir, { recursive: true, force: true });
  shared = undefined;
}

async function admin(baseUrl: string, fake: FakeLedger, path: string, body: object) {
  const r = await fetch(baseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${fake.adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (r.status >= 300) throw new Error(`${path} ${r.status} ${await r.text()}`);
  return (await r.json()) as any;
}

export async function makeFakeWorld(
  position: InterceptorPosition,
  opts: {
    enableReconcile?: boolean;
    reconcileKey?: Uint8Array | null;
    ledgerOpts?: Partial<LedgerClientOptions>;
    icOpts?: Partial<Pick<McpInterceptorOptions, 'tools' | 'unclassifiedPolicy'>>;
  } = {},
): Promise<FakeWorld> {
  const { fake, baseUrl, dir } = await sharedFake();
  const tenant = fake.createTenant({ allow_reconcile_tag: opts.enableReconcile !== false });
  const key = opts.reconcileKey === null ? undefined : (opts.reconcileKey ?? RECONCILE_KEY);
  const registerAgent = async (writerKind: 'sdk' | 'mcp_interceptor') => {
    const k = SoftwareEd25519Signer.generate('x');
    const { agent_id, key_id } = fake.registerAgent(tenant.tenant_id, toB64url(k.publicKey));
    if (writerKind !== 'sdk') await admin(baseUrl, fake, `/v1/admin/agents/${agent_id}/writer-kind`, { writer_kind: writerKind });
    return { agent_id, key_id, secret: k.exportSecret() };
  };
  const sa = await registerAgent('sdk');
  const ia = await registerAgent('mcp_interceptor');
  const common = (a: typeof sa): LedgerClientOptions => ({
    baseUrl,
    apiToken: tenant.api_token,
    tenantId: tenant.tenant_id,
    agentId: a.agent_id,
    homeRegion: 'tw',
    ledgerKeys: [{ key_id: fake.aSigner.keyId, public_key: toB64url(fake.aSigner.publicKey) }],
    signer: { keyId: a.key_id, secretKey: a.secret },
    storePath: join(dir, `${a.agent_id}.sqlite`),
    timeoutMs: 2000,
    syncRetries: 0,
    heartbeatIntervalMs: 0,
    flushIntervalMs: 0,
    breakerBaseMs: 0,
    ...opts.ledgerOpts,
  });
  const sdk = await LedgerClient.open(common(sa));
  await sdk.recordConfig({ system_prompt: 'customer service v12', tool_manifest: TOOL_TABLE, capture_policy: { record: 'all_tools' }, authorization_scope: { max_coupon: '1000' } });
  const icLedger = await LedgerClient.open(common(ia));
  const events: InterceptorEvent[] = [];
  const ic = await McpLedgerInterceptor.create({
    ledger: icLedger,
    position,
    reconcileKey: key,
    unclassifiedPolicy: opts.icOpts?.unclassifiedPolicy,
    tools: { ...TOOL_TABLE, ...(opts.icOpts?.tools ?? {}) },
    onEvent: (e) => events.push(e),
  });

  const tools = makeToolServer();
  const client = new Client({ name: 'cs-agent', version: '1.0.0' });
  const closers: Array<() => Promise<unknown>> = [];
  if (position === 'server') interceptServer(tools.server, ic);
  if (position === 'proxy') {
    const [cSide, pUp] = InMemoryTransport.createLinkedPair();
    const [pDown, sSide] = InMemoryTransport.createLinkedPair();
    await tools.server.connect(sSide);
    const b = bridgeTransports(pUp, pDown, ic);
    await pUp.start();
    await pDown.start();
    await client.connect(cSide);
    closers.push(() => b.close());
  } else {
    const [cSide, sSide] = InMemoryTransport.createLinkedPair();
    await tools.server.connect(sSide);
    await client.connect(cSide);
  }
  if (position === 'client') interceptClient(client, ic);

  return {
    fake,
    baseUrl,
    tenant,
    sdk,
    icLedger,
    ic,
    events,
    tools,
    client,
    sdkStore: join(dir, `${sa.agent_id}.sqlite`),
    icStore: join(dir, `${ia.agent_id}.sqlite`),
    sdkAgent: sa.agent_id,
    icAgent: ia.agent_id,
    cut: () => fake.inject('http_503', 1_000_000),
    restore: () => fake.clearFaults(),
    plainClient: async () => {
      const ts = makeToolServer();
      const c = new Client({ name: 'uninstrumented', version: '1.0.0' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await ts.server.connect(b);
      await c.connect(a);
      closers.push(() => c.close());
      return c;
    },
    async agentCall(trace, name, args, o = {}) {
      const policy = (TOOL_TABLE as Record<string, string>)[name] ?? 'other';
      const recArgs = o.recordArgs ?? args;
      const ih = await sdk.recordIntent(
        withReconcile(
          { action_class: policy as 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'pre_approved_batch', tool_name: name, parameters: recArgs },
          reconcileFieldsForCall(key, trace, name, recArgs),
        ),
      );
      const via = o.via ?? client;
      try {
        const res = (await via.callTool({ name, arguments: args, _meta: { [TRACE_META_KEY]: trace } })) as CallToolResult;
        await sdk.recordResult(
          ih,
          withReconcile({ result_status: res.isError ? 'failure' : 'success', result: res }, reconcileFieldsForOutcome(key, trace, { kind: 'result', result: res })),
        );
        return res;
      } catch (e) {
        const { errorOutcome } = await import('../src/index.js');
        const out = errorOutcome(e);
        await sdk.recordResult(ih, withReconcile({ result_status: 'failure', error: String((e as Error).message) }, reconcileFieldsForOutcome(key, trace, out)));
        throw e;
      }
    },
    async report(q = 'settle_seconds=0') {
      const r = await fetch(`${baseUrl}/v1/reconcile/report?${q}`, { headers: { authorization: `Bearer ${tenant.api_token}` } });
      if (r.status !== 200) throw new Error(await r.text());
      return r.json();
    },
    async close() {
      for (const c of closers.splice(0)) await c().catch(() => {});
      await client.close().catch(() => {});
      await tools.server.close().catch(() => {});
      await sdk.close();
      await icLedger.close();
    },
  };
}
