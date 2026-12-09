"""原文加密託管 original escrow — same format as packages/core/src/escrow.ts ("adr-escrow/1").

HPKE (RFC 9180) base mode, single shot: DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-128-GCM.
info = "adr-ledger/escrow/1"; AAD = "adr-ledger/0.1/escrow\\n" || JCS(header) where header is the envelope
without enc / ct. Plaintext = JCS({record, record_hash, record_secret}). A only ever stores the envelope.

Also: EscrowWorker (SDK background seal + upload / file delivery, own SQLite connection) and a CLI:
    python -m adr_ledger.escrow keygen  OUT_SECRET.json
    python -m adr_ledger.escrow open    SECRET.json ENVELOPE.json [ORIGINAL_OUT.json]
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import sqlite3
import sys
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives import serialization

from .crypto import SPEC_ID, compute_record_hash, derive_salt
from .encoding import from_b64url, to_b64url
from .jcs import canonicalize, canonicalize_to_string

ESCROW_FORMAT = "adr-escrow/1"
# (spec 06-escrow §2.1): adr-escrow/2 = /1 + plaintext padded with 0x80 0x00* to a multiple of ESCROW_PAD_BLOCK.
ESCROW_FORMAT_PADDED = "adr-escrow/2"
ESCROW_FORMATS = (ESCROW_FORMAT, ESCROW_FORMAT_PADDED)
ESCROW_PAD_BLOCK = 4096
ESCROW_SUITE = "hpke-base/x25519-hkdf-sha256/hkdf-sha256/aes-128-gcm"
ESCROW_INFO = b"adr-ledger/escrow/1"
_AAD_PREFIX = (SPEC_ID + "/escrow\n").encode()
_KEY_ID_PREFIX = b"adr-ledger/escrow-key/X25519\n"
HEADER_FIELDS = ("spec", "type", "escrow_format", "suite", "tenant_id", "agent_id", "record_hash", "recipient_key_id")


class EscrowError(Exception):
    def __init__(self, message: str, code: str):
        super().__init__(message)
        self.code = code  # bad_format | bad_key | decrypt_failed | preimage_mismatch | header_mismatch


# ------------------------------------------------------------------------------------------ HPKE

_KEM_SUITE = b"KEM" + (0x0020).to_bytes(2, "big")
_HPKE_SUITE = b"HPKE" + (0x0020).to_bytes(2, "big") + (0x0001).to_bytes(2, "big") + (0x0001).to_bytes(2, "big")


def _extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt or b"\x00" * 32, ikm, hashlib.sha256).digest()


def _expand(prk: bytes, info: bytes, length: int) -> bytes:
    out, t, i = b"", b"", 1
    while len(out) < length:
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha256).digest()
        out += t
        i += 1
    return out[:length]


def _labeled_extract(suite: bytes, salt: bytes, label: str, ikm: bytes) -> bytes:
    return _extract(salt, b"HPKE-v1" + suite + label.encode() + ikm)


def _labeled_expand(suite: bytes, prk: bytes, label: str, info: bytes, length: int) -> bytes:
    return _expand(prk, length.to_bytes(2, "big") + b"HPKE-v1" + suite + label.encode() + info, length)


def _raw_pub(sk: X25519PrivateKey) -> bytes:
    return sk.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def hpke_derive_key_pair(ikm: bytes):
    prk = _labeled_extract(_KEM_SUITE, b"", "dkp_prk", ikm)
    sk = _labeled_expand(_KEM_SUITE, prk, "sk", b"", 32)
    return sk, _raw_pub(X25519PrivateKey.from_private_bytes(sk))


def _dh(sk: bytes, pk: bytes) -> bytes:
    try:
        out = X25519PrivateKey.from_private_bytes(sk).exchange(X25519PublicKey.from_public_bytes(pk))
    except Exception as e:  # noqa: BLE001  (cryptography raises ValueError on all-zero output)
        raise EscrowError(f"X25519 failed: {e}", "bad_key") from e
    if out == b"\x00" * 32:
        raise EscrowError("X25519 produced the all-zero shared secret", "bad_key")
    return out


def _kem_shared_secret(dh: bytes, enc: bytes, pk_r: bytes) -> bytes:
    prk = _labeled_extract(_KEM_SUITE, b"", "eae_prk", dh)
    return _labeled_expand(_KEM_SUITE, prk, "shared_secret", enc + pk_r, 32)


def hpke_key_schedule(shared_secret: bytes, info: bytes):
    psk_id_hash = _labeled_extract(_HPKE_SUITE, b"", "psk_id_hash", b"")
    info_hash = _labeled_extract(_HPKE_SUITE, b"", "info_hash", info)
    ctx = b"\x00" + psk_id_hash + info_hash
    secret = _labeled_extract(_HPKE_SUITE, shared_secret, "secret", b"")
    return _labeled_expand(_HPKE_SUITE, secret, "key", ctx, 16), _labeled_expand(_HPKE_SUITE, secret, "base_nonce", ctx, 12)


def hpke_seal_base(pk_r: bytes, info: bytes, aad: bytes, pt: bytes, ikm_e: Optional[bytes] = None):
    if len(pk_r) != 32:
        raise EscrowError("recipient public key must be 32 bytes (X25519)", "bad_key")
    sk_e, enc = hpke_derive_key_pair(ikm_e if ikm_e is not None else os.urandom(32))
    ss = _kem_shared_secret(_dh(sk_e, pk_r), enc, pk_r)
    key, nonce = hpke_key_schedule(ss, info)
    return enc, AESGCM(key).encrypt(nonce, pt, aad)


def hpke_open_base(sk_r: bytes, enc: bytes, info: bytes, aad: bytes, ct: bytes) -> bytes:
    if len(sk_r) != 32:
        raise EscrowError("recipient secret key must be 32 bytes (X25519)", "bad_key")
    if len(enc) != 32:
        raise EscrowError("enc must be 32 bytes", "bad_format")
    pk_r = _raw_pub(X25519PrivateKey.from_private_bytes(sk_r))
    ss = _kem_shared_secret(_dh(sk_r, enc), enc, pk_r)
    key, nonce = hpke_key_schedule(ss, info)
    try:
        return AESGCM(key).decrypt(nonce, ct, aad)
    except InvalidTag as e:
        raise EscrowError("decryption failed: wrong key, or ciphertext / header was altered", "decrypt_failed") from e


# ------------------------------------------------------------------------------------------ keys & envelope

def escrow_key_id(public_key: bytes) -> str:
    if len(public_key) != 32:
        raise EscrowError("X25519 public key must be 32 bytes", "bad_key")
    return hashlib.sha256(_KEY_ID_PREFIX + bytes(public_key)).hexdigest()


def generate_escrow_key_pair() -> Dict[str, str]:
    sk = X25519PrivateKey.generate()
    pk = _raw_pub(sk)
    skb = sk.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())
    return {"key_id": escrow_key_id(pk), "public_key": to_b64url(pk), "secret_key": to_b64url(skb)}


def escrow_aad(header: dict) -> bytes:
    return _AAD_PREFIX + canonicalize({f: header.get(f) for f in HEADER_FIELDS})


def escrow_pad(pt: bytes, block: int = ESCROW_PAD_BLOCK) -> bytes:
    total = -(-(len(pt) + 1) // block) * block
    return bytes(pt) + b"\x80" + b"\x00" * (total - len(pt) - 1)


def escrow_unpad(padded: bytes, block: int = ESCROW_PAD_BLOCK) -> bytes:
    if not padded or len(padded) % block:
        raise EscrowError("padded plaintext is not a whole number of blocks", "bad_format")
    i = len(padded.rstrip(b"\x00")) - 1
    if i < 0 or padded[i] != 0x80 or len(padded) - i > block:
        raise EscrowError("bad escrow padding", "bad_format")
    return padded[:i]


def seal_escrow(recipient_public_key: bytes, *, tenant_id: str, agent_id: str, record_hash: str, record: dict,
                record_secret: bytes, _ikm_e: Optional[bytes] = None) -> dict:
    """adr-escrow/1 (unpadded; kept for compatibility). The SDK worker seals adr-escrow/2 (seal_escrow_padded)."""
    return _seal(ESCROW_FORMAT, recipient_public_key, tenant_id, agent_id, record_hash, record, record_secret, _ikm_e)


def seal_escrow_padded(recipient_public_key: bytes, *, tenant_id: str, agent_id: str, record_hash: str, record: dict,
                       record_secret: bytes, _ikm_e: Optional[bytes] = None) -> dict:
    """adr-escrow/2 — plaintext length-padded to ESCROW_PAD_BLOCK (same as core sealEscrowPadded)."""
    return _seal(ESCROW_FORMAT_PADDED, recipient_public_key, tenant_id, agent_id, record_hash, record, record_secret, _ikm_e)


def _seal(fmt: str, recipient_public_key: bytes, tenant_id: str, agent_id: str, record_hash: str, record: dict,
          record_secret: bytes, _ikm_e: Optional[bytes]) -> dict:
    if compute_record_hash(record, derive_salt(record_secret)) != record_hash:
        raise EscrowError("record + record_secret do not reproduce record_hash; refusing to seal", "preimage_mismatch")
    header = {
        "spec": SPEC_ID, "type": "escrow", "escrow_format": fmt, "suite": ESCROW_SUITE,
        "tenant_id": tenant_id, "agent_id": agent_id, "record_hash": record_hash,
        "recipient_key_id": escrow_key_id(recipient_public_key),
    }
    pt = canonicalize({"record": record, "record_hash": record_hash, "record_secret": to_b64url(record_secret)})
    if fmt == ESCROW_FORMAT_PADDED:
        pt = escrow_pad(pt)
    enc, ct = hpke_seal_base(recipient_public_key, ESCROW_INFO, escrow_aad(header), pt, _ikm_e)
    return {**header, "enc": to_b64url(enc), "ct": to_b64url(ct)}


def open_escrow(secret_key: bytes, envelope: Any) -> dict:
    """Returns {header, record, record_hash, record_secret (bytes), original (spec 04 §1, salt only)}."""
    if not isinstance(envelope, dict) or set(envelope) != set(HEADER_FIELDS) | {"enc", "ct"}:
        raise EscrowError("not an escrow envelope (fields)", "bad_format")
    if (envelope["spec"], envelope["type"], envelope["suite"]) != (SPEC_ID, "escrow", ESCROW_SUITE) or envelope["escrow_format"] not in ESCROW_FORMATS:
        raise EscrowError("unsupported escrow format / suite", "bad_format")
    sk = bytes(secret_key)
    my_id = escrow_key_id(_raw_pub(X25519PrivateKey.from_private_bytes(sk)))
    if my_id != envelope["recipient_key_id"]:
        raise EscrowError(f"envelope is sealed to key {envelope['recipient_key_id']}, not to this key ({my_id})", "bad_key")
    try:
        enc, ct = from_b64url(envelope["enc"]), from_b64url(envelope["ct"])
    except ValueError as e:
        raise EscrowError("enc / ct are not base64url", "bad_format") from e
    pt = hpke_open_base(sk, enc, ESCROW_INFO, escrow_aad(envelope), ct)
    if envelope["escrow_format"] == ESCROW_FORMAT_PADDED:
        pt = escrow_unpad(pt)
    try:
        body = json.loads(pt.decode("utf-8"))
    except ValueError as e:
        raise EscrowError("decrypted payload is not JSON", "bad_format") from e
    if body.get("record_hash") != envelope["record_hash"]:
        raise EscrowError("payload record_hash differs from header", "header_mismatch")
    m = from_b64url(body["record_secret"])
    salt = derive_salt(m)
    if compute_record_hash(body["record"], salt) != envelope["record_hash"]:
        raise EscrowError("record + m do not reproduce record_hash", "preimage_mismatch")
    header = {f: envelope[f] for f in HEADER_FIELDS}
    return {
        "header": header, "record": body["record"], "record_hash": envelope["record_hash"], "record_secret": m,
        "original": {"spec": SPEC_ID, "type": "original", "record": body["record"], "salt": to_b64url(salt)},
    }


def parse_escrow_public_key(b64: Any) -> Optional[bytes]:
    try:
        pk = from_b64url(b64)
    except (ValueError, TypeError):
        return None
    if len(pk) != 32:
        return None
    try:
        _dh(os.urandom(32), pk)
    except EscrowError:
        return None
    return pk


# ------------------------------------------------------------------------------------------ SDK worker

_ESCROW_SCHEMA = """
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
"""


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


_HEX64 = re.compile(r"^[0-9a-f]{64}$")


def escrow_anomaly_key(record_hash: str) -> str:
    """Store meta key of a persisted escrow anomaly (shared with the TS SDK)."""
    return f"escrow_anomaly:{record_hash}"


ESCROW_REVOKED_PREFIX = "escrow_revoked_key:"  # store meta key prefix of a revoked recipient key (shared with TS)


def _sha256_text(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


class EscrowWorker:
    """Background seal + delivery. Best effort: never raises into record_* calls. Uses its own SQLite
    connection (WAL), so it never runs statements inside the client's record transaction."""

    def __init__(self, opts: Dict[str, Any], store_path: str, transport, tenant_id: str, agent_id: str,
                 emit: Callable[[dict], None]):
        pk = parse_escrow_public_key(opts.get("recipient_public_key"))
        if pk is None:
            raise ValueError("escrow.recipient_public_key must be a base64url X25519 public key (32 bytes)")
        self.pk = pk
        self.recipient_key_id = escrow_key_id(pk)
        if opts.get("recipient_key_id") and opts["recipient_key_id"] != self.recipient_key_id:
            raise ValueError(f"escrow.recipient_key_id does not match the pinned public key ({self.recipient_key_id})")
        mode = opts.get("mode", "upload")
        if mode not in ("upload", "file", "both"):
            raise ValueError("escrow.mode must be upload | file | both")
        self.upload, self.file = mode != "file", mode != "upload"
        self.out_dir = opts.get("out_dir")
        if self.file and not self.out_dir:
            raise ValueError("escrow.out_dir is required for mode file / both")
        self.transport, self.tenant_id, self.agent_id, self._emit = transport, tenant_id, agent_id, emit
        self.db = sqlite3.connect(store_path, isolation_level=None, check_same_thread=False, timeout=10.0)
        self.db.execute("PRAGMA busy_timeout=10000")
        self.db.executescript(_ESCROW_SCHEMA)
        k = f"escrow_since:{agent_id}"
        r = self.db.execute("SELECT v FROM meta WHERE k = ?", (k,)).fetchone()
        if r:
            self.since = int(r[0])
        else:
            mx = self.db.execute("SELECT COALESCE(MAX(local_id), 0) FROM records").fetchone()[0]
            self.since = int(mx) + 1
            self.db.execute("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO NOTHING", (k, str(self.since)))
            self.since = int(self.db.execute("SELECT v FROM meta WHERE k = ?", (k,)).fetchone()[0])
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._busy = False  # background pass running (from wake-up to end of flush); guarded by _idle
        self._idle = threading.Condition()
        interval = float(opts.get("retry_interval", 10.0))
        self._interval = interval if interval > 0 else None
        self._keys_checked = False
        if self.recipient_key_id in self._revoked_keys():
            self._emit({"type": "escrow_key_revoked", "severity": "high",
                        "detail": f"pinned recipient key {self.recipient_key_id} is revoked: escrow paused until a new key is pinned"})
        self._thread = threading.Thread(target=self._loop, name="adrl-escrow", daemon=True)
        self._thread.start()

    # ---- revocation (spec 06-escrow §4.1; mirrors sdks/typescript/src/escrow.ts) ----
    def _revoked_keys(self) -> Dict[str, dict]:
        out: Dict[str, dict] = {}
        for k, v in self.db.execute("SELECT k, v FROM meta WHERE substr(k, 1, ?) = ? ORDER BY k",
                                    (len(ESCROW_REVOKED_PREFIX), ESCROW_REVOKED_PREFIX)).fetchall():
            kid = k[len(ESCROW_REVOKED_PREFIX):]
            try:
                out[kid] = json.loads(v)
            except ValueError:
                out[kid] = {"key_id": kid}
        return out

    def _mark_revoked(self, kid: str, info: Any, source: str) -> None:
        if self.db.execute("SELECT 1 FROM meta WHERE k = ?", (ESCROW_REVOKED_PREFIX + kid,)).fetchone():
            return
        info = info if isinstance(info, dict) else {}
        r = {"key_id": kid, "revoked_at": info.get("revoked_at") if isinstance(info.get("revoked_at"), str) else None,
             "reason": info.get("reason") if isinstance(info.get("reason"), str) else None, "source": source, "detected_at": _iso_now()}
        self.db.execute("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO NOTHING", (ESCROW_REVOKED_PREFIX + kid, json.dumps(r, separators=(",", ":"))))
        reason = r["reason"] or "reason unknown"
        if kid == self.recipient_key_id:
            detail = (f"pinned recipient key {kid} was revoked ({reason}): escrow paused; pin the deployer's new key "
                      f"(escrow.recipient_public_key) — records sealed to the revoked key are then re-sealed")
        else:
            detail = f"recipient key {kid} was revoked ({reason}): envelopes sealed to it are re-sealed to the pinned key {self.recipient_key_id}"
        self._emit({"type": "escrow_key_revoked", "severity": "high", "detail": detail})

    def kick(self) -> None:
        self._wake.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(self._interval)
            if self._stop.is_set():
                break
            with self._idle:
                self._busy = True  # set before clearing the wake flag, so wait_idle() never sees a gap
            self._wake.clear()
            try:
                self.flush()
            except Exception:  # noqa: BLE001
                pass
            finally:
                with self._idle:
                    self._busy = False
                    self._idle.notify_all()

    def wait_idle(self, timeout: float = 10.0) -> bool:
        """Blocks until no background pass is running or pending (a kick from record_* not yet served).
        For callers that need their own flush() to be the next pass, e.g. tests that change ADR Ledger's behaviour
        between passes. Returns False on timeout."""
        deadline = time.monotonic() + timeout
        with self._idle:
            while self._busy or (self._wake.is_set() and not self._stop.is_set()):
                left = deadline - time.monotonic()
                if left <= 0:
                    return False
                self._idle.wait(min(left, 0.05))
        return True

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        self._thread.join(timeout=10)
        with self._lock:
            try:
                self.db.close()
            except Exception:  # noqa: BLE001
                pass

    def _candidates(self, limit: int = 500) -> List[sqlite3.Row]:
        return self.db.execute(
            """SELECT r.record_hash, r.local_id, r.phase, r.status, r.agent_id, r.full_record, r.record_secret,
                      e.recipient_key_id, e.envelope, e.uploaded_at, e.written_at, e.attempts, e.last_error
               FROM records r LEFT JOIN escrow_items e ON e.record_hash = r.record_hash
               WHERE r.agent_id = ? AND r.local_id >= ? AND r.status <> 'rejected'
                 AND (e.record_hash IS NULL OR (? = 1 AND e.uploaded_at IS NULL) OR (? = 1 AND e.written_at IS NULL))
               ORDER BY r.local_id LIMIT ?""",
            (self.agent_id, self.since, 1 if self.upload else 0, 1 if self.file else 0, limit),
        ).fetchall()

    def pending(self) -> List[dict]:
        with self._lock:
            revoked = self._revoked_keys()
            pinned_revoked = self.recipient_key_id in revoked
            out = []
            for (rh, lid, phase, status, _a, _f, _m, kid, env, up, _w, att, err) in self._candidates(10**9):
                if env is None:
                    w = "seal"
                elif self.upload and up is None:
                    w = "upload" if status == "submitted" else "record_submission"
                else:
                    w = "file"
                out.append({"record_hash": rh, "local_id": lid, "phase": phase, "waiting_for": w,
                            "recipient_key_id": kid, "attempts": att or 0, "last_error": err,
                            "anomaly": self._anomaly(rh),
                            "recipient_key_revoked": (kid in revoked) if env is not None else pinned_revoked})
            return out

    def _anomaly(self, record_hash: str) -> Optional[dict]:
        r = self.db.execute("SELECT v FROM meta WHERE k = ?", (escrow_anomaly_key(record_hash),)).fetchone()
        if not r:
            return None
        try:
            return json.loads(r[0])
        except ValueError:
            return None

    def _check_conflict(self, record_hash: str, kid: str, env_text: str, out) -> dict:
        """409 escrow_conflict — is what ADR Ledger holds the envelope we sealed? Compares SHA-256 of our JCS
        text with ADR Ledger's details.envelope_sha256; when ADR Ledger does not report it, downloads ADR Ledger's envelope for our
        recipient key and compares the bytes. Returns {kind: same | mismatch | unverified, ...}."""
        local = _sha256_text(env_text)
        body = out.body if isinstance(out.body, dict) else {}
        details = body.get("details") if isinstance(body.get("details"), dict) else {}
        given = details.get("envelope_sha256", body.get("envelope_sha256"))
        if isinstance(given, str) and _HEX64.match(given):
            return {"kind": "same"} if given == local else {"kind": "mismatch", "ledger": given, "source": "409_details"}
        g = self.transport.get(f"/v1/escrow/{record_hash}")
        if g.kind == "unavailable":
            return {"kind": "unverified", "detail": f"download unavailable: {g.detail}", "unavailable": True}
        if g.kind != "ok":
            return {"kind": "unverified", "detail": f"download {g.kind}" + (f" {g.error}" if g.error else ""), "unavailable": False}
        items = g.body.get("items") if isinstance(g.body, dict) and isinstance(g.body.get("items"), list) else []
        theirs = None
        for it in items:
            if not isinstance(it, dict):
                continue
            meta = it.get("meta") if isinstance(it.get("meta"), dict) else {}
            envl = it.get("envelope") if isinstance(it.get("envelope"), dict) else {}
            if (meta.get("recipient_key_id") or envl.get("recipient_key_id")) == kid:
                theirs = envl or None
                break
        if not theirs:
            return {"kind": "unverified", "detail": "download has no envelope for the pinned recipient key", "unavailable": False}
        text = canonicalize_to_string(theirs)
        return {"kind": "same"} if text == env_text else {"kind": "mismatch", "ledger": _sha256_text(text), "source": "download"}

    def _seal_row(self, rh: str, agent_id: str, full_record: str, m: bytes) -> str:
        env = seal_escrow_padded(self.pk, tenant_id=self.tenant_id, agent_id=agent_id, record_hash=rh,
                                 record=json.loads(full_record), record_secret=bytes(m))
        text = canonicalize_to_string(env)
        if self.db.execute("SELECT 1 FROM escrow_items WHERE record_hash = ?", (rh,)).fetchone():
            # re-seal after a revocation: replace and restart delivery
            self.db.execute("UPDATE escrow_items SET recipient_key_id = ?, envelope = ?, created_at = ?, uploaded_at = NULL, written_at = NULL, "
                            "attempts = 0, last_error = NULL WHERE record_hash = ?", (env["recipient_key_id"], text, _iso_now(), rh))
        else:
            self.db.execute("INSERT OR IGNORE INTO escrow_items(record_hash, recipient_key_id, envelope, created_at) VALUES (?,?,?,?)",
                            (rh, env["recipient_key_id"], text, _iso_now()))
        self._emit({"type": "escrow_sealed", "record_hash": rh, "detail": env["recipient_key_id"]})
        return self.db.execute("SELECT envelope FROM escrow_items WHERE record_hash = ?", (rh,)).fetchone()[0]

    def envelope_for(self, record_hash: str) -> dict:
        with self._lock:
            r = self.db.execute("SELECT envelope FROM escrow_items WHERE record_hash = ?", (record_hash,)).fetchone()
            if r:
                return json.loads(r[0])
            row = self.db.execute("SELECT agent_id, full_record, record_secret FROM records WHERE record_hash = ?", (record_hash,)).fetchone()
            if not row:
                raise KeyError(record_hash)
            return json.loads(self._seal_row(record_hash, row[0], row[1], row[2]))

    def flush(self) -> dict:
        rep = {"sealed": 0, "uploaded": 0, "written": 0, "failed": 0, "remaining": 0, "stopped_reason": None, "resealed": 0}
        with self._lock:
            # learn revocations ADR Ledger already knows (once per process; 422 on upload is the backstop)
            if self.upload and not self._keys_checked:
                k = self.transport.get("/v1/escrow/keys")
                if k.kind != "unavailable":
                    self._keys_checked = True
                if k.kind == "ok" and isinstance(k.body, dict) and isinstance(k.body.get("keys"), list):
                    for x in k.body["keys"]:
                        if isinstance(x, dict) and isinstance(x.get("key_id"), str) and _HEX64.match(x["key_id"]) and x.get("revoked"):
                            self._mark_revoked(x["key_id"], x["revoked"], "keys")
            revoked = self._revoked_keys()
            pinned_revoked = self.recipient_key_id in revoked
            if not pinned_revoked and revoked:
                marks = ",".join("?" for _ in revoked)
                rows = self.db.execute(
                    f"""SELECT r.record_hash, r.agent_id, r.full_record, r.record_secret FROM escrow_items e JOIN records r ON r.record_hash = e.record_hash
                        WHERE r.agent_id = ? AND r.local_id >= ? AND e.recipient_key_id IN ({marks}) ORDER BY r.local_id""",
                    (self.agent_id, self.since, *revoked.keys())).fetchall()
                for (rh, agent_id, full_record, m) in rows:
                    try:
                        self._seal_row(rh, agent_id, full_record, m)
                        rep["resealed"] += 1
                    except Exception as e:  # noqa: BLE001
                        self._emit({"type": "escrow_failed", "record_hash": rh, "detail": f"re-seal: {e!r}"})
                        rep["failed"] += 1
            for (rh, _lid, _phase, status, agent_id, full_record, m, kid, env, up, wr, _att, _err) in self._candidates():
                if self._stop.is_set():
                    break
                # nothing is sealed to, written for, or uploaded with a revoked key
                if (kid in revoked) if env is not None else pinned_revoked:
                    continue
                try:
                    if env is None:
                        env = self._seal_row(rh, agent_id, full_record, m)
                        rep["sealed"] += 1
                    if self.file and wr is None:
                        os.makedirs(self.out_dir, mode=0o700, exist_ok=True)
                        dest = os.path.join(self.out_dir, f"{rh}.escrow.json")
                        fd = os.open(dest + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                        with os.fdopen(fd, "w", encoding="utf-8") as f:
                            f.write(env + "\n")
                        os.replace(dest + ".tmp", dest)
                        self.db.execute("UPDATE escrow_items SET written_at = ? WHERE record_hash = ?", (_iso_now(), rh))
                        self._emit({"type": "escrow_written", "record_hash": rh, "detail": dest})
                        rep["written"] += 1
                    if self.upload and up is None and rep["stopped_reason"] is None:
                        if status != "submitted":
                            continue  # hash not at ADR Ledger yet
                        if self._anomaly(rh) is not None:
                            continue  # A holds other bytes; re-uploading cannot fix it
                        if kid is None:
                            kid = self.db.execute("SELECT recipient_key_id FROM escrow_items WHERE record_hash = ?", (rh,)).fetchone()[0]
                        out = self.transport.post_escrow(json.loads(env))
                        if out.kind == "conflict":
                            chk = self._check_conflict(rh, kid, env, out)
                            if chk["kind"] == "same":
                                self.db.execute("UPDATE escrow_items SET uploaded_at = ?, last_error = NULL WHERE record_hash = ?", (_iso_now(), rh))
                                self._emit({"type": "escrow_uploaded", "record_hash": rh, "detail": "409 (ADR Ledger holds this exact envelope)"})
                                rep["uploaded"] += 1
                            elif chk["kind"] == "mismatch":
                                a = {"kind": "escrow_conflict_mismatch", "severity": "high", "record_hash": rh,
                                     "recipient_key_id": kid, "local_envelope_sha256": _sha256_text(env),
                                     "ledger_envelope_sha256": chk["ledger"], "source": chk["source"], "detected_at": _iso_now()}
                                self.db.execute("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
                                                (escrow_anomaly_key(rh), json.dumps(a, separators=(",", ":"))))
                                detail = (f"escrow_conflict_mismatch: ADR Ledger holds envelope_sha256 {a['ledger_envelope_sha256']}, "
                                          f"local {a['local_envelope_sha256']} ({a['source']}); hand the envelope over directly (export_escrow)")
                                self.db.execute("UPDATE escrow_items SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?", (detail, rh))
                                self._emit({"type": "escrow_conflict_mismatch", "severity": "high", "record_hash": rh, "detail": detail})
                                rep["failed"] += 1
                            else:
                                detail = f"escrow_conflict (unverified: {chk['detail']})"
                                self.db.execute("UPDATE escrow_items SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?", (detail, rh))
                                self._emit({"type": "escrow_failed", "record_hash": rh, "detail": detail})
                                if chk["unavailable"]:
                                    rep["stopped_reason"] = "unavailable"
                                else:
                                    rep["failed"] += 1
                        elif out.kind == "rejected" and out.error == "escrow_key_revoked":
                            body = out.body if isinstance(out.body, dict) else {}
                            self._mark_revoked(kid, body.get("details") or {}, "422")
                            self.db.execute("UPDATE escrow_items SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?", ("escrow_key_revoked", rh))
                            rep["failed"] += 1
                            revoked = self._revoked_keys()
                            pinned_revoked = self.recipient_key_id in revoked
                        elif out.kind == "ok":
                            self.db.execute("UPDATE escrow_items SET uploaded_at = ?, last_error = NULL WHERE record_hash = ?", (_iso_now(), rh))
                            self._emit({"type": "escrow_uploaded", "record_hash": rh, "detail": str(out.status)})
                            rep["uploaded"] += 1
                        else:
                            detail = out.detail if out.kind == "unavailable" else (out.error or out.kind)
                            self.db.execute("UPDATE escrow_items SET attempts = attempts + 1, last_error = ? WHERE record_hash = ?", (detail, rh))
                            self._emit({"type": "escrow_failed", "record_hash": rh, "detail": detail})
                            if out.kind == "unavailable":
                                rep["stopped_reason"] = "unavailable"
                            else:
                                rep["failed"] += 1
                except Exception as e:  # noqa: BLE001
                    self._emit({"type": "escrow_failed", "record_hash": rh, "detail": repr(e)})
                    rep["failed"] += 1
            rep["remaining"] = len(self._candidates(10**9))
            if pinned_revoked and rep["stopped_reason"] is None:
                rep["stopped_reason"] = "recipient_key_revoked"
        return rep


# ------------------------------------------------------------------------------------------ CLI

def _main(argv: List[str]) -> int:
    if len(argv) >= 2 and argv[0] == "keygen":
        kp = generate_escrow_key_pair()
        fd = os.open(argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"type": "adr-escrow-secret-key", "alg": "X25519", **kp}, f, indent=2)
        print(json.dumps({"key_id": kp["key_id"], "public_key": kp["public_key"]}))
        return 0
    if len(argv) >= 3 and argv[0] == "open":
        with open(argv[1], encoding="utf-8") as f:
            key = json.load(f)
        with open(argv[2], encoding="utf-8") as f:
            env = json.load(f)
        env = env.get("envelope", env) if isinstance(env, dict) else env
        try:
            o = open_escrow(from_b64url(key["secret_key"]), env)
        except EscrowError as e:
            print(json.dumps({"ok": False, "error": e.code, "message": str(e)}))
            return 2
        text = json.dumps(o["original"], ensure_ascii=False, indent=2)
        if len(argv) >= 4:
            with open(argv[3], "w", encoding="utf-8") as f:
                f.write(text + "\n")
        else:
            print(text)
        return 0
    print(__doc__, file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
