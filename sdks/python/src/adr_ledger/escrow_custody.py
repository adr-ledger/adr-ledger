"""adr-escrow/3 原文強制加密託管 — same format as packages/core/src/escrow-custody.ts (spec 06-escrow §7, v0.1.9).

Content layer: AES-256-GCM(ck, nonce, AAD = "adr-ledger/0.1/escrow\\n" || JCS(content_header), pad4096(JCS({record,
record_hash, record_secret}))). Wraps of ck: owner (HPKE), release = HPKE(operator, HPKE(custodian, ck)) (double layer),
optional release_backup (same) and deployer (HPKE). Every wrap's AAD = "adr-ledger/0.1/escrow-wrap\\n" ||
JCS({...content_header, wrap: {holder, key ids}}). Byte-identical with TS (vectors: sdks/testdata/escrow-custody.json).
"""
from __future__ import annotations

import hashlib
import json
import os
from typing import Any, Dict, List, Optional

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives import serialization

from .crypto import SPEC_ID, compute_record_hash, derive_salt
from .encoding import from_b64url, to_b64url
from .escrow import (
    ESCROW_PAD_BLOCK,
    EscrowError,
    escrow_key_id,
    escrow_pad,
    escrow_unpad,
    hpke_open_base,
    hpke_seal_base,
)
from .jcs import canonicalize, canonicalize_to_string

ESCROW_FORMAT_CUSTODY = "adr-escrow/3"
ESCROW_CUSTODY_SUITE = "aes-256-gcm+hpke-base/x25519-hkdf-sha256/hkdf-sha256/aes-128-gcm"
HOLDERS = ("owner", "release", "release_backup", "deployer")
RELEASE_HOLDERS = ("release", "release_backup")
INFO = {
    "owner": b"adr-ledger/escrow/3/owner",
    "deployer": b"adr-ledger/escrow/3/deployer",
    "custodian": b"adr-ledger/escrow/3/custodian",
    "operator": b"adr-ledger/escrow/3/operator",
    "requester": b"adr-ledger/escrow/3/requester",
}
CONTENT_HEADER_FIELDS = ("spec", "type", "escrow_format", "suite", "tenant_id", "agent_id", "record_hash")
_CONTENT_AAD = (SPEC_ID + "/escrow\n").encode()
_WRAP_AAD = (SPEC_ID + "/escrow-wrap\n").encode()
_RELEASE_AAD = (SPEC_ID + "/escrow-release\n").encode()


def content_header_of(env: dict) -> dict:
    return {f: env.get(f) for f in CONTENT_HEADER_FIELDS}


def content_aad(header: dict) -> bytes:
    return _CONTENT_AAD + canonicalize(content_header_of(header))


def wrap_keys_of(w: dict) -> dict:
    if w["holder"] in ("owner", "deployer"):
        return {"holder": w["holder"], "key_id": w["key_id"]}
    return {"holder": w["holder"], "operator_key_id": w["operator_key_id"], "custodian_key_id": w["custodian_key_id"]}


def wrap_aad(header: dict, wrap: dict) -> bytes:
    return _WRAP_AAD + canonicalize({**content_header_of(header), "wrap": wrap_keys_of(wrap)})


def release_aad(header: dict, release_id: str) -> bytes:
    return _RELEASE_AAD + release_id.encode() + b"\n" + canonicalize(content_header_of(header))


def escrow_sha256(env: Any) -> str:
    """escrow_sha256 = SHA-256 of the envelope's JCS text (lowercase hex); leaf and receipt commit to it."""
    return hashlib.sha256(canonicalize_to_string(env).encode("utf-8")).hexdigest()


def _pub(sk: bytes) -> bytes:
    return X25519PrivateKey.from_private_bytes(sk).public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def seal_escrow_custody(keys: Dict[str, bytes], *, tenant_id: str, agent_id: str, record_hash: str, record: dict,
                        record_secret: bytes, rng: Optional[Dict[str, Any]] = None) -> dict:
    """keys: owner, operator, custodian (required), custodian_backup, deployer (optional) — raw 32-byte X25519 public keys.
    rng (test vectors only): ck, nonce, ikm{owner, deployer, release_inner, release_outer, release_backup_inner, ...}."""
    rng = rng or {}
    if compute_record_hash(record, derive_salt(record_secret)) != record_hash:
        raise EscrowError("record + record_secret do not reproduce record_hash; refusing to seal", "preimage_mismatch")
    for n in ("owner", "operator", "custodian"):
        if not isinstance(keys.get(n), (bytes, bytearray)) or len(keys[n]) != 32:
            raise EscrowError(f"{n} key must be 32 bytes (X25519)", "bad_key")
    header = {"spec": SPEC_ID, "type": "escrow", "escrow_format": ESCROW_FORMAT_CUSTODY, "suite": ESCROW_CUSTODY_SUITE,
              "tenant_id": tenant_id, "agent_id": agent_id, "record_hash": record_hash}
    ck = rng.get("ck") or os.urandom(32)
    nonce = rng.get("nonce") or os.urandom(12)
    ikm = rng.get("ikm") or {}
    body = canonicalize({"record": record, "record_hash": record_hash, "record_secret": to_b64url(record_secret)})
    ct = AESGCM(ck).encrypt(nonce, escrow_pad(body), content_aad(header))
    wraps: List[dict] = []

    def single(holder: str, pk: bytes) -> None:
        w = {"holder": holder, "key_id": escrow_key_id(pk)}
        enc, c = hpke_seal_base(pk, INFO[holder], wrap_aad(header, w), ck, ikm.get(holder))
        wraps.append({**w, "enc": to_b64url(enc), "ct": to_b64url(c)})

    def double(holder: str, custodian: bytes) -> None:
        w = {"holder": holder, "operator_key_id": escrow_key_id(keys["operator"]), "custodian_key_id": escrow_key_id(custodian)}
        aad = wrap_aad(header, w)
        ienc, ict = hpke_seal_base(custodian, INFO["custodian"], aad, ck, ikm.get(f"{holder}_inner"))
        oenc, oct_ = hpke_seal_base(keys["operator"], INFO["operator"], aad, ienc + ict, ikm.get(f"{holder}_outer"))
        wraps.append({**w, "enc": to_b64url(oenc), "ct": to_b64url(oct_)})

    single("owner", keys["owner"])
    double("release", keys["custodian"])
    if keys.get("custodian_backup"):
        double("release_backup", keys["custodian_backup"])
    if keys.get("deployer"):
        single("deployer", keys["deployer"])
    return {**header, "nonce": to_b64url(nonce), "ct": to_b64url(ct), "wraps": wraps}


