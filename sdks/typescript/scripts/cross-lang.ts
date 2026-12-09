// Builds sdks/testdata/cross-lang.json: one fixed operation sequence (fixed m, clock, key, identity)
// run through the TS SDK with ADR Ledger unreachable, dumping every stored row. The Python SDK replays the same
// ops and must produce byte-identical full records, record_hash, submissions and signatures.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveSalt, fromHex, reconcileTag, sha256Hex, toB64url, utf8 } from '@adr-ledger/core';
import { contentHash, esNumberString, LedgerClient, SDK_VERSION, type RecordHandle } from '../src/index.js';
import { OriginalStore } from '../src/store.js';

/** Fixed tenant reconcile key of the fixture (also in the output as reconcile.key_hex). */
const RECONCILE_KEY = fromHex('7265636f6e63696c652d6b65792d766563746f722d3030303030303030303030');

// Same normalization as packages/mcp-interceptor digest.ts (its test checks these fixture values against its own functions).
const mcpCallDigest = (toolName: string, args: unknown) => contentHash({ tool_name: toolName, arguments: args ?? {} });
type Outcome = { kind: 'result'; result: { content?: unknown; structuredContent?: unknown; isError?: boolean } } | { kind: 'error'; error: { code: number; message: string } };
const mcpOutcomeDigest = (o: Outcome) =>
  o.kind === 'error'
    ? contentHash({ kind: 'error', code: o.error.code, message: o.error.message.replace(/^(MCP error -?\d+: )+/, '') })
    : contentHash({ kind: 'result', isError: o.result.isError === true, content: o.result.content ?? [], structuredContent: o.result.structuredContent ?? null });

export const NUMBERS = [0.7, 0.1, 1.5, -2.5, 1e21, 1e-7, 123456789.125, 5e-324, 1.7976931348623157e308, 0.000001, 1e-6, 100, 2 ** 53, -(2 ** 53) - 2, 33.333333333333336, 1 / 3];

