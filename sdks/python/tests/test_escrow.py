"""原文加密託管 escrow — Python side: RFC 9180 vector, round trip, fault injection, and TS <-> Python interop."""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from adr_ledger import compute_record_hash, derive_salt, new_record_secret
from adr_ledger.encoding import from_b64url, to_b64url
from adr_ledger.escrow import (
    EscrowError,
    _main,
    _raw_pub,
    escrow_key_id,
    generate_escrow_key_pair,
    hpke_derive_key_pair,
    hpke_key_schedule,
    hpke_open_base,
    hpke_seal_base,
    open_escrow,
    seal_escrow,
)

TS_DIR = Path(__file__).resolve().parents[2] / "typescript"

A11 = dict(
    info="4f6465206f6e2061204772656369616e2055726e",
    ikmE="7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234",
    pkEm="37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431",
    skEm="52c4a758a802cd8b936eceea314432798d5baf2d7e9235dc084ab1b9cfa2f736",
    ikmR="6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037",
    skRm="4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8",
    shared_secret="fe0e18c9f024ce43799ae393c7e8fe8fce9d218875e8227b0187c04e7d2ea1fc",
    key="4531685d41d65f03dc48f6b8302c05b0",
    base_nonce="56d890e5accaaf011cff4b7d",
    pt="4265617574792069732074727574682c20747275746820626561757479",
    aad0="436f756e742d30",
    ct0="f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a",
)
H = bytes.fromhex


def test_rfc9180_a11_vector():
    sk_e, pk_e = hpke_derive_key_pair(H(A11["ikmE"]))
    assert sk_e.hex() == A11["skEm"] and pk_e.hex() == A11["pkEm"]
    assert hpke_derive_key_pair(H(A11["ikmR"]))[0].hex() == A11["skRm"]
    key, nonce = hpke_key_schedule(H(A11["shared_secret"]), H(A11["info"]))
    assert key.hex() == A11["key"] and nonce.hex() == A11["base_nonce"]
    pk_r = _raw_pub(X25519PrivateKey.from_private_bytes(H(A11["skRm"])))
    enc, ct = hpke_seal_base(pk_r, H(A11["info"]), H(A11["aad0"]), H(A11["pt"]), H(A11["ikmE"]))
    assert enc.hex() == A11["pkEm"] and ct.hex() == A11["ct0"]
    assert hpke_open_base(H(A11["skRm"]), enc, H(A11["info"]), H(A11["aad0"]), ct).hex() == A11["pt"]


def sample(marker="PY-ESCROW-MARKER"):
    record = {"schema_version": "0.1", "canonicalization": "jcs-1/nfc", "tenant_id": "tn_aaaaaaaaaaaaaaaa",
              "agent_id": "ag_bbbbbbbbbbbbbbbb", "phase": "heartbeat", "note": f"補發 500 元 {marker}"}
    m = new_record_secret()
    rh = compute_record_hash(record, derive_salt(m))
    return dict(tenant_id=record["tenant_id"], agent_id=record["agent_id"], record_hash=rh, record=record, record_secret=m)


def test_round_trip_and_faults():
    kp = generate_escrow_key_pair()
    s = sample()
    env = seal_escrow(from_b64url(kp["public_key"]), **s)
    assert env["recipient_key_id"] == kp["key_id"] == escrow_key_id(from_b64url(kp["public_key"]))
    assert "PY-ESCROW-MARKER" not in json.dumps(env) and to_b64url(s["record_secret"]) not in json.dumps(env)
    sk = from_b64url(kp["secret_key"])
    o = open_escrow(sk, env)
    assert o["record"] == s["record"] and o["record_secret"] == s["record_secret"]
    assert o["original"]["salt"] == to_b64url(derive_salt(s["record_secret"]))
    ct = bytearray(from_b64url(env["ct"]))
    ct[3] ^= 1
    for bad, code in [
        ({**env, "ct": to_b64url(bytes(ct))}, "decrypt_failed"),
        ({**env, "record_hash": sample()["record_hash"]}, "decrypt_failed"),
        ({**env, "tenant_id": "tn_cccccccccccccccc"}, "decrypt_failed"),
    ]:
        with pytest.raises(EscrowError) as ei:
            open_escrow(sk, bad)
        assert ei.value.code == code
    other = generate_escrow_key_pair()
    with pytest.raises(EscrowError) as ei:
        open_escrow(from_b64url(other["secret_key"]), env)
    assert ei.value.code == "bad_key"
    with pytest.raises(EscrowError) as ei:
        open_escrow(from_b64url(other["secret_key"]), {**env, "recipient_key_id": other["key_id"]})
    assert ei.value.code == "decrypt_failed"
    with pytest.raises(EscrowError) as ei:
        seal_escrow(from_b64url(kp["public_key"]), **{**s, "record_hash": "ab" * 32})
    assert ei.value.code == "preimage_mismatch"


