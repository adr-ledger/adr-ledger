"""v0.1.8 per-action confirmation (require_confirmation) and upstream request ids (mirrors
sdks/typescript/test/confirm.test.ts). Fault injection: rejected, timeout, callback raises, shown content differs from
the executed parameters, parameters changed while waiting, ADR Ledger down while a confirmed payment is attempted."""
import threading

import pytest

from adr_ledger import (
    ActionNotConfirmedError,
    FailClosedError,
    RecordInputError,
    canonical_hash,
    confirmation_binding,
    provider_request_ids,
    recorded_action,
    require_confirmation,
)
from conftest import MAIL

BOOK = dict(
    action_class="payment", risk_tier=3, tool_name="book_ticket",
    parameters={"train": "0123", "date": "2026-12-20", "seats": 2, "from": "台北", "to": "台中", "fare_each": 700.5},
    amount="1401", currency="TWD", counterparty="THSR", trace_id="toolu_book_1", session_id="sess-1",
)


def full(c, h):
    return c.export_original(h)["record"]


def not_confirmed(fn) -> ActionNotConfirmedError:
    with pytest.raises(ActionNotConfirmedError) as ei:
        fn()
    return ei.value


def test_approved_runs_with_confirmed_parameters(env):
    c = env.configured()
    seen, ran = [], []

    def confirm(req):
        seen.append(req)
        return {"approved": True, "confirmer_id": "user-77", "method": "in_app_dialog"}

    def run(h, headers, confirmed):
        ran.append(confirmed["parameters"])
        assert len(headers["X-Attest-Record"]) == 64
        return {"pnr": "PNR-9"}

    out = require_confirmation(c, run, confirm=confirm, summary="訂 12/20 台北→台中高鐵 2 張", **BOOK)
    assert len(seen) == 1
    assert seen[0]["content"] == {"action_class": "payment", "tool_name": "book_ticket", "amount": "1401", "currency": "TWD",
                                  "counterparty": "THSR", "summary": "訂 12/20 台北→台中高鐵 2 張"}
    assert ran[0]["fare_each"] == "700.5"
    assert out.value == {"pnr": "PNR-9"} and out.confirmation["confirmation_outcome"] == "approved"
    sub = env.at_a(out.intent.record_hash)[0]["record"]
    assert (sub["human_in_loop"], sub["approval_kind"], sub["error_correction_offered"]) == ("approved_this_action", "ui_confirmation", "confirm_step")
    assert not any(k.startswith("confirmation") for k in sub)
    rec = full(c, out.intent.record_hash)
    assert rec["confirmation_method"] == "in_app_dialog" and rec["confirmer_id"] == "user-77" and "approver_id" not in rec
    assert rec["confirmation_content_hash"] == canonical_hash(rec["confirmation_content"])
    assert rec["confirmation_binding_hash"] == canonical_hash(confirmation_binding(rec))
    assert full(c, out.result.record_hash)["result_status"] == "success"


def test_not_required_class_and_conflicting_approval_kind(env):
    c = env.configured()
    calls = []
    out = require_confirmation(c, lambda *a: "sent", confirm=lambda r: calls.append(r) or True, **MAIL)
    assert calls == [] and out.confirmation is None
    with pytest.raises(RecordInputError):
        require_confirmation(c, lambda *a: 1, confirm=lambda r: calls.append(r) or True, **{**BOOK, "approval_kind": "pre_approved_batch"})
    assert calls == []
    require_confirmation(c, lambda *a: "sent", confirm=lambda r: calls.append(r) or True, action_classes=["send_message"], **MAIL)
    assert len(calls) == 1


def _hang(_req):
    threading.Event().wait(2)
    return True


def _boom(_req):
    raise RuntimeError("dialog crashed")


