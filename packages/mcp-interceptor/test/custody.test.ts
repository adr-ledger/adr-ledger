// E2: the MCP interceptor (second write path) under 原文強制加密託管 (spec 06-escrow §7, adr-escrow/3), against the REAL
// service started with escrowCustody.mode = 'required'. Fault injection:
//   (a) A unavailable → payment blocked (never executed), fail-open queued; on recovery the SAME ciphertext is sent and accepted;
//   (b) ciphertext does not match (escrow_sha256 corrupted / header of another agent) → 422; payment blocked, fail-open
//       recorded as rejected with an explicit record_error — never reported as recorded;
//   (c) interceptor without custody → 422 escrow_required: config record_error at start-up, payment blocked, fail-open
//       explicitly reported;
//   (d) both write paths escrowed → reconcile (ADR Ledger report + local reconcileStores) still pairs.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { canonicalizeToString, escrowSha256, generateEscrowKeyPair, fromB64url, openEscrowCustodyWithKey, SoftwareEd25519Signer, toB64url } from '@adr-ledger/core';
import { LedgerClient, type CustodyOptions, type LedgerClientOptions } from '@adr-ledger/sdk';
import { ADMIN } from '../../../services/ledger/test/helpers.js';
import { BLOCKED_ERROR_CODE, INPUT_SUMMARY_META_KEY, ledgerOptionsFromConfig, ProxyConfigError, reconcileStores } from '../src/index.js';
import { closeShared, custodyHarness, makeWorld, RECONCILE_KEY, type World } from './world.js';

const kp = () => {
  const k = generateEscrowKeyPair();
  return { b64: k.public_key, sk: fromB64url(k.secret_key), id: k.key_id };
};
const operator = kp();
const custodian = kp();
const sdkOwner = kp();
const icOwner = kp();
const custodyFor = (owner: { b64: string }): CustodyOptions => ({
  ownerPublicKey: owner.b64,
  operatorPublicKey: operator.b64,
  custodianPublicKey: custodian.b64,
  operatorKeyId: operator.id,
  custodianKeyId: custodian.id,
});
const coupon = { customer_ref: 'cp_cust_0042', amount: '500', campaign: 'apology' };

const worlds: World[] = [];
async function world(opts: Parameters<typeof makeWorld>[1] = {}, position: 'client' | 'server' | 'proxy' = 'server') {
  const w = await makeWorld(position, { env: 'custody', sdkLedgerOpts: { custody: custodyFor(sdkOwner) }, ...opts });
  worlds.push(w);
  return w;
}

beforeAll(async () => {
  const { h } = await custodyHarness();
  for (const [layer, k] of [['operator', operator], ['custodian', custodian]] as const) {
    const r = await h.app.inject({ method: 'POST', url: '/v1/admin/escrow/layer-keys', headers: { authorization: `Bearer ${ADMIN}` }, payload: { layer, public_key: k.b64, label: `e2-${layer}` } });
    expect(r.statusCode).toBe(201);
  }
});
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    w.h.proxy.restore();
    await w.close();
  }
});
afterAll(async () => closeShared());

const icHashes = (w: World, type: 'intent_recorded' | 'result_recorded') => w.events.filter((e) => e.type === type).map((e) => e.record_hash!);
async function sealedAtA(w: World, hashes: string[]) {
  const r = await w.h.pool.query<{ record_hash: string; escrow_sha256: string }>('SELECT record_hash, escrow_sha256 FROM escrow.sealed WHERE log_id = $1 AND record_hash = ANY($2::text[])', [w.t.log_id, hashes]);
  return new Map(r.rows.map((x) => [x.record_hash, x.escrow_sha256]));
}
async function entriesAtA(w: World, hashes: string[]) {
  const r = await w.h.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM ledger.entries WHERE log_id = $1 AND record_hash = ANY($2::text[])', [w.t.log_id, hashes]);
  return r.rows[0]!.n;
}
const receiptSha = (l: LedgerClient, h: string) => (l.getRecord(h)?.receipt as { payload?: { escrow_sha256?: string } } | null)?.payload?.escrow_sha256;
async function blockedCall(w: World, name: string, args: Record<string, unknown>) {
  try {
    await w.client.callTool({ name, arguments: args });
  } catch (e) {
    return e as McpError;
  }
  throw new Error(`${name} was not blocked`);
}