export async function buildCrossLang(): Promise<Record<string, unknown>> {
  const identity = {
    tenant_id: 'tn_aaaaaaaaaaaaaaaa',
    deployer_id: 'dp_bbbbbbbbbbbbbbbb',
    agent_id: 'ag_cccccccccccccccc',
    home_region: 'tw',
    key_id: 'ak_dddddddddddddddd',
    secret_key_hex: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', // RFC 8032 §7.1 TEST 1 secret key (public test vector, not a real key)
    sdk_version: SDK_VERSION, // the Python replay overrides its sdk_version to this value (only intended difference)
  };
  const now = '2026-12-08T02:00:00.000Z';
  const secrets = Array.from({ length: 24 }, (_, i) => sha256Hex(utf8(`cross-lang-m-${i}`)));
  const ops: Array<Record<string, unknown>> = [
    {
      op: 'config',
      input: {
        model_provider: 'example',
        model_id: 'example-model',
        model_version: '2026-12-01',
        system_prompt: '你是客服代理人。購物金上限 1000 元 😀 Café',
        policy_doc: 'Store credit policy v12',
        tool_manifest: [{ name: 'issue_store_credit', params: { amount: 'string' } }, { name: 'send_email' }],
        capture_policy: { record: 'all_tools', risk_tiers: [1, 2, 3] },
        authorization_scope: { max_credit: '1000', ratio: 0.25 },
      },
    },
    {
      op: 'intent',
      input: {
        action_class: 'payment',
        risk_tier: 3,
        human_in_loop: 'none',
        approval_kind: 'pre_approved_batch',
        tool_name: 'issue_store_credit',
        parameters: { customer_ref: 'C-1029', amount: '500', temperature: 0.7, big: 1e21, small: 1e-7, neg: -2.5, name: 'Café', n: 42 },
        amount: '500',
        currency: 'TWD',
        approval: { approver_id: 'u-77', approval_method: 'batch' },
        input_summary: '客戶：我的訂單延遲了，可以補償嗎？',
        trace_id: 'trace-0001',
        fields: { guardrail_verdicts: [{ rule: 'max_credit', verdict: 'pass', score: 0.93 }] },
        ext: { channel: 'line' },
      },
      expect_error: 'FailClosedError',
    },
    { op: 'result', intent_op: 1, input: { result_status: 'success', result: { credit_id: 'SC-1', balance: 1234.5 } } },
    {
      op: 'intent',
      input: {
        action_class: 'send_message',
        risk_tier: 1,
        human_in_loop: 'none',
        approval_kind: 'none',
        tool_name: 'send_email',
        parameters: { to: 'customer@example.com', body: '已補發' },
        input_summary_hash: 'ab'.repeat(32),
      },
    },
    { op: 'heartbeat' },
    {
      op: 'incident_notice',
      input: { discovered_at: '2026-12-09T09:00:00.000+08:00', notified_party: 'customer', notice_content: '通知內容', related_record_hashes: ['cd'.repeat(32)] },
    },
    // ---- (2026-12-09, appended; earlier rows unchanged) -------------------------------------------------
    // reconcile_tag on intent + result (Python SDK parity)
    {
      op: 'intent',
      input: {
        action_class: 'external_api',
        risk_tier: 1,
        human_in_loop: 'none',
        approval_kind: 'none',
        tool_name: 'lookup_order',
        parameters: { order_id: 'O-77' },
        trace_id: 'toolu_01Café',
        reconcile_tag: reconcileTag(RECONCILE_KEY, 'toolu_01Café', 'ab'.repeat(32)),
        ext: { adr_reconcile: { content_digest: 'ab'.repeat(32) } },
      },
    },
    { op: 'result', intent_op: 6, input: { result_status: 'success', result: { ok: true }, trace_id: 'toolu_01Café', reconcile_tag: reconcileTag(RECONCILE_KEY, 'toolu_01Café', 'cd'.repeat(32)) } },
    // 平台模式：平台 API 建立設定 → 執行時版本相同 → 執行時版本跳動（主控台手動修改）
    {
      op: 'platform_config',
      input: {
        platform_name: 'aws-bedrock-agents',
        platform_agent_id: 'AGENT0EXAMPLE',
        platform_agent_version: '3',
        platform_operation: 'CreateAgentAlias',
        platform_request: { agentId: 'AGENT0EXAMPLE', agentAliasName: 'prod', routingConfiguration: [{ agentVersion: '3' }] },
        platform_response: { agentAlias: { agentAliasId: 'ALIAS0PROD', agentAliasStatus: 'CREATING', routingConfiguration: [{ agentVersion: '3' }], weight: 0.5 } },
        model_provider: 'example',
        model_id: 'example.model-v1:0',
        system_prompt: '你是客服代理人（平台版）',
      },
    },
    {
      op: 'intent',
      input: {
        action_class: 'send_message',
        risk_tier: 1,
        human_in_loop: 'none',
        approval_kind: 'none',
        tool_name: 'send_email',
        parameters: { to: 'c@example.com' },
        platform: { platform_agent_version: '3', model_version: '2026-11-20' },
      },
    },
    {
      op: 'intent',
      input: {
        action_class: 'send_message',
        risk_tier: 1,
        human_in_loop: 'none',
        approval_kind: 'none',
        tool_name: 'send_email',
        parameters: { to: 'c@example.com' },
        platform: { platform_name: 'aws-bedrock-agents', platform_agent_id: 'AGENT0EXAMPLE', platform_agent_version: '4', model_id: 'example.model-v2:0' },
      },
    },
  ];

  const dir = mkdtempSync(join(tmpdir(), 'adrl-xlang-'));
  const storePath = join(dir, 's.sqlite');
  let i = 0;
  const events: Array<{ type: string }> = [];
  const c = await LedgerClient.open({
    baseUrl: 'http://127.0.0.1:9',
    apiToken: 'x',
    tenantId: identity.tenant_id,
    deployerId: identity.deployer_id,
    agentId: identity.agent_id,
    homeRegion: 'tw',
    signer: { keyId: identity.key_id, secretKey: fromHex(identity.secret_key_hex) },
    storePath,
    timeoutMs: 500,
    syncRetries: 0,
    heartbeatIntervalMs: 0,
    flushIntervalMs: 0,
    now: () => new Date(now),
    onEvent: (e) => events.push(e),
    _testHooks: { newSecret: () => fromHex(secrets[i++]!) },
  });
  const handles: Array<RecordHandle | null> = [];
  const errors: Array<string | null> = [];
  for (const o of ops) {
    try {
      const inp = o.input as any;
      let h: RecordHandle;
      if (o.op === 'config') h = await c.recordConfig(inp);
      else if (o.op === 'platform_config') h = await c.recordPlatformConfig(inp);
      else if (o.op === 'intent') h = await c.recordIntent(inp);
      else if (o.op === 'result') h = await c.recordResult(handles[o.intent_op as number] ?? errHandle(o.intent_op as number), inp);
      else if (o.op === 'heartbeat') h = await c.recordHeartbeat();
      else h = await c.recordIncidentNotice(inp);
      handles.push(h);
      errors.push(null);
    } catch (e: any) {
      handles.push(e.handle ?? null);
      errors.push(e.constructor.name);
    }
  }
  function errHandle(k: number): RecordHandle {
    throw new Error(`op ${k} has no handle`);
  }
  await c.close();
  const s = new OriginalStore(storePath);
  const rows = s.all().map((r) => ({
    phase: r.phase,
    action_class: r.action_class,
    prev_hash: r.prev_hash,
    record_hash: r.record_hash,
    full_record: r.full_record,
    salt_b64url: toB64url(deriveSalt(r.record_secret)),
    submission: r.submission,
    sig_sync: JSON.parse(r.sig_sync),
    sig_late: JSON.parse(r.sig_late),
    status: r.status,
  }));
  s.close();
  rmSync(dir, { recursive: true, force: true });
  return {
    description: 'Generated by sdks/typescript (npm run gen-cross-lang). Python SDK must reproduce every row byte for byte.',
    identity,
    now,
    secrets_hex: secrets,
    ops,
    errors,
    rows,
    numbers: NUMBERS.map((n) => ({ value: n, es_string: esNumberString(n) })),
    reconcile: {
      key_hex: '7265636f6e63696c652d6b65792d766563746f722d3030303030303030303030',
      tags: [
        { trace_id: 'toolu_01Café', content_digest: 'ab'.repeat(32), reconcile_tag: reconcileTag(RECONCILE_KEY, 'toolu_01Café', 'ab'.repeat(32)) },
        { trace_id: 'trace-0001', content_digest: 'cd'.repeat(32), reconcile_tag: reconcileTag(RECONCILE_KEY, 'trace-0001', 'cd'.repeat(32)) },
      ],
      mcp_call_digests: [
        { tool_name: 'issue_store_credit', arguments: { amount: '500', n: 1.5 }, digest: mcpCallDigest('issue_store_credit', { amount: '500', n: 1.5 }) },
        { tool_name: 'ping', arguments: null, digest: mcpCallDigest('ping', null) },
      ],
      mcp_outcome_digests: [
        { outcome: { kind: 'result', result: { content: [{ type: 'text', text: 'ok' }], isError: false } }, digest: mcpOutcomeDigest({ kind: 'result', result: { content: [{ type: 'text', text: 'ok' }], isError: false } }) },
        { outcome: { kind: 'result', result: { structuredContent: { a: 1 } } }, digest: mcpOutcomeDigest({ kind: 'result', result: { structuredContent: { a: 1 } } }) },
        { outcome: { kind: 'error', error: { code: -32050, message: 'MCP error -32050: MCP error -32050: blocked' } }, digest: mcpOutcomeDigest({ kind: 'error', error: { code: -32050, message: 'MCP error -32050: MCP error -32050: blocked' } }) },
      ],
    },
    events: events.filter((e) => e.type === 'platform_version_unrecorded').map((e) => e.type),
    content_hashes: [
      { input: 'hello', hash: contentHash('hello') },
      { input: 'Café', hash: contentHash('Café') },
      { input: { b: [1, 0.5, 'x'], a: { z: null, y: true } }, hash: contentHash({ b: [1, 0.5, 'x'], a: { z: null, y: true } }) },
      { input: [], hash: contentHash([]) },
    ],
  };
}
