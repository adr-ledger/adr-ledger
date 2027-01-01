"""v0.1.17 (spec 04 §4) proof backfill — mirrors sdks/typescript/src/proof-backfill.ts and the backfill part of client.ts.

For every submitted record without a stored proof bundle (and stored ones whose OpenTimestamps anchor is not yet
confirmed, within ``upgrade_window_days`` of submission) the SDK fetches GET /v1/logs/{log_id}/proof/bundle, checks it
locally against the stored receipt, the stored signed submission and the pinned ADR Ledger log keys, and keeps it in the
local store (table ``proof_bundles``, same as the TS SDK). An older service without that route: the inclusion proof + STH
is kept instead and upgraded later.

Threading (same rule as the retired EscrowWorker, v0.1.12): the backfill has its OWN SQLite connection, never takes the
client's recording lock and never runs statements inside a record transaction, so the send / fail-closed path is never
delayed. Every failure is counted, kept per record and emitted as a ``proof_backfill_error`` event; nothing is raised.
RFC 3161 tokens and OpenTimestamps proofs are not validated here (needs TSA trust anchors / Bitcoin headers): the
verifier (tools/verifier) does it offline from the stored bundle.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from .crypto import SPEC_ID, leaf_hash, verify_consistency, verify_inclusion, verify_object
from .encoding import from_hex, to_b64url
from .jcs import canonicalize, canonicalize_to_string

PROOF_SCHEMA = """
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
"""

PROOF_MAX_ATTEMPTS = 30
PROOF_RECHECK = timedelta(minutes=10)
DEFAULTS: Dict[str, float] = {"interval": 86400.0, "initial_delay": 60.0, "sth_poll": 0.0, "batch_size": 100, "max_per_pass": 5000,
                               "upgrade_window_days": 14}
_ANCHOR_RANK = {"pending": 1, "bitcoin_unconfirmed": 2, "confirmed": 3}
_HEX64 = set("0123456789abcdef")


class BundleCheckError(Exception):
    pass


def proof_backfill_config(opt: Any) -> Optional[Dict[str, float]]:
    """Effective settings; None when off. Raises ValueError on a bad option (the client turns it into RecordInputError)."""
    if opt is False:
        return None
    if opt is None or opt is True:
        return dict(DEFAULTS)
    if not isinstance(opt, Mapping):
        raise ValueError("proof_backfill must be True, False or a dict of options")
    cfg = dict(DEFAULTS)
    for k, v in opt.items():
        if k not in DEFAULTS:
            raise ValueError(f"unknown proof_backfill option: {k}")
        if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0:
            raise ValueError(f"proof_backfill.{k} must be a non-negative number")
        cfg[k] = v
    if cfg["batch_size"] < 1:
        raise ValueError("proof_backfill.batch_size must be at least 1")
    return cfg


def _canon_eq(a: Any, b: Any) -> bool:
    try:
        return canonicalize_to_string(a) == canonicalize_to_string(b)
    except Exception:  # noqa: BLE001
        return False


def _hex64(v: Any) -> bool:
    return isinstance(v, str) and len(v) == 64 and set(v) <= _HEX64


def _sth_ok(sth: Any, keys: Mapping[str, bytes]) -> bool:
    try:
        pk = keys.get(sth["signature"]["key_id"])
        return pk is not None and sth["payload"].get("type") == "sth" and verify_object(pk, "sth", sth["payload"], sth["signature"])
    except (KeyError, TypeError, AttributeError, ValueError):
        return False


def _incl(leaf_hex: str, index: Any, size: Any, path: Any, root_hex: str) -> bool:
    try:
        return verify_inclusion(from_hex(leaf_hex), index, size, [from_hex(x) for x in path], from_hex(root_hex))
    except (ValueError, TypeError):
        return False


def check_bundle(bundle: Any, leaf_input: dict, receipt: dict, keys: Mapping[str, bytes], agent_key: Optional[dict]) -> dict:
    """Same checks as the TS checkBundle; raises BundleCheckError(reason); returns the summary."""
    def need(ok: bool, why: str) -> None:
        if not ok:
            raise BundleCheckError(why)

    need(isinstance(bundle, dict) and bundle.get("spec") == SPEC_ID and bundle.get("type") == "proof_bundle", "not a proof bundle")
    p = receipt["payload"]
    entry = bundle.get("entry")
    need(isinstance(entry, dict) and _canon_eq(entry.get("leaf_input"), leaf_input), "entry.leaf_input is not this record's log entry")
    need(entry.get("leaf_hash") == p["leaf_hash"] and leaf_hash(canonicalize(entry["leaf_input"])).hex() == p["leaf_hash"], "leaf_hash mismatch")
    need(_canon_eq(bundle.get("receipt"), receipt), "receipt differs from the stored receipt")
    sth = bundle.get("sth")
    need(isinstance(sth, dict) and isinstance(sth.get("payload"), dict) and sth["payload"].get("log_id") == p["log_id"], "STH of another log")
    need(_sth_ok(sth, keys), "STH signature does not verify with the pinned keys")
    inc = bundle.get("inclusion")
    need(isinstance(inc, dict) and inc.get("seq") == p["seq"] and inc.get("tree_size") == sth["payload"]["tree_size"]
         and isinstance(inc.get("audit_path"), list), "bad inclusion")
    need(_incl(p["leaf_hash"], p["seq"], inc["tree_size"], inc["audit_path"], sth["payload"]["root_hash"]), "inclusion proof does not verify")

    chain: Dict[int, str] = {sth["payload"]["tree_size"]: sth["payload"]["root_hash"]}
    prev_size, prev_root = sth["payload"]["tree_size"], sth["payload"]["root_hash"]
    need(isinstance(bundle.get("consistency"), list), "consistency must be an array")
    for c in bundle["consistency"]:
        s = c.get("sth") if isinstance(c, dict) else None
        need(isinstance(s, dict) and isinstance(s.get("payload"), dict) and s["payload"].get("log_id") == p["log_id"], "consistency STH of another log")
        need(c.get("first") == prev_size and c.get("second") == s["payload"]["tree_size"] and c["second"] > c["first"], "consistency chain out of order")
        need(_sth_ok(s, keys), "consistency STH signature does not verify with the pinned keys")
        try:
            ok = isinstance(c.get("proof"), list) and verify_consistency(c["first"], c["second"], [from_hex(x) for x in c["proof"]],
                                                                          from_hex(prev_root), from_hex(s["payload"]["root_hash"]))
        except (ValueError, TypeError):
            ok = False
        need(ok, "consistency proof does not verify")
        chain[s["payload"]["tree_size"]] = s["payload"]["root_hash"]
        prev_size, prev_root = s["payload"]["tree_size"], s["payload"]["root_hash"]

    need(isinstance(bundle.get("timestamps"), list), "timestamps must be an array")
    for t in bundle["timestamps"]:
        need(isinstance(t, dict) and t.get("sth_tree_size") in chain and isinstance(t.get("token"), str) and isinstance(t.get("tsa"), str),
             "timestamp for a tree size outside the bundle")
    need(isinstance(bundle.get("anchors"), list), "anchors must be an array")
    anchor: Optional[str] = None
    for a in bundle["anchors"]:
        rh = a.get("region_head") if isinstance(a, dict) else None
        li = rh.get("leaf_input") if isinstance(rh, dict) else None
        need(isinstance(a, dict) and a.get("kind") == "opentimestamps" and isinstance(a.get("ots"), str) and isinstance(rh, dict) and isinstance(li, dict), "bad anchor")
        need(li.get("type") == "log_head" and li.get("log_id") == p["log_id"] and chain.get(li.get("tree_size")) == li.get("root_hash"),
             "region_head is not a head of this bundle's STH chain")
        need(rh.get("leaf_hash") == leaf_hash(canonicalize(li)).hex(), "region_head leaf_hash mismatch")
        ri = rh.get("inclusion")
        need(isinstance(ri, dict) and _hex64(rh.get("region_root")) and isinstance(ri.get("audit_path"), list), "bad region_head inclusion")
        need(_incl(rh["leaf_hash"], ri.get("index"), ri.get("tree_size"), ri["audit_path"], rh["region_root"]), "region_head inclusion does not verify")
        st = a.get("status") or "pending"
        need(st in _ANCHOR_RANK, "bad anchor status")
        if anchor is None or _ANCHOR_RANK[st] > _ANCHOR_RANK[anchor]:
            anchor = st

    ks = bundle.get("keys")
    need(isinstance(ks, dict) and isinstance(ks.get("a_log_keys"), list), "keys missing")
    for k in ks["a_log_keys"]:
        mine = keys.get(str(k.get("key_id"))) if isinstance(k, dict) else None
        need(mine is None or to_b64url(mine) == k.get("public_key"), f"a_log_keys {k.get('key_id') if isinstance(k, dict) else k} differs from the pinned key")
    ak = ks.get("agent_key")
    if agent_key and isinstance(ak, dict) and ak.get("key_id") == agent_key["key_id"]:
        need(ak.get("public_key") == agent_key["public_key"], "agent_key differs from this agent's key")
    return {"sth_tree_size": sth["payload"]["tree_size"], "timestamped": len(bundle["timestamps"]) > 0, "anchor_status": anchor}


def is_better(had: dict, new: dict) -> bool:
    rank = lambda s: _ANCHOR_RANK.get(s, 0) if s else 0  # noqa: E731
    if had["source"] == "inclusion" and new["source"] == "bundle":
        return True
    if rank(new["anchor_status"]) != rank(had["anchor_status"]):
        return rank(new["anchor_status"]) > rank(had["anchor_status"])
    return bool(new["timestamped"]) and not had["timestamped"]


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


_STATUS_COLS = "record_hash source sth_tree_size timestamped anchor_status fetched_at checked_at attempts last_error".split()


class ProofBackfill:
    """Owns its SQLite connection and the background thread. ``client`` supplies transport, keys, clock and events."""

    def __init__(self, cfg: Dict[str, float], store_path: str, client: Any):
        self.cfg, self.client = cfg, client
        self.db = sqlite3.connect(store_path, isolation_level=None, check_same_thread=False, timeout=10.0)
        self.db.execute("PRAGMA busy_timeout=10000")
        self.db.executescript(PROOF_SCHEMA)
        self._db_lock = threading.Lock()  # guards self.db (user thread vs background thread); never the recording lock
        self._pass_lock = threading.Lock()
        self._stop = threading.Event()
        self._last_sth = -1
        self._threads: List[threading.Thread] = []
        if cfg["initial_delay"] > 0 or cfg["interval"] > 0:
            self._spawn(self._timer_loop, "adrl-proof-backfill")
        if cfg["sth_poll"] > 0:
            self._spawn(self._poll_loop, "adrl-proof-sth-poll")

    # ---- lifecycle
    def _spawn(self, fn: Callable[[], None], name: str) -> None:
        t = threading.Thread(target=fn, name=name, daemon=True)
        t.start()
        self._threads.append(t)

    def close(self) -> None:
        self._stop.set()
        for t in self._threads:
            t.join(timeout=10)
        with self._db_lock:
            try:
                self.db.close()
            except Exception:  # noqa: BLE001
                pass

    def _timer_loop(self) -> None:
        first = self.cfg["initial_delay"]
        if first > 0:
            if self._stop.wait(first):
                return
            self.run()
        iv = self.cfg["interval"]
        if iv <= 0:
            return
        while not self._stop.wait(iv):
            self.run()

    def _poll_loop(self) -> None:
        while not self._stop.wait(self.cfg["sth_poll"]):
            try:
                with self._db_lock:
                    r = self.db.execute("SELECT receipt FROM records WHERE agent_id = ? AND receipt IS NOT NULL ORDER BY local_id DESC LIMIT 1",
                                        (self.client.agent_id,)).fetchone()
                if not r:
                    continue
                log_id = json.loads(r[0])["payload"]["log_id"]
                out = self.client._transport.get(f"/v1/logs/{log_id}/sth")
                size = out.body.get("sth", {}).get("payload", {}).get("tree_size") if out.kind == "ok" and isinstance(out.body, dict) else None
                if isinstance(size, int) and size > self._last_sth:
                    self._last_sth = size
                    self.run()
            except Exception as e:  # noqa: BLE001
                self.client._emit({"type": "proof_backfill_error", "detail": f"STH poll failed: {e!r}"})

    # ---- store access (own connection)
    def _candidates(self, cutoff: str, since: str, after: int) -> List[Tuple[int, str, str, int, str, Optional[str], str]]:
        """Keyset page (local_id > after, ascending): each record at most once per pass."""
        with self._db_lock:
            return self.db.execute(
                """SELECT r.local_id, r.record_hash, r.receipt, r.late_submission, r.submission, r.sig_sync, r.sig_late
                   FROM records r LEFT JOIN proof_bundles p ON p.record_hash = r.record_hash
                   WHERE r.agent_id = ? AND r.local_id > ? AND r.status = 'submitted' AND r.receipt IS NOT NULL
                     AND (p.record_hash IS NULL
                       OR (p.checked_at < ? AND p.bundle IS NULL AND p.attempts < ?)
                       OR (p.checked_at < ? AND p.bundle IS NOT NULL AND COALESCE(p.anchor_status, '') <> 'confirmed' AND r.submitted_at >= ?))
                   ORDER BY r.local_id LIMIT ?""",
                (self.client.agent_id, after, cutoff, PROOF_MAX_ATTEMPTS, cutoff, since, int(self.cfg["batch_size"])),
            ).fetchall()

    def row(self, record_hash: str) -> Optional[dict]:
        with self._db_lock:
            r = self.db.execute(f"SELECT {','.join(_STATUS_COLS)}, bundle FROM proof_bundles WHERE record_hash = ?", (record_hash,)).fetchone()
        if not r:
            return None
        d = dict(zip(_STATUS_COLS + ["bundle"], r))
        d["timestamped"] = d["timestamped"] == 1
        return d

    def _put(self, rh: str, log_id: str, seq: int, bundle: dict, source: str, s: dict, at: str) -> None:
        with self._db_lock:
            self.db.execute(
                """INSERT INTO proof_bundles(record_hash, log_id, seq, bundle, source, sth_tree_size, timestamped, anchor_status, fetched_at, checked_at, attempts, last_error)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
                   ON CONFLICT(record_hash) DO UPDATE SET bundle = excluded.bundle, source = excluded.source, sth_tree_size = excluded.sth_tree_size,
                     timestamped = excluded.timestamped, anchor_status = excluded.anchor_status, fetched_at = excluded.fetched_at,
                     checked_at = excluded.checked_at, attempts = 0, last_error = NULL""",
                (rh, log_id, seq, canonicalize_to_string(bundle), source, s["sth_tree_size"], 1 if s["timestamped"] else 0, s["anchor_status"], at, at),
            )

    def _fail(self, rh: str, log_id: str, seq: int, at: str, why: str) -> None:
        with self._db_lock:
            self.db.execute(
                """INSERT INTO proof_bundles(record_hash, log_id, seq, checked_at, attempts, last_error) VALUES (?, ?, ?, ?, 1, ?)
                   ON CONFLICT(record_hash) DO UPDATE SET checked_at = excluded.checked_at, attempts = proof_bundles.attempts + 1, last_error = excluded.last_error""",
                (rh, log_id, seq, at, why),
            )

    def _touch(self, rh: str, at: str) -> None:
        with self._db_lock:
            self.db.execute("UPDATE proof_bundles SET checked_at = ? WHERE record_hash = ?", (at, rh))

    # ---- one pass
    def run(self) -> dict:
        """One pass; never raises. Concurrent calls wait for the running pass, then run their own (usually empty) pass."""
        with self._pass_lock:
            try:
                return self._pass()
            except Exception as e:  # noqa: BLE001
                self.client._emit({"type": "proof_backfill_error", "detail": f"pass failed: {e!r}"})
                return _report(skipped="closed" if self._stop.is_set() else "ledger_unavailable")

    def _pass(self) -> dict:
        c = self.client
        rep = _report()
        if self._stop.is_set():
            return {**rep, "skipped_reason": "closed"}
        if c._breaker_open():
            return {**rep, "skipped_reason": "ledger_unavailable"}
        now = c._now()
        cutoff, since = _iso(now - PROOF_RECHECK), _iso(now - timedelta(days=self.cfg["upgrade_window_days"]))
        keys = dict(c._ledger_keys)  # pinned at open / first submission (TOFU); never fetched here (that writes the main connection)
        agent_key = {"key_id": c.signer.key_id, "public_key": to_b64url(c.signer.public_key)}
        after, processed = 0, 0
        while True:
            rows = self._candidates(cutoff, since, after)
            if not rows:
                return rep
            if not keys:
                return {**rep, "skipped_reason": "ledger_unavailable"}
            for row in rows:
                if processed >= self.cfg["max_per_pass"]:
                    return rep
                processed += 1
                after = row[0]
                res = self._one(row, rep, keys, agent_key)
                if res is not None:
                    return {**rep, "skipped_reason": res}

    def _one(self, row: tuple, rep: dict, keys: Dict[str, bytes], agent_key: dict) -> Optional[str]:
        """One record; returns a skipped_reason to stop the pass, None to go on."""
        c = self.client
        _lid, rh, receipt_text, late, submission, sig_sync, sig_late = row
        if self._stop.is_set():
            return "closed"
        rep["checked"] += 1
        receipt = json.loads(receipt_text)
        p = receipt["payload"]
        at = _iso(c._now())
        record = json.loads(submission)
        if late == 1:
            record["late_submission"] = True
        sig = json.loads(sig_late if late == 1 else sig_sync)
        leaf_input = {"spec": SPEC_ID, "log_id": p["log_id"], "seq": p["seq"], "received_at": p["received_at"], "record": record,
                      "submission_sig": sig, **({"escrow_sha256": p["escrow_sha256"]} if p.get("escrow_sha256") else {})}

        def fail(why: str) -> None:
            rep["failed"] += 1
            self._fail(rh, p["log_id"], p["seq"], at, why)
            c._emit({"type": "proof_backfill_error", "record_hash": rh, "detail": why})

        source = "bundle"
        out = c._transport.get(f"/v1/logs/{p['log_id']}/proof/bundle?seq={p['seq']}")
        if out.kind == "ok":
            bundle = out.body.get("bundle") if isinstance(out.body, dict) else None
        elif out.kind == "unavailable":
            c._emit({"type": "proof_backfill_error", "detail": f"ADR Ledger unavailable: {out.detail}; pass stopped"})
            return "ledger_unavailable"
        elif out.kind == "rejected" and out.status in (401, 403):
            c._emit({"type": "proof_backfill_error", "detail": f"{out.status} {out.error}; pass stopped"})
            return "unauthorized"
        elif out.kind == "not_found":
            # not yet covered by an STH, or a service older than v0.1.17 (no such route): inclusion proof + STH
            inc = c._transport.get(f"/v1/logs/{p['log_id']}/proof/inclusion?seq={p['seq']}")
            if inc.kind == "not_found":
                rep["not_yet_covered"] += 1
                return None
            if inc.kind == "unavailable":
                return "ledger_unavailable"
            if inc.kind != "ok" or not isinstance(inc.body, dict):
                fail(f"inclusion fallback: {inc.kind} {inc.error or inc.detail}")
                return None
            source = "inclusion"
            pr = inc.body
            bundle = {
                "spec": SPEC_ID, "type": "proof_bundle", "created_at": at, "region": c.home_region,
                "entry": {"leaf_input": leaf_input, "leaf_hash": p["leaf_hash"]}, "receipt": receipt,
                "inclusion": {"seq": p["seq"], "tree_size": pr.get("tree_size"), "audit_path": pr.get("audit_path")},
                "sth": pr.get("sth"), "consistency": [], "timestamps": [], "anchors": [],
                "keys": {"a_log_keys": [{"key_id": k, "alg": "Ed25519", "public_key": to_b64url(v)} for k, v in keys.items()],
                         "agent_key": {"key_id": agent_key["key_id"], "alg": "Ed25519", "public_key": agent_key["public_key"]}},
            }
        else:
            fail(f"proof bundle: {f'{out.status} {out.error}' if out.kind == 'rejected' else out.kind}")
            return None
        try:
            s = check_bundle(bundle, leaf_input, receipt, keys, agent_key)
        except (BundleCheckError, KeyError, TypeError, AttributeError) as e:
            fail(f"local check failed: {e}")
            return None
        if self._stop.is_set():
            return "closed"
        prev = self.row(rh)
        had = {"source": prev["source"], "timestamped": prev["timestamped"], "anchor_status": prev["anchor_status"]} if prev and prev["bundle"] else None
        if had and not is_better(had, {**s, "source": source}):
            self._touch(rh, at)
            return None
        self._put(rh, p["log_id"], p["seq"], bundle, source, s, at)
        rep["upgraded" if had else "stored"] += 1
        c._emit({"type": "proof_backfilled", "record_hash": rh,
                 "detail": f"{'upgraded' if had else 'stored'} {source} sth={s['sth_tree_size']} timestamped={str(s['timestamped']).lower()} anchor={s['anchor_status'] or 'none'}"})
        return None

def _report(skipped: Optional[str] = None) -> dict:
    return {"checked": 0, "stored": 0, "upgraded": 0, "not_yet_covered": 0, "failed": 0, "skipped_reason": skipped}
