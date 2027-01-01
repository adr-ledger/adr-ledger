// Local original store (SQLite). Same file format as the Python SDK (sdks/README.md §4).
//
// Why SQLite (and not one-file-per-record + fsync):
//   * m + full record + chain head must change together; one SQLite transaction gives that atomically,
//     whereas files need write-temp/fsync/rename/fsync-dir per record plus a separate chain-head file
//     that can disagree with the records after a crash.
//   * WAL + synchronous=FULL: COMMIT returns only after the WAL is fsync'ed, so "stored" means durable.
//   * The offline queue is just `status='pending' ORDER BY local_id` in the same file, so queue order
//     and prev_hash order can never diverge.
//   * Both Node (node:sqlite, built in since 22.13) and Python (sqlite3) ship it: no native dependency,
//     and either SDK (or the export tool) can read a store written by the other.

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StoreWriteError } from './errors.js';
import type { ProofRow } from './proof-backfill.js';

export const STORE_FORMAT = 'adr-ledger-store/1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS records (
  local_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id        TEXT NOT NULL,
  record_hash     TEXT NOT NULL UNIQUE,
  prev_hash       TEXT NOT NULL,
  phase           TEXT NOT NULL,
  action_class    TEXT,
  full_record     TEXT NOT NULL,
  record_secret   BLOB NOT NULL,
  submission      TEXT NOT NULL,
  sig_sync        TEXT NOT NULL,
  sig_late        TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','submitted','rejected')),
  late_submission INTEGER,
  receipt         TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  submitted_at    TEXT
);
CREATE INDEX IF NOT EXISTS records_pending ON records(agent_id, status, local_id);
CREATE TABLE IF NOT EXISTS chain (agent_id TEXT PRIMARY KEY, head TEXT NOT NULL, count INTEGER NOT NULL);
-- 原文加密託管 escrow (added table; same store format). One sealed envelope per record (sealed once, so retries
-- resend identical bytes and ADR Ledger dedupes); uploaded_at / written_at mark delivery.
CREATE TABLE IF NOT EXISTS escrow_items (
  record_hash      TEXT PRIMARY KEY,
  recipient_key_id TEXT NOT NULL,
  envelope         TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  uploaded_at      TEXT,
  written_at       TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT
);
-- v0.1.9 (E1) original custody: the adr-escrow/3 envelope sent in the SAME request as the record (sealed once, in the same
-- SQLite transaction as the record, so retries resend identical bytes). Added table; store format string unchanged.
CREATE TABLE IF NOT EXISTS custody_envelopes (
  record_hash    TEXT PRIMARY KEY,
  envelope       TEXT NOT NULL,
  escrow_sha256  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
`;

/**
 * v0.1.17 (spec 04 §4) proof backfill: one row per submitted record the backfill has looked at. Added table; store format
 * string unchanged (older SDKs ignore it). `bundle` is the proof bundle (spec 04 §2, JSON text) once one was fetched and
 * verified locally; NULL while every attempt failed. Same table in the Python SDK (sdks/python/src/adr_ledger/store.py).
 */
export const PROOF_SCHEMA = `
CREATE TABLE IF NOT EXISTS proof_bundles (
  record_hash    TEXT PRIMARY KEY,
  log_id         TEXT NOT NULL,
  seq            INTEGER NOT NULL,
  bundle         TEXT,
  source         TEXT CHECK (source IS NULL OR source IN ('bundle','inclusion')),
  sth_tree_size  INTEGER,
  timestamped    INTEGER NOT NULL DEFAULT 0,
  anchor_status  TEXT,
  fetched_at     TEXT,
  checked_at     TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT
);
`;

/** Failed fetches of one record are retried at most this many times (then left alone; the record is still exportable). */
export const PROOF_MAX_ATTEMPTS = 30;


export interface StoredRecord {
  local_id: number;
  agent_id: string;
  record_hash: string;
  prev_hash: string;
  phase: string;
  action_class: string | null;
  full_record: string;
  record_secret: Uint8Array;
  submission: string;
  sig_sync: string;
  sig_late: string;
  status: 'pending' | 'submitted' | 'rejected';
  late_submission: number | null;
  receipt: string | null;
  attempts: number;
  last_error: string | null;
  created_at: string;
  submitted_at: string | null;
}

export type NewRecordRow = Omit<StoredRecord, 'local_id' | 'status' | 'late_submission' | 'receipt' | 'attempts' | 'last_error' | 'submitted_at'>;

export class ChainMovedError extends Error {}

const SIDE_FILES = ['-wal', '-shm', '-journal'];

/** chmod 0600 when group/other bits are set; a missing file is fine. */
function tightenFile(p: string): void {
  let mode: number;
  try {
    mode = statSync(p).mode & 0o777;
  } catch {
    return;
  }
  if (mode & 0o077) chmodSync(p, 0o600);
}

/**
 * Review. The store, and its -wal / -shm (which hold the same plaintext originals and per-record
 * secrets m), must be owner-only:
 *   * the directory must be 0700 and owned by this user — created as such when missing, otherwise the SDK
 *     refuses to start (it does not chmod a directory it did not create);
 *   * the database file is created 0600 BEFORE SQLite opens it: SQLite creates -wal / -shm with the database
 *     file's mode, so they are 0600 too even under umask 022;
 *   * every open re-checks and tightens the database, -wal, -shm (and -journal) to 0600.
 */
export function secureStorePath(path: string): void {
  if (process.platform === 'win32' || path === ':memory:' || path === '') return;
  const abs = resolve(path);
  const dir = dirname(abs);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const st = statSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(
      `store directory ${dir} is owned by uid ${st.uid}, not by this process (uid ${uid}); use a directory owned by the agent's own user with mode 0700`,
    );
  }
  if (st.mode & 0o077) {
    throw new Error(
      `store directory ${dir} has mode 0${(st.mode & 0o777).toString(8)} but must be 0700 (owner only): the store and its -wal/-shm files hold plaintext originals and per-record secrets. Run \`chmod 700 ${dir}\` or put the store in a dedicated directory`,
    );
  }
  if (!existsSync(abs)) closeSync(openSync(abs, 'a', 0o600));
  tightenFile(abs);
  for (const suf of SIDE_FILES) tightenFile(abs + suf);
}

