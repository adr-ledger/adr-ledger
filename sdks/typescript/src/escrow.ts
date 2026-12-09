// 原文加密託管 original escrow — SDK side. Seals {full record, m} to the pinned recipient key (deployer, or the
// customer in D-only) and delivers it to ADR Ledger (upload) and/or as a file (direct to the deployer).
//
// Rules:
//   * best effort: nothing here can throw into record* calls (escrow is a supplement to the hash log);
//   * sealed once per record and persisted (escrow_items) before any delivery, so a retry after a lost
//     response resends identical bytes and ADR Ledger dedupes (200) instead of seeing a conflict;
//   * uploads wait until the record's hash has been accepted by ADR Ledger, so ADR Ledger rarely sees "escrow without hash";
//   * the recipient key is pinned in options; ADR Ledger's key list is never used to choose whom to encrypt to.
//   * envelopes are adr-escrow/2 (length-padded, spec 06-escrow §2.1). Recipient-key revocation (§4.1): when ADR Ledger
//     answers 422 escrow_key_revoked (or GET /v1/escrow/keys lists the key as revoked) the key is remembered in the
//     store ("escrow_revoked_key:<key_id>", same format in Python) and a high-severity escrow_key_revoked event is
//     emitted once. While the PINNED key is revoked nothing is sealed, written or uploaded (stopped_reason
//     recipient_key_revoked). Once a new key is pinned, every envelope of this agent sealed to a revoked key
//     (delivered or not) is re-sealed to the new key and delivered again; ADR Ledger keeps the old ciphertexts.

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizeToString, escrowKeyId, fromB64url, parseEscrowPublicKey, sealEscrowPadded, type EscrowEnvelope } from '@adr-ledger/core';
import { RecordInputError } from './errors.js';
import type { EscrowItemRow, OriginalStore } from './store.js';
import type { HttpOutcome, Transport } from './transport.js';
import type { EscrowAnomaly, EscrowFlushReport, EscrowOptions, EscrowPendingItem, LedgerEvent } from './types.js';

const sha256Hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;
/** Store meta key of a persisted escrow anomaly (shared with the Python SDK). */
export const escrowAnomalyKey = (recordHash: string) => `escrow_anomaly:${recordHash}`;
/** store meta key prefix of a recipient key known to be revoked (shared with the Python SDK). */
export const ESCROW_REVOKED_PREFIX = 'escrow_revoked_key:';

/** what the store remembers about a revoked recipient key. */
export interface EscrowRevokedKey {
  key_id: string;
  revoked_at: string | null;
  reason: string | null;
  /** 422 escrow_key_revoked on upload, or GET /v1/escrow/keys. */
  source: '422' | 'keys';
  detected_at: string;
}

type ConflictCheck =
  | { kind: 'same' }
  | { kind: 'mismatch'; ledger: string; source: EscrowAnomaly['source'] }
  | { kind: 'unverified'; detail: string; unavailable: boolean };

export class EscrowWorker {
  readonly recipientKeyId: string;
  private readonly pk: Uint8Array;
  private readonly upload: boolean;
  private readonly file: boolean;
  private readonly since: number;
  private running: Promise<EscrowFlushReport> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private keysChecked = false;

  constructor(
    private readonly opts: EscrowOptions,
    private readonly store: OriginalStore,
    private readonly transport: Transport,
    private readonly ids: { tenantId: string; agentId: string },
    private readonly emit: (e: LedgerEvent) => void,
    private readonly now: () => Date,
  ) {
    const pk = parseEscrowPublicKey(opts.recipientPublicKey);
    if (!pk) throw new RecordInputError('escrow.recipientPublicKey must be a base64url X25519 public key (32 bytes)');
    this.pk = pk;
    this.recipientKeyId = escrowKeyId(pk);
    if (opts.recipientKeyId && opts.recipientKeyId !== this.recipientKeyId) {
      throw new RecordInputError(`escrow.recipientKeyId ${opts.recipientKeyId} does not match the pinned public key (${this.recipientKeyId})`);
    }
    const mode = opts.mode ?? 'upload';
    if (!['upload', 'file', 'both'].includes(mode)) throw new RecordInputError('escrow.mode must be upload | file | both');
    this.upload = mode !== 'file';
    this.file = mode !== 'upload';
    if (this.file && !opts.outDir) throw new RecordInputError('escrow.outDir is required for mode file / both');
    // Escrow covers records stored from the first time escrow was enabled on this store (per agent).
    const k = `escrow_since:${ids.agentId}`;
    const s = store.getMeta(k);
    this.since = s !== null ? Number(s) : store.maxLocalId() + 1;
    if (s === null) store.setMeta(k, String(this.since));
    if (this.revokedKeys().has(this.recipientKeyId)) {
      emit({ type: 'escrow_key_revoked', severity: 'high', detail: `pinned recipient key ${this.recipientKeyId} is revoked: escrow paused until a new key is pinned` });
    }
    const every = opts.retryIntervalMs ?? 10_000;
    if (every > 0) {
      this.timer = setInterval(() => this.kick(), every);
      this.timer.unref();
    }
  }

