"""Happy paths against the fake A (mirrors sdks/typescript/test/client.test.ts)."""
import json
import os
import stat
import time

import pytest

from adr_ledger import RecordInputError, compute_record_hash, content_hash, verify_object
from adr_ledger.crypto import ZERO_HASH, leaf_hash, verify_inclusion
from adr_ledger.encoding import from_b64url, from_hex, to_hex
from adr_ledger.jcs import canonicalize
from conftest import MAIL, PAY


def test_config_intent_result_chain(env):
    c = env.configured()
    intent = c.record_intent(**PAY)
    assert intent.status == "submitted" and intent.receipt["payload"]["record_hash"] == intent.record_hash
    res = c.record_result(intent, result_status="success", result={"credit_id": "SC-77", "amount": 500.5})
    assert res.status == "submitted"
    st = env.entries()
    assert [e["record"]["phase"] for e in st] == ["config", "intent", "result"]
    assert [e["chain"]["prev"] for e in st] == ["genesis", "found", "found"]
    assert st[2]["record"]["intent_hash"] == intent.record_hash and st[2]["record"]["intent_seq"] == intent.seq
    assert st[1]["record"]["config_hash"] == st[0]["record"]["record_hash"]
    assert all("late_submission" not in e["record"] for e in st)


def test_original_bundle_reverifies(env):
    c = env.configured()
    h = c.record_intent(**PAY)
    o = c.export_original(h.record_hash)
    assert compute_record_hash(o["record"], from_b64url(o["salt"])) == h.record_hash
    sub = env.at_a(h.record_hash)[0]["record"]
    for k, v in sub.items():
        if k not in ("record_hash", "late_submission"):
            assert o["record"][k] == v
    assert o["record"]["input_summary_hash"] == content_hash(PAY["input_summary"])
    assert "parameters" not in sub and "system_prompt_hash" not in sub
    assert "record_secret" not in json.dumps(o)


def test_evidence_and_proof_bundle_verify(env):
    c = env.configured()
    h = c.record_intent(**PAY)
    c.record_result(h, result_status="success")
    ev = c.export_evidence(h.record_hash)
    assert verify_object(from_b64url(ev["agent_key"]["public_key"]), "submission", ev["envelope"]["record"], ev["envelope"]["signature"])
    p = ev["receipt"]["payload"]
    leaf = leaf_hash(canonicalize({"spec": "adr-ledger/0.1", "log_id": p["log_id"], "seq": p["seq"], "received_at": p["received_at"],
                                   "record": ev["envelope"]["record"], "submission_sig": ev["envelope"]["signature"]}))
    assert to_hex(leaf) == p["leaf_hash"]
    b = c.fetch_proof_bundle(h.record_hash)
    assert b["type"] == "proof_bundle" and b["timestamps"] == [] and b["anchors"] == []
    assert verify_inclusion(from_hex(b["entry"]["leaf_hash"]), b["inclusion"]["seq"], b["inclusion"]["tree_size"],
                            [from_hex(x) for x in b["inclusion"]["audit_path"]], from_hex(b["sth"]["payload"]["root_hash"]))


def test_attest_headers(env):
    c = env.configured()
    h = c.record_intent(**PAY)
    assert c.attest_headers(h) == {"X-Attest-Record": h.record_hash, "X-Attest-Seq": f"{env.tenant['log_id']}/{h.seq}"}


def test_heartbeat_counts_and_timer(env):
    c = env.configured()
    c.record_intent(**MAIL)
    c.record_intent(**MAIL)
    hb = c.record_heartbeat()
    rec = env.at_a(hb.record_hash)[0]["record"]
    assert rec["records_since_last"] == 3 and rec["queue_depth"] == 0
    c2 = env.open(store_path=str(env.tmp / "hb.sqlite"), heartbeat_interval=0.1)
    time.sleep(0.45)
    c2.close()
    assert sum(1 for e in env.entries() if e["record"]["phase"] == "heartbeat") >= 3


def test_fail_policy_in_config_and_reissue_on_change(env):
    c = env.configured()
    c.close()
    c2 = env.open(fail_policy={"send_message": "closed"})
    st = env.entries()
    assert [e["record"]["phase"] for e in st] == ["config", "config"]
    o = c2.export_original(st[1]["record"]["record_hash"])
    assert o["record"]["change_reason"] == "fail_policy_changed"
    assert o["record"]["fail_policy"]["send_message"] == "closed" and o["record"]["fail_policy"]["payment"] == "closed"


def test_chain_survives_restart_and_genesis(env):
    c = env.configured()
    assert env.entries()[0]["record"]["prev_hash"] == ZERO_HASH
    a = c.record_intent(**MAIL)
    c.close()
    c2 = env.open()
    b = c2.record_intent(**MAIL)
    assert c2.export_original(b.record_hash)["record"]["prev_hash"] == a.record_hash
    assert env.entries()[-1]["chain"]["prev"] == "found"


def test_incident_notice(env):
    c = env.configured()
    h = c.record_intent(**PAY)
    n = c.record_incident_notice(discovered_at="2026-12-09T09:00:00.000+08:00", notified_party="customer",
                                 notice_content="通知：誤發購物金將於 24 小時內收回", related_record_hashes=[h.record_hash])
    assert n.status == "submitted"
    assert c.export_original(n.record_hash)["record"]["related_record_hashes"] == [h.record_hash]


def test_input_errors_store_nothing(env):
    c = env.open()
    with pytest.raises(RecordInputError):
        c.record_intent(**PAY)  # no config yet
    c = env.configured()
    n = env.post_count()
    for bad in (dict(MAIL, parameters={"t": float("nan")}), dict(MAIL, fields={"risk_tier": 1}),
                dict(MAIL, parameters={"$c": "x"}), dict(MAIL, human_in_loop="maybe")):
        with pytest.raises(RecordInputError):
            c.record_intent(**bad)
    assert env.post_count() == n and c.queue_depth() == 0


def test_floats_become_es_strings(env):
    c = env.configured()
    h = c.record_intent(**MAIL)
    assert c.export_original(h.record_hash)["record"]["parameters"]["temperature"] == "0.7"


def test_export_all_permissions(env):
    c = env.configured()
    c.record_intent(**PAY)
    out = env.tmp / "export"
    assert c.export_all(str(out)) == 2
    files = os.listdir(out)
    assert sum(f.endswith(".original.json") for f in files) == 2
    assert stat.S_IMODE(os.stat(out / files[0]).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(env.store_path).st_mode) == 0o600


def test_store_shared_format_readable_by_both(env):
    """A store written by Python uses the same schema/format marker the TS SDK expects."""
    c = env.configured()
    c.record_intent(**MAIL)
    assert c.store.get_meta("format") == "adr-ledger-store/1"


def test_threads_serialized_single_chain(env):
    import threading
    c = env.configured()
    errs = []

    def work():
        try:
            for _ in range(5):
                c.record_intent(**MAIL)
        except Exception as e:  # noqa: BLE001
            errs.append(e)

    ts = [threading.Thread(target=work) for _ in range(4)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert errs == []
    st = env.entries()
    assert len(st) == 21
    assert all(e["chain"] == {"prev": "found", "fork": False} for e in st[1:])
    for a, b in zip(st, st[1:]):
        assert b["record"]["prev_hash"] == a["record"]["record_hash"]
