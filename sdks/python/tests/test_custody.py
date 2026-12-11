"""v0.1.9 (E1 原文強制加密託管) — Python SDK against the fake ledger: escrow sent with the record, receipt commits to it,
A requiring escrow rejects a bare client (payment fail-closed), a receipt that does not commit → receipt_invalid."""
import pytest

from adr_ledger import FailClosedError, LedgerRejectedError, RecordInputError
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


def test_destroy_originals_local_half(env):
    """A answers (stubbed) → local original + m overwritten, envelope gone, receipt kept; a refusal keeps everything."""
    from adr_ledger import CustodyRequestError
    from adr_ledger.transport import HttpOutcome

    c = env.configured(custody=CUSTODY)
    h = c.record_intent(**MAIL)
    c._transport.post = lambda path, body: HttpOutcome("conflict", status=409, body={"error": "legal_hold"})
    with pytest.raises(CustodyRequestError) as ei:
        c.destroy_originals([h.record_hash], "data_subject_request")
    assert ei.value.error == "legal_hold"
    assert c.export_original(h.record_hash)["record"]
    c._transport.post = lambda path, body: HttpOutcome("ok", status=201, body={"destroyed": body["record_hashes"]})
    assert c.destroy_originals([h.record_hash], "data_subject_request")["destroyed"] == [h.record_hash]
    with pytest.raises(RecordInputError, match="destroyed"):
        c.export_original(h.record_hash)
    assert c.custody_envelope(h.record_hash) is None
    assert c.get_record(h.record_hash).receipt is not None