export class OriginalStore {
  private db: DatabaseSync;

  constructor(readonly path: string) {
    try {
      secureStorePath(path);
      this.db = new DatabaseSync(path);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      this.db.exec(SCHEMA);
      this.db.exec(PROOF_SCHEMA);
      const fmt = this.getMeta('format');
      if (fmt === null) this.setMeta('format', STORE_FORMAT);
      else if (fmt !== STORE_FORMAT) throw new Error(`unsupported store format ${fmt}`);
      // The store holds per-record secrets: owner-only permissions (also for -wal/-shm created just now).
      if (path !== ':memory:' && path !== '') for (const suf of ['', ...SIDE_FILES]) tightenFile(resolve(path) + suf);
    } catch (e) {
      throw new StoreWriteError(`cannot open original store at ${path}: ${(e as Error).message}`, e);
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  getMeta(k: string): string | null {
    const r = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined;
    return r ? r.v : null;
  }

  setMeta(k: string, v: string): void {
    this.db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  chainHead(agentId: string): { head: string; count: number } | null {
    const r = this.db.prepare('SELECT head, count FROM chain WHERE agent_id = ?').get(agentId) as
      | { head: string; count: number }
      | undefined;
    return r ? { head: r.head, count: Number(r.count) } : null;
  }

  /**
   * Atomically: (1) checks the chain head is still `expectedPrev`, (2) inserts the record with its m,
   * (3) advances the chain head. All or nothing; durable when this returns.
   */
  insertRecord(
    row: NewRecordRow,
    expectedPrev: string,
    zeroHash: string,
    meta?: Record<string, string>,
    beforeCommit?: () => void,
    custody?: { envelope: string; escrow_sha256: string },
  ): number {
    try {
      this.db.exec('BEGIN IMMEDIATE');
    } catch (e) {
      throw new StoreWriteError(`original store busy/unwritable: ${(e as Error).message}`, e);
    }
    try {
      const cur = this.chainHead(row.agent_id);
      const curHead = cur ? cur.head : zeroHash;
      if (curHead !== expectedPrev) throw new ChainMovedError('chain head moved');
      const res = this.db
        .prepare(
          `INSERT INTO records(agent_id, record_hash, prev_hash, phase, action_class, full_record, record_secret,
             submission, sig_sync, sig_late, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          row.agent_id,
          row.record_hash,
          row.prev_hash,
          row.phase,
          row.action_class,
          row.full_record,
          row.record_secret,
          row.submission,
          row.sig_sync,
          row.sig_late,
          row.created_at,
        );
      this.db
        .prepare(
          `INSERT INTO chain(agent_id, head, count) VALUES (?, ?, 1)
           ON CONFLICT(agent_id) DO UPDATE SET head = excluded.head, count = chain.count + 1`,
        )
        .run(row.agent_id, row.record_hash);
      if (custody) {
        this.db
          .prepare('INSERT INTO custody_envelopes(record_hash, envelope, escrow_sha256, created_at) VALUES (?, ?, ?, ?)')
          .run(row.record_hash, custody.envelope, custody.escrow_sha256, row.created_at);
      }
      for (const [k, v] of Object.entries(meta ?? {})) this.setMeta(k, v);
      beforeCommit?.();
      this.db.exec('COMMIT');
      return Number(res.lastInsertRowid);
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      if (e instanceof ChainMovedError) throw e;
      throw new StoreWriteError(`original store write failed (nothing was sent): ${(e as Error).message}`, e);
    }
  }

  /** v0.1.9 (E1): the custody envelope stored with a record (null when custody was off for it, or after local deletion). */
  custodyEnvelope(recordHash: string): { envelope: string; escrow_sha256: string } | null {
    const r = this.db.prepare('SELECT envelope, escrow_sha256 FROM custody_envelopes WHERE record_hash = ?').get(recordHash) as
      | { envelope: string; escrow_sha256: string }
      | undefined;
    return r ? { envelope: r.envelope, escrow_sha256: r.escrow_sha256 } : null;
  }

  /**
   * v0.1.9 (E1): local half of a lawful deletion (ADR Ledger deleted its wraps first): the full record and m are overwritten
   * (`{}` / empty secret), the custody envelope and any 原文加密託管 escrow copy are deleted; the row, chain and receipt stay.
   */
  purgeOriginals(recordHashes: string[], at: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const h of recordHashes) {
        this.db.prepare(`UPDATE records SET full_record = '{}', record_secret = x'' WHERE record_hash = ?`).run(h);
        this.db.prepare('DELETE FROM custody_envelopes WHERE record_hash = ?').run(h);
        this.db.prepare('DELETE FROM escrow_items WHERE record_hash = ?').run(h);
        this.setMeta(`destroyed:${h}`, at);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  get(recordHash: string): StoredRecord | null {
    const r = this.db.prepare('SELECT * FROM records WHERE record_hash = ?').get(recordHash) as StoredRecord | undefined;
    return r ? normalize(r) : null;
  }

  pending(agentId: string): StoredRecord[] {
    return (this.db.prepare(`SELECT * FROM records WHERE agent_id = ? AND status = 'pending' ORDER BY local_id`).all(agentId) as unknown as StoredRecord[]).map(normalize);
  }

  countPending(agentId: string): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM records WHERE agent_id = ? AND status = 'pending'`).get(agentId) as { n: number };
    return Number(r.n);
  }

  all(agentId?: string): StoredRecord[] {
    const rows = agentId
      ? this.db.prepare('SELECT * FROM records WHERE agent_id = ? ORDER BY local_id').all(agentId)
      : this.db.prepare('SELECT * FROM records ORDER BY local_id').all();
    return (rows as unknown as StoredRecord[]).map(normalize);
  }

  markSubmitted(recordHash: string, late: boolean, receipt: string, at: string): void {
    this.db
      .prepare(`UPDATE records SET status = 'submitted', late_submission = ?, receipt = ?, submitted_at = ?, last_error = NULL WHERE record_hash = ?`)
      .run(late ? 1 : 0, receipt, at, recordHash);
  }

  markRejected(recordHash: string, error: string): void {
    this.db.prepare(`UPDATE records SET status = 'rejected', last_error = ? WHERE record_hash = ?`).run(error, recordHash);
  }

  noteAttempt(recordHash: string, error: string | null): void {
    this.db.prepare('UPDATE records SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?').run(error, recordHash);
  }

  // ---------------------------------------------------------------- 原文加密託管 escrow (added)

  maxLocalId(): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(local_id), 0) AS n FROM records').get() as { n: number };
    return Number(r.n);
  }

  /** Records of `agentId` (local_id >= since, not rejected) whose escrow is not yet sealed or not yet delivered. */
  escrowCandidates(agentId: string, sinceLocalId: number, needUpload: boolean, needFile: boolean, limit = 500): Array<{ record: StoredRecord; item: EscrowItemRow | null }> {
    const rows = this.db
      .prepare(
        `SELECT r.record_hash AS rh FROM records r LEFT JOIN escrow_items e ON e.record_hash = r.record_hash
         WHERE r.agent_id = ? AND r.local_id >= ? AND r.status <> 'rejected'
           AND (e.record_hash IS NULL OR (? = 1 AND e.uploaded_at IS NULL) OR (? = 1 AND e.written_at IS NULL))
         ORDER BY r.local_id LIMIT ?`,
      )
      .all(agentId, sinceLocalId, needUpload ? 1 : 0, needFile ? 1 : 0, limit) as Array<{ rh: string }>;
    return rows.map(({ rh }) => ({ record: this.get(rh)!, item: this.escrowItem(rh) }));
  }

  escrowInsert(row: { record_hash: string; recipient_key_id: string; envelope: string; created_at: string }): void {
    this.db
      .prepare('INSERT OR IGNORE INTO escrow_items(record_hash, recipient_key_id, envelope, created_at) VALUES (?, ?, ?, ?)')
      .run(row.record_hash, row.recipient_key_id, row.envelope, row.created_at);
  }

  escrowMark(recordHash: string, what: 'uploaded' | 'written', at: string): void {
    const col = what === 'uploaded' ? 'uploaded_at' : 'written_at';
    this.db.prepare(`UPDATE escrow_items SET ${col} = ?, last_error = NULL WHERE record_hash = ?`).run(at, recordHash);
  }

  escrowNote(recordHash: string, error: string): void {
    this.db.prepare('UPDATE escrow_items SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?').run(error, recordHash);
  }

  /** meta entries whose key starts with `prefix` (e.g. "escrow_revoked_key:"). */
  metaWithPrefix(prefix: string): Array<{ k: string; v: string }> {
    return this.db.prepare('SELECT k, v FROM meta WHERE substr(k, 1, ?) = ? ORDER BY k').all(prefix.length, prefix) as Array<{ k: string; v: string }>;
  }

  /** records of `agentId` (local_id >= since) whose escrow is sealed to one of `keyIds` (delivered or not). */
  escrowSealedTo(agentId: string, sinceLocalId: number, keyIds: string[]): string[] {
    if (!keyIds.length) return [];
    const rows = this.db
      .prepare(
        `SELECT e.record_hash AS rh FROM escrow_items e JOIN records r ON r.record_hash = e.record_hash
         WHERE r.agent_id = ? AND r.local_id >= ? AND e.recipient_key_id IN (${keyIds.map(() => '?').join(',')}) ORDER BY r.local_id`,
      )
      .all(agentId, sinceLocalId, ...keyIds) as Array<{ rh: string }>;
    return rows.map((x) => x.rh);
  }

  /** replaces a record's sealed envelope (re-seal to a new recipient key after revocation); delivery restarts. */
  escrowReplace(row: { record_hash: string; recipient_key_id: string; envelope: string; created_at: string }): void {
    this.db
      .prepare('UPDATE escrow_items SET recipient_key_id = ?, envelope = ?, created_at = ?, uploaded_at = NULL, written_at = NULL, attempts = 0, last_error = NULL WHERE record_hash = ?')
      .run(row.recipient_key_id, row.envelope, row.created_at, row.record_hash);
  }

  escrowItem(recordHash: string): EscrowItemRow | null {
    const r = this.db.prepare('SELECT * FROM escrow_items WHERE record_hash = ?').get(recordHash) as EscrowItemRow | undefined;
    return r ? { ...r, attempts: Number(r.attempts) } : null;
  }

  // ---------------------------------------------------------------- v0.1.17 proof backfill (added)

  proofCandidates(agentId: string, cutoff: string, upgradeSince: string, afterLocalId: number, limit: number): StoredRecord[] {
    const rows = this.db
      .prepare(
        `SELECT r.record_hash AS rh FROM records r LEFT JOIN proof_bundles p ON p.record_hash = r.record_hash
         WHERE r.agent_id = ? AND r.local_id > ? AND r.status = 'submitted' AND r.receipt IS NOT NULL
           AND (p.record_hash IS NULL
             OR (p.checked_at < ? AND p.bundle IS NULL AND p.attempts < ?)
             OR (p.checked_at < ? AND p.bundle IS NOT NULL AND COALESCE(p.anchor_status, '') <> 'confirmed' AND r.submitted_at >= ?))
         ORDER BY r.local_id LIMIT ?`,
      )
      .all(agentId, afterLocalId, cutoff, PROOF_MAX_ATTEMPTS, cutoff, upgradeSince, limit) as Array<{ rh: string }>;
    return rows.map(({ rh }) => this.get(rh)!);
  }

  proofRow(recordHash: string): ProofRow | null {
    const r = this.db.prepare('SELECT * FROM proof_bundles WHERE record_hash = ?').get(recordHash) as ProofRow | undefined;
    if (!r) return null;
    return { ...r, seq: Number(r.seq), sth_tree_size: r.sth_tree_size === null ? null : Number(r.sth_tree_size), timestamped: Number(r.timestamped), attempts: Number(r.attempts) };
  }

  putProof(row: Omit<ProofRow, 'attempts' | 'last_error'>): void {
    this.db
      .prepare(
        `INSERT INTO proof_bundles(record_hash, log_id, seq, bundle, source, sth_tree_size, timestamped, anchor_status, fetched_at, checked_at, attempts, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
         ON CONFLICT(record_hash) DO UPDATE SET bundle = excluded.bundle, source = excluded.source, sth_tree_size = excluded.sth_tree_size,
           timestamped = excluded.timestamped, anchor_status = excluded.anchor_status, fetched_at = excluded.fetched_at,
           checked_at = excluded.checked_at, attempts = 0, last_error = NULL`,
      )
      .run(row.record_hash, row.log_id, row.seq, row.bundle, row.source, row.sth_tree_size, row.timestamped, row.anchor_status, row.fetched_at, row.checked_at);
  }

  /** A failed attempt: the stored bundle (if any) is kept; only checked_at / attempts / last_error change. */
  noteProofFailure(recordHash: string, logId: string, seq: number, at: string, error: string): void {
    this.db
      .prepare(
        `INSERT INTO proof_bundles(record_hash, log_id, seq, checked_at, attempts, last_error) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(record_hash) DO UPDATE SET checked_at = excluded.checked_at, attempts = proof_bundles.attempts + 1, last_error = excluded.last_error`,
      )
      .run(recordHash, logId, seq, at, error);
  }

  /** Marks a stored bundle as looked at (nothing better available yet). */
  touchProof(recordHash: string, at: string): void {
    this.db.prepare('UPDATE proof_bundles SET checked_at = ? WHERE record_hash = ?').run(at, recordHash);
  }

  get isOpen(): boolean {
    return this.db.isOpen;
  }
}

export interface EscrowItemRow {
  record_hash: string;
  recipient_key_id: string;
  envelope: string;
  created_at: string;
  uploaded_at: string | null;
  written_at: string | null;
  attempts: number;
  last_error: string | null;
}

function normalize(r: StoredRecord): StoredRecord {
  return {
    ...r,
    local_id: Number(r.local_id),
    attempts: Number(r.attempts),
    late_submission: r.late_submission === null ? null : Number(r.late_submission),
    record_secret: new Uint8Array(r.record_secret),
  };
}
