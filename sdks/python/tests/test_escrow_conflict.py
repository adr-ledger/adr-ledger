"""Review (Python SDK): 409 escrow_conflict is checked against what ADR Ledger holds. A different envelope ->
high-severity escrow_conflict_mismatch event, anomaly in escrow_pending(), no further uploads. The TS SDK
has the same logic, tested against the ADR Ledger service; this
file drives the Python worker with a stub ADR Ledger so every branch (details / download / same / unavailable) runs."""
from __future__ import annotations

import hashlib

import pytest

from adr_ledger.escrow import generate_escrow_key_pair
from adr_ledger.encoding import from_b64url, to_b64url
from adr_ledger.jcs import canonicalize_to_string
from adr_ledger.transport import HttpOutcome

from conftest import CAPTURE_POLICY, MAIL, TOOLS


def sha(obj) -> str:
    return hashlib.sha256(canonicalize_to_string(obj).encode("utf-8")).hexdigest()


class StubA:
    """Escrow endpoint of ADR Ledger. Unavailable until armed; then: a record ADR Ledger already holds (`held`) -> 409 and
    GET returns that envelope; any other record -> 201."""

    def __init__(self, with_details: bool):
        self.with_details = with_details
        self.armed = False
        self.held = {}  # record_hash -> envelope dict ADR Ledger holds
        self.get_down = False
        self.posts = 0
        self.gets = 0

    def post_escrow(self, envelope):
        if not self.armed:
            return HttpOutcome("unavailable", detail="stub: not armed")
        held = self.held.get(envelope["record_hash"])
        if held is None:
            return HttpOutcome("ok", status=201, body={"escrow": {}})
        self.posts += 1
        body = {"error": "escrow_conflict", "message": "stub"}
        if self.with_details:
            body["details"] = {"envelope_sha256": sha(held), "uploaded_sha256": sha(envelope)}
        return HttpOutcome("conflict", status=409, body=body)

    def get(self, path):
        if path == "/v1/escrow/keys":  # the worker's once-per-process revocation check (not a conflict download)
            return HttpOutcome("ok", status=200, body={"keys": []})
        self.gets += 1
        if self.get_down:
            return HttpOutcome("unavailable", detail="stub: download down")
        held = self.held.get(path.rsplit("/", 1)[-1])
        if held is None:
            return HttpOutcome("not_found", status=404)
        return HttpOutcome("ok", status=200, body={"items": [{"meta": {"recipient_key_id": held["recipient_key_id"]}, "envelope": held}]})


def opened(env, stub):
    kp = generate_escrow_key_pair()
    c = env.open(escrow={"recipient_public_key": kp["public_key"], "retry_interval": 0})
    c._escrow.transport = stub
    c.record_config(system_prompt="p", policy_doc="d", tool_manifest=TOOLS, capture_policy=CAPTURE_POLICY)
    h = c.record_intent(**MAIL)
    assert h.status == "submitted"
    real = c.export_escrow(h.record_hash)
    # record_* kicks the background escrow pass. Let every such pass finish while the stub is still unarmed;
    # otherwise one may reach the armed stub before the test's own flush_escrow() and consume the 409
    # (anomaly persisted by the background pass, rep["failed"] == 0 in the test's pass) -- the old flake.
    assert c._escrow.wait_idle(10)
    return c, h, real, kp


def placeholder(real):
    junk = to_b64url(bytes([7]) * len(from_b64url(real["ct"])))
    return {**real, "ct": junk}


def mismatches(env):
    return [e for e in env.events if e["type"] == "escrow_conflict_mismatch"]


@pytest.mark.parametrize("with_details,source", [(True, "409_details"), (False, "download")])
def test_conflict_with_different_envelope_is_high_severity_anomaly(env, with_details, source):
    stub = StubA(with_details)
    c, h, real, kp = opened(env, stub)
    stub.held[h.record_hash] = placeholder(real)
    stub.armed = True
    rep = c.flush_escrow()
    assert rep["failed"] >= 1
    ev = [e for e in mismatches(env) if e["record_hash"] == h.record_hash]
    assert len(ev) == 1 and ev[0]["severity"] == "high"
    item = next(p for p in c.escrow_pending() if p["record_hash"] == h.record_hash)
    a = item["anomaly"]
    assert a["kind"] == "escrow_conflict_mismatch" and a["severity"] == "high" and a["source"] == source
    assert a["local_envelope_sha256"] == sha(real)
    assert a["ledger_envelope_sha256"] == sha(stub.held[h.record_hash])
    assert a["recipient_key_id"] == kp["key_id"]
    assert item["last_error"].startswith("escrow_conflict_mismatch")
    assert stub.gets == (0 if with_details else stub.posts)
    # persisted, not retried
    posts = stub.posts
    c.flush_escrow()
    assert stub.posts == posts
    assert len([e for e in mismatches(env) if e["record_hash"] == h.record_hash]) == 1


def test_conflict_but_a_holds_our_exact_envelope_is_marked_uploaded(env):
    stub = StubA(False)
    c, h, real, _ = opened(env, stub)
    stub.held[h.record_hash] = real
    stub.armed = True
    c.flush_escrow()
    assert all(p["record_hash"] != h.record_hash for p in c.escrow_pending())
    assert not mismatches(env)
    up = [e for e in env.events if e["type"] == "escrow_uploaded" and e["record_hash"] == h.record_hash]
    assert up and "409" in up[0]["detail"]


def test_conflict_unverifiable_when_download_unavailable_stays_pending_without_anomaly(env):
    stub = StubA(False)
    c, h, real, _ = opened(env, stub)
    stub.held[h.record_hash] = placeholder(real)
    stub.get_down = True
    stub.armed = True
    rep = c.flush_escrow()
    assert rep["stopped_reason"] == "unavailable"
    item = next(p for p in c.escrow_pending() if p["record_hash"] == h.record_hash)
    assert item["anomaly"] is None and "unverified" in item["last_error"]
    assert not mismatches(env)
    stub.get_down = False  # later pass can verify
    c.flush_escrow()
    item = next(p for p in c.escrow_pending() if p["record_hash"] == h.record_hash)
    assert item["anomaly"]["source"] == "download"
