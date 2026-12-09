"""Hashes, per-record master secret, Ed25519 and RFC 6962 Merkle — mirrors packages/core."""
from __future__ import annotations

import hashlib
import os
import unicodedata
from typing import Any, Callable, List, Optional, Protocol

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .encoding import from_b64url, to_b64url, to_hex
from .jcs import canonicalize

SPEC_ID = "adr-ledger/0.1"
ZERO_HASH = "0" * 64
MIN_SALT_BYTES = 16
RECORD_SECRET_BYTES = 32
SALT_INFO = b"adr/record"
FIELD_INFO_PREFIX = "adr/field/"
NON_PREIMAGE_FIELDS = ("record_hash", "late_submission")


def sha256(b: bytes) -> bytes:
    return hashlib.sha256(b).digest()


def sha256_hex(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


# ---- per-record master secret m (docs/spec/01-record.md §1) ----

def new_record_secret() -> bytes:
    return os.urandom(RECORD_SECRET_BYTES)


def _hkdf(m: bytes, info: bytes) -> bytes:
    if len(m) < MIN_SALT_BYTES:
        raise ValueError(f"record secret must be at least {MIN_SALT_BYTES} bytes (spec: 32)")
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(bytes(m))


def derive_salt(m: bytes) -> bytes:
    """salt = HKDF-SHA256(ikm=m, salt=empty, info="adr/record", L=32)"""
    return _hkdf(m, SALT_INFO)


def derive_field_key(m: bytes, name: str) -> bytes:
    """field key = HKDF-SHA256(ikm=m, salt=empty, info="adr/field/" + NFC(name), L=32)"""
    if not isinstance(name, str) or not name:
        raise ValueError("field name required")
    return _hkdf(m, (FIELD_INFO_PREFIX + unicodedata.normalize("NFC", name)).encode("utf-8"))


def compute_record_hash(record: dict, salt: bytes) -> str:
    """record_hash = SHA-256( JCS(NFC(record)) || salt )"""
    if len(salt) < MIN_SALT_BYTES:
        raise ValueError(f"salt must be at least {MIN_SALT_BYTES} bytes")
    for f in NON_PREIMAGE_FIELDS:
        if f in record:
            raise ValueError(f"full record must not contain {f}")
    return sha256_hex(canonicalize(record) + bytes(salt))


# ---- signatures (docs/spec/02-submission.md §2) ----

def signing_input(kind: str, obj: Any) -> bytes:
    return f"{SPEC_ID}/{kind}\n".encode("utf-8") + canonicalize(obj)


class Signer(Protocol):
    key_id: str
    public_key: bytes

    def sign(self, message: bytes) -> bytes: ...


class Ed25519Signer:
    """Software Ed25519 key (32-byte secret). HSM/KMS signers implement the same three members."""

    def __init__(self, key_id: str, secret_key: bytes):
        if len(secret_key) != 32:
            raise ValueError("Ed25519 secret key must be 32 bytes")
        self.key_id = key_id
        self._sk = Ed25519PrivateKey.from_private_bytes(bytes(secret_key))
        self.public_key = self._sk.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)

    @classmethod
    def generate(cls, key_id: str) -> "Ed25519Signer":
        return cls(key_id, os.urandom(32))

    def sign(self, message: bytes) -> bytes:
        return self._sk.sign(message)


def sign_object(signer: Signer, kind: str, obj: Any) -> dict:
    return {"key_id": signer.key_id, "alg": "Ed25519", "value": to_b64url(signer.sign(signing_input(kind, obj)))}


def verify_object(public_key: bytes, kind: str, obj: Any, sig: dict) -> bool:
    try:
        if sig.get("alg") != "Ed25519":
            return False
        raw = from_b64url(sig["value"])
        if len(raw) != 64 or len(public_key) != 32:
            return False
        Ed25519PublicKey.from_public_bytes(bytes(public_key)).verify(raw, signing_input(kind, obj))
        return True
    except (InvalidSignature, ValueError, KeyError, TypeError):
        return False


def key_fingerprint(public_key: bytes) -> str:
    return sha256_hex(public_key)


# ---- RFC 6962 Merkle (docs/spec/03-log.md §2) ----

