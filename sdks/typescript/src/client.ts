// LedgerClient — the SDK core (frozen interface: sdks/README.md).
//
// Every record* call runs under one in-process lock, in this order:
//   1. build the full record (prev_hash = local chain head), new 32-byte m, salt = deriveSalt(m),
//      record_hash = SHA-256(JCS(record) || salt), sign both submission variants (sync / late);
//   2. ONE SQLite transaction: insert {full record, m, both envelopes} + advance chain head (durable);
//      if this fails nothing is sent (StoreWriteError);
//   3. drain older queued records first (original order, late_submission=true);
//   4. send this record synchronously (sync variant) and verify the receipt;
//   5. on failure apply the fail policy (intent only): closed -> FailClosedError + automatic
//      "not_executed" result; open -> stays queued, background flush sends it later as late.

import { applyRedaction, checkRedactionOptions } from './redaction.js';
import {
  computeRecordHash,
  deriveSalt,
  fromB64url,
  newRecordSecret,
  signObject,
  SoftwareEd25519Signer,
  toB64url,
  ZERO_HASH,
  canonicalizeToString,
  CanonicalizationError,
  escrowKeyId,
  escrowSha256,
  parseEscrowPublicKey,
  sealEscrowCustody,
  type EscrowCustodyKeys,
  keyFingerprint,
  SPEC_ID,
  verifySth,
  verifyInclusionHex,
  type Phase,
  type Receipt,
  type Signer,
} from '@adr-ledger/core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CustodyRequestError,
  FailClosedError,
  LedgerRejectedError,
  ReceiptInvalidError,
  RecordInputError,
  StoreWriteError,
} from './errors.js';
import { contentHash, isHex64, toolManifestContentHash } from './hashing.js';
import { coerceNumbers } from './numbers.js';
import { assembleFullRecord, buildSubmission } from './record.js';
import { verifyReceiptAgainst, type Variant } from './receipt.js';
import { ChainMovedError, OriginalStore, type StoredRecord } from './store.js';
import { checkBundle, isBetter, type BundleSummary, type ProofStore } from './proof-backfill.js';
import { Transport } from './transport.js';
import type {
  ActionClass,
  ConfigInput,
  EscrowFlushReport,
  EscrowPendingItem,
  EvidencePackage,
  FailMode,
  FailPolicy,
  FlushReport,
  IncidentNoticeInput,
  IntentInput,
  LedgerClientOptions,
  LedgerEvent,
  OriginalBundle,
  PinnedLedgerKey,
  ProofBackfillOptions,
  ProofBackfillReport,
  ProofBackfillStatus,
  RecordHandle,
  PlatformConfigInput,
  ResultInput,
} from './types.js';

export const SDK_VERSION = 'ts/0.1.0';

export const DEFAULT_FAIL_POLICY: Readonly<Record<ActionClass, FailMode>> = Object.freeze({
  payment: 'closed',
  delete: 'closed',
  order: 'open',
  send_message: 'open',
  modify_record: 'open',
  external_api: 'open',
  file_write: 'open',
  read_personal_data: 'open',
  other: 'open',
});

export function effectiveFailPolicy(override?: FailPolicy): Record<ActionClass, FailMode> {
  const out = { ...DEFAULT_FAIL_POLICY };
  for (const [k, v] of Object.entries(override ?? {})) {
    if (!(k in out)) throw new RecordInputError(`unknown action class in failPolicy: ${k}`);
    if (v !== 'closed' && v !== 'open') throw new RecordInputError(`failPolicy.${k} must be "closed" or "open"`);
    out[k as ActionClass] = v;
  }
  return out;
}

/** Context carried from the latest config record into every intent (persisted in the store). */
interface ConfigContext {
  config_hash: string;
  tool_manifest_hash: string;
  capture_policy_hash: string;
  system_prompt_hash?: string;
  policy_doc_hash?: string;
  model_provider?: string;
  model_id?: string;
  model_version?: string;
  fail_policy: Record<ActionClass, FailMode>;
  /** 平台模式：最近一次 recordPlatformConfig 所載（無則不存在）。 */
  platform_name?: string;
  platform_agent_id?: string;
  platform_agent_version?: string;
}

/** Hashed platform fields of a config record (平台模式). */
interface PlatformConfigFields {
  platform_name: string;
  platform_agent_id: string;
  platform_agent_version: string;
  platform_operation: string;
  platform_request_hash: string;
  platform_response_hash: string;
}

