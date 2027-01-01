// Fake ADR Ledger ledger for SDK tests (the ADR Ledger service is not merged yet). Implements the parts of
// docs/spec/openapi.yaml the SDK uses, with the spec's validation order (02-submission §3), dedup
// (§4), chain status (§5), real Ed25519 receipts/STH and RFC 6962 proofs from packages/core.
// ADR Ledger second "control" port injects faults: http_503, hang, commit_then_hang, reset, commit_then_reset,
// tamper_receipt_sig, wrong_leaf, foreign_key — and can take the API port down (ECONNREFUSED) / up.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  canonicalize,
  checkEscrowCustodyEnvelopeShape,
  escrowSha256,
  consistencyProof,
  fromB64url,
  inclusionProof,
  isValidEd25519PublicKey,
  keyFingerprint,
  leafHash,
  newId,
  nodeHash,
  reconcileContentCheck,
  reconcilePairKey,
  rootHash,
  signObject,
  SoftwareEd25519Signer,
  SPEC_ID,
  toB64url,
  toHex,
  verifyObject,
  ZERO_HASH,
  type LogEntry,
  type Receipt,
  type Sth,
} from '@adr-ledger/core';

const SPEC_DIR = fileURLToPath(new URL('../../../../docs/spec/', import.meta.url));

export type FaultKind =
  | 'http_503'
  | 'hang'
  | 'commit_then_hang'
  | 'reset'
  | 'commit_then_reset'
  | 'tamper_receipt_sig'
  | 'wrong_leaf'
  | 'foreign_key'
  // v0.1.9 (E1): accepts the escrow but signs a receipt / leaf WITHOUT escrow_sha256 (ADR Ledger not committing to the ciphertext)
  | 'drop_escrow_commit';

interface Tenant {
  tenant_id: string;
  log_id: string;
  allow_data_categories: boolean;
  allow_recipient_domain: boolean;
  allow_reconcile_tag: boolean;
}
interface Agent {
  tenant_id: string;
  keys: Map<string, { pk: Uint8Array; active: boolean }>;
  writer_kind: 'sdk' | 'mcp_interceptor';
}
interface Log {
  entries: LogEntry[];
  leaves: Uint8Array[];
  receipts: Receipt[];
  byHash: Map<string, number>;
  sths: Map<number, Sth>;
}

