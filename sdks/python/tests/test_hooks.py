import pytest

from adr_ledger import FailClosedError, recorded_action
from conftest import MAIL, PAY


def test_recorded_action_success_and_failure(env):
    c = env.configured()
    seen = {}
    out = recorded_action(c, lambda h, hdr: seen.update(hdr) or {"credit_id": "SC-1"}, **PAY)
    assert out.value == {"credit_id": "SC-1"} and out.result.status == "submitted"
    assert seen["X-Attest-Seq"] == f"{env.tenant['log_id']}/{out.intent.seq}"

    def boom(h, hdr):
        raise RuntimeError("smtp down")

    with pytest.raises(RuntimeError):
        recorded_action(c, boom, **MAIL)
    last = env.entries()[-1]
    assert last["record"]["phase"] == "result"
    assert c.export_original(last["record"]["record_hash"])["record"]["error"] == "smtp down"


def test_recorded_action_fail_closed_does_not_run(env):
    c = env.configured()
    env.ctl("POST", "/down")
    ran = []
    with pytest.raises(FailClosedError):
        recorded_action(c, lambda h, hdr: ran.append(1), **PAY)
    assert ran == []