type SendResult =
  | { kind: 'submitted'; late: boolean; receipt: Receipt }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'receipt_invalid'; detail: string }
  | { kind: 'rejected'; detail: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** v0.1.12 (spec 06-escrow §7.13.1). */
const ESCROW_RETIRED =
  'the escrow option (adr-escrow/1, /2: background escrow to a recipient key) was retired in v0.1.12; remove it. Originals are escrowed only together with the record (custody option).';
/** v0.1.17 proof backfill defaults (spec 04 §4). */
const PROOF_BACKFILL_DEFAULTS: Required<ProofBackfillOptions> = {
  intervalMs: 86_400_000,
  initialDelayMs: 60_000,
  sthPollMs: 0,
  batchSize: 100,
  maxPerPass: 5000,
  upgradeWindowDays: 14,
};
/** A record whose fetch failed (or whose stored bundle is not yet anchored) is looked at again at most this often. */
const PROOF_RECHECK_MS = 10 * 60_000;
/** Hashes per GET /v1/dispute-holds request (server limit). */
const HOLD_QUERY_MAX = 50;

export class LedgerClient {
  private readonly store: OriginalStore;
  private readonly signer: Signer;
  private readonly transport: Transport;
  private readonly failPolicy: Record<ActionClass, FailMode>;
  private readonly now: () => Date;
  private readonly startedAt: number;
  private lock: Promise<unknown> = Promise.resolve();
  private ledgerKeys = new Map<string, Uint8Array>();
  private keysPinnedByOption: boolean;
  private recordsSinceHeartbeat = 0;
  private timers: NodeJS.Timeout[] = [];
  private breakerOpenUntil = 0;
  private breakerFailures = 0;
  private closed = false;
  /** v0.1.9 (E1): adr-escrow/3 wrap keys (null = custody off). */
  private readonly custodyKeys: EscrowCustodyKeys | null = null;
  /** v0.1.17: proof backfill settings (null = off: option false, or a store without proof support). */
  private readonly proofCfg: Required<ProofBackfillOptions> | null = null;
  private proofRun: Promise<ProofBackfillReport> | null = null;
  private lastSeenSth = -1;

  private constructor(private readonly opts: LedgerClientOptions) {
    checkRedactionOptions(opts.redaction);
    this.failPolicy = effectiveFailPolicy(opts.failPolicy);
    this.now = opts.now ?? (() => new Date());
    this.startedAt = this.now().getTime();
    this.signer =
      'sign' in opts.signer ? opts.signer : new SoftwareEd25519Signer(opts.signer.keyId, opts.signer.secretKey);
    this.transport = new Transport(opts.baseUrl, opts.apiToken, opts.timeoutMs ?? 5000, opts.fetch ?? fetch);
    this.store = new OriginalStore(opts.storePath);
    this.keysPinnedByOption = !!opts.ledgerKeys?.length;
    const pins: PinnedLedgerKey[] = opts.ledgerKeys?.length
      ? opts.ledgerKeys
      : JSON.parse(this.store.getMeta('ledger_keys') ?? '[]');
    for (const k of pins) this.ledgerKeys.set(k.key_id, fromB64url(k.public_key));
    if (opts.custody) {
      try {
        this.custodyKeys = custodyKeysFrom(opts.custody);
      } catch (e) {
        this.store.close();
        throw e;
      }
    }
    // v0.1.12 (spec 06-escrow §7.13.1): adr-escrow/1, /2 (原文加密託管 background escrow to a recipient key) are retired — refuse to
    // start rather than silently not escrowing. Originals are escrowed only with the record (`custody`, adr-escrow/3).
    if (opts.escrow !== undefined) {
      this.store.close();
      throw new RecordInputError(ESCROW_RETIRED);
    }
    if (opts.destroyOriginalsHoldCheck !== undefined && opts.destroyOriginalsHoldCheck !== 'fail_closed' && opts.destroyOriginalsHoldCheck !== 'fail_open') {
      this.store.close();
      throw new RecordInputError("destroyOriginalsHoldCheck must be 'fail_closed' or 'fail_open'");
    }
    try {
      this.proofCfg = proofBackfillConfig(opts.proofBackfill, this.store);
    } catch (e) {
      this.store.close();
      throw e;
    }
  }

  /** Opens (or creates) the local store, then starts heartbeat and background flush timers. */
  static async open(opts: LedgerClientOptions): Promise<LedgerClient> {
    const c = new LedgerClient(opts);
    await c.maybeReissueConfigForPolicy();
    const hb = opts.heartbeatIntervalMs ?? 60_000;
    if (hb > 0) c.timers.push(setInterval(() => void c.recordHeartbeat().catch((e) => c.emit({ type: 'heartbeat_error', detail: String(e) })), hb));
    const fl = opts.flushIntervalMs ?? 5_000;
    if (fl > 0) c.timers.push(setInterval(() => void (c.queueDepth() > 0 ? c.flush().catch(() => undefined) : undefined), fl));
    // v0.1.17 proof backfill: background only, outside the recording lock; never throws (backfillProofs reports instead).
    const pb = c.proofCfg;
    if (pb) {
      if (pb.initialDelayMs > 0) c.timers.push(setTimeout(() => void c.backfillProofs(), pb.initialDelayMs));
      if (pb.intervalMs > 0) c.timers.push(setInterval(() => void c.backfillProofs(), pb.intervalMs));
      if (pb.sthPollMs > 0) c.timers.push(setInterval(() => void c.pollSthAndBackfill(), pb.sthPollMs));
    }
    for (const t of c.timers) t.unref();
    return c;
  }

  // ------------------------------------------------------------------------------------------ public

  get agentId(): string {
    return this.opts.agentId;
  }

  get agentKeyId(): string {
    return this.signer.keyId;
  }

  /** v0.1.8：SDK 所用的時鐘（`now` 選項；預設系統時間）。確認輔助以此記確認時間，與紀錄之 client_time 同一來源。 */
  currentTime(): Date {
    return this.now();
  }

  failModeFor(actionClass: ActionClass): FailMode {
    return this.failPolicy[actionClass];
  }

  queueDepth(): number {
    return this.store.countPending(this.opts.agentId);
  }

  async recordConfig(input: ConfigInput): Promise<RecordHandle> {
    return this.locked(() => this.recordConfigLocked(input, undefined));
  }

  /**
   * 平台模式：把一次「呼叫雲端代理人平台 API 建立／修改代理人設定」的請求與回應記成一筆 config，
   * 含平台回傳的版本號。之後每筆 intent 以 `platform` 帶入執行時平台回報的版本；與此設定不同時發
   * `platform_version_unrecorded` 事件（驗證器三段比對 compare.platform 亦會標示）。
   * tool_manifest／capture_policy（或其 _hash）未給時沿用目前設定；第一次呼叫必須給。
   */
  async recordPlatformConfig(input: PlatformConfigInput): Promise<RecordHandle> {
    return this.locked(async () => {
      for (const f of ['platform_name', 'platform_agent_id', 'platform_agent_version', 'platform_operation'] as const) {
        const v = input[f];
        if (typeof v !== 'string' || v.length === 0) throw new RecordInputError(`${f} must be a non-empty string`);
      }
      if (input.platform_request === undefined || input.platform_response === undefined) {
        throw new RecordInputError('platform_request and platform_response are required (the API call being recorded)');
      }
      const ctx = this.context();
      const cfg: ConfigInput = { ...input };
      for (const k of ['platform_name', 'platform_agent_id', 'platform_agent_version', 'platform_operation', 'platform_request', 'platform_response']) {
        delete (cfg as Record<string, unknown>)[k];
      }
      if (cfg.tool_manifest === undefined && cfg.tool_manifest_hash === undefined) cfg.tool_manifest_hash = ctx?.tool_manifest_hash;
      if (cfg.capture_policy === undefined && cfg.capture_policy_hash === undefined) cfg.capture_policy_hash = ctx?.capture_policy_hash;
      const includeRaw = this.opts.includeRawPlatformPayload ?? true;
      if (includeRaw) cfg.ext = { ...(input.ext ?? {}), platform_request: input.platform_request, platform_response: input.platform_response };
      const platform: PlatformConfigFields = {
        platform_name: input.platform_name,
        platform_agent_id: input.platform_agent_id,
        platform_agent_version: input.platform_agent_version,
        platform_operation: input.platform_operation,
        platform_request_hash: contentHash(input.platform_request),
        platform_response_hash: contentHash(input.platform_response),
      };
      return this.recordConfigLocked(cfg, 'platform_api', platform);
    });
  }

  async recordIntent(input: IntentInput): Promise<RecordHandle> {
    return this.locked(async () => {
      const ctx = this.context();
      if (!ctx) throw new RecordInputError('recordConfig() must be called once before the first intent');
      const plain: Record<string, unknown> = {
        ...this.commonPlain('intent'),
        action_class: input.action_class,
        risk_tier: input.risk_tier,
        human_in_loop: input.human_in_loop,
        approval_kind: input.approval_kind,
        error_correction_offered: input.error_correction_offered,
        tool_manifest_hash: ctx.tool_manifest_hash,
        capture_policy_hash: ctx.capture_policy_hash,
        config_hash: ctx.config_hash,
        ...optionalPlain(input),
      };
      if (input.input_summary !== undefined && input.input_summary_hash !== undefined) {
        throw new RecordInputError('give input_summary or input_summary_hash, not both');
      }
      const hashed: Record<string, unknown> = {
        model_provider: ctx.model_provider,
        model_id: ctx.model_id,
        model_version: ctx.model_version,
        system_prompt_hash: ctx.system_prompt_hash,
        policy_doc_hash: ctx.policy_doc_hash,
        tool_name: input.tool_name,
        endpoint: input.endpoint,
        parameters: input.parameters,
        amount: input.amount,
        currency: input.currency,
        counterparty: input.counterparty,
        ...(input.approval ?? {}),
        input_summary_hash: input.input_summary !== undefined ? contentHash(input.input_summary) : input.input_summary_hash,
        trace_id: input.trace_id,
        session_id: input.session_id,
        parent_action_seq: input.parent_action_seq,
        pre_state_hash: input.pre_state_hash,
        ...providerIdFields(input),
        ...platformRuntimeFields(input.platform, ctx),
        ...(input.fields ?? {}),
        // v0.1.9 (E1): includeRawInput (default true) keeps the raw user input in the full record (hashed; escrowed)
        ext:
          (this.opts.includeRawInput ?? true) && input.input_summary !== undefined
            ? { ...(input.ext ?? {}), input_summary: input.input_summary }
            : input.ext,
      };
      if (input.platform) {
        const p = hashed as Record<string, unknown>;
        if (ctx.platform_agent_version !== undefined && (p.platform_agent_version !== ctx.platform_agent_version || p.platform_agent_id !== ctx.platform_agent_id)) {
          this.emit({
            type: 'platform_version_unrecorded',
            detail: `platform reported ${String(p.platform_agent_id)}@${String(p.platform_agent_version)} but the last recorded config has ${ctx.platform_agent_id}@${ctx.platform_agent_version}; that setting was not recorded by the SDK (console change?)`,
          });
        }
      }
      const row = await this.createRecord('intent', plain, hashed, input.action_class);
      const res = await this.deliverNew(row, this.failPolicy[input.action_class] === 'closed');
      if (res.kind === 'submitted') return this.handle(row.record_hash);
      if (this.failPolicy[input.action_class] === 'closed') {
        const reason = res.kind === 'rejected' ? 'rejected' : res.kind === 'receipt_invalid' ? 'receipt_invalid' : 'unavailable';
        // Evidence that the action was NOT executed; queued (ADR Ledger is unavailable) and late-submitted later.
        const blocked = res.kind === 'rejected'
          ? null
          : await this.createResultLocked(row, { result_status: 'not_executed', error: `ledger_${reason}_fail_closed` }, false);
        const h = this.handle(row.record_hash);
        this.emit({ type: 'fail_closed', record_hash: row.record_hash, detail: `${reason}: ${res.detail}` });
        const Cls = res.kind === 'rejected' ? LedgerRejectedError : FailClosedError;
        throw new Cls(
          `ADR Ledger ${reason} for fail-closed action_class=${input.action_class}; the action must not be executed (${res.detail})`,
          h,
          reason,
          blocked ? this.handle(blocked.record_hash) : null,
        );
      }
      return this.handle(row.record_hash);
    });
  }

  async recordResult(intent: RecordHandle | string, input: ResultInput): Promise<RecordHandle> {
    return this.locked(async () => {
      const intentHash = typeof intent === 'string' ? intent : intent.record_hash;
      if (!isHex64(intentHash)) throw new RecordInputError('intent must be a RecordHandle or a 64-hex record_hash');
      const row = this.store.get(intentHash);
      if (row && row.phase !== 'intent') throw new RecordInputError(`record ${intentHash} is a ${row.phase}, not an intent`);
      const res = await this.createResultLocked(
        row ?? { record_hash: intentHash, action_class: input.action_class ?? null, receipt: null },
        input,
        true,
      );
      return this.handle(res.record_hash);
    });
  }

  async recordHeartbeat(): Promise<RecordHandle> {
    return this.locked(async () => {
      const plain = {
        ...this.commonPlain('heartbeat'),
        records_since_last: this.recordsSinceHeartbeat,
        queue_depth: this.queueDepth(),
        agent_uptime: Math.max(0, Math.floor((this.now().getTime() - this.startedAt) / 1000)),
      };
      const row = await this.createRecord('heartbeat', plain, {}, null);
      this.recordsSinceHeartbeat = 0;
      await this.deliverNew(row);
      return this.handle(row.record_hash);
    });
  }

  async recordIncidentNotice(input: IncidentNoticeInput): Promise<RecordHandle> {
    return this.locked(async () => {
      for (const h of input.related_record_hashes ?? []) if (!isHex64(h)) throw new RecordInputError(`related_record_hashes: ${h} is not a hex64 hash`);
      const hashed = {
        discovered_at: input.discovered_at,
        notified_at: input.notified_at,
        notified_party: input.notified_party,
        notice_content_hash: input.notice_content !== undefined ? contentHash(input.notice_content) : input.notice_content_hash,
        related_record_hashes: input.related_record_hashes,
        ...(input.fields ?? {}),
        ext: input.ext,
      };
      const row = await this.createRecord('incident_notice', this.commonPlain('incident_notice'), hashed, null);
      await this.deliverNew(row);
      return this.handle(row.record_hash);
    });
  }

  /** Sends queued records in original order (late_submission=true). Stops at the first unavailability. */
  async flush(): Promise<FlushReport> {
    return this.locked(() => this.flushLocked());
  }

  /** Headers that carry the receipt into the outbound action . */
  attestHeaders(h: RecordHandle): Record<string, string> {
    const out: Record<string, string> = { 'X-Attest-Record': h.record_hash };
    if (h.log_id !== null && h.seq !== null) out['X-Attest-Seq'] = `${h.log_id}/${h.seq}`;
    return out;
  }

  getRecord(recordHash: string): RecordHandle | null {
    return this.store.get(recordHash) ? this.handle(recordHash) : null;
  }

  /**
   * E2: the last delivery error noted for a record (e.g. "422 escrow_required" for a rejected record, "503 …" while
   * queued); null when none or after it was submitted. Read-only; lets wrappers (MCP interceptor) report why ADR Ledger refused.
   */
  lastError(recordHash: string): string | null {
    return this.store.get(recordHash)?.last_error ?? null;
  }

  /** v0.1.9 (E1): the adr-escrow/3 envelope sent with a record (null when custody was off for it, or after deletion). */
  custodyEnvelope(recordHash: string): Record<string, unknown> | null {
    const c = this.store.custodyEnvelope(recordHash);
    return c ? (JSON.parse(c.envelope) as Record<string, unknown>) : null;
  }

  /**
   * Deletes the LOCAL copy only (v0.1.11, spec 06-escrow §7.12): overwrites the local original and m and drops the local
   * custody envelope; the fingerprint, receipt and chain stay. The escrowed copy held by ADR Ledger is NOT affected — a
   * tenant cannot destroy it (it is destroyed only at the end of the contractual retention, at least 5 years, or on an
   * erasure request made by the data subject in person). Records not yet accepted by ADR Ledger (no receipt) are refused,
   * so the escrowed copy is never lost before it was delivered. `basis` is accepted for source compatibility and ignored.
   */
  async destroyOriginals(recordHashes: string[], basis?: string): Promise<{ destroyed: string[]; scope: 'local'; adr_escrow: 'kept' }> {
    void basis;
    return this.locked(async () => {
      for (const h of recordHashes) {
        if (!isHex64(h)) throw new RecordInputError(`${h} is not a hex64 record_hash`);
        const row = this.store.get(h);
        if (!row) throw new RecordInputError(`${h} is not in the local store`);
        if (!row.receipt) throw new RecordInputError(`${h} has not been accepted by ADR Ledger yet (no receipt); its original cannot be destroyed before delivery`);
      }
      await this.checkDisputeHolds([...new Set(recordHashes)]);
      this.store.purgeOriginals(recordHashes, this.now().toISOString());
      this.emit({ type: 'originals_destroyed', detail: recordHashes.join(',') });
      return { destroyed: [...recordHashes], scope: 'local' as const, adr_escrow: 'kept' as const };
    });
  }

  /**
   * v0.1.12 (spec 06-escrow §7.13.4): a dispute preservation notice obliges the parties to keep the evidence — refuse to
   * delete local originals it covers (CustodyRequestError 'legal_hold', nothing deleted). ADR Ledger unreachable or not
   * answering → CustodyRequestError 'hold_check_unavailable' (fail_closed, default) or delete anyway with a
   * 'hold_check_skipped' event (fail_open).
   */
  private async checkDisputeHolds(hashes: string[]): Promise<void> {
    const held: Array<{ record_hash: string; notice_ids: string[] }> = [];
    for (let i = 0; i < hashes.length; i += HOLD_QUERY_MAX) {
      const chunk = hashes.slice(i, i + HOLD_QUERY_MAX);
      const out = await this.transport.get(`/v1/dispute-holds?record_hashes=${chunk.join(',')}`);
      const items = out.kind === 'ok' && Array.isArray(out.body?.items) ? (out.body.items as Array<{ record_hash: string; held: boolean; notice_ids: string[] }>) : null;
      if (!items || chunk.some((h) => !items.some((x) => x.record_hash === h && typeof x.held === 'boolean'))) {
        const why = out.kind === 'ok' ? 'unexpected answer' : out.kind === 'unavailable' ? out.detail : out.kind === 'rejected' ? `${out.status} ${out.error}` : out.kind;
        if ((this.opts.destroyOriginalsHoldCheck ?? 'fail_closed') === 'fail_open') {
          this.emit({ type: 'hold_check_skipped', detail: `${why}; deleted without checking dispute holds: ${chunk.join(',')}` });
          continue;
        }
        throw new CustodyRequestError(`cannot check dispute holds with ADR Ledger (${why}); nothing was deleted (destroyOriginalsHoldCheck 'fail_closed')`, 'hold_check_unavailable', { detail: why });
      }
      for (const x of items) if (x.held) held.push({ record_hash: x.record_hash, notice_ids: x.notice_ids });
    }
    if (held.length) throw new CustodyRequestError('a dispute preservation notice covers these records; their local originals must be kept (nothing was deleted)', 'legal_hold', { held });
  }

  /** Original package (spec 04 §1): full record + salt (= deriveSalt(m)); m is never exported. */
  exportOriginal(recordHash: string): OriginalBundle {
    const row = this.mustGet(recordHash);
    this.assertNotDestroyed(recordHash);
    return originalFromRow(row);
  }

  exportEvidence(recordHash: string): EvidencePackage {
    const row = this.mustGet(recordHash);
    this.assertNotDestroyed(recordHash);
    return {
      original: originalFromRow(row),
      // submitted: the variant ADR Ledger holds; otherwise the late variant (queued records are always flushed as late).
      envelope: envelopeOf(row, row.status === 'submitted' ? row.late_submission === 1 : true),
      receipt: row.receipt ? (JSON.parse(row.receipt) as Receipt) : null,
      ...(this.store.custodyEnvelope(recordHash) ? { escrow: JSON.parse(this.store.custodyEnvelope(recordHash)!.envelope) } : {}),
      agent_key: { key_id: this.signer.keyId, alg: 'Ed25519', public_key: toB64url(this.signer.publicKey) },
      ...(this.storedProofBundle(recordHash) ? { proof_bundle: this.storedProofBundle(recordHash)! } : {}),
    };
  }

  /** Writes <record_hash>.original.json and <record_hash>.evidence.json for every record of this agent. */
  exportAll(dir: string): number {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let n = 0;
    for (const row of this.store.all(this.opts.agentId)) {
      if (this.store.getMeta(`destroyed:${row.record_hash}`)) continue; // v0.1.9: lawfully deleted originals are gone
      writeFileSync(join(dir, `${row.record_hash}.original.json`), JSON.stringify(originalFromRow(row), null, 2), { mode: 0o600 });
      writeFileSync(join(dir, `${row.record_hash}.evidence.json`), JSON.stringify(this.exportEvidence(row.record_hash), null, 2), { mode: 0o600 });
      // v0.1.17: the backfilled proof bundle, as the verifier reads it (adr-verify <original> <bundle>)
      const pbundle = this.storedProofBundle(row.record_hash);
      if (pbundle) writeFileSync(join(dir, `${row.record_hash}.bundle.json`), JSON.stringify(pbundle, null, 2), { mode: 0o600 });
      n++;
    }
    return n;
  }

  /**
   * Assembles a proof bundle (spec 04 §2) for a submitted record from ADR Ledger's proof API and verifies the
   * inclusion proof and STH signature locally. timestamps/anchors are empty until anchoring.
   */
  async fetchProofBundle(recordHash: string): Promise<Record<string, unknown>> {
    const row = this.mustGet(recordHash);
    if (row.status !== 'submitted' || !row.receipt) throw new RecordInputError('record has no verified receipt yet');
    const receipt = JSON.parse(row.receipt) as Receipt;
    const p = receipt.payload;
    const leafInput = leafInputOf(row, receipt);
    const out = await this.transport.get(`/v1/logs/${p.log_id}/proof/inclusion?seq=${p.seq}`);
    if (out.kind !== 'ok') throw new ReceiptInvalidError(`inclusion proof unavailable: ${JSON.stringify(out)}`, 'proof_unavailable');
    const proof = out.body as { seq: number; tree_size: number; leaf_hash: string; audit_path: string[]; sth: any };
    await this.ensureKeys();
    const lk = (id: string) => this.ledgerKeys.get(id);
    if (!verifySth(proof.sth, lk)) throw new ReceiptInvalidError('STH signature does not verify', 'bad_sth');
    if (proof.sth.payload.tree_size !== proof.tree_size) throw new ReceiptInvalidError('inclusion tree_size != STH tree_size', 'bad_proof');
    if (!verifyInclusionHex(p.leaf_hash, p.seq, proof.tree_size, proof.audit_path, proof.sth.payload.root_hash)) {
      throw new ReceiptInvalidError('inclusion proof does not verify', 'bad_proof');
    }
    return {
      spec: SPEC_ID,
      type: 'proof_bundle',
      created_at: this.now().toISOString(),
      region: this.opts.homeRegion,
      entry: { leaf_input: leafInput, leaf_hash: p.leaf_hash },
      receipt,
      inclusion: { seq: p.seq, tree_size: proof.tree_size, audit_path: proof.audit_path },
      sth: proof.sth,
      consistency: [],
      timestamps: [],
      anchors: [],
      keys: {
        a_log_keys: [...this.ledgerKeys.entries()].map(([key_id, pk]) => ({ key_id, alg: 'Ed25519', public_key: toB64url(pk) })),
        agent_key: { key_id: this.signer.keyId, alg: 'Ed25519', public_key: toB64url(this.signer.publicKey) },
      },
    };
  }

  // ------------------------------------------------------------------ v0.1.17 proof backfill (added; spec 04 §4)

  /**
   * One proof backfill pass (the background timer calls this; it may also be called directly, e.g. from a cron job or
   * before shutting down). For submitted records without a stored proof bundle — and stored ones not yet anchored, within
   * `upgradeWindowDays` — fetches GET /v1/logs/{log_id}/proof/bundle, checks it locally against the stored receipt,
   * signed submission and pinned log keys, and keeps it in the local store. An older service without that route: the
   * inclusion proof + STH (fetchProofBundle) is kept instead and upgraded later. Read-only towards ADR Ledger; does not
   * take the recording lock; never throws — failures are counted, kept per record (proofBackfillStatus) and emitted as
   * 'proof_backfill_error'. Concurrent calls share one pass.
   */
  backfillProofs(): Promise<ProofBackfillReport> {
    if (this.proofRun) return this.proofRun;
    const run = this.backfillPass().catch((e): ProofBackfillReport => {
      this.emit({ type: 'proof_backfill_error', detail: `pass failed: ${(e as Error).message}` });
      return { checked: 0, stored: 0, upgraded: 0, not_yet_covered: 0, failed: 0, skipped_reason: this.closed ? 'closed' : 'ledger_unavailable' };
    });
    this.proofRun = run.finally(() => (this.proofRun = null));
    return this.proofRun;
  }

  /** v0.1.17: the proof bundle kept by the backfill for a record (null when none yet). */
  storedProofBundle(recordHash: string): Record<string, unknown> | null {
    const ps = this.proofStore();
    const r = ps?.proofRow(recordHash);
    return r?.bundle ? (JSON.parse(r.bundle) as Record<string, unknown>) : null;
  }

  /** v0.1.17: backfill state of a record (null when the backfill has not looked at it yet, or the store has no proof support). */
  proofBackfillStatus(recordHash: string): ProofBackfillStatus | null {
    const r = this.proofStore()?.proofRow(recordHash);
    if (!r) return null;
    return {
      record_hash: r.record_hash,
      source: r.source,
      sth_tree_size: r.sth_tree_size,
      timestamped: r.timestamped === 1,
      anchor_status: (r.anchor_status as ProofBackfillStatus['anchor_status']) ?? null,
      fetched_at: r.fetched_at,
      checked_at: r.checked_at,
      attempts: r.attempts,
      last_error: r.last_error,
    };
  }

  private proofStore(): (ProofStore & { isOpen: boolean }) | null {
    if (this.closed) return null;
    const s = this.store as unknown as Partial<ProofStore> & { isOpen: boolean };
    return typeof s.proofCandidates === 'function' && s.isOpen ? (s as ProofStore & { isOpen: boolean }) : null;
  }

  private async backfillPass(): Promise<ProofBackfillReport> {
    const rep: ProofBackfillReport = { checked: 0, stored: 0, upgraded: 0, not_yet_covered: 0, failed: 0, skipped_reason: null };
    const cfg = this.proofCfg ?? (this.opts.proofBackfill === false ? null : proofBackfillConfig(this.opts.proofBackfill, this.store));
    if (!cfg) return { ...rep, skipped_reason: this.opts.proofBackfill === false ? 'disabled' : 'store_unsupported' };
    if (this.breakerOpen()) return { ...rep, skipped_reason: 'ledger_unavailable' };
    const nowMs = this.now().getTime();
    const ps = this.proofStore();
    if (!ps) return { ...rep, skipped_reason: this.closed || !this.store.isOpen ? 'closed' : 'store_unsupported' };
    const cutoff = new Date(nowMs - PROOF_RECHECK_MS).toISOString();
    const upgradeSince = new Date(nowMs - cfg.upgradeWindowDays * 86_400_000).toISOString();
    let after = 0;
    let processed = 0;
    let keysReady = false;
    // Pages of batchSize in local_id order (keyset: each record at most once per pass), until none left or maxPerPass.
    for (;;) {
      const page = this.proofStore();
      if (!page) return { ...rep, skipped_reason: 'closed' };
      const rows = page.proofCandidates(this.opts.agentId, cutoff, upgradeSince, after, cfg.batchSize);
      if (!rows.length) break;
      if (!keysReady) {
        if (!(await this.ensureKeys())) return { ...rep, skipped_reason: 'ledger_unavailable' };
        keysReady = true;
      }
      for (const row of rows) {
        if (processed >= cfg.maxPerPass) return rep;
        processed++;
        after = row.local_id;
        if (this.closed) return { ...rep, skipped_reason: 'closed' };
        rep.checked++;
        const receipt = JSON.parse(row.receipt!) as Receipt;
        const p = receipt.payload;
        const at = () => this.now().toISOString();
        const fail = (why: string) => {
          rep.failed++;
          this.proofStore()?.noteProofFailure(row.record_hash, p.log_id, p.seq, at(), why);
          this.emit({ type: 'proof_backfill_error', record_hash: row.record_hash, detail: why });
        };
        let bundle: unknown;
        let source: 'bundle' | 'inclusion' = 'bundle';
        const out = await this.transport.get(`/v1/logs/${p.log_id}/proof/bundle?seq=${p.seq}`);
        if (out.kind === 'ok') {
          bundle = out.body?.bundle;
        } else if (out.kind === 'unavailable') {
          this.emit({ type: 'proof_backfill_error', detail: `ADR Ledger unavailable: ${out.detail}; pass stopped` });
          return { ...rep, skipped_reason: 'ledger_unavailable' };
        } else if (out.kind === 'rejected' && (out.status === 401 || out.status === 403)) {
          this.emit({ type: 'proof_backfill_error', detail: `${out.status} ${out.error}; pass stopped` });
          return { ...rep, skipped_reason: 'unauthorized' };
        } else if (out.kind === 'not_found') {
          // Not yet covered by an STH (within the MMD) — or a service older than v0.1.17 (no such route): fall back to the
          // inclusion proof + STH, which answers 404 too while the leaf is not covered.
          try {
            bundle = await this.fetchProofBundle(row.record_hash);
            source = 'inclusion';
          } catch (e) {
            if (e instanceof ReceiptInvalidError && e.code === 'proof_unavailable') {
              if (/not_found/.test(e.message)) {
                rep.not_yet_covered++;
                continue;
              }
              if (/unavailable/.test(e.message)) return { ...rep, skipped_reason: 'ledger_unavailable' };
            }
            fail(`inclusion fallback: ${(e as Error).message}`);
            continue;
          }
        } else {
          fail(`proof bundle: ${out.kind === 'rejected' ? `${out.status} ${out.error}` : out.kind}`);
          continue;
        }
        let sum: BundleSummary;
        try {
          sum = checkBundle(
            bundle,
            { leafInput: leafInputOf(row, receipt), receipt, agentKey: { key_id: this.signer.keyId, public_key: toB64url(this.signer.publicKey) } },
            (id) => this.ledgerKeys.get(id),
            (id) => {
              const k = this.ledgerKeys.get(id);
              return k ? toB64url(k) : undefined;
            },
          );
        } catch (e) {
          fail(`local check failed: ${(e as Error).message}`);
          continue;
        }
        const st = this.proofStore();
        if (!st) return { ...rep, skipped_reason: 'closed' };
        const prev = st.proofRow(row.record_hash);
        const had = prev?.bundle ? { timestamped: prev.timestamped === 1, anchor_status: prev.anchor_status as BundleSummary['anchor_status'], source: prev.source } : null;
        if (had && !isBetter(had, { ...sum, source })) {
          st.touchProof(row.record_hash, at());
          continue;
        }
        st.putProof({
          record_hash: row.record_hash,
          log_id: p.log_id,
          seq: p.seq,
          bundle: canonicalizeToString(bundle),
          source,
          sth_tree_size: sum.sth_tree_size,
          timestamped: sum.timestamped ? 1 : 0,
          anchor_status: sum.anchor_status,
          fetched_at: at(),
          checked_at: at(),
        });
        if (had) rep.upgraded++;
        else rep.stored++;
        this.emit({ type: 'proof_backfilled', record_hash: row.record_hash, detail: `${had ? 'upgraded' : 'stored'} ${source} sth=${sum.sth_tree_size} timestamped=${sum.timestamped} anchor=${sum.anchor_status ?? 'none'}` });
      }
    }
    return rep;
  }

  /** sthPollMs: run a pass when the tenant's latest STH grew since the last poll. */
  private async pollSthAndBackfill(): Promise<void> {
    try {
      const ps = this.proofStore();
      if (!ps || this.breakerOpen()) return;
      const last = this.store.all(this.opts.agentId).reverse().find((r) => r.receipt);
      if (!last) return;
      const logId = (JSON.parse(last.receipt!) as Receipt).payload.log_id;
      const out = await this.transport.get(`/v1/logs/${logId}/sth`);
      const size = out.kind === 'ok' ? Number(out.body?.sth?.payload?.tree_size) : NaN;
      if (!Number.isSafeInteger(size) || size <= this.lastSeenSth) return;
      this.lastSeenSth = size;
      await this.backfillProofs();
    } catch (e) {
      this.emit({ type: 'proof_backfill_error', detail: `STH poll failed: ${(e as Error).message}` });
    }
  }

  // ------------------------------------------------------------------ 原文加密託管 escrow (added)

  /** RETIRED (v0.1.12): always null. */
  get escrowRecipientKeyId(): string | null {
    return null; // v0.1.12: adr-escrow/1, /2 retired (an `escrow` option refuses to start)
  }

  /** RETIRED (v0.1.12): always empty. */
  escrowPending(): EscrowPendingItem[] {
    return [];
  }

  /** RETIRED (v0.1.12): throws RecordInputError. */
  async flushEscrow(): Promise<EscrowFlushReport> {
    throw new RecordInputError(ESCROW_RETIRED);
  }

  /** RETIRED (v0.1.12): throws RecordInputError (the deployer copy was removed in v0.1.11). */
  async exportEscrow(recordHash: string): Promise<Record<string, unknown>> {
    void recordHash;
    throw new RecordInputError(ESCROW_RETIRED);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    await this.lock.catch(() => undefined);
    this.store.close();
  }

  // ------------------------------------------------------------------------------------------ internals

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('LedgerClient is closed'));
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private emit(e: LedgerEvent): void {
    try {
      this.opts.onEvent?.(e);
    } catch {
      /* listener errors never break recording */
    }

  }

  private commonPlain(phase: Phase): Record<string, unknown> {
    return {
      schema_version: '0.1',
      canonicalization: 'jcs-1/nfc',
      tenant_id: this.opts.tenantId,
      vendor_id: this.opts.vendorId,
      deployer_id: this.opts.deployerId,
      agent_id: this.opts.agentId,
      phase,
      home_region: this.opts.homeRegion,
      client_time: this.now().toISOString(),
      sdk_version: SDK_VERSION,
    };
  }

  private context(): ConfigContext | null {
    const s = this.store.getMeta(`ctx:${this.opts.agentId}`);
    return s ? (JSON.parse(s) as ConfigContext) : null;
  }

  private async maybeReissueConfigForPolicy(): Promise<void> {
    const ctx = this.context();
    if (!ctx) return;
    if (canonicalizeToString(ctx.fail_policy) === canonicalizeToString(this.failPolicy)) return;
    // fail policy overrides are part of the config record (SDK 必做 3): re-issue on change.
    await this.locked(() =>
      this.recordConfigLocked(
        {
          model_provider: ctx.model_provider,
          model_id: ctx.model_id,
          model_version: ctx.model_version,
          system_prompt_hash: ctx.system_prompt_hash,
          policy_doc_hash: ctx.policy_doc_hash,
          tool_manifest_hash: ctx.tool_manifest_hash,
          capture_policy_hash: ctx.capture_policy_hash,
        },
        'fail_policy_changed',
      ),
    );
  }

  private async recordConfigLocked(input: ConfigInput, changeReason: string | undefined, platform?: PlatformConfigFields): Promise<RecordHandle> {
    const pick = (raw: unknown, hash: string | undefined, name: string): string | undefined => {
      if (raw !== undefined && hash !== undefined) throw new RecordInputError(`give ${name} or ${name}_hash, not both`);
      const h = raw !== undefined ? (name === 'tool_manifest' ? toolManifestContentHash(raw) : contentHash(raw)) : hash;
      if (h !== undefined && !isHex64(h)) throw new RecordInputError(`${name}_hash must be 64 lowercase hex`);
      return h;
    };
    const tool_manifest_hash = pick(input.tool_manifest, input.tool_manifest_hash, 'tool_manifest');
    const capture_policy_hash = pick(input.capture_policy, input.capture_policy_hash, 'capture_policy');
    if (!tool_manifest_hash) throw new RecordInputError('config requires tool_manifest or tool_manifest_hash');
    if (!capture_policy_hash) throw new RecordInputError('config requires capture_policy or capture_policy_hash');
    const system_prompt_hash = pick(input.system_prompt, input.system_prompt_hash, 'system_prompt');
    const policy_doc_hash = pick(input.policy_doc, input.policy_doc_hash, 'policy_doc');
    const plain = { ...this.commonPlain('config'), tool_manifest_hash, capture_policy_hash };
    const hashed: Record<string, unknown> = {
      model_provider: input.model_provider,
      model_id: input.model_id,
      model_version: input.model_version,
      system_prompt_hash,
      policy_doc_hash,
      authorization_scope: input.authorization_scope,
      fail_policy: this.failPolicy,
      change_reason: changeReason,
      ...(platform ?? {}),
      ...(input.fields ?? {}),
      ext: input.ext,
    };
    const ctxOf = (recordHash: string): ConfigContext => ({
      config_hash: recordHash,
      tool_manifest_hash,
      capture_policy_hash,
      system_prompt_hash,
      policy_doc_hash,
      model_provider: input.model_provider,
      model_id: input.model_id,
      model_version: input.model_version,
      fail_policy: this.failPolicy,
      ...(platform
        ? { platform_name: platform.platform_name, platform_agent_id: platform.platform_agent_id, platform_agent_version: platform.platform_agent_version }
        : {}),
    });
    const row = await this.createRecord('config', plain, hashed, null, (h) => ({
      [`ctx:${this.opts.agentId}`]: JSON.stringify(ctxOf(h)),
    }));
    await this.deliverNew(row);
    return this.handle(row.record_hash);
  }

  private async createResultLocked(
    intent: Pick<StoredRecord, 'record_hash' | 'action_class' | 'receipt'>,
    input: ResultInput,
    deliver: boolean,
  ): Promise<StoredRecord> {
    const actionClass = (intent.action_class ?? input.action_class) as ActionClass | null;
    if (!actionClass) throw new RecordInputError('intent not in local store: pass action_class');
    if (input.action_class && intent.action_class && input.action_class !== intent.action_class) {
      throw new RecordInputError(`action_class ${input.action_class} differs from the intent's ${intent.action_class}`);
    }
    if (input.result !== undefined && input.result_payload_hash !== undefined) {
      throw new RecordInputError('give result or result_payload_hash, not both');
    }
    const ctx = this.context();
    const intentSeq = intent.receipt ? (JSON.parse(intent.receipt) as Receipt).payload.seq : undefined;
    const plain = {
      ...this.commonPlain('result'),
      action_class: actionClass,
      intent_hash: intent.record_hash,
      intent_seq: intentSeq,
      capture_policy_hash: ctx?.capture_policy_hash,
      config_hash: ctx?.config_hash,
      ...optionalPlain(input),
    };
    const includeRaw = this.opts.includeRawResult ?? true;
    const ext = { ...(input.ext ?? {}) } as Record<string, unknown>;
    if (includeRaw && input.result !== undefined) ext.result_payload = input.result;
    const hashed: Record<string, unknown> = {
      result_status: input.result_status,
      result_payload_hash: input.result !== undefined ? contentHash(input.result) : input.result_payload_hash,
      pre_state_hash: input.pre_state_hash,
      post_state_hash: input.post_state_hash,
      error: input.error,
      trace_id: input.trace_id,
      session_id: input.session_id,
      ...providerIdFields(input),
      ...(input.fields ?? {}),
      ext: Object.keys(ext).length ? ext : undefined,
    };
    const row = await this.createRecord('result', plain, hashed, actionClass);
    if (deliver) await this.deliverNew(row);
    return row;
  }

  private async createRecord(
    phase: Phase,
    plainIn: Record<string, unknown>,
    hashedIn: Record<string, unknown>,
    actionClass: ActionClass | null,
    metaFor?: (recordHash: string) => Record<string, string>,
  ): Promise<StoredRecord> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const prev = this.store.chainHead(this.opts.agentId)?.head ?? ZERO_HASH;
      const coerced = coerceNumbers(hashedIn) as Record<string, unknown>;
      // A7（v0.1.19）：遮蔽在算指紋之前（intent／result／incident_notice）；被遮蔽之原值不進原文庫
      const hashed = this.opts.redaction && REDACTED_PHASES.has(phase) ? applyRedaction(stripUndefined(coerced), this.opts.redaction) : coerced;
      const full = assembleFullRecord(phase, { ...plainIn, prev_hash: prev }, hashed);
      const m = this.opts._testHooks?.newSecret?.() ?? newRecordSecret();
      let recordHash: string;
      let fullText: string;
      try {
        fullText = canonicalizeToString(full);
        recordHash = computeRecordHash(full, deriveSalt(m));
      } catch (e) {
        if (e instanceof CanonicalizationError) throw new RecordInputError(`record cannot be canonicalized: ${e.message}`);
        throw e;
      }
      // v0.1.9 (E1): seal the original (record + m) now, in memory; stored in the same SQLite transaction as the record and
      // sent in the same request as the fingerprint. Sealing refuses a wrong preimage.
      let custody: { envelope: string; escrow_sha256: string } | undefined;
      if (this.custodyKeys) {
        const env = await sealEscrowCustody(this.custodyKeys, { tenant_id: this.opts.tenantId, agent_id: this.opts.agentId, record_hash: recordHash, record: full, record_secret: m }, this.opts._testHooks?.custodyRng?.());
        custody = { envelope: canonicalizeToString(env), escrow_sha256: escrowSha256(env) };
      }
      const subSync = buildSubmission(full, recordHash, false);
      const subLate = buildSubmission(full, recordHash, true);
      const sigSync = await signObject(this.signer, 'submission', subSync);
      const sigLate = await signObject(this.signer, 'submission', subLate);
      try {
        this.store.insertRecord(
          {
            agent_id: this.opts.agentId,
            record_hash: recordHash,
            prev_hash: prev,
            phase,
            action_class: actionClass,
            full_record: fullText,
            record_secret: m,
            submission: canonicalizeToString(subSync),
            sig_sync: JSON.stringify(sigSync),
            sig_late: JSON.stringify(sigLate),
            created_at: this.now().toISOString(),
          },
          prev,
          ZERO_HASH,
          metaFor?.(recordHash),
          this.opts._testHooks?.beforeCommit,
          custody,
        );
      } catch (e) {
        if (e instanceof ChainMovedError) continue; // another writer on the same store; rebuild on the new head
        throw e;
      }
      if (phase !== 'heartbeat') this.recordsSinceHeartbeat++;
      this.emit({ type: 'stored', record_hash: recordHash, detail: phase });
      await this.opts._testHooks?.afterStore?.(recordHash);
      return this.store.get(recordHash)!;
    }
    throw new StoreWriteError('chain head kept moving (is another process writing this agent?)');
  }

  /** Drains older queued records, then sends `row` synchronously (with retries). */
  /**
   * Circuit breaker: after ADR Ledger was unavailable, fail-open records skip the synchronous attempt for a
   * back-off window (base, doubling, capped) and go straight to the queue, so an ADR Ledger outage does not add
   * a timeout to every agent action. Fail-closed intents (`force`) always get a real attempt.
   * flush() (explicit or background) ignores the breaker; any successful send closes it.
   */
  private breakerOpen(): boolean {
    return Date.now() < this.breakerOpenUntil;
  }

  private noteAvailability(ok: boolean): void {
    const base = this.opts.breakerBaseMs ?? 2000;
    if (ok || base <= 0) {
      this.breakerFailures = 0;
      this.breakerOpenUntil = 0;
      return;
    }
    this.breakerFailures++;
    const wait = Math.min(this.opts.breakerMaxMs ?? 30_000, base * 2 ** Math.min(this.breakerFailures - 1, 20));
    this.breakerOpenUntil = Date.now() + wait;
  }

  private async deliverNew(row: StoredRecord, force = false): Promise<SendResult> {
    if (!force && this.breakerOpen()) {
      this.emit({ type: 'queued', record_hash: row.record_hash, detail: 'circuit open (ADR Ledger recently unavailable)' });
      return { kind: 'unavailable', detail: 'circuit open' };
    }
    const older = this.store.pending(this.opts.agentId).filter((r) => r.local_id < row.local_id);
    if (older.length) {
      const rep = await this.flushRows(older);
      if (rep.stopped_reason) {
        this.emit({ type: 'queued', record_hash: row.record_hash, detail: `queue not drained: ${rep.stopped_reason}` });
        return { kind: rep.stopped_reason, detail: 'older queued records could not be delivered' };
      }
    }
    const retries = this.opts.syncRetries ?? 1;
    let res: SendResult = { kind: 'unavailable', detail: 'not attempted' };
    for (let i = 0; i <= retries; i++) {
      res = await this.sendRow(this.store.get(row.record_hash)!, false);
      if (res.kind !== 'unavailable') break;
      if (i < retries) await sleep(150 * (i + 1));
    }
    if (res.kind === 'unavailable' || res.kind === 'receipt_invalid') {
      this.emit({ type: 'queued', record_hash: row.record_hash, detail: res.detail });
    }
    return res;
  }

  private async flushLocked(): Promise<FlushReport> {
    return this.flushRows(this.store.pending(this.opts.agentId));
  }

  private async flushRows(rows: StoredRecord[]): Promise<FlushReport> {
    let sent = 0;
    let rejected = 0;
    for (let i = 0; i < rows.length; i++) {
      const res = await this.sendRow(rows[i]!, true);
      if (res.kind === 'submitted') sent++;
      else if (res.kind === 'rejected') rejected++;
      else return { sent, rejected, remaining: this.queueDepth(), stopped_reason: res.kind };
    }
    return { sent, rejected, remaining: this.queueDepth(), stopped_reason: null };
  }

  private async ensureKeys(): Promise<boolean> {
    if (this.ledgerKeys.size > 0) return true;
    const out = await this.transport.get('/v1/keys');
    if (out.kind !== 'ok' || !Array.isArray(out.body?.keys)) return false;
    const pins: PinnedLedgerKey[] = [];
    for (const k of out.body.keys) {
      if (k?.alg !== 'Ed25519' || typeof k.key_id !== 'string' || typeof k.public_key !== 'string') continue;
      const pk = fromB64url(k.public_key);
      if (pk.length !== 32) continue;
      if (k.fingerprint && k.fingerprint !== keyFingerprint(pk)) continue;
      pins.push({ key_id: k.key_id, public_key: k.public_key });
    }
    if (!pins.length) return false;
    // Trust on first use: pinned in the store; later unknown key ids are refused (rotate via ledgerKeys option).
    this.store.setMeta('ledger_keys', JSON.stringify(pins));
    for (const k of pins) this.ledgerKeys.set(k.key_id, fromB64url(k.public_key));
    return true;
  }

  private async sendRow(row: StoredRecord, late: boolean): Promise<SendResult> {
    const custody = this.store.custodyEnvelope(row.record_hash);
    const env = custody ? { ...envelopeOf(row, late), escrow: JSON.parse(custody.envelope), escrow_sha256: custody.escrow_sha256 } : envelopeOf(row, late);
    const out = await this.transport.postRecord(env);
    await this.opts._testHooks?.afterSend?.(row.record_hash);
    let receiptBody: unknown;
    if (out.kind === 'ok') {
      receiptBody = out.body?.receipt ?? out.body;
    } else if (out.kind === 'conflict') {
      // Same record_hash already in ADR Ledger's log with the other signed variant (e.g. the sync attempt was
      // committed but its response was lost). Fetch what ADR Ledger holds and verify it against our variants.
      const got = await this.transport.getRecord(row.record_hash);
      if (got.kind !== 'ok') {
        const detail = `409 then lookup ${got.kind}`;
        this.store.noteAttempt(row.record_hash, detail);
        if (got.kind === 'unavailable') this.noteAvailability(false);
        return got.kind === 'unavailable' ? { kind: 'unavailable', detail } : { kind: 'receipt_invalid', detail };
      }
      receiptBody = got.body?.receipt ?? got.body;
      this.emit({ type: 'recovered_receipt', record_hash: row.record_hash });
    } else if (out.kind === 'unavailable') {
      this.store.noteAttempt(row.record_hash, out.detail);
      this.noteAvailability(false);
      this.emit({ type: 'unavailable', record_hash: row.record_hash, detail: out.detail });
      return { kind: 'unavailable', detail: out.detail };
    } else if (out.kind === 'rejected') {
      const detail = `${out.status} ${out.error}`;
      this.store.noteAttempt(row.record_hash, detail);
      this.store.markRejected(row.record_hash, detail);
      this.emit({ type: 'rejected', record_hash: row.record_hash, detail });
      return { kind: 'rejected', detail };
    } else {
      this.store.noteAttempt(row.record_hash, 'unexpected 404');
      return { kind: 'unavailable', detail: 'unexpected 404 on POST /v1/records' };
    }
    if (!(await this.ensureKeys())) {
      this.store.noteAttempt(row.record_hash, 'A keys unavailable');
      return { kind: 'unavailable', detail: 'cannot fetch ADR Ledger log keys to verify receipt' };
    }
    try {
      const v = verifyReceiptAgainst(
        receiptBody,
        [envelopeOf(row, false), envelopeOf(row, true)].map((e, i) => ({ late: i === 1, ...e }) as Variant),
        { recordHash: row.record_hash, agentId: this.opts.agentId, signerKeyId: this.signer.keyId, ...(custody ? { escrowSha256: custody.escrow_sha256 } : {}) },
        (id) => this.ledgerKeys.get(id),
      );
      this.store.markSubmitted(row.record_hash, v.late, JSON.stringify(v.receipt), this.now().toISOString());
      this.noteAvailability(true);
      this.emit({ type: v.late ? 'late_submitted' : 'submitted', record_hash: row.record_hash });
      return { kind: 'submitted', late: v.late, receipt: v.receipt };
    } catch (e) {
      if (!(e instanceof ReceiptInvalidError)) throw e;
      const detail = `receipt_invalid:${e.code}`;
      this.store.noteAttempt(row.record_hash, detail);
      this.emit({ type: 'receipt_invalid', record_hash: row.record_hash, detail: e.message });
      return { kind: 'receipt_invalid', detail };
    }
  }

  private assertNotDestroyed(recordHash: string): void {
    const at = this.store.getMeta(`destroyed:${recordHash}`);
    if (at) throw new RecordInputError(`the original of ${recordHash} was destroyed (lawful deletion) at ${at}; only the fingerprint and receipt remain`);
  }

  private mustGet(recordHash: string): StoredRecord {
    const row = this.store.get(recordHash);
    if (!row) throw new RecordInputError(`record ${recordHash} not in local store`);
    return row;
  }

  private handle(recordHash: string): RecordHandle {
    const row = this.mustGet(recordHash);
    const receipt = row.receipt ? (JSON.parse(row.receipt) as Receipt) : null;
    return {
      record_hash: row.record_hash,
      phase: row.phase as RecordHandle['phase'],
      action_class: (row.action_class as ActionClass | null) ?? null,
      local_id: row.local_id,
      status: row.status === 'pending' ? 'queued' : row.status,
      late_submission: row.late_submission === 1,
      receipt,
      log_id: receipt?.payload.log_id ?? null,
      seq: receipt?.payload.seq ?? null,
    };
  }
}

