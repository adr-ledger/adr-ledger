"""Local original store — SQLite, same file format as the TypeScript SDK ("adr-ledger-store/1", sdks/README.md §4).

WAL + synchronous=FULL: COMMIT returns only after the WAL is fsync'ed. m, full record, both signed
envelopes and the chain head change in ONE transaction. Why SQLite instead of one file per record:
see sdks/README.md §4.
"""
from __future__ import annotations

import os
import sqlite3
import stat
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional

from .errors import StoreWriteError
from .proof_backfill import PROOF_SCHEMA  # v0.1.17: proof_bundles table (same as the TS SDK)

STORE_FORMAT = "adr-ledger-store/1"

SCHEMA = """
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
-- v0.1.9 (E1) original custody: adr-escrow/3 envelope sent with the record (same table as the TS SDK).
CREATE TABLE IF NOT EXISTS custody_envelopes (
  record_hash    TEXT PRIMARY KEY,
  envelope       TEXT NOT NULL,
  escrow_sha256  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
"""

_COLS = (
    "local_id agent_id record_hash prev_hash phase action_class full_record record_secret submission sig_sync "
    "sig_late status late_submission receipt attempts last_error created_at submitted_at"
).split()


@dataclass
class StoredRecord:
    local_id: int
    agent_id: str
    record_hash: str
    prev_hash: str
    phase: str
    action_class: Optional[str]
    full_record: str
    record_secret: bytes
    submission: str
    sig_sync: str
    sig_late: str
    status: str
    late_submission: Optional[int]
    receipt: Optional[str]
    attempts: int
    last_error: Optional[str]
    created_at: str
    submitted_at: Optional[str]


class ChainMovedError(Exception):
    pass


_SIDE_FILES = ("-wal", "-shm", "-journal")


def _tighten_file(p: str) -> None:
    """chmod 0600 when group/other bits are set; a missing file is fine."""
    try:
        mode = os.stat(p).st_mode & 0o777
    except FileNotFoundError:
        return
    if mode & 0o077:
        os.chmod(p, 0o600)


def secure_store_path(path: str) -> None:
    """Review (same rules as the TypeScript SDK's secureStorePath).

    The store and its -wal / -shm (same plaintext originals and per-record secrets m) must be owner-only:
    the directory must be 0700 and owned by this user (created so when missing; otherwise refuse to start —
    a directory we did not create is never chmod-ed); the database file is created 0600 BEFORE SQLite opens
    it, because SQLite creates -wal / -shm with the database file's mode; every open re-tightens all of them.
    """
    if os.name == "nt" or path in (":memory:", ""):
        return
    ab = os.path.abspath(path)
    d = os.path.dirname(ab)
    if not os.path.exists(d):
        missing = []
        cur = d
        while cur and not os.path.exists(cur):
            missing.append(cur)
            cur = os.path.dirname(cur)
        for m in reversed(missing):  # every directory we create is 0700 (like Node's mkdir recursive mode)
            os.makedirs(m, mode=0o700, exist_ok=True)
            os.chmod(m, 0o700)
    st = os.stat(d)
    if not stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"{d} is not a directory")
    uid = os.getuid() if hasattr(os, "getuid") else None
    if uid is not None and st.st_uid != uid:
        raise RuntimeError(
            f"store directory {d} is owned by uid {st.st_uid}, not by this process (uid {uid}); "
            "use a directory owned by the agent's own user with mode 0700"
        )
    if st.st_mode & 0o077:
        raise RuntimeError(
            f"store directory {d} has mode 0{st.st_mode & 0o777:o} but must be 0700 (owner only): the store and "
            "its -wal/-shm files hold plaintext originals and per-record secrets. "
            f"Run `chmod 700 {d}` or put the store in a dedicated directory"
        )
    if not os.path.exists(ab):
        os.close(os.open(ab, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600))
    for suf in ("",) + _SIDE_FILES:
        _tighten_file(ab + suf)