describe.each(['client', 'server', 'proxy'] as const)('custody required, placement %s', (position) => {
  it('(d) both paths send adr-escrow/3 in the same request; receipts commit escrow_sha256; reconcile still pairs', async () => {
    const w = await world({ icLedgerOpts: { custody: custodyFor(icOwner) } }, position);
    const res = await w.agentCall('toolu_custody_1', 'issue_coupon', coupon);
    expect(res.isError).toBeFalsy();
    const rep = await w.report();
    expect(rep.summary).toMatchObject({ paired: 2, content_mismatch: 0, sdk_only: 0, interceptor_only: 0 });
    const local = reconcileStores({ sdkStores: [w.sdkStore], interceptorStores: [w.icStore], reconcileKey: RECONCILE_KEY });
    expect(local.summary).toMatchObject({ paired: 2, content_mismatch: 0, invalid_tags: 0 });
    const hs = [...icHashes(w, 'intent_recorded'), ...icHashes(w, 'result_recorded')];
    expect(hs).toHaveLength(2);
    const sealed = await sealedAtA(w, hs);
    for (const h of hs) {
      const env = w.icLedger.custodyEnvelope(h)!;
      expect(env.escrow_format).toBe('adr-escrow/3');
      expect(sealed.get(h)).toBe(escrowSha256(env));
      expect(receiptSha(w.icLedger, h)).toBe(escrowSha256(env));
    }
    expect(w.events.filter((e) => e.type === 'record_error' || e.type === 'blocked')).toHaveLength(0);
  });
});