/** v0.1.8：上游請求編號（雜湊欄位）；只收非空字串（≤ 512 字元）。 */
function providerIdFields(input: { provider_request_id?: unknown; provider_response_id?: unknown }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of ['provider_request_id', 'provider_response_id'] as const) {
    const v = input[f];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || v.length === 0 || v.length > 512) throw new RecordInputError(`${f} must be a non-empty string (at most 512 characters)`);
    out[f] = v;
  }
  return out;
}

/** Hashed intent fields of the platform-reported runtime versions (平台模式). */
function platformRuntimeFields(p: IntentInput['platform'], ctx: ConfigContext): Record<string, unknown> {
  if (!p) return {};
  if (typeof p.platform_agent_version !== 'string' || p.platform_agent_version.length === 0) {
    throw new RecordInputError('platform.platform_agent_version must be a non-empty string');
  }
  const name = p.platform_name ?? ctx.platform_name;
  const id = p.platform_agent_id ?? ctx.platform_agent_id;
  if (name === undefined || id === undefined) throw new RecordInputError('platform.platform_name / platform_agent_id required (no recordPlatformConfig yet)');
  return {
    platform_name: name,
    platform_agent_id: id,
    platform_agent_version: p.platform_agent_version,
    ...(p.model_id !== undefined ? { model_id: p.model_id } : {}),
    ...(p.model_version !== undefined ? { model_version: p.model_version } : {}),
  };
}