export interface FakeLedgerState {
  post_count: number;
  /** v0.1.17: GET …/proof/bundle and …/proof/inclusion requests served (proof backfill tests). */
  proof_requests?: { bundle: number; inclusion: number };
  entries: Array<{ log_id: string; seq: number; record: Record<string, unknown>; chain: Receipt['payload']['chain'] }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FakeLedger {
  readonly adminToken = 'admin-' + toHex(crypto.getRandomValues(new Uint8Array(8)));
  readonly aSigner: SoftwareEd25519Signer;
  private readonly rogueSigner = SoftwareEd25519Signer.generate('adrl-tw-rogue');
  private tenants = new Map<string, Tenant>();
  private tokens = new Map<string, string>();
  private agents = new Map<string, Agent>();
  private keyOwner = new Map<string, string>();
  private logs = new Map<string, Log>();
  private faults: Array<{ kind: FaultKind; remaining: number }> = [];
  private postCount = 0;
  /** v0.1.9 (E1): when true, a submission without the escrow pair → 422 escrow_required (control: POST /escrow-required). */
  escrowRequired = false;
  /** v0.1.12: record hashes a dispute preservation notice covers (control: POST /holds {record_hashes}); GET /v1/dispute-holds. */
  heldHashes = new Set<string>();
  /**
   * v0.1.17 (spec 04 §4) GET /v1/logs/{log_id}/proof/bundle (control: POST /bundle {mode, anchor, timestamped}):
   * off = route absent (404, like a service older than v0.1.17); on = complete bundle with a fake TSA token / OTS anchor;
   * tamper_path = wrong inclusion path; foreign_head = region_head of a different tree size.
   */
  bundle: { mode: 'off' | 'on' | 'tamper_path' | 'foreign_head'; anchor: 'none' | 'pending' | 'confirmed'; timestamped: boolean; delayMs?: number } = { mode: 'off', anchor: 'none', timestamped: false };
  private proofRequests = { bundle: 0, inclusion: 0 };
  private api: Server;
  private control: Server;
  private sockets = new Set<Socket>();
  private apiPort = 0;
  private hangMs = 30_000;
  private validators = new Map<string, (v: unknown) => boolean>();
  private validateEnvelope: ((v: unknown) => boolean) & { errors?: unknown };

  /** `signer`: the log key (default: a fresh random key). Examples pass the public demo key. */
  constructor(
    readonly region: 'tw' | 'us' | 'eu' = 'tw',
    opts: { signer?: SoftwareEd25519Signer } = {},
  ) {
    this.aSigner = opts.signer ?? SoftwareEd25519Signer.generate('adrl-tw-dev1');
    const ajv = new Ajv2020({ allErrors: false, strict: false });
    this.validateEnvelope = ajv.compile(JSON.parse(readFileSync(SPEC_DIR + 'schemas/envelope.schema.json', 'utf8')));
    for (const ph of ['intent', 'result', 'heartbeat', 'config', 'incident_notice']) {
      this.validators.set(ph, ajv.compile(JSON.parse(readFileSync(SPEC_DIR + `schemas/record.${ph}.schema.json`, 'utf8'))));
    }
    this.api = createServer((req, res) => void this.handle(req, res));
    this.api.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    this.control = createServer((req, res) => void this.handleControl(req, res));
  }

  async start(apiPort = 0, controlPort = 0): Promise<{ apiUrl: string; controlUrl: string }> {
    await new Promise<void>((r) => this.api.listen(apiPort, '127.0.0.1', r));
    this.apiPort = (this.api.address() as { port: number }).port;
    await new Promise<void>((r) => this.control.listen(controlPort, '127.0.0.1', r));
    const cport = (this.control.address() as { port: number }).port;
    return { apiUrl: `http://127.0.0.1:${this.apiPort}`, controlUrl: `http://127.0.0.1:${cport}` };
  }

  async stop(): Promise<void> {
    await this.down();
    await new Promise<void>((r) => this.control.close(() => r()));
  }

  /** Network down: stop listening and drop every open connection (clients get ECONNREFUSED/reset). */
  async down(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    if (this.api.listening) await new Promise<void>((r) => this.api.close(() => r()));
  }

  async up(): Promise<void> {
    if (!this.api.listening) await new Promise<void>((r) => this.api.listen(this.apiPort, '127.0.0.1', r));
  }

  inject(kind: FaultKind, count = 1): void {
    this.faults.push({ kind, remaining: count });
  }

  clearFaults(): void {
    this.faults = [];
  }

  setHangMs(ms: number): void {
    this.hangMs = ms;
  }

  state(): FakeLedgerState {
    const entries: FakeLedgerState['entries'] = [];
    for (const [log_id, log] of this.logs) {
      log.entries.forEach((e, i) => entries.push({ log_id, seq: e.seq, record: e.record, chain: log.receipts[i]!.payload.chain }));
    }
    return { post_count: this.postCount, entries, proof_requests: { ...this.proofRequests } };
  }

  // ---- admin helpers usable in-process (tests) ----
  createTenant(opts: { allow_data_categories?: boolean; allow_recipient_domain?: boolean; allow_reconcile_tag?: boolean } = {}) {
    const tenant_id = newId('tn');
    const log_id = newId('lg');
    const api_token = 'tok-' + toHex(crypto.getRandomValues(new Uint8Array(16)));
    this.tenants.set(tenant_id, {
      tenant_id,
      log_id,
      allow_data_categories: !!opts.allow_data_categories,
      allow_recipient_domain: !!opts.allow_recipient_domain,
      allow_reconcile_tag: !!opts.allow_reconcile_tag,
    });
    this.tokens.set(api_token, tenant_id);
    this.logs.set(log_id, { entries: [], leaves: [], receipts: [], byHash: new Map(), sths: new Map() });
    return { tenant_id, log_id, api_token };
  }

  registerAgent(tenant_id: string, publicKeyB64: string) {
    const pk = fromB64url(publicKeyB64);
    if (!isValidEd25519PublicKey(pk)) throw new Error('bad public key');
    const agent_id = newId('ag');
    const key_id = newId('ak');
    this.agents.set(agent_id, { tenant_id, keys: new Map([[key_id, { pk, active: true }]]), writer_kind: 'sdk' });
    this.keyOwner.set(key_id, agent_id);
    return { agent_id, key_id };
  }

  revokeKey(key_id: string): void {
    const ag = this.agents.get(this.keyOwner.get(key_id) ?? '');
    const k = ag?.keys.get(key_id);
    if (k) k.active = false;
  }

  // ---------------------------------------------------------------------------------------------

  private takeFault(): FaultKind | null {
    const f = this.faults[0];
    if (!f) return null;
    f.remaining--;
    if (f.remaining <= 0) this.faults.shift();
    return f.kind;
  }

  private async handleControl(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const json = body ? JSON.parse(body) : {};
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (req.method === 'POST' && url.pathname === '/fault') {
        this.inject(json.kind, json.count ?? 1);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/escrow-required') {
        this.escrowRequired = !!json.on;
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/holds') {
        this.heldHashes = new Set(json.record_hashes ?? []);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/bundle') {
        this.bundle = { mode: json.mode ?? 'on', anchor: json.anchor ?? 'none', timestamped: !!json.timestamped, delayMs: json.delay_ms ?? 0 };
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/clear') {
        this.escrowRequired = false;
        this.bundle = { mode: 'off', anchor: 'none', timestamped: false };
        this.heldHashes.clear();
        this.clearFaults();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/hang-ms') {
        this.setHangMs(json.ms);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/down') {
        await this.down();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/up') {
        await this.up();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/revoke') {
        this.revokeKey(json.key_id);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/state') return send(res, 200, this.state());
      if (req.method === 'GET' && url.pathname === '/ledger-key') {
        return send(res, 200, { key_id: this.aSigner.keyId, public_key: toB64url(this.aSigner.publicKey) });
      }
      return send(res, 404, { error: 'not_found' });
    } catch (e) {
      return send(res, 400, { error: 'bad_request', message: String(e) });
    }
  }

  private tenantOf(req: IncomingMessage): Tenant | null {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const tid = m ? this.tokens.get(m[1]!) : undefined;
    return tid ? this.tenants.get(tid)! : null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const body = await readBody(req);
    try {
      if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
      if (req.method === 'GET' && p === '/v1/keys') {
        return send(res, 200, {
          region: this.region,
          keys: [
            {
              key_id: this.aSigner.keyId,
              alg: 'Ed25519',
              public_key: toB64url(this.aSigner.publicKey),
              fingerprint: keyFingerprint(this.aSigner.publicKey),
              not_before: '2026-01-01T00:00:00.000Z',
              not_after: '2036-01-01T00:00:00.000Z',
            },
          ],
        });
      }
      if (p.startsWith('/v1/admin/')) return this.handleAdmin(req, res, p, body);
      const tenant = this.tenantOf(req);
      if (!tenant) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && p === '/v1/tenant') return send(res, 200, { ...tenant });
      if (req.method === 'POST' && p === '/v1/records') return this.handlePost(req, res, tenant, body);
      if (req.method === 'GET' && p === '/v1/reconcile/report') return send(res, 200, this.reconcileReport(tenant, Number(url.searchParams.get('settle_seconds') ?? 30)));
      if (req.method === 'GET' && p === '/v1/dispute-holds') {
        const hashes = (url.searchParams.get('record_hashes') ?? '').split(',').filter(Boolean);
        if (!hashes.length || hashes.length > 50 || hashes.some((h) => !/^[0-9a-f]{64}$/.test(h))) return send(res, 400, { error: 'bad_request' });
        return send(res, 200, {
          checked_at: new Date().toISOString(),
          items: hashes.map((h) => ({ record_hash: h, held: this.heldHashes.has(h), notice_ids: this.heldHashes.has(h) ? ['dn_fakefakefakefake'] : [] })),
        });
      }
      let m: RegExpExecArray | null;
      if (req.method === 'GET' && (m = /^\/v1\/records\/([0-9a-f]{64})$/.exec(p))) {
        const log = this.logs.get(tenant.log_id)!;
        const seq = log.byHash.get(m[1]!);
        if (seq === undefined) return send(res, 404, { error: 'not_found' });
        return send(res, 200, { receipt: log.receipts[seq] });
      }
      if ((m = /^\/v1\/logs\/([^/]+)\/(.+)$/.exec(p))) {
        const log = this.logs.get(m[1]!);
        if (!log || m[1] !== tenant.log_id) return send(res, 404, { error: 'not_found' });
        return this.handleLog(res, m[1]!, log, m[2]!, url.searchParams);
      }
      return send(res, 404, { error: 'not_found' });
    } catch (e) {
      return send(res, 400, { error: 'bad_request', message: String(e) });
    }
  }

