"""原文加密託管 original escrow — same format as packages/core/src/escrow.ts ("adr-escrow/1").

HPKE (RFC 9180) base mode, single shot: DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-128-GCM.
info = "adr-ledger/escrow/1"; AAD = "adr-ledger/0.1/escrow\\n" || JCS(header) where header is the envelope
without enc / ct. Plaintext = JCS({record, record_hash, record_secret}). A only ever stores the envelope.

Retired for new escrow in v0.1.12 (spec 06-escrow §7.13.1): kept to read / verify envelopes stored before. CLI:
    python -m adr_ledger.escrow keygen  OUT_SECRET.json
    python -m adr_ledger.escrow open    SECRET.json ENVELOPE.json [ORIGINAL_OUT.json]
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import sys
from typing import Any, Dict, List, Optional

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


# v0.1.12 (spec 06-escrow §7.13.1): the SDK background worker (EscrowWorker: seal + upload / file delivery) was removed —
# adr-escrow/1, /2 are retired and LedgerClient(escrow=...) refuses to start. Sealing / opening stay (old envelopes
# remain verifiable); the store keeps its escrow_items table (store format unchanged).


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
