"""Fault injection (mirrors sdks/typescript/test/faults.test.ts; sdks/README.md §8)."""
import os
import time

import pytest

from adr_ledger import FailClosedError, LedgerClient, LedgerRejectedError, StoreWriteError
from adr_ledger.crypto import ZERO_HASH
from conftest import MAIL, PAY


def expect_fail_closed(fn, reason):
    with pytest.raises(FailClosedError) as ei:
        fn()
    assert ei.value.reason == reason
    return ei.value


@pytest.mark.parametrize("fault", ["hang", "http_503", "reset"])
def test_unavailable_payment_blocked_then_late(env, fault):
    c = env.configured()
    env.fault(fault, 10)
    err = expect_fail_closed(lambda: c.record_intent(**PAY), "unavailable")
    assert err.handle.status == "queued" and err.blocked_result.status == "queued"
    assert c.queue_depth() == 2 and env.at_a(err.handle.record_hash) == []
    env.ctl("POST", "/clear")
    rep = c.flush()
    assert (rep.sent, rep.remaining, rep.stopped_reason) == (2, 0, None)
    assert env.at_a(err.handle.record_hash)[0]["record"]["late_submission"] is True
    r = env.at_a(err.blocked_result.record_hash)[0]["record"]
    assert r["phase"] == "result" and r["intent_hash"] == err.handle.record_hash and r["late_submission"] is True
    assert c.export_original(err.blocked_result.record_hash)["record"]["result_status"] == "not_executed"


@pytest.mark.parametrize("fault", ["hang", "http_503", "reset"])
def test_unavailable_mail_fail_open_then_late(env, fault):
    c = env.configured()
    env.fault(fault, 10)
    h = c.record_intent(**MAIL)
    assert h.status == "queued"
    env.ctl("POST", "/clear")
    c.flush()
    after = c.get_record(h.record_hash)
    assert after.status == "submitted" and after.late_submission is True
    assert env.at_a(h.record_hash)[0]["record"]["late_submission"] is True


def test_network_down_order_preserved(env):
    c = env.configured(breaker_base=0)  # breaker off: the next record itself drains the queue
    env.ctl("POST", "/down")
    a = c.record_intent(**MAIL)
    r = c.record_result(a, result_status="success")
    b = c.record_intent(**MAIL)
    expect_fail_closed(lambda: c.record_intent(**PAY), "unavailable")
    assert c.queue_depth() == 5
    env.ctl("POST", "/up")
    d = c.record_intent(**MAIL)
    assert d.status == "submitted" and d.late_submission is False
    st = env.entries()
    assert [e["record"]["phase"] for e in st] == ["config", "intent", "result", "intent", "intent", "result", "intent"]
    assert [e["record"]["record_hash"] for e in st[1:4]] == [a.record_hash, r.record_hash, b.record_hash]
    assert all(e["chain"]["prev"] == "found" for e in st[1:])
    assert all(e["record"].get("late_submission") is True for e in st[1:6])
    assert "intent_seq" not in st[2]["record"]


def test_background_flush(env):
    c = env.configured(flush_interval=0.1)
    env.ctl("POST", "/down")
    c.record_intent(**MAIL)
    env.ctl("POST", "/up")
    time.sleep(0.5)
    assert c.queue_depth() == 0


@pytest.mark.parametrize("fault", ["commit_then_reset", "commit_then_hang"])
def test_committed_but_response_lost(env, fault):
    c = env.configured()
    env.fault(fault, 1)
    h = c.record_intent(**MAIL)
    assert h.status == "queued" and len(env.at_a(h.record_hash)) == 1
    c.flush()
    after = c.get_record(h.record_hash)
    assert after.status == "submitted" and after.late_submission is False
    assert len(env.at_a(h.record_hash)) == 1
    assert any(e["type"] == "recovered_receipt" for e in env.events)
    env.fault(fault, 1)
    err = expect_fail_closed(lambda: c.record_intent(**PAY), "unavailable")
    c.flush()
    assert c.get_record(err.handle.record_hash).status == "submitted"


def test_duplicate_send_returns_same_receipt(env):
    import json
    import urllib.request
    c = env.configured()
    h = c.record_intent(**MAIL)
    ev = c.export_evidence(h.record_hash)
    req = urllib.request.Request(env.api + "/v1/records", data=json.dumps(ev["envelope"]).encode(), method="POST",
                                 headers={"authorization": f"Bearer {env.tenant['api_token']}", "content-type": "application/json"})
    with urllib.request.urlopen(req) as r:
        assert r.status == 200
        assert json.loads(r.read())["receipt"] == h.receipt
    n = env.post_count()
    rep = c.flush()
    assert rep.sent == 0 and env.post_count() == n


def test_transient_503_retried_in_call(env):
    c = env.configured(sync_retries=1)
    env.fault("http_503", 1)
    h = c.record_intent(**PAY)
    assert h.status == "submitted" and h.late_submission is False