def check_shape(env: Any) -> List[str]:
    """Strict whitelist (mirror of TS checkEscrowCustodyEnvelopeShape)."""
    if not isinstance(env, dict):
        return ["envelope must be an object"]
    p: List[str] = []
    allowed = set(CONTENT_HEADER_FIELDS) | {"nonce", "ct", "wraps"}
    p += [f"unknown field {k}" for k in env if k not in allowed]
    if env.get("escrow_format") != ESCROW_FORMAT_CUSTODY:
        p.append("escrow_format")
    if env.get("suite") != ESCROW_CUSTODY_SUITE:
        p.append("suite")
    try:
        n = len(from_b64url(env.get("ct", "")))
        if n <= 16 or (n - 16) % ESCROW_PAD_BLOCK:
            p.append("ct_padding")
    except Exception:  # noqa: BLE001
        p.append("ct")
    holders = [w.get("holder") for w in env.get("wraps") or [] if isinstance(w, dict)]
    if "owner" not in holders:
        p.append("wraps.owner_missing")
    if "release" not in holders:
        p.append("wraps.release_missing")
    return p


def _wrap(env: dict, holder: str) -> dict:
    for w in env.get("wraps", []):
        if w.get("holder") == holder:
            return w
    raise EscrowError(f"envelope has no {holder} wrap (destroyed or never present)", "bad_key")


def open_content(ck: bytes, env: dict) -> dict:
    problems = check_shape(env)
    if problems:
        raise EscrowError("not an adr-escrow/3 envelope: " + ", ".join(problems), "bad_format")
    try:
        raw = AESGCM(ck).decrypt(from_b64url(env["nonce"]), from_b64url(env["ct"]), content_aad(env))
    except InvalidTag as e:
        raise EscrowError("content decryption failed: wrong content key, or ciphertext / header was altered", "decrypt_failed") from e
    body = json.loads(escrow_unpad(raw).decode("utf-8"))
    if body.get("record_hash") != env["record_hash"]:
        raise EscrowError("payload record_hash differs from header", "header_mismatch")
    m = from_b64url(body["record_secret"])
    salt = derive_salt(m)
    if compute_record_hash(body["record"], salt) != env["record_hash"]:
        raise EscrowError("record + m do not reproduce record_hash", "preimage_mismatch")
    return {"record": body["record"], "record_hash": env["record_hash"], "record_secret": m,
            "original": {"spec": SPEC_ID, "type": "original", "record": body["record"], "salt": to_b64url(salt)}}


def open_with_key(holder: str, secret_key: bytes, env: dict) -> dict:
    w = _wrap(env, holder)
    if escrow_key_id(_pub(secret_key)) != w["key_id"]:
        raise EscrowError(f"{holder} wrap is sealed to key {w['key_id']}, not to this key", "bad_key")
    ck = hpke_open_base(secret_key, from_b64url(w["enc"]), INFO[holder], wrap_aad(env, w), from_b64url(w["ct"]))
    return {**open_content(ck, env), "ck": ck}


def unwrap_operator_layer(operator_sk: bytes, header: dict, wrap: dict) -> bytes:
    if escrow_key_id(_pub(operator_sk)) != wrap["operator_key_id"]:
        raise EscrowError("release wrap is sealed to another operator key", "bad_key")
    inner = hpke_open_base(operator_sk, from_b64url(wrap["enc"]), INFO["operator"], wrap_aad(header, wrap), from_b64url(wrap["ct"]))
    if len(inner) != 80:
        raise EscrowError("operator layer did not yield an 80-byte custodian inner", "bad_format")
    return inner


def unwrap_custodian_layer(custodian_sk: bytes, header: dict, wrap: dict, inner: bytes) -> bytes:
    if escrow_key_id(_pub(custodian_sk)) != wrap["custodian_key_id"]:
        raise EscrowError("release wrap is sealed to another custodian key", "bad_key")
    return hpke_open_base(custodian_sk, inner[:32], INFO["custodian"], wrap_aad(header, wrap), inner[32:])


def seal_for_requester(ck: bytes, requester_pk: bytes, header: dict, release_id: str, ikm_e: Optional[bytes] = None) -> dict:
    enc, ct = hpke_seal_base(requester_pk, INFO["requester"], release_aad(header, release_id), ck, ikm_e)
    return {"enc": to_b64url(enc), "ct": to_b64url(ct)}


def open_for_requester(requester_sk: bytes, rewrap: dict, header: dict, release_id: str) -> bytes:
    return hpke_open_base(requester_sk, from_b64url(rewrap["enc"]), INFO["requester"], release_aad(header, release_id), from_b64url(rewrap["ct"]))