describe('custody required: raw input, read-back', () => {
  it('_meta input summary goes into the escrowed full record (includeRawInput default true); ADR Ledger never sees it in clear', async () => {
    const w = await world({ icLedgerOpts: { custody: custodyFor(icOwner) } });
    const said = 'customer: the parcel never arrived, please compensate me';
    await w.client.callTool({ name: 'send_email', arguments: { to: 'cp_cust_0042', template: 'sorry' }, _meta: { [INPUT_SUMMARY_META_KEY]: said } });
    const [ih] = icHashes(w, 'intent_recorded');
    const got = await w.h.app.inject({ method: 'GET', url: `/v1/escrow/sealed/${ih}`, headers: w.t.auth });
    expect(got.statusCode).toBe(200);
    const opened = await openEscrowCustodyWithKey('owner', icOwner.sk, got.json().envelope);
    const rec = opened.record as { ext?: Record<string, unknown>; input_summary_hash?: string; parameters?: unknown };
    expect(rec.ext?.input_summary).toBe(said);
    expect(rec.input_summary_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.parameters).toEqual({ to: 'cp_cust_0042', template: 'sorry' });
    const row = await w.h.pool.query('SELECT * FROM ledger.entries WHERE log_id = $1 AND record_hash = $2', [w.t.log_id, ih]);
    expect(JSON.stringify(row.rows)).not.toContain('parcel never arrived');
    expect(opened.record_hash).toBe(ih);
  });

  it('includeRawInput: false → only input_summary_hash in the full record (same rule as the SDK)', async () => {
    const w = await world({ icLedgerOpts: { custody: custodyFor(icOwner), includeRawInput: false } });
    await w.client.callTool({ name: 'send_email', arguments: { to: 'q' }, _meta: { [INPUT_SUMMARY_META_KEY]: 'secret wording' } });
    const [ih] = icHashes(w, 'intent_recorded');
    const opened = await openEscrowCustodyWithKey('owner', icOwner.sk, w.icLedger.custodyEnvelope(ih!)!);
    const rec = opened.record as { ext?: Record<string, unknown>; input_summary_hash?: string };
    expect(rec.ext?.input_summary).toBeUndefined();
    expect(rec.input_summary_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('custody required: fault injection', () => {
  it('(a) A unavailable: payment blocked, fail-open queued; on recovery the same ciphertext is late-submitted and accepted', async () => {
    const w = await world({ icLedgerOpts: { custody: custodyFor(icOwner) } });
    w.h.proxy.cut();
    const err = await blockedCall(w, 'issue_coupon', coupon);
    expect(err.code).toBe(BLOCKED_ERROR_CODE);
    expect(err.data).toMatchObject({ adr_ledger: 'blocked', reason: 'fail_closed:unavailable', action_class: 'payment' });
    expect(w.tools.executed.get('issue_coupon') ?? 0).toBe(0);
    const mail = (await w.client.callTool({ name: 'send_email', arguments: { to: 'cp_cust_0042' } })) as CallToolResult;
    expect(mail.isError).toBeFalsy();
    expect(w.icLedger.queueDepth()).toBe(4); // blocked intent + not_executed result + mail intent + mail result
    const queued = new Map<string, string>();
    for (const e of w.events.filter((x) => x.record_hash)) queued.set(e.record_hash!, escrowSha256(w.icLedger.custodyEnvelope(e.record_hash!)!));
    expect(queued.size).toBe(3); // the auto not_executed result has no interceptor event; checked below via the store
    w.h.proxy.restore();
    expect(await w.icLedger.flush()).toMatchObject({ sent: 4, rejected: 0, remaining: 0 });
    const sealed = await sealedAtA(w, [...queued.keys()]);
    for (const [h, sha] of queued) {
      expect(w.icLedger.getRecord(h)).toMatchObject({ status: 'submitted', late_submission: true });
      expect(receiptSha(w.icLedger, h)).toBe(sha); // same bytes as sealed before the outage
      expect(sealed.get(h)).toBe(sha);
    }
    const all = await w.h.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger.entries e WHERE e.log_id = $1 AND NOT EXISTS (SELECT 1 FROM escrow.sealed s WHERE s.log_id = e.log_id AND s.record_hash = e.record_hash)`,
      [w.t.log_id],
    );
    expect(all.rows[0]!.n).toBe(0); // every accepted record of the tenant (SDK and interceptor) carries its escrow
  });

  it.each([
    ['escrow_sha256 corrupted', 'escrow_hash_mismatch'],
    ['header of another agent (sha recomputed)', 'escrow_mismatch'],
  ] as const)('(b) ciphertext does not match (%s) → 422; payment blocked, fail-open explicitly reported as not recorded', async (_label, code) => {
    let corrupt = false;
    let storePath = '';
    let otherAgent = '';
    const w = await world({
      icLedgerOpts: {
        custody: custodyFor(icOwner),
        _testHooks: {
          afterStore: (h: string) => {
            if (!corrupt) return;
            const db = new DatabaseSync(storePath);
            try {
              if (code === 'escrow_hash_mismatch') {
                db.prepare('UPDATE custody_envelopes SET escrow_sha256 = ? WHERE record_hash = ?').run('0'.repeat(64), h);
              } else {
                const row = db.prepare('SELECT envelope FROM custody_envelopes WHERE record_hash = ?').get(h) as { envelope: string };
                const env = { ...JSON.parse(row.envelope), agent_id: otherAgent };
                db.prepare('UPDATE custody_envelopes SET envelope = ?, escrow_sha256 = ? WHERE record_hash = ?').run(canonicalizeToString(env), escrowSha256(env), h);
              }
            } finally {
              db.close();
            }
          },
        } as LedgerClientOptions['_testHooks'],
      },
    });
    storePath = w.icStore;
    otherAgent = w.sdkAgent; // a real agent of the same tenant: shape-valid, but not the record's agent
    corrupt = true;
    const err = await blockedCall(w, 'issue_coupon', coupon);
    expect(err.code).toBe(BLOCKED_ERROR_CODE);
    expect(err.data).toMatchObject({ adr_ledger: 'blocked', reason: 'fail_closed:rejected', action_class: 'payment' });
    expect(String((err.data as { ledger_error?: string }).ledger_error)).toContain(`422 ${code}`);
    expect(w.tools.executed.get('issue_coupon') ?? 0).toBe(0);
    await w.client.callTool({ name: 'send_email', arguments: { to: 'q' } });
    expect(w.tools.executed.get('send_email')).toBe(1);
    const errs = w.events.filter((e) => e.type === 'record_error');
    expect(errs.map((e) => e.detail?.split(':')[0])).toEqual(['intent rejected by ADR Ledger', 'result rejected by ADR Ledger']);
    expect(errs.every((e) => e.ledger_error?.includes(code) && e.status === 'rejected')).toBe(true);
    const hs = w.events.filter((e) => e.record_hash && e.type !== 'blocked').map((e) => e.record_hash!);
    expect(await entriesAtA(w, hs)).toBe(0);
    expect((await sealedAtA(w, hs)).size).toBe(0);
    expect(hs.every((h) => w.icLedger.getRecord(h)?.status === 'rejected')).toBe(true);
    expect((await w.report()).summary).toMatchObject({ items: 0 });
  });

  it('(c) interceptor without custody → 422 escrow_required: start-up record_error, payment blocked, fail-open reported', async () => {
    const w = await world({});
    const boot = w.events.find((e) => e.type === 'record_error' && e.tool_name === '*');
    expect(boot?.ledger_error).toContain('422 escrow_required');
    expect(boot?.ledger_error).toContain('configure `custody`');
    const err = await blockedCall(w, 'issue_coupon', coupon);
    expect(err.data).toMatchObject({ reason: 'fail_closed:rejected', action_class: 'payment' });
    expect(String((err.data as { ledger_error?: string }).ledger_error)).toContain('escrow_required');
    expect(w.tools.executed.get('issue_coupon') ?? 0).toBe(0);
    await w.client.callTool({ name: 'send_email', arguments: { to: 'q' } });
    expect(w.tools.executed.get('send_email')).toBe(1);
    expect(w.events.filter((e) => e.type === 'record_error' && e.tool_name === 'send_email').map((e) => e.ledger_error?.startsWith('422 escrow_required'))).toEqual([true, true]);
    // The SDK path (custody configured) is unaffected: its records are accepted with escrow.
    await w.agentCall('toolu_c_sdk', 'send_email', { to: 'q2' });
    const rep = await w.report();
    expect(rep.summary).toMatchObject({ sdk_only: 2, interceptor_only: 0, paired: 0 });
  });
});

describe('proxy config: custody / includeRawInput (same names and checks as the SDK)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adrl-proxy-cfg-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const signer = SoftwareEd25519Signer.generate('x');
  const base = { baseUrl: 'http://127.0.0.1:9', apiToken: 't', tenantId: 'tn_x', agentId: 'ag_x', homeRegion: 'tw', keyId: 'ak_x', secretKeyFile: 'k', storePath: join(dir, 's.sqlite') };
  const readKey = () => signer.exportSecret();
  const open = (custody: unknown, extra: object = {}) => LedgerClient.open({ ...ledgerOptionsFromConfig({ ...base, ...extra, custody, storePath: join(dir, `${Math.random()}.sqlite`) }, readKey), heartbeatIntervalMs: 0, flushIntervalMs: 0 });

  it('passes custody and includeRawInput through unchanged', () => {
    const o = ledgerOptionsFromConfig({ ...base, includeRawInput: false, custody: custodyFor(icOwner) }, readKey);
    expect(o.custody).toEqual(custodyFor(icOwner));
    expect(o.includeRawInput).toBe(false);
    expect('custody' in ledgerOptionsFromConfig(base, readKey)).toBe(false);
  });

  it('refuses unknown / missing / non-string fields and a non-boolean includeRawInput', () => {
    expect(() => ledgerOptionsFromConfig({ ...base, custody: { ...custodyFor(icOwner), recipientPublicKey: 'x' } }, readKey)).toThrow(ProxyConfigError);
    const { custodianPublicKey: _c, ...missing } = custodyFor(icOwner);
    expect(() => ledgerOptionsFromConfig({ ...base, custody: missing }, readKey)).toThrow(/custodianPublicKey is required/);
    expect(() => ledgerOptionsFromConfig({ ...base, custody: { ...custodyFor(icOwner), operatorKeyId: 7 } }, readKey)).toThrow(/must be a string/);
    expect(() => ledgerOptionsFromConfig({ ...base, includeRawInput: 'yes' }, readKey)).toThrow(/includeRawInput/);
  });

  it('a malformed key or a key-id mismatch refuses to start (LedgerClient.open, same as the SDK)', async () => {
    await expect(open({ ...custodyFor(icOwner), operatorPublicKey: toB64url(new Uint8Array(31)) })).rejects.toThrow(/operatorPublicKey/);
    await expect(open({ ...custodyFor(icOwner), custodianKeyId: operator.id })).rejects.toThrow(/custodianKeyId/);
    const ok = await open(custodyFor(icOwner));
    await ok.close();
  });
});

describe('stdio proxy CLI with custody (real child process, required mode)', () => {
  const pkg = fileURLToPath(new URL('..', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'adrl-proxy-custody-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('with custody: records are accepted with escrow; without: escrow_required reported on stderr, payment blocked', async () => {
    const { h, baseUrl } = await custodyHarness();
    const adm = async (url: string, payload: object) => (await h.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${ADMIN}` }, payload })).json();
    const t = await adm('/v1/admin/tenants', {});
    const run = async (name: string, custody?: CustodyOptions) => {
      const k = SoftwareEd25519Signer.generate('x');
      const a = await adm(`/v1/admin/tenants/${t.tenant_id}/agents`, { public_key: toB64url(k.publicKey) });
      await adm(`/v1/admin/agents/${a.agent_id}/writer-kind`, { writer_kind: 'mcp_interceptor' });
      const keyFile = join(dir, `${name}.key`);
      writeFileSync(keyFile, toB64url(k.exportSecret()), { mode: 0o600 });
      const cfg = join(dir, `${name}.json`);
      const storePath = join(dir, `${name}.sqlite`);
      writeFileSync(cfg, JSON.stringify({
        ledger: { baseUrl, apiToken: t.api_token, tenantId: t.tenant_id, agentId: a.agent_id, homeRegion: 'tw', keyId: a.key_id, secretKeyFile: keyFile, storePath, ...(custody ? { custody } : {}) },
        tools: { issue_coupon: 'payment', send_email: 'send_message' },
      }));
      const tr = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', 'src/proxy-cli.ts', '--config', cfg, '--', process.execPath, '--import', 'tsx', 'test/fixtures/stdio-server.ts'],
        cwd: pkg,
        env: { ...process.env, EXEC_LOG: join(dir, `${name}.exec.log`) } as Record<string, string>,
        stderr: 'pipe',
      });
      let err = '';
      tr.stderr?.on('data', (d) => (err += d));
      const c = new Client({ name: 't', version: '1' });
      await c.connect(tr);
      return { c, err: () => err, agent: a.agent_id as string };
    };
    const ok = await run('with', custodyFor(icOwner));
    await ok.c.callTool({ name: 'send_email', arguments: { to: 'cp_x' } });
    await ok.c.callTool({ name: 'issue_coupon', arguments: { customer_ref: 'cp_x', amount: '300' } });
    await ok.c.close();
    const acc = await h.pool.query<{ n: number; s: number }>(
      `SELECT count(*)::int AS n, count(s.record_hash)::int AS s FROM ledger.entries e LEFT JOIN escrow.sealed s ON s.log_id = e.log_id AND s.record_hash = e.record_hash
       WHERE e.log_id = (SELECT log_id FROM ledger.logs WHERE tenant_id = $1 AND status = 'active') AND e.agent_id = $2`,
      [t.tenant_id, ok.agent],
    );
    expect(acc.rows[0]).toEqual({ n: 5, s: 5 }); // config + 2 intents + 2 results, all escrowed
    expect(ok.err()).not.toContain('record_error');

    const bad = await run('without');
    await expect(bad.c.callTool({ name: 'issue_coupon', arguments: { customer_ref: 'cp_x', amount: '900' } })).rejects.toMatchObject({ code: BLOCKED_ERROR_CODE });
    await bad.c.close();
    expect(bad.err()).toContain('config record rejected by ADR Ledger: 422 escrow_required');
    expect(bad.err()).toContain('"ledger_error":"422 escrow_required');
  });
});