def leaf_hash(leaf_input: bytes) -> bytes:
    return sha256(b"\x00" + leaf_input)


def node_hash(left: bytes, right: bytes) -> bytes:
    return sha256(b"\x01" + left + right)


def _split(n: int) -> int:
    k = 1
    while k * 2 < n:
        k *= 2
    return k


def merkle_root(leaves: List[bytes]) -> bytes:
    if not leaves:
        return sha256(b"")
    if len(leaves) == 1:
        return leaves[0]
    k = _split(len(leaves))
    return node_hash(merkle_root(leaves[:k]), merkle_root(leaves[k:]))


def verify_inclusion(leaf: bytes, index: int, tree_size: int, proof: List[bytes], root: bytes) -> bool:
    """RFC 9162 §2.1.3.2"""
    if not (0 <= index < tree_size):
        return False
    fn, sn, r = index, tree_size - 1, leaf
    for p in proof:
        if sn == 0:
            return False
        if fn % 2 == 1 or fn == sn:
            r = node_hash(p, r)
            if fn % 2 == 0:
                while fn % 2 == 0 and fn != 0:
                    fn //= 2
                    sn //= 2
        else:
            r = node_hash(r, p)
        fn //= 2
        sn //= 2
    return sn == 0 and r == root


def verify_consistency(first: int, second: int, proof: List[bytes], first_root: bytes, second_root: bytes) -> bool:
    """RFC 9162 §2.1.4.2"""
    if first > second:
        return False
    if first == second:
        return not proof and first_root == second_root
    if first == 0:
        return not proof
    if not proof:
        return False
    path = list(proof)
    if first & (first - 1) == 0:  # power of two
        path.insert(0, first_root)
    fn, sn = first - 1, second - 1
    while fn % 2 == 1:
        fn //= 2
        sn //= 2
    fr = sr = path[0]
    for c in path[1:]:
        if sn == 0:
            return False
        if fn % 2 == 1 or fn == sn:
            fr = node_hash(c, fr)
            sr = node_hash(c, sr)
            if fn % 2 == 0:
                while fn % 2 == 0 and fn != 0:
                    fn //= 2
                    sn //= 2
        else:
            sr = node_hash(sr, c)
        fn //= 2
        sn //= 2
    return fr == first_root and sr == second_root and sn == 0


def content_hash(value: Any) -> str:
    """string -> SHA-256(UTF-8 as given); bytes -> SHA-256(bytes); other -> SHA-256(JCS(NFC(coerce_numbers(v))))."""
    from .numbers import coerce_numbers

    if isinstance(value, str):
        return sha256_hex(value.encode("utf-8"))
    if isinstance(value, (bytes, bytearray, memoryview)):
        return sha256_hex(bytes(value))
    return sha256_hex(canonicalize(coerce_numbers(value)))


def tool_manifest_hash(value: Any) -> str:
    """tool_manifest_hash for a raw ``tool_manifest`` — equals core ``toolManifestHash`` (spec 05 §3):

    list of tools, or {"tools": [...]} -> SHA-256(JCS(NFC({"tools": <sorted by name, UTF-16 code-unit order>})))

    Each tool must be a dict with a str ``name``; all of its fields are hashed as given (register the same
    objects — name, action_class, risk_tier — in the console for the continuity report to match). Anything
    else keeps the generic :func:`content_hash` rule (cannot match a console registration).
    """
    from .errors import RecordInputError
    from .numbers import coerce_numbers

    if isinstance(value, (list, tuple)):
        tools = list(value)
    elif isinstance(value, dict) and isinstance(value.get("tools"), (list, tuple)):
        tools = list(value["tools"])
    else:
        return content_hash(value)
    for t in tools:
        if not isinstance(t, dict) or not isinstance(t.get("name"), str):
            raise RecordInputError("tool_manifest: every tool must be an object with a string name")
    # JS sorts strings by UTF-16 code units; UTF-16-BE bytes compare the same way. sorted() is stable like Array.sort.
    ordered = sorted(tools, key=lambda t: t["name"].encode("utf-16-be", "surrogatepass"))
    return sha256_hex(canonicalize({"tools": coerce_numbers(ordered)}))