class OriginalStore:
    def __init__(self, path: str):
        self.path = path
        try:
            secure_store_path(path)
            self.db = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=5.0)
            self.db.execute("PRAGMA journal_mode=WAL")
            self.db.execute("PRAGMA synchronous=FULL")
            self.db.execute("PRAGMA foreign_keys=ON")
            self.db.executescript(SCHEMA)
            self.db.executescript(PROOF_SCHEMA)
            fmt = self.get_meta("format")
            if fmt is None:
                self.set_meta("format", STORE_FORMAT)
            elif fmt != STORE_FORMAT:
                raise RuntimeError(f"unsupported store format {fmt}")
            if os.name != "nt" and path not in (":memory:", ""):
                # holds per-record secrets: owner-only, including the -wal/-shm SQLite just created
                for suf in ("",) + _SIDE_FILES:
                    _tighten_file(os.path.abspath(path) + suf)
        except Exception as e:  # noqa: BLE001
            raise StoreWriteError(f"cannot open original store at {path}: {e}") from e

    def close(self) -> None:
        try:
            self.db.close()
        except Exception:  # noqa: BLE001
            pass

    def get_meta(self, k: str) -> Optional[str]:
        r = self.db.execute("SELECT v FROM meta WHERE k = ?", (k,)).fetchone()
        return r[0] if r else None

    def set_meta(self, k: str, v: str) -> None:
        self.db.execute("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", (k, v))

    def chain_head(self, agent_id: str):
        r = self.db.execute("SELECT head, count FROM chain WHERE agent_id = ?", (agent_id,)).fetchone()
        return {"head": r[0], "count": r[1]} if r else None

    def insert_record(
        self,
        row: Dict,
        expected_prev: str,
        zero_hash: str,
        meta: Optional[Dict[str, str]] = None,
        before_commit: Optional[Callable[[], None]] = None,
        custody: Optional[Dict[str, str]] = None,
    ) -> int:
        try:
            self.db.execute("BEGIN IMMEDIATE")
        except Exception as e:  # noqa: BLE001
            raise StoreWriteError(f"original store busy/unwritable: {e}") from e
        try:
            cur = self.chain_head(row["agent_id"])
            if (cur["head"] if cur else zero_hash) != expected_prev:
                raise ChainMovedError("chain head moved")
            c = self.db.execute(
                """INSERT INTO records(agent_id, record_hash, prev_hash, phase, action_class, full_record, record_secret,
                     submission, sig_sync, sig_late, status, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)""",
                (
                    row["agent_id"], row["record_hash"], row["prev_hash"], row["phase"], row["action_class"],
                    row["full_record"], bytes(row["record_secret"]), row["submission"], row["sig_sync"],
                    row["sig_late"], row["created_at"],
                ),
            )
            self.db.execute(
                """INSERT INTO chain(agent_id, head, count) VALUES (?, ?, 1)
                   ON CONFLICT(agent_id) DO UPDATE SET head = excluded.head, count = chain.count + 1""",
                (row["agent_id"], row["record_hash"]),
            )
            if custody:
                self.db.execute(
                    "INSERT INTO custody_envelopes(record_hash, envelope, escrow_sha256, created_at) VALUES (?, ?, ?, ?)",
                    (row["record_hash"], custody["envelope"], custody["escrow_sha256"], row["created_at"]),
                )
            for k, v in (meta or {}).items():
                self.set_meta(k, v)
            if before_commit:
                before_commit()
            self.db.execute("COMMIT")
            return int(c.lastrowid)
        except BaseException as e:
            try:
                self.db.execute("ROLLBACK")
            except Exception:  # noqa: BLE001
                pass
            if isinstance(e, ChainMovedError):
                raise
            if not isinstance(e, Exception):
                raise
            raise StoreWriteError(f"original store write failed (nothing was sent): {e}") from e

    def _rows(self, sql: str, args=()) -> List[StoredRecord]:
        return [StoredRecord(*r) for r in self.db.execute(sql, args).fetchall()]

    def custody_envelope(self, record_hash: str) -> Optional[Dict[str, str]]:
        """v0.1.9 (E1): the custody envelope stored with a record (None when custody was off, or after local deletion)."""
        r = self.db.execute("SELECT envelope, escrow_sha256 FROM custody_envelopes WHERE record_hash = ?", (record_hash,)).fetchone()
        return {"envelope": r[0], "escrow_sha256": r[1]} if r else None

    def purge_originals(self, record_hashes: List[str], at: str) -> None:
        """v0.1.9 (E1): local half of a lawful deletion (same effect as TS purgeOriginals)."""
        self.db.execute("BEGIN IMMEDIATE")
        try:
            has_escrow_items = self.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='escrow_items'").fetchone()
            for h in record_hashes:
                self.db.execute("UPDATE records SET full_record = '{}', record_secret = x'' WHERE record_hash = ?", (h,))
                self.db.execute("DELETE FROM custody_envelopes WHERE record_hash = ?", (h,))
                if has_escrow_items:
                    self.db.execute("DELETE FROM escrow_items WHERE record_hash = ?", (h,))
                self.set_meta(f"destroyed:{h}", at)
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            raise

    def get(self, record_hash: str) -> Optional[StoredRecord]:
        rows = self._rows(f"SELECT {','.join(_COLS)} FROM records WHERE record_hash = ?", (record_hash,))
        return rows[0] if rows else None

    def pending(self, agent_id: str) -> List[StoredRecord]:
        return self._rows(
            f"SELECT {','.join(_COLS)} FROM records WHERE agent_id = ? AND status = 'pending' ORDER BY local_id", (agent_id,)
        )

    def count_pending(self, agent_id: str) -> int:
        return self.db.execute("SELECT COUNT(*) FROM records WHERE agent_id = ? AND status = 'pending'", (agent_id,)).fetchone()[0]

    def all(self, agent_id: Optional[str] = None) -> List[StoredRecord]:
        if agent_id:
            return self._rows(f"SELECT {','.join(_COLS)} FROM records WHERE agent_id = ? ORDER BY local_id", (agent_id,))
        return self._rows(f"SELECT {','.join(_COLS)} FROM records ORDER BY local_id")

    def mark_submitted(self, record_hash: str, late: bool, receipt: str, at: str) -> None:
        self.db.execute(
            "UPDATE records SET status = 'submitted', late_submission = ?, receipt = ?, submitted_at = ?, last_error = NULL WHERE record_hash = ?",
            (1 if late else 0, receipt, at, record_hash),
        )

    def mark_rejected(self, record_hash: str, error: str) -> None:
        self.db.execute("UPDATE records SET status = 'rejected', last_error = ? WHERE record_hash = ?", (error, record_hash))

    def note_attempt(self, record_hash: str, error: Optional[str]) -> None:
        self.db.execute("UPDATE records SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?", (error, record_hash))