function optionalPlain(input: {
  data_categories?: string[];
  recipient_domain?: string;
  payload_complete?: boolean;
  payload_bytes?: number;
  excluded?: unknown;
  reconcile_tag?: string;
}): Record<string, unknown> {
  return {
    reconcile_tag: input.reconcile_tag,
    data_categories: input.data_categories,
    recipient_domain: input.recipient_domain,
    payload_complete: input.payload_complete,
    payload_bytes: input.payload_bytes,
    excluded: input.excluded,
  };
}

function envelopeOf(row: Pick<StoredRecord, 'submission' | 'sig_sync' | 'sig_late'>, late: boolean): EvidencePackage['envelope'] {
  const record = JSON.parse(row.submission) as Record<string, unknown>;
  if (late) record.late_submission = true;
  return { record, signature: JSON.parse(late ? row.sig_late : row.sig_sync) };
}

/** The log entry (spec 03 §2.1) of a submitted record, rebuilt from its signed submission and verified receipt. */
function leafInputOf(row: Pick<StoredRecord, 'submission' | 'sig_sync' | 'sig_late' | 'late_submission'>, receipt: Receipt): Record<string, unknown> {
  const env = envelopeOf(row, row.late_submission === 1);
  const p = receipt.payload;
  const esc = (p as { escrow_sha256?: string }).escrow_sha256;
  return { spec: SPEC_ID, log_id: p.log_id, seq: p.seq, received_at: p.received_at, record: env.record, submission_sig: env.signature, ...(esc ? { escrow_sha256: esc } : {}) };
}

