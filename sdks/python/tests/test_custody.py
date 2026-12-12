"""v0.1.9 (E1 原文強制加密託管) — Python SDK against the fake ledger: escrow sent with the record, receipt commits to it,
A requiring escrow rejects a bare client (payment fail-closed), a receipt that does not commit → receipt_invalid."""
import pytest

from adr_ledger import CustodyRequestError, FailClosedError, LedgerRejectedError, RecordInputError
from adr_ledger.encoding import from_b64url
from adr_ledger.escrow import generate_escrow_key_pair
from adr_ledger.escrow_custody import escrow_sha256, open_with_key

from conftest import MAIL, PAY

OWNER, OPERATOR, CUSTODIAN = generate_escrow_key_pair(), generate_escrow_key_pair(), generate_escrow_key_pair()
CUSTODY = {"owner_public_key": OWNER["public_key"], "operator_public_key": OPERATOR["public_key"], "custodian_public_key": CUSTODIAN["public_key"]}


def test_escrow_sent_with_record_and_committed(env):
    env.ctl("POST", "/escrow-required", {"on": True})
    try:
        c = env.configured(custody=CUSTODY)
        h = c.record_intent(**PAY)
        assert h.status == "submitted"
        envl = c.custody_envelope(h.record_hash)
        assert h.receipt["payload"]["escrow_sha256"] == escrow_sha256(envl)
        o = open_with_key("owner", from_b64url(OWNER["secret_key"]), envl)
        assert o["record"] == c.export_original(h.record_hash)["record"]
        assert o["record"]["ext"]["input_summary"] == PAY["input_summary"]  # include_raw_input default True
        assert c.export_evidence(h.record_hash)["escrow"] == envl
    finally:
        env.ctl("POST", "/escrow-required", {"on": False})


def test_required_without_custody_rejected(env):
    env.ctl("POST", "/escrow-required", {"on": True})
    try:
        c = env.open()
        h = c.record_config(tool_manifest_hash="ab" * 32, capture_policy_hash="cd" * 32)
        assert h.status == "rejected"
        with pytest.raises(LedgerRejectedError):
            c.record_intent(**PAY)
    finally:
        env.ctl("POST", "/escrow-required", {"on": False})


def test_a_down_payment_fail_closed_then_same_escrow_bytes(env):
    c = env.configured(custody=CUSTODY)
    env.fault("http_503", 10)
    with pytest.raises(FailClosedError) as ei:
        c.record_intent(**PAY)
    rh = ei.value.handle.record_hash
    before = c.custody_envelope(rh)
    env.ctl("POST", "/clear")
    assert c.flush().stopped_reason is None
    assert c.get_record(rh).receipt["payload"]["escrow_sha256"] == escrow_sha256(before)


def test_receipt_not_committing_escrow_is_refused(env):
    c = env.configured(custody=CUSTODY)
    env.fault("drop_escrow_commit", 1)
    h = c.record_intent(**MAIL)
    assert h.status == "queued"
    assert any(e["type"] == "receipt_invalid" and "escrow_sha256" in e.get("detail", "") for e in env.events)


def test_key_id_mismatch_refuses_to_start(env):
    with pytest.raises(RecordInputError):
        env.open(custody={**CUSTODY, "operator_key_id": CUSTODIAN["key_id"]})


def test_destroy_originals_local_only(env):
    """v0.1.11: local original + m overwritten, envelope gone, receipt kept — and no write to ADR Ledger (its escrowed copy
    is not the tenant's to destroy; v0.1.12 only a read-only GET /v1/dispute-holds). A record without a receipt is refused."""
    c = env.configured(custody=CUSTODY)
    h = c.record_intent(**MAIL)

    def no_post(path, body):
        raise AssertionError(f"destroy_originals must not call ADR Ledger ({path})")

    c._transport.post = no_post
    out = c.destroy_originals([h.record_hash], "data_subject_request")
    assert out == {"destroyed": [h.record_hash], "scope": "local", "adr_escrow": "kept"}
    with pytest.raises(RecordInputError, match="destroyed"):
        c.export_original(h.record_hash)
    assert c.custody_envelope(h.record_hash) is None
    assert c.get_record(h.record_hash).receipt is not None
    with pytest.raises(RecordInputError, match="not in the local store"):
        c.destroy_originals(["00" * 32])


def test_deployer_wrap_refused_v0_1_11(env):
    """v0.1.11: the deployer (enterprise) wrap is retired; custody.deployer_public_key refuses to start."""
    d = generate_escrow_key_pair()
    with pytest.raises(RecordInputError, match="v0.1.11"):
        env.open(custody={**CUSTODY, "deployer_public_key": d["public_key"]})


def test_destroy_originals_refused_under_dispute_hold_v0_1_12(env):
    """v0.1.12 fault: one of two records is under a dispute preservation notice → legal_hold, nothing deleted; after the
    hold lapses both are deleted."""
    c = env.configured(custody=CUSTODY)
    a, b = c.record_intent(**MAIL), c.record_intent(**MAIL)
    env.ctl("POST", "/holds", {"record_hashes": [b.record_hash]})
    with pytest.raises(CustodyRequestError) as ei:
        c.destroy_originals([a.record_hash, b.record_hash])
    assert ei.value.error == "legal_hold"
    assert b.record_hash in str(ei.value.details)
    assert c.export_original(a.record_hash)["record"] and c.export_original(b.record_hash)["record"]
    env.ctl("POST", "/holds", {"record_hashes": []})
    assert len(c.destroy_originals([a.record_hash, b.record_hash])["destroyed"]) == 2


def test_destroy_originals_ledger_down_fail_closed_and_fail_open_v0_1_12(env):
    """v0.1.12 fault: ADR Ledger unavailable → refused by default (fail_closed); fail_open deletes with hold_check_skipped."""
    c = env.configured(custody=CUSTODY)
    h = c.record_intent(**MAIL)
    env.ctl("POST", "/down")
    with pytest.raises(CustodyRequestError) as ei:
        c.destroy_originals([h.record_hash])
    assert ei.value.error == "hold_check_unavailable"
    assert c.export_original(h.record_hash)["record"]
    c.close()
    o = env.open(custody=CUSTODY, destroy_originals_hold_check="fail_open")
    assert o.destroy_originals([h.record_hash])["destroyed"] == [h.record_hash]
    assert any(e["type"] == "hold_check_skipped" for e in env.events)
    with pytest.raises(RecordInputError, match="destroyed"):
        o.export_original(h.record_hash)
    with pytest.raises(RecordInputError):
        env.open(store_path=env.store_path + ".hc", destroy_originals_hold_check="maybe")


def test_retired_escrow_option_refuses_to_start_v0_1_12(env):
    """v0.1.12 fault: the retired escrow option (adr-escrow/1, /2) refuses to start; flush/export are retired."""
    k = generate_escrow_key_pair()
    with pytest.raises(RecordInputError, match="retired in v0.1.12"):
        env.open(store_path=env.store_path + ".esc", escrow={"recipient_public_key": k["public_key"]})
    c = env.configured(custody=CUSTODY)
    assert c.escrow_pending() == [] and c.escrow_recipient_key_id is None
    with pytest.raises(RecordInputError, match="retired"):
        c.flush_escrow()
    with pytest.raises(RecordInputError, match="retired"):
        c.export_escrow("ab" * 32)