def _node(cmd, key, payload):
    r = subprocess.run(["node", "--no-warnings", "--import", "tsx", "test/escrow-interop-cli.ts", cmd, key],
                       cwd=TS_DIR, input=json.dumps(payload), capture_output=True, text=True, timeout=60)
    return r.returncode, json.loads(r.stdout)


def test_python_seals_ts_opens():
    kp = generate_escrow_key_pair()
    s = sample("PY->TS")
    env = seal_escrow(from_b64url(kp["public_key"]), **s)
    rc, out = _node("open", kp["secret_key"], env)
    assert rc == 0, out
    assert out["record"] == s["record"] and out["record_secret"] == to_b64url(s["record_secret"])
    assert out["original"]["salt"] == to_b64url(derive_salt(s["record_secret"]))
    # TS also rejects a Python envelope with a flipped bit
    ct = bytearray(from_b64url(env["ct"]))
    ct[0] ^= 0x80
    rc, out = _node("open", kp["secret_key"], {**env, "ct": to_b64url(bytes(ct))})
    assert rc == 2 and out["code"] == "decrypt_failed"


def test_ts_seals_python_opens_and_cli():
    kp = generate_escrow_key_pair()
    s = sample("TS->PY")
    rc, env = _node("seal", kp["public_key"], {**s, "record_secret": to_b64url(s["record_secret"])})
    assert rc == 0, env
    o = open_escrow(from_b64url(kp["secret_key"]), env)
    assert o["record"] == s["record"] and o["record_secret"] == s["record_secret"]
    with tempfile.TemporaryDirectory() as d:
        key_file, env_file, out_file = (os.path.join(d, n) for n in ("k.json", "e.json", "o.json"))
        with open(key_file, "w") as f:
            json.dump({"type": "adr-escrow-secret-key", **kp}, f)
        with open(env_file, "w") as f:
            json.dump(env, f)
        assert _main(["open", key_file, env_file, out_file]) == 0
        with open(out_file) as f:
            orig = json.load(f)
        assert compute_record_hash(orig["record"], from_b64url(orig["salt"])) == s["record_hash"]
        # keygen writes a 0600 secret file and prints only the public part
        new_key = os.path.join(d, "new.json")
        assert _main(["keygen", new_key]) == 0
        assert (os.stat(new_key).st_mode & 0o777) == 0o600


# ---- adr-escrow/2 length padding (spec 06-escrow §2.1) --------------------------------------------------

def test_pad_unpad_edges():
    from adr_ledger.escrow import ESCROW_PAD_BLOCK, escrow_pad, escrow_unpad
    for n, want in [(0, 4096), (1, 4096), (4095, 4096), (4096, 8192), (5000, 8192)]:
        p = escrow_pad(b"A" * n)
        assert len(p) == want and p[n] == 0x80 and escrow_unpad(p) == b"A" * n
    p = escrow_pad(b"\x01\x02\x03")
    for bad in (p[:4095], p[:3] + b"\x7f" + p[4:], b"\x00" * 4096, p + b"\x00" * ESCROW_PAD_BLOCK):
        with pytest.raises(EscrowError) as ei:
            escrow_unpad(bad)
        assert ei.value.code == "bad_format"


def test_padded_interop_both_directions():
    from adr_ledger import seal_escrow_padded
    kp = generate_escrow_key_pair()
    a, b = sample("short"), sample("long " * 400)
    ea = seal_escrow_padded(from_b64url(kp["public_key"]), **a)
    eb = seal_escrow_padded(from_b64url(kp["public_key"]), **b)
    assert ea["escrow_format"] == "adr-escrow/2"
    assert len(from_b64url(ea["ct"])) == len(from_b64url(eb["ct"])) == 4096 + 16
    rc, out = _node("open", kp["secret_key"], ea)
    assert rc == 0 and out["record"] == a["record"], out
    rc, env = _node("seal2", kp["public_key"], {**b, "record_secret": to_b64url(b["record_secret"])})
    assert rc == 0 and env["escrow_format"] == "adr-escrow/2", env
    o = open_escrow(from_b64url(kp["secret_key"]), env)
    assert o["record"] == b["record"]
    # relabelling the format breaks the AAD
    with pytest.raises(EscrowError) as ei:
        open_escrow(from_b64url(kp["secret_key"]), {**env, "escrow_format": "adr-escrow/1"})
    assert ei.value.code == "decrypt_failed"