  /** Schedules a background pass (coalesced). Never throws. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    setImmediate(() => void this.flush().catch(() => undefined));
  }

  /** One pass: seal everything unsealed, then deliver. Concurrent calls share the running pass. */
  flush(): Promise<EscrowFlushReport> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = (async () => {
      let rep: EscrowFlushReport;
      do {
        this.again = false;
        rep = await this.pass();
      } while (this.again && !this.stopped && rep.stopped_reason === null);
      return rep;
    })();
    this.running = run.finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** recipient keys this store knows to be revoked. */
  revokedKeys(): Map<string, EscrowRevokedKey> {
    const out = new Map<string, EscrowRevokedKey>();
    for (const { k, v } of this.store.metaWithPrefix(ESCROW_REVOKED_PREFIX)) {
      try {
        out.set(k.slice(ESCROW_REVOKED_PREFIX.length), JSON.parse(v) as EscrowRevokedKey);
      } catch {
        out.set(k.slice(ESCROW_REVOKED_PREFIX.length), { key_id: k.slice(ESCROW_REVOKED_PREFIX.length), revoked_at: null, reason: null, source: '422', detected_at: '' });
      }
    }
    return out;
  }

  private markRevoked(keyId: string, info: { revoked_at?: unknown; reason?: unknown }, source: EscrowRevokedKey['source']): void {
    if (this.store.getMeta(ESCROW_REVOKED_PREFIX + keyId) !== null) return;
    const r: EscrowRevokedKey = {
      key_id: keyId,
      revoked_at: typeof info.revoked_at === 'string' ? info.revoked_at : null,
      reason: typeof info.reason === 'string' ? info.reason : null,
      source,
      detected_at: this.now().toISOString(),
    };
    this.store.setMeta(ESCROW_REVOKED_PREFIX + keyId, JSON.stringify(r));
    const pinned = keyId === this.recipientKeyId;
    this.emit({
      type: 'escrow_key_revoked',
      severity: 'high',
      detail: pinned
        ? `pinned recipient key ${keyId} was revoked (${r.reason ?? 'reason unknown'}): escrow paused; pin the deployer's new key (escrow.recipientPublicKey) — records sealed to the revoked key are then re-sealed`
        : `recipient key ${keyId} was revoked (${r.reason ?? 'reason unknown'}): envelopes sealed to it are re-sealed to the pinned key ${this.recipientKeyId}`,
    });
  }

  pending(): EscrowPendingItem[] {
    const revoked = this.revokedKeys();
    const pinnedRevoked = revoked.has(this.recipientKeyId);
    return this.store.escrowCandidates(this.ids.agentId, this.since, this.upload, this.file, 1_000_000).map(({ record, item }) => ({
      record_hash: record.record_hash,
      local_id: record.local_id,
      phase: record.phase,
      waiting_for: !item
        ? 'seal'
        : this.upload && !item.uploaded_at
          ? record.status === 'submitted'
            ? 'upload'
            : 'record_submission'
          : 'file',
      recipient_key_id: item?.recipient_key_id ?? null,
      attempts: item?.attempts ?? 0,
      last_error: item?.last_error ?? null,
      anomaly: this.anomaly(record.record_hash),
      recipient_key_revoked: item ? revoked.has(item.recipient_key_id) : pinnedRevoked,
    }));
  }

  /** Persisted anomaly of a record , or null. */
  anomaly(recordHash: string): EscrowAnomaly | null {
    const v = this.store.getMeta(escrowAnomalyKey(recordHash));
    if (v === null) return null;
    try {
      return JSON.parse(v) as EscrowAnomaly;
    } catch {
      return null;
    }
  }

