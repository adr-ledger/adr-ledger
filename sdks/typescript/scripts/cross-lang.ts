// Builds sdks/testdata/cross-lang.json: one fixed operation sequence (fixed m, clock, key, identity)
// run through the TS SDK with ADR Ledger unreachable, dumping every stored row. The Python SDK replays the same
// ops and must produce byte-identical full records, record_hash, submissions and signatures.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveSalt, fromHex, reconcileTag, sha256Hex, toB64url, utf8 } from '@adr-ledger/core';
import { contentHash, esNumberString, LedgerClient, providerRequestIds, requireConfirmation, SDK_VERSION, type RecordHandle } from '../src/index.js';
import { canonicalHash, confirmationBinding } from '@adr-ledger/core';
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
    // ---- v0.1.8 (2026-12-11, appended; earlier rows unchanged) ---------------------------------------------
    // 上游請求編號（雜湊欄位）：intent 自 providerResponse 取、result 自行給
    {
      op: 'intent',
      input: { action_class: 'external_api', risk_tier: 1, human_in_loop: 'none', approval_kind: 'none', tool_name: 'lookup_order', parameters: { order_id: 'O-88' } },
      provider_response: { id: 'msg_01XYZ', _request_id: 'req_011CafeXYZ', type: 'message' },
    },
    { op: 'result', intent_op: 11, input: { result_status: 'success', result: { ok: true }, provider_request_id: 'shop-req-7' } },
    // 逐筆確認：通過（order，fail-open → 執行）、拒絕（delete，fail-closed，ADR Ledger 不可用）、畫面金額不符（order）
    {
      op: 'confirm',
      input: { action_class: 'order', risk_tier: 2, tool_name: 'book_ticket', parameters: { train: '0123', seats: 2, fare_each: 700.5, from: '台北' }, amount: '1401', currency: 'TWD', counterparty: 'THSR', trace_id: 'toolu_book_1' },
      decision: { approved: true, confirmer_id: 'user-77', method: 'in_app_dialog' },
      summary: '訂 12/20 台北→台中高鐵 2 張',
      run_value: { pnr: 'PNR-9' },
    },
    {
      op: 'confirm',
      input: { action_class: 'delete', risk_tier: 3, tool_name: 'delete_account', parameters: { customer_ref: 'C-1029' }, counterparty: 'C-1029', trace_id: 'toolu_del_1' },
      decision: { approved: false, method: 'chat_reply' },
    },
    {
      op: 'confirm',
      input: { action_class: 'order', risk_tier: 2, tool_name: 'book_ticket', parameters: { train: '0456', seats: 1 }, amount: '700', currency: 'TWD', counterparty: 'THSR' },
      decision: { approved: true, shown: { amount: '70', currency: 'TWD', counterparty: 'THSR', summary: '訂 1 張' } },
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
    // v0.1.9: the rows below predate includeRawInput (default true since v0.1.9); kept off so they stay byte-identical.
    includeRawInput: false,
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
      else if (o.op === 'intent' && o.provider_response) h = (await recordedActionIntent(c, inp, o.provider_response));
      else if (o.op === 'intent') h = await c.recordIntent(inp);
      else if (o.op === 'confirm') {
        const d = o.decision as Record<string, unknown>;
        h = (await requireConfirmation(c, inp, async () => o.run_value ?? null, { confirm: () => d as never, ...(o.summary ? { summary: o.summary as string } : {}) })).intent;
      }
      else if (o.op === 'result') h = await c.recordResult(handles[o.intent_op as number] ?? errHandle(o.intent_op as number), inp);
      else if (o.op === 'heartbeat') h = await c.recordHeartbeat();
      else h = await c.recordIncidentNotice(inp);
      handles.push(h);
      errors.push(null);
    } catch (e: any) {
      handles.push(e.handle ?? e.intent ?? null);
      errors.push(e.constructor.name);
    }
  }
  async function recordedActionIntent(cl: LedgerClient, inp: any, resp: unknown): Promise<RecordHandle> {
    // 只記 intent（同 recordedAction 之 providerResponse 規則：intent 未給者自回應補上）
    return cl.recordIntent({ ...inp, ...providerRequestIds(resp) });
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
  const custody = await buildCustodySection(identity, now);
  return {
    custody,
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
    // v0.1.8：上游請求編號擷取（JSON 形狀；Python 以 dict 重放）、確認綁定
    provider_ids: [
      { input: { id: 'msg_01XYZ', _request_id: 'req_011CafeXYZ' }, ids: providerRequestIds({ id: 'msg_01XYZ', _request_id: 'req_011CafeXYZ' }) },
      { input: { $metadata: { requestId: 'aws-req-1' }, output: {} }, ids: providerRequestIds({ $metadata: { requestId: 'aws-req-1' }, output: {} }) },
      { input: { ResponseMetadata: { RequestId: 'boto-req-1' } }, ids: providerRequestIds({ ResponseMetadata: { RequestId: 'boto-req-1' } }) },
      { input: { id: 42 }, ids: providerRequestIds({ id: 42 }) },
    ],
    confirmation_bindings: [
      { input: { action_class: 'payment', tool_name: 'book_ticket', amount: '1401', currency: 'TWD', counterparty: 'Cafe\u0301', parameters: { b: [1, '0.5'], a: 'é' } } },
      { input: { action_class: 'delete', tool_name: 'x', amount: 500, endpoint: 'https://api.example.com/v1/a', parameters: 'raw string' } },
    ].map((x) => ({ ...x, binding: confirmationBinding(x.input), hash: canonicalHash(confirmationBinding(x.input)) })),
    content_hashes: [
      { input: 'hello', hash: contentHash('hello') },
      { input: 'Café', hash: contentHash('Café') },
      { input: { b: [1, 0.5, 'x'], a: { z: null, y: true } }, hash: contentHash({ b: [1, 0.5, 'x'], a: { z: null, y: true } }) },
      { input: [], hash: contentHash([]) },
    ],
  };
}