@pytest.mark.parametrize("confirm,outcome,hil", [
    (lambda r: {"approved": False, "confirmer_id": "user-77"}, "rejected", "human_present"),
    (_hang, "timeout", "none"),
    (_boom, "error", "none"),
    (lambda r: {"approved": True, "shown": {"amount": "140", "currency": "TWD", "counterparty": "THSR"}}, "mismatch", "human_present"),
    (lambda r: {"approved": True, "shown": {"amount": "1401", "currency": "TWD"}}, "mismatch", "human_present"),
])
def test_not_confirmed_is_not_executed_but_recorded(env, confirm, outcome, hil):
    c = env.configured()
    runs = []
    e = not_confirmed(lambda: require_confirmation(c, lambda *a: runs.append(1), confirm=confirm, timeout=0.1, **BOOK))
    assert runs == [] and e.outcome == outcome
    assert e.intent.status == "submitted" and e.result.status == "submitted"
    sub = env.at_a(e.intent.record_hash)[0]["record"]
    assert (sub["human_in_loop"], sub["approval_kind"], sub["error_correction_offered"]) == (hil, "none", "confirm_step")
    rec = full(c, e.intent.record_hash)
    assert rec["confirmation_outcome"] == outcome
    assert rec["confirmation_binding_hash"] == canonical_hash(confirmation_binding(rec))
    r = full(c, e.result.record_hash)
    assert (r["result_status"], r["error"]) == ("not_executed", f"confirmation_{outcome}")
    if outcome == "error":
        assert str(e.cause) == "dialog crashed"


def test_parameters_changed_while_waiting_is_mismatch(env):
    c = env.configured()
    params = {"train": "0123", "seats": 2}

    def confirm(_req):
        params["seats"] = 20
        return True

    runs = []
    e = not_confirmed(lambda: require_confirmation(c, lambda *a: runs.append(1), confirm=confirm, **{**BOOK, "parameters": params}))
    assert runs == [] and e.outcome == "mismatch"
    rec = full(c, e.intent.record_hash)
    assert rec["parameters"] == {"train": "0123", "seats": 2} and "changed while waiting" in rec["confirmation_error"]


def test_ledger_down_confirmed_payment_still_blocked(env):
    c = env.configured()
    env.ctl("POST", "/down")
    runs = []
    with pytest.raises(FailClosedError) as ei:
        require_confirmation(c, lambda *a: runs.append(1), confirm=lambda r: True, **BOOK)
    assert runs == []
    fe = ei.value
    assert full(c, fe.handle.record_hash)["confirmation_outcome"] == "approved"
    assert full(c, fe.blocked_result.record_hash)["error"] == "ledger_unavailable_fail_closed"
    env.ctl("POST", "/up")
    rep = c.flush()
    assert (rep.sent, rep.remaining) == (2, 0)


def test_ledger_down_and_rejected(env):
    c = env.configured()
    env.ctl("POST", "/down")
    e = not_confirmed(lambda: require_confirmation(c, lambda *a: 1, confirm=lambda r: False, **BOOK))
    assert e.outcome == "rejected" and e.intent.status == "queued" and e.result.status == "queued"
    env.ctl("POST", "/up")


def test_provider_request_ids():
    class Msg:
        id = "msg_01ABC"
        _request_id = "req_011"

    assert provider_request_ids(Msg()) == {"provider_request_id": "req_011", "provider_response_id": "msg_01ABC"}
    assert provider_request_ids({"ResponseMetadata": {"RequestId": "boto-1"}, "output": {}}) == {"provider_request_id": "boto-1"}
    assert provider_request_ids({"$metadata": {"requestId": "aws-1"}}) == {"provider_request_id": "aws-1"}
    assert provider_request_ids(None) == {} and provider_request_ids({"id": 42}) == {}


def test_recorded_action_provider_response(env):
    c = env.configured()
    r = recorded_action(c, lambda h, hdr: "ok", provider_response={"id": "chatcmpl-9", "_request_id": "req_x"},
                        **{**MAIL, "provider_response_id": "mine"})
    rec = full(c, r.intent.record_hash)
    assert (rec["provider_request_id"], rec["provider_response_id"]) == ("req_x", "mine")
    assert not any(k.startswith("provider_") for k in env.at_a(r.intent.record_hash)[0]["record"])
    res = c.record_result(r.intent, result_status="success", provider_request_id="pay-req-1")
    assert full(c, res.record_hash)["provider_request_id"] == "pay-req-1"
    with pytest.raises(RecordInputError):
        c.record_intent(**{**MAIL, "provider_request_id": 12})


def test_v2_reserved_names_rejected(env):
    """spec 01 §7.4: user_confirm_hash / adr_widget_confirmation are reserved for v2 and not accepted in v0.1.8."""
    c = env.configured()
    with pytest.raises(RecordInputError):
        c.record_intent(**{**MAIL, "fields": {"user_confirm_hash": "ab" * 32}})
    with pytest.raises(RecordInputError):
        c.record_intent(**{**MAIL, "approval_kind": "adr_widget_confirmation"})