  /**
   * 409 escrow_conflict: is what ADR Ledger holds the envelope we sealed? Compares SHA-256 of our JCS text with ADR Ledger's
   * details.envelope_sha256; when ADR Ledger does not report it (older ADR Ledger), downloads ADR Ledger's envelope for our recipient key
   * and compares the bytes.
   */
  private async checkConflict(recordHash: string, item: EscrowItemRow, out: Extract<HttpOutcome, { kind: 'conflict' }>): Promise<ConflictCheck> {
    const local = sha256Hex(item.envelope);
    const given = out.body?.details?.envelope_sha256 ?? out.body?.envelope_sha256;
    if (typeof given === 'string' && HEX64.test(given)) return given === local ? { kind: 'same' } : { kind: 'mismatch', ledger: given, source: '409_details' };
    const g = await this.transport.get(`/v1/escrow/${recordHash}`);
    if (g.kind === 'unavailable') return { kind: 'unverified', detail: `download unavailable: ${g.detail}`, unavailable: true };
    if (g.kind !== 'ok') return { kind: 'unverified', detail: `download ${g.kind}${g.kind === 'rejected' ? ` ${g.error}` : ''}`, unavailable: false };
    const items: Array<{ meta?: { recipient_key_id?: string }; envelope?: { recipient_key_id?: string } }> = Array.isArray(g.body?.items) ? g.body.items : [];
    const theirs = items.find((i) => (i.meta?.recipient_key_id ?? i.envelope?.recipient_key_id) === item.recipient_key_id);
    if (!theirs?.envelope) return { kind: 'unverified', detail: 'download has no envelope for the pinned recipient key', unavailable: false };
    const text = canonicalizeToString(theirs.envelope);
    return text === item.envelope ? { kind: 'same' } : { kind: 'mismatch', ledger: sha256Hex(text), source: 'download' };
  }

  /** Returns the sealed envelope for a record, sealing it now if needed (for direct hand-over). */
  async envelopeFor(recordHash: string): Promise<EscrowEnvelope> {
    const row = this.store.get(recordHash);
    if (!row) throw new RecordInputError(`record ${recordHash} not in local store`);
    const item = this.store.escrowItem(recordHash) ?? (await this.seal(row));
    return JSON.parse(item.envelope) as EscrowEnvelope;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running?.catch(() => undefined);
  }

  private async seal(row: NonNullable<ReturnType<OriginalStore['get']>>) {
    const env = await sealEscrowPadded(this.pk, {
      tenant_id: this.ids.tenantId,
      agent_id: row.agent_id,
      record_hash: row.record_hash,
      record: JSON.parse(row.full_record),
      record_secret: row.record_secret,
    });
    const sealed = { record_hash: row.record_hash, recipient_key_id: env.recipient_key_id, envelope: canonicalizeToString(env), created_at: this.now().toISOString() };
    if (this.store.escrowItem(row.record_hash)) this.store.escrowReplace(sealed); // re-seal after a revocation
    else this.store.escrowInsert(sealed);
    this.emit({ type: 'escrow_sealed', record_hash: row.record_hash, detail: env.recipient_key_id });
    return this.store.escrowItem(row.record_hash)!;
  }