@pytest.mark.parametrize("fault", ["tamper_receipt_sig", "wrong_leaf", "foreign_key"])
def test_tampered_receipt(env, fault):
    c = env.configured()
    env.fault(fault, 1)
    err = expect_fail_closed(lambda: c.record_intent(**PAY), "receipt_invalid")
    assert err.handle.receipt is None
    assert c.flush().remaining == 0  # drain the blocked intent + not_executed result first
    env.fault(fault, 1)
    h = c.record_intent(**MAIL)
    assert h.status == "queued"
    c.flush()
    after = c.get_record(h.record_hash)
    assert after.status == "submitted" and after.receipt["signature"]["key_id"] == env.fake["ledger_key"]["key_id"]


def test_tofu_pins_and_refuses_new_key(env):
    c = env.configured(ledger_keys=None)
    assert c.record_intent(**MAIL).status == "submitted"
    env.fault("foreign_key", 1)
    assert c.record_intent(**MAIL).status == "queued"
    assert any(e["type"] == "receipt_invalid" and "unknown/unpinned" in e["detail"] for e in env.events)


def test_rejected_revoked_key(env):
    c = env.configured()
    env.ctl("POST", "/revoke", {"key_id": env.agent["key_id"]})
    err = expect_fail_closed(lambda: c.record_intent(**PAY), "rejected")
    assert isinstance(err, LedgerRejectedError)
    assert c.record_intent(**MAIL).status == "rejected"
    assert c.queue_depth() == 0


def test_rejected_optional_field_disabled(env):
    c = env.configured()
    assert c.record_intent(**dict(MAIL, recipient_domain="example.com")).status == "rejected"


def test_store_commit_failure(env):
    state = {"fail": False}

    def before_commit():
        if state["fail"]:
            raise OSError("EIO: simulated disk write failure")

    c = env.configured(_test_hooks={"before_commit": before_commit})
    a = c.record_intent(**MAIL)
    n = env.post_count()
    state["fail"] = True
    with pytest.raises(StoreWriteError):
        c.record_intent(**PAY)
    with pytest.raises(StoreWriteError):
        c.record_intent(**MAIL)
    assert env.post_count() == n and c.queue_depth() == 0
    state["fail"] = False
    b = c.record_intent(**MAIL)
    assert c.export_original(b.record_hash)["record"]["prev_hash"] == a.record_hash
    assert env.entries()[-1]["chain"] == {"prev": "found", "fork": False}


def test_unwritable_store_location(env):
    ro = env.tmp / "ro"
    ro.mkdir()
    os.chmod(ro, 0o500)
    try:
        with pytest.raises(StoreWriteError):
            LedgerClient(**env.options(store_path=str(ro / "x.sqlite")))
    finally:
        os.chmod(ro, 0o700)


def test_fail_policy_overrides(env):
    c = env.configured(fail_policy={"send_message": "closed", "payment": "open"})
    env.ctl("POST", "/down")
    expect_fail_closed(lambda: c.record_intent(**MAIL), "unavailable")
    assert c.record_intent(**PAY).status == "queued"
    assert c.fail_mode_for("delete") == "closed"
    with pytest.raises(Exception, match="unknown action class"):
        env.open(store_path=str(env.tmp / "o.sqlite"), fail_policy={"wire": "closed"})


def test_genesis_when_first_record_queued(env):
    env.ctl("POST", "/down")
    c = env.open()
    cfg = c.record_config(tool_manifest=[], capture_policy={})
    assert cfg.status == "queued"
    env.ctl("POST", "/up")
    c.flush()
    st = env.entries()
    assert len(st) == 1 and st[0]["record"]["prev_hash"] == ZERO_HASH and st[0]["chain"]["prev"] == "genesis"


def test_circuit_breaker(env):
    c = env.configured(timeout=0.6)
    env.fault("hang", 100)
    t = time.monotonic()
    assert c.record_intent(**MAIL).status == "queued"
    assert time.monotonic() - t >= 0.55
    posts = env.post_count()
    t = time.monotonic()
    for _ in range(3):
        assert c.record_intent(**MAIL).status == "queued"
    assert time.monotonic() - t < 0.3 and env.post_count() == posts
    expect_fail_closed(lambda: c.record_intent(**PAY), "unavailable")
    assert env.post_count() > posts
    env.ctl("POST", "/clear")
    rep = c.flush()
    assert rep.remaining == 0 and rep.stopped_reason is None
    after = c.record_intent(**MAIL)
    assert after.status == "submitted" and after.late_submission is False


def test_circuit_breaker_window_expires(env):
    c = env.configured(breaker_base=0.15)
    env.ctl("POST", "/down")
    assert c.record_intent(**MAIL).status == "queued"
    env.ctl("POST", "/up")
    assert c.record_intent(**MAIL).status == "queued"
    time.sleep(0.2)
    h = c.record_intent(**MAIL)
    assert h.status == "submitted" and h.late_submission is False and c.queue_depth() == 0
