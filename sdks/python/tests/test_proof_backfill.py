"""v0.1.17 (spec 04 §4) proof backfill — Python SDK, same behaviour as sdks/typescript/test/proof-backfill.test.ts,
plus cross-language checks: the TS SDK reads bundles the Python SDK stored (same store file), both SDKs store the same
bundle bytes for the same record, and the verifier (tools/verifier) accepts a bundle the Python SDK kept."""
import json
import os
import shutil
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from adr_ledger import LedgerClient, RecordInputError
from adr_ledger.crypto import key_fingerprint
from adr_ledger.encoding import from_b64url, to_b64url

from conftest import MAIL, PAY

TS_DIR = Path(__file__).resolve().parents[2] / "typescript"
MANUAL = {"proof_backfill": {"interval": 0, "initial_delay": 0}}


def _ts(payload):
    r = subprocess.run(["node", "--no-warnings", "--import", "tsx", "test/proof-interop-cli.ts"], cwd=TS_DIR,
                       input=json.dumps(payload), capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


class Clock:
    def __init__(self):
        self.t = datetime(2027, 1, 1, tzinfo=timezone.utc)

    def __call__(self):
        return self.t

    def advance(self, **kw):
        self.t += timedelta(**kw)


def _bundle(env, mode="on", anchor="none", timestamped=False, delay_ms=0):
    env.ctl("POST", "/bundle", {"mode": mode, "anchor": anchor, "timestamped": timestamped, "delay_ms": delay_ms})


def test_older_service_keeps_inclusion_bundle_and_verifier_accepts_it(env):
    c = env.configured(**MANUAL)
    h = c.record_intent(**MAIL)
    rep = c.backfill_proofs()
    assert rep == {"checked": 2, "stored": 2, "upgraded": 0, "not_yet_covered": 0, "failed": 0, "skipped_reason": None}
    st = c.proof_backfill_status(h.record_hash)
    assert st["source"] == "inclusion" and st["timestamped"] is False and st["anchor_status"] is None and st["attempts"] == 0
    b = c.stored_proof_bundle(h.record_hash)
    fp = key_fingerprint(from_b64url(env.fake["ledger_key"]["public_key"]))
    out = _ts({"cmd": "verify", "original": c.export_original(h.record_hash), "bundle": b, "trusted_fingerprint": fp})
    assert out["failed"] == [] and out["verdict"] == "consistent"
    assert len([e for e in env.events if e["type"] == "proof_backfilled"]) == 2
    assert c.backfill_proofs()["checked"] == 0


def test_complete_bundle_upgrades_until_confirmed(env):
    k = Clock()
    c = env.configured(now=k, **MANUAL)
    h = c.record_intent(**MAIL)
    _bundle(env)
    assert c.backfill_proofs()["stored"] == 2
    assert c.proof_backfill_status(h.record_hash)["source"] == "bundle"
    _bundle(env, anchor="pending", timestamped=True)
    assert c.backfill_proofs()["checked"] == 0
    k.advance(minutes=11)
    assert c.backfill_proofs()["upgraded"] == 2
    assert c.proof_backfill_status(h.record_hash)["anchor_status"] == "pending"
    _bundle(env, anchor="confirmed", timestamped=True)
    k.advance(minutes=11)
    assert c.backfill_proofs()["upgraded"] == 2
    assert c.proof_backfill_status(h.record_hash)["anchor_status"] == "confirmed"
    k.advance(days=1)
    assert c.backfill_proofs()["checked"] == 0


def test_pass_pages_up_to_max_per_pass(env):
    c = env.configured(proof_backfill={"interval": 0, "initial_delay": 0, "batch_size": 2, "max_per_pass": 3})
    for i in range(4):
        c.record_intent(**{**MAIL, "trace_id": f"u-{i}"})
    assert c.backfill_proofs()["checked"] == 3
    r = c.backfill_proofs()
    assert r["checked"] == 2 and r["stored"] == 2


@pytest.mark.parametrize("mode,why", [("tamper_path", "inclusion proof does not verify"),
                                      ("foreign_head", "region_head is not a head of this bundle's STH chain")])
def test_bad_bundle_not_kept(env, mode, why):
    c = env.configured(**MANUAL)
    h = c.record_intent(**MAIL)
    _bundle(env, mode=mode, anchor="pending")
    rep = c.backfill_proofs()
    assert rep["stored"] == 0 and rep["failed"] == 2 and rep["skipped_reason"] is None
    assert c.stored_proof_bundle(h.record_hash) is None
    st = c.proof_backfill_status(h.record_hash)
    assert st["source"] is None and st["attempts"] == 1 and why in st["last_error"]
    assert any(e["type"] == "proof_backfill_error" and why in e.get("detail", "") for e in env.events)


def test_ledger_down_stops_pass_without_raising(env):
    c = env.configured(**MANUAL)
    h = c.record_intent(**MAIL)
    env.ctl("POST", "/down")
    assert c.backfill_proofs()["skipped_reason"] == "ledger_unavailable"
    env.ctl("POST", "/up")
    assert c.backfill_proofs()["stored"] == 2
    assert c.stored_proof_bundle(h.record_hash) is not None


def test_backfill_does_not_hold_recording_lock(env):
    c = env.configured(**MANUAL)
    c.record_intent(**MAIL)
    _bundle(env, delay_ms=600)
    order = []
    t = threading.Thread(target=lambda: (c.backfill_proofs(), order.append("backfill")))
    t.start()
    time.sleep(0.1)
    h = c.record_intent(**PAY)  # fail-closed class: must not wait for the backfill
    order.append("payment")
    assert h.status == "submitted"
    t.join(10)
    assert order == ["payment", "backfill"]


def test_background_thread_and_disable(env, tmp_path):
    c = env.configured(proof_backfill={"initial_delay": 0.1})
    h = c.record_intent(**MAIL)
    for _ in range(100):
        if c.stored_proof_bundle(h.record_hash):
            break
        time.sleep(0.05)
    assert c.stored_proof_bundle(h.record_hash) is not None
    off = env.open(store_path=str(tmp_path / "off.sqlite"), proof_backfill=False)
    assert off.backfill_proofs()["skipped_reason"] == "disabled"
    with pytest.raises(RecordInputError):
        env.open(store_path=str(tmp_path / "x.sqlite"), proof_backfill={"batch_size": 0})
    with pytest.raises(RecordInputError):
        env.open(store_path=str(tmp_path / "y.sqlite"), proof_backfill={"nope": 1})


def test_export_carries_bundle(env, tmp_path):
    c = env.configured(**MANUAL)
    h = c.record_intent(**MAIL)
    c.backfill_proofs()
    assert c.export_evidence(h.record_hash)["proof_bundle"] == c.stored_proof_bundle(h.record_hash)
    out = tmp_path / "export"
    c.export_all(str(out))
    assert json.loads((out / f"{h.record_hash}.bundle.json").read_text("utf-8")) == c.stored_proof_bundle(h.record_hash)


def _ts_options(env, store_path):
    return {"baseUrl": env.api, "apiToken": env.tenant["api_token"], "tenantId": env.tenant["tenant_id"], "agentId": env.agent["agent_id"],
            "keyId": env.agent["key_id"], "secretKey": to_b64url(env.secret), "storePath": store_path, "ledgerKey": env.fake["ledger_key"]}


def test_cross_language_same_store_same_bytes(env, tmp_path):
    """Python records; a copy of the store is backfilled by TS, the original by Python: same rows, same bundle bytes;
    and each SDK reads what the other stored."""
    c = env.configured(**MANUAL)
    h = c.record_intent(**MAIL)
    _bundle(env, anchor="pending", timestamped=True)
    c.close()
    os.makedirs(tmp_path / "ts", mode=0o700)
    ts_store = str(tmp_path / "ts" / "originals.sqlite")
    shutil.copy(env.store_path, ts_store)
    for suf in ("-wal", "-shm"):
        if os.path.exists(env.store_path + suf):
            shutil.copy(env.store_path + suf, ts_store + suf)
    os.chmod(ts_store, 0o600)

    py = env.open(**MANUAL)
    assert py.backfill_proofs()["stored"] == 2
    ts = _ts({"cmd": "backfill", "options": _ts_options(env, ts_store), "record_hashes": [h.record_hash]})
    assert ts["report"]["stored"] == 2 and ts["report"]["failed"] == 0
    ts_item = ts["items"][0]
    assert ts_item["bundle"] == py.stored_proof_bundle(h.record_hash)
    for k in ("source", "sth_tree_size", "timestamped", "anchor_status", "attempts", "last_error"):
        assert ts_item["status"][k] == py.proof_backfill_status(h.record_hash)[k], k
    py.close()

    # TS reads what Python stored (same file)
    read = _ts({"cmd": "read", "options": _ts_options(env, env.store_path), "record_hashes": [h.record_hash]})
    assert read["items"][0]["bundle"] == ts_item["bundle"]
    # Python reads what TS stored
    back = LedgerClient(**env.options(store_path=ts_store, **MANUAL))
    try:
        assert back.stored_proof_bundle(h.record_hash) == ts_item["bundle"]
        assert back.proof_backfill_status(h.record_hash)["source"] == "bundle"
    finally:
        back.close()