  private async pass(): Promise<EscrowFlushReport> {
    const rep: EscrowFlushReport = { sealed: 0, uploaded: 0, written: 0, failed: 0, remaining: 0, stopped_reason: null, resealed: 0 };
    if (this.stopped || !this.store.isOpen) return rep;
    // learn revocations ADR Ledger already knows about (once per process; best effort — 422 on upload is the backstop).
    if (this.upload && !this.keysChecked) {
      const k = await this.transport.get('/v1/escrow/keys');
      if (k.kind !== 'unavailable') this.keysChecked = true;
      if (k.kind === 'ok' && Array.isArray(k.body?.keys)) {
        for (const x of k.body.keys) if (x && typeof x.key_id === 'string' && HEX64.test(x.key_id) && x.revoked) this.markRevoked(x.key_id, x.revoked, 'keys');
      }
    }
    let revoked = this.revokedKeys();
    let pinnedRevoked = revoked.has(this.recipientKeyId);
    if (!pinnedRevoked && revoked.size) {
      for (const rh of this.store.escrowSealedTo(this.ids.agentId, this.since, [...revoked.keys()])) {
        if (this.stopped || !this.store.isOpen) break;
        const row = this.store.get(rh);
        if (!row) continue;
        try {
          await this.seal(row);
          rep.resealed!++;
        } catch (e) {
          this.emit({ type: 'escrow_failed', record_hash: rh, detail: `re-seal: ${String((e as Error).message ?? e)}` });
          rep.failed++;
        }
      }
    }
    for (const { record, item: existing } of this.store.escrowCandidates(this.ids.agentId, this.since, this.upload, this.file)) {
      if (this.stopped || !this.store.isOpen) break;
      let item = existing;
      // nothing is sealed to, written for, or uploaded with a revoked key.
      if (item ? revoked.has(item.recipient_key_id) : pinnedRevoked) continue;
      try {
        if (!item) {
          item = await this.seal(record);
          rep.sealed++;
        }
        if (this.file && !item.written_at) {
          mkdirSync(this.opts.outDir!, { recursive: true, mode: 0o700 });
          const dest = join(this.opts.outDir!, `${record.record_hash}.escrow.json`);
          writeFileSync(dest + '.tmp', item.envelope + '\n', { mode: 0o600 });
          renameSync(dest + '.tmp', dest);
          this.store.escrowMark(record.record_hash, 'written', this.now().toISOString());
          this.emit({ type: 'escrow_written', record_hash: record.record_hash, detail: dest });
          rep.written++;
        }
        if (this.upload && !item.uploaded_at && rep.stopped_reason === null) {
          if (record.status !== 'submitted') continue; // hash not at ADR Ledger yet; upload after it lands
          if (this.anomaly(record.record_hash)) continue; // ADR Ledger holds other bytes; re-uploading cannot fix it
          const out = await this.transport.postEscrow(JSON.parse(item.envelope));
          if (out.kind === 'conflict') {
            const chk = await this.checkConflict(record.record_hash, item, out);
            if (chk.kind === 'same') {
              this.store.escrowMark(record.record_hash, 'uploaded', this.now().toISOString());
              this.emit({ type: 'escrow_uploaded', record_hash: record.record_hash, detail: '409 (ADR Ledger holds this exact envelope)' });
              rep.uploaded++;
            } else if (chk.kind === 'mismatch') {
              const a: EscrowAnomaly = {
                kind: 'escrow_conflict_mismatch',
                severity: 'high',
                record_hash: record.record_hash,
                recipient_key_id: item.recipient_key_id,
                local_envelope_sha256: sha256Hex(item.envelope),
                ledger_envelope_sha256: chk.ledger,
                source: chk.source,
                detected_at: this.now().toISOString(),
              };
              this.store.setMeta(escrowAnomalyKey(record.record_hash), JSON.stringify(a));
              const detail = `escrow_conflict_mismatch: ADR Ledger holds envelope_sha256 ${a.ledger_envelope_sha256}, local ${a.local_envelope_sha256} (${a.source}); hand the envelope over directly (exportEscrow)`;
              this.store.escrowNote(record.record_hash, detail);
              this.emit({ type: 'escrow_conflict_mismatch', severity: 'high', record_hash: record.record_hash, detail });
              rep.failed++;
            } else {
              const detail = `escrow_conflict (unverified: ${chk.detail})`;
              this.store.escrowNote(record.record_hash, detail);
              this.emit({ type: 'escrow_failed', record_hash: record.record_hash, detail });
              if (chk.unavailable) rep.stopped_reason = 'unavailable';
              else rep.failed++;
            }
          } else if (out.kind === 'ok') {
            this.store.escrowMark(record.record_hash, 'uploaded', this.now().toISOString());
            this.emit({ type: 'escrow_uploaded', record_hash: record.record_hash, detail: String(out.status) });
            rep.uploaded++;
          } else if (out.kind === 'unavailable') {
            this.store.escrowNote(record.record_hash, out.detail);
            this.emit({ type: 'escrow_failed', record_hash: record.record_hash, detail: `unavailable: ${out.detail}` });
            rep.stopped_reason = 'unavailable'; // stop uploading this pass; sealing / files continue
          } else if (out.kind === 'rejected' && out.error === 'escrow_key_revoked') {
            this.markRevoked(item.recipient_key_id, out.body?.details ?? {}, '422');
            this.store.escrowNote(record.record_hash, 'escrow_key_revoked');
            rep.failed++;
            revoked = this.revokedKeys();
            pinnedRevoked = revoked.has(this.recipientKeyId);
          } else {
            const detail = out.kind === 'rejected' ? out.error : out.kind;
            this.store.escrowNote(record.record_hash, detail);
            this.emit({ type: 'escrow_failed', record_hash: record.record_hash, detail });
            rep.failed++;
          }
        }
      } catch (e) {
        if (!this.store.isOpen) break;
        try {
          if (item) this.store.escrowNote(record.record_hash, String((e as Error).message ?? e));
        } catch {
          /* store closing */
        }
        this.emit({ type: 'escrow_failed', record_hash: record.record_hash, detail: String((e as Error).message ?? e) });
        rep.failed++;
      }
    }
    if (this.store.isOpen) rep.remaining = this.store.escrowCandidates(this.ids.agentId, this.since, this.upload, this.file, 1_000_000).length;
    if (pinnedRevoked && rep.stopped_reason === null) rep.stopped_reason = 'recipient_key_revoked';
    return rep;
  }
}

/** Convenience for tools: parse a pinned recipient key and return its id. */
export function escrowRecipientKeyId(publicKeyB64: string): string {
  return escrowKeyId(fromB64url(publicKeyB64));
}