  private handleAdmin(req: IncomingMessage, res: ServerResponse, p: string, body: string) {
    if (req.headers.authorization !== `Bearer ${this.adminToken}`) return send(res, 401, { error: 'unauthorized' });
    const json = body ? JSON.parse(body) : {};
    let m: RegExpExecArray | null;
    if (req.method === 'POST' && p === '/v1/admin/tenants') return send(res, 201, this.createTenant(json));
    if (req.method === 'POST' && (m = /^\/v1\/admin\/tenants\/([^/]+)\/agents$/.exec(p))) {
      if (!this.tenants.has(m[1]!)) return send(res, 404, { error: 'not_found' });
      return send(res, 201, this.registerAgent(m[1]!, json.public_key));
    }
    if (req.method === 'POST' && (m = /^\/v1\/admin\/tenants\/([^/]+)\/reconcile$/.exec(p))) {
      const t = this.tenants.get(m[1]!);
      if (!t) return send(res, 404, { error: 'not_found' });
      if (typeof json.allow_reconcile_tag !== 'boolean') return send(res, 400, { error: 'bad_request' });
      t.allow_reconcile_tag = json.allow_reconcile_tag;
      return send(res, 200, { allow_reconcile_tag: t.allow_reconcile_tag });
    }
    if (req.method === 'POST' && (m = /^\/v1\/admin\/agents\/([^/]+)\/writer-kind$/.exec(p))) {
      const a = this.agents.get(m[1]!);
      if (!a) return send(res, 404, { error: 'not_found' });
      if (json.writer_kind !== 'sdk' && json.writer_kind !== 'mcp_interceptor') return send(res, 400, { error: 'bad_request' });
      a.writer_kind = json.writer_kind;
      return send(res, 200, { agent_id: m[1], writer_kind: a.writer_kind });
    }
    if (req.method === 'POST' && (m = /^\/v1\/admin\/agent-keys\/([^/]+)\/revoke$/.exec(p))) {
      this.revokeKey(m[1]!);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not_found' });
  }

  /**
   * GET /v1/reconcile/report (openapi): pairs tagged intent/result records of sdk vs mcp_interceptor writers
   * by pair key + phase. Simplified: no since/until window, no truncation.
   */
  reconcileReport(tenant: Tenant, settleSeconds: number) {
    type Status = 'paired' | 'content_mismatch' | 'sdk_only' | 'interceptor_only' | 'pending';
    const log = this.logs.get(tenant.log_id)!;
    const rows = log.entries
      .filter((e) => typeof e.record.reconcile_tag === 'string' && (e.record.phase === 'intent' || e.record.phase === 'result'))
      .map((e) => ({ e, tag: e.record.reconcile_tag as string, kind: this.agents.get(e.record.agent_id as string)?.writer_kind ?? 'sdk' }));
    const groups = new Map<string, typeof rows>();
    for (const r of rows) {
      const k = `${reconcilePairKey(r.tag)}/${String(r.e.record.phase)}`;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    const side = (r: (typeof rows)[number]) => ({
      seq: r.e.seq,
      record_hash: r.e.record.record_hash as string,
      agent_id: r.e.record.agent_id as string,
      received_at: r.e.received_at,
      action_class: (r.e.record.action_class as string | undefined) ?? null,
      late_submission: r.e.record.late_submission === true,
    });
    const summary: Record<Status, number> & { items: number; tagged_records: number } = { paired: 0, content_mismatch: 0, sdk_only: 0, interceptor_only: 0, pending: 0, items: 0, tagged_records: rows.length };
    const items = [...groups].map(([k, g]) => {
      const sdk = g.filter((r) => r.kind === 'sdk');
      const ic = g.filter((r) => r.kind === 'mcp_interceptor');
      let status: Status;
      if (sdk.length && ic.length) status = new Set(g.map((r) => reconcileContentCheck(r.tag))).size === 1 ? 'paired' : 'content_mismatch';
      else {
        const newest = Math.max(...g.map((r) => Date.parse(r.e.received_at)));
        status = Date.now() - newest < settleSeconds * 1000 ? 'pending' : sdk.length ? 'sdk_only' : 'interceptor_only';
      }
      summary[status]++;
      summary.items++;
      const [pair_key, phase] = k.split('/') as [string, 'intent' | 'result'];
      return { pair_key, phase, status, duplicate: sdk.length > 1 || ic.length > 1, sdk: sdk.map(side), interceptor: ic.map(side) };
    });
    const writers = new Map(rows.map((r) => [r.e.record.agent_id as string, r.kind]));
    return {
      log_id: tenant.log_id,
      generated_at: new Date().toISOString(),
      reconcile_tag_enabled: tenant.allow_reconcile_tag,
      window: { since: null, until: null, settle_seconds: settleSeconds },
      summary,
      truncated: false,
      items,
      writers: [...writers].map(([agent_id, writer_kind]) => ({ agent_id, writer_kind })),
      limitations: ['fake ledger for tests and examples: simplified report (no time window, no truncation).'],
    };
  }

  private getter(log: Log) {
    const memo = new Map<string, Uint8Array>();
    const get = (level: number, index: number): Uint8Array => {
      const k = `${level}:${index}`;
      let h = memo.get(k);
      if (!h) {
        h = level === 0 ? log.leaves[index]! : nodeHash(get(level - 1, index * 2), get(level - 1, index * 2 + 1));
        memo.set(k, h);
      }
      return h;
    };
    return get;
  }

  private async handleLog(res: ServerResponse, log_id: string, log: Log, rest: string, q: URLSearchParams) {
    const size = log.entries.length;
    if (rest === 'sth') {
      if (size === 0) return send(res, 404, { error: 'not_found' });
      return send(res, 200, { sth: await this.signedSth(log_id, log, size) });
    }
    let m: RegExpExecArray | null;
    if ((m = /^sth\/(\d+)$/.exec(rest))) {
      const n = Number(m[1]);
      if (n > size) return send(res, 404, { error: 'not_found' });
      return send(res, 200, { sth: await this.signedSth(log_id, log, n) });
    }
    if ((m = /^entries\/(\d+)$/.exec(rest))) {
      const seq = Number(m[1]);
      const e = log.entries[seq];
      if (!e) return send(res, 404, { error: 'not_found' });
      return send(res, 200, { leaf_input: e, leaf_hash: toHex(log.leaves[seq]!), receipt: log.receipts[seq] });
    }
    if (rest === 'proof/bundle') {
      if (this.bundle.mode === 'off') return send(res, 404, { error: 'not_found' });
      this.proofRequests.bundle++;
      if (this.bundle.delayMs) await sleep(this.bundle.delayMs);
      const seq = Number(q.get('seq'));
      if (!(seq >= 0 && seq < size)) return send(res, 404, { error: 'not_found', message: 'not yet covered by an STH' });
      return send(res, 200, { bundle: await this.fakeBundle(log_id, log, seq, size) });
    }
    if (rest === 'proof/inclusion') {
      this.proofRequests.inclusion++;
      const seq = Number(q.get('seq'));
      const ts = q.has('tree_size') ? Number(q.get('tree_size')) : size;
      if (!(seq >= 0 && seq < ts && ts <= size)) return send(res, 400, { error: 'bad_request' });
      const path = inclusionProof(this.getter(log), seq, ts).map(toHex);
      return send(res, 200, { seq, tree_size: ts, leaf_hash: toHex(log.leaves[seq]!), audit_path: path, sth: await this.signedSth(log_id, log, ts) });
    }
    if (rest === 'proof/consistency') {
      const first = Number(q.get('first'));
      const second = Number(q.get('second'));
      if (!(first >= 0 && first <= second && second <= size)) return send(res, 400, { error: 'bad_request' });
      return send(res, 200, { first, second, proof: consistencyProof(this.getter(log), first, second).map(toHex) });
    }
    return send(res, 404, { error: 'not_found' });
  }

  /** v0.1.17: spec 04 §2 bundle against the STH of `size`; a one-leaf region tree; fake TSA token / OTS bytes (not verifiable). */
  private async fakeBundle(log_id: string, log: Log, seq: number, size: number) {
    const sth = await this.signedSth(log_id, log, size);
    let audit = inclusionProof(this.getter(log), seq, size).map(toHex);
    if (this.bundle.mode === 'tamper_path') audit = audit.length ? [toHex(new Uint8Array(32)), ...audit.slice(1)] : [toHex(new Uint8Array(32))];
    const head = { spec: SPEC_ID, type: 'log_head', log_id, tree_size: this.bundle.mode === 'foreign_head' ? size + 1 : size, root_hash: sth.payload.root_hash, sth_timestamp: sth.payload.timestamp };
    const headHash = toHex(leafHash(canonicalize(head)));
    const e = log.entries[seq]!;
    return {
      spec: SPEC_ID,
      type: 'proof_bundle',
      created_at: sth.payload.timestamp,
      region: this.region,
      entry: { leaf_input: e, leaf_hash: toHex(log.leaves[seq]!) },
      receipt: log.receipts[seq],
      inclusion: { seq, tree_size: size, audit_path: audit },
      sth,
      consistency: [],
      timestamps: this.bundle.timestamped ? [{ sth_tree_size: size, tsa: 'fake-tsa', token: 'AAAA', chain: [] }] : [],
      anchors:
        this.bundle.anchor === 'none'
          ? []
          : [{ kind: 'opentimestamps', region_head: { leaf_input: head, leaf_hash: headHash, inclusion: { index: 0, tree_size: 1, audit_path: [] }, region_root: headHash }, ots: 'AAAA', bitcoin_block_height: 0, status: this.bundle.anchor }],
      keys: {
        a_log_keys: [{ key_id: this.aSigner.keyId, alg: 'Ed25519', public_key: toB64url(this.aSigner.publicKey) }],
        agent_key: { key_id: e.submission_sig.key_id, alg: 'Ed25519', public_key: toB64url(this.agents.get(this.keyOwner.get(e.submission_sig.key_id)!)!.keys.get(e.submission_sig.key_id)!.pk) },
      },
    };
  }

  private async signedSth(log_id: string, log: Log, size: number): Promise<Sth> {
    const cached = log.sths.get(size);
    if (cached) return cached;
    const payload = {
      spec: SPEC_ID,
      type: 'sth' as const,
      log_id,
      tree_size: size,
      root_hash: toHex(rootHash(this.getter(log), size)),
      timestamp: new Date().toISOString(),
    };
    const sth: Sth = { payload, signature: (await signObject(this.aSigner, 'sth', payload)) as Sth['signature'] };
    log.sths.set(size, sth);
    return sth;
  }

  private async handlePost(req: IncomingMessage, res: ServerResponse, tenant: Tenant, body: string) {
    this.postCount++;
    const fault = this.takeFault();
    if (fault === 'http_503') return send(res, 503, { error: 'unavailable' }, { 'retry-after': '1' });
    if (fault === 'hang') {
      await sleep(this.hangMs);
      req.socket.destroy();
      return;
    }
    if (fault === 'reset') {
      req.socket.destroy();
      return;
    }
    let env: any;
    try {
      env = JSON.parse(body);
    } catch {
      return send(res, 422, { error: 'schema_invalid', details: 'json' });
    }
    // v0.1.9 (E1): optional escrow + escrow_sha256 pair (spec 02 §3 step 8b) — stripped before the frozen envelope schema
    let escrowSha: string | undefined;
    const dropEscrowCommit = fault === 'drop_escrow_commit';
    if (env && typeof env === 'object' && ('escrow' in env || 'escrow_sha256' in env)) {
      const { escrow, escrow_sha256, ...rest } = env;
      if (escrow === undefined || escrow_sha256 === undefined) return send(res, 422, { error: 'schema_invalid', details: 'escrow pair' });
      if (checkEscrowCustodyEnvelopeShape(escrow).length) return send(res, 422, { error: 'schema_invalid', details: checkEscrowCustodyEnvelopeShape(escrow) });
      if (escrowSha256(escrow) !== escrow_sha256) return send(res, 422, { error: 'escrow_hash_mismatch' });
      if (escrow.record_hash !== rest.record?.record_hash || escrow.agent_id !== rest.record?.agent_id || escrow.tenant_id !== rest.record?.tenant_id) return send(res, 422, { error: 'escrow_mismatch' });
      escrowSha = dropEscrowCommit ? undefined : escrow_sha256;
      env = rest;
    } else if (this.escrowRequired) return send(res, 422, { error: 'escrow_required' });
    // §3 #2 schema
    if (!this.validateEnvelope(env)) return send(res, 422, { error: 'schema_invalid', details: this.validateEnvelope.errors });
    const rec = env.record;
    const v = this.validators.get(rec?.phase);
    if (!v || !v(rec)) return send(res, 422, { error: 'schema_invalid', details: (v as any)?.errors ?? 'phase' });
    if (Object.keys(rec).some((k) => /salt|secret/.test(k))) return send(res, 422, { error: 'schema_invalid', details: 'salt/secret' });
    // #3–#8
    if (rec.tenant_id !== tenant.tenant_id) return send(res, 403, { error: 'tenant_mismatch' });
    if (rec.home_region !== this.region) return send(res, 422, { error: 'wrong_region' });
    if (
      (rec.data_categories !== undefined && !tenant.allow_data_categories) ||
      (rec.recipient_domain !== undefined && !tenant.allow_recipient_domain) ||
      (rec.reconcile_tag !== undefined && !tenant.allow_reconcile_tag)
    ) {
      return send(res, 422, { error: 'optional_field_disabled' });
    }
    const agent = this.agents.get(rec.agent_id);
    if (!agent || agent.tenant_id !== tenant.tenant_id) return send(res, 403, { error: 'unknown_agent' });
    const key = agent.keys.get(env.signature.key_id);
    if (!key) return send(res, 403, { error: 'unknown_key' });
    if (!key.active) return send(res, 403, { error: 'key_revoked' });
    if (!verifyObject(key.pk, 'submission', rec, env.signature)) return send(res, 422, { error: 'bad_signature' });
    // #9 dedup
    const log = this.logs.get(tenant.log_id)!;
    const existing = log.byHash.get(rec.record_hash);
    if (existing !== undefined) {
      const e = log.entries[existing]!;
      const same =
        toHex(canonicalize(e.record)) === toHex(canonicalize(rec)) && toHex(canonicalize(e.submission_sig)) === toHex(canonicalize(env.signature));
      return same ? send(res, 200, { receipt: log.receipts[existing] }) : send(res, 409, { error: 'record_hash_conflict' });
    }
    // chain status (§5)
    let prev: Receipt['payload']['chain']['prev'];
    if (rec.prev_hash === ZERO_HASH) prev = 'genesis';
    else {
      const ps = log.byHash.get(rec.prev_hash);
      prev = ps === undefined ? 'not_yet_seen' : log.entries[ps]!.record.agent_id === rec.agent_id ? 'found' : 'foreign';
    }
    const fork = log.entries.some((e) => e.record.agent_id === rec.agent_id && e.record.prev_hash === rec.prev_hash);
    const seq = log.entries.length;
    const entry: LogEntry = { spec: SPEC_ID, log_id: tenant.log_id, seq, received_at: new Date().toISOString(), record: rec, submission_sig: env.signature, ...(escrowSha ? { escrow_sha256: escrowSha } : {}) };
    const leaf = leafHash(canonicalize(entry));
    const payload: Receipt['payload'] = {
      spec: SPEC_ID,
      type: 'receipt',
      log_id: tenant.log_id,
      seq,
      tree_size: seq + 1,
      leaf_hash: toHex(leaf),
      record_hash: rec.record_hash,
      agent_id: rec.agent_id,
      signer_key_id: env.signature.key_id,
      received_at: entry.received_at,
      mmd_seconds: 10,
      chain: { prev, fork },
      mirrors: [],
      ...(escrowSha ? { escrow_sha256: escrowSha } : {}),
    };
    const receipt: Receipt = { payload, signature: (await signObject(this.aSigner, 'receipt', payload)) as Receipt['signature'] };
    log.entries.push(entry);
    log.leaves.push(leaf);
    log.receipts.push(receipt);
    log.byHash.set(rec.record_hash, seq);
    // post-commit faults
    if (fault === 'commit_then_reset') {
      req.socket.destroy();
      return;
    }
    if (fault === 'commit_then_hang') {
      await sleep(this.hangMs);
      req.socket.destroy();
      return;
    }
    if (fault === 'tamper_receipt_sig') {
      const bad = structuredClone(receipt);
      bad.payload.received_at = '2000-01-01T00:00:00.000Z';
      return send(res, 201, { receipt: bad });
    }
    if (fault === 'wrong_leaf') {
      const p2 = { ...payload, leaf_hash: '00'.repeat(32) };
      return send(res, 201, { receipt: { payload: p2, signature: await signObject(this.aSigner, 'receipt', p2) } });
    }
    if (fault === 'foreign_key') {
      return send(res, 201, { receipt: { payload, signature: await signObject(this.rogueSigner, 'receipt', payload) } });
    }
    return send(res, 201, { receipt });
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (s += c));
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