/**
 * v0.1.9 (E1): includeRawInput (default true) + adr-escrow/3 sealing with fixed keys and fixed sealing randomness. The
 * Python SDK must store byte-identical full records AND custody envelopes.
 */
async function buildCustodySection(identity: Record<string, string>, now: string) {
  const { hpkeDeriveKeyPair } = await import('@adr-ledger/core');
  const keyIkm = { owner: '11'.repeat(32), operator: '22'.repeat(32), custodian: '33'.repeat(32) };
  const pub = (h: string) => toB64url(hpkeDeriveKeyPair(fromHex(h)).publicKey);
  const custody = { ownerPublicKey: pub(keyIkm.owner), operatorPublicKey: pub(keyIkm.operator), custodianPublicKey: pub(keyIkm.custodian) };
  const secrets = Array.from({ length: 4 }, (_, i) => sha256Hex(utf8(`cross-lang-custody-m-${i}`)));
  const rng = Array.from({ length: 4 }, (_, i) => ({
    ck_hex: sha256Hex(utf8(`ck-${i}`)),
    nonce_hex: sha256Hex(utf8(`nonce-${i}`)).slice(0, 24),
    ikm_hex: { owner: sha256Hex(utf8(`o-${i}`)), release_inner: sha256Hex(utf8(`ri-${i}`)), release_outer: sha256Hex(utf8(`ro-${i}`)) },
  }));
  const ops = [
    { op: 'config', input: { tool_manifest: [{ name: 'refund' }], capture_policy: { record: 'all_tools' } } },
    { op: 'intent', input: { action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'none', tool_name: 'refund', parameters: { amount: '120' }, input_summary: '客戶：我要退款 120 元', ext: { channel: 'line' } } },
    { op: 'result', intent_op: 1, input: { result_status: 'success', result: { refunded: '120' } } },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'adrl-xlang-custody-'));
  const storePath = join(dir, 's.sqlite');
  let i = 0;
  let j = 0;
  const c = await LedgerClient.open({
    baseUrl: 'http://127.0.0.1:9',
    apiToken: 'x',
    tenantId: identity.tenant_id!,
    deployerId: identity.deployer_id,
    agentId: identity.agent_id!,
    homeRegion: 'tw',
    signer: { keyId: identity.key_id!, secretKey: fromHex(identity.secret_key_hex!) },
    storePath,
    timeoutMs: 500,
    syncRetries: 0,
    heartbeatIntervalMs: 0,
    flushIntervalMs: 0,
    now: () => new Date(now),
    custody,
    _testHooks: {
      newSecret: () => fromHex(secrets[i++]!),
      custodyRng: () => {
        const r = rng[j++]!;
        return { ck: fromHex(r.ck_hex), nonce: fromHex(r.nonce_hex), ikm: Object.fromEntries(Object.entries(r.ikm_hex).map(([k, v]) => [k, fromHex(v)])) };
      },
    },
  });
  const handles: RecordHandle[] = [];
  for (const o of ops) {
    if (o.op === 'config') handles.push(await c.recordConfig(o.input as never));
    else if (o.op === 'intent') handles.push(await c.recordIntent(o.input as never).catch((e) => e.handle));
    else handles.push(await c.recordResult(handles[(o as { intent_op: number }).intent_op]!, o.input as never));
  }
  await c.close();
  const s = new OriginalStore(storePath);
  const rows = s.all().map((r) => ({ record_hash: r.record_hash, full_record: r.full_record, custody: s.custodyEnvelope(r.record_hash) }));
  s.close();
  rmSync(dir, { recursive: true, force: true });
  return { key_ikm_hex: keyIkm, custody_options: custody, secrets_hex: secrets, rng, ops, rows };
}