/** v0.1.17: effective proof backfill settings; null when off (`false`) or when the store has no proof support. */
function proofBackfillConfig(opt: LedgerClientOptions['proofBackfill'], store: unknown): Required<ProofBackfillOptions> | null {
  if (opt === false) return null;
  const s = store as Partial<ProofStore>;
  if (typeof s.proofCandidates !== 'function') return null;
  const o = opt === undefined || opt === true ? {} : opt;
  if (typeof o !== 'object' || o === null) throw new RecordInputError('proofBackfill must be true, false or an options object');
  const cfg = { ...PROOF_BACKFILL_DEFAULTS };
  for (const k of Object.keys(PROOF_BACKFILL_DEFAULTS) as Array<keyof ProofBackfillOptions>) {
    const v = o[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RecordInputError(`proofBackfill.${k} must be a non-negative number`);
    cfg[k] = v;
  }
  if (cfg.batchSize < 1) throw new RecordInputError('proofBackfill.batchSize must be at least 1');
  return cfg;
}

function originalFromRow(row: StoredRecord): OriginalBundle {
  return { spec: SPEC_ID, type: 'original', record: JSON.parse(row.full_record), salt: toB64url(deriveSalt(row.record_secret)) };
}

/** v0.1.9 (E1): validates and pins the custody keys (wrong length / low-order / key-id mismatch → refuse to start). */
function custodyKeysFrom(c: NonNullable<LedgerClientOptions['custody']>): EscrowCustodyKeys {
  const key = (name: string, v: string | undefined, required: boolean): Uint8Array | undefined => {
    if (v === undefined && !required) return undefined;
    const pk = parseEscrowPublicKey(v);
    if (!pk) throw new RecordInputError(`custody.${name} must be a base64url X25519 public key (32 bytes)`);
    return pk;
  };
  const k: EscrowCustodyKeys = {
    owner: key('ownerPublicKey', c.ownerPublicKey, true)!,
    operator: key('operatorPublicKey', c.operatorPublicKey, true)!,
    custodian: key('custodianPublicKey', c.custodianPublicKey, true)!,
    custodianBackup: key('custodianBackupPublicKey', c.custodianBackupPublicKey, false),
  };
  // v0.1.11 (spec 06-escrow §7.12.4): the deployer (enterprise) wrap is no longer accepted — originals are held by the
  // third-party custodian only; ADR Ledger answers 422 escrow_wrap_unsupported. Refuse to start instead of failing later.
  if (c.deployerPublicKey !== undefined) throw new RecordInputError('custody.deployerPublicKey is not supported since v0.1.11: originals are held by the third-party custodian only (remove the option)');
  if (c.operatorKeyId && escrowKeyId(k.operator) !== c.operatorKeyId) throw new RecordInputError('custody.operatorPublicKey does not match custody.operatorKeyId');
  if (c.custodianKeyId && escrowKeyId(k.custodian) !== c.custodianKeyId) throw new RecordInputError('custody.custodianPublicKey does not match custody.custodianKeyId');
  return k;
}

const REDACTED_PHASES = new Set<string>(['intent', 'result', 'incident_notice']);
/** undefined members are dropped by JCS anyway; removing them first keeps structuredClone and path matching simple. */
function stripUndefined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
