"""Process killed mid-record ."""
import json
import os
import subprocess
import sys

import pytest

from adr_ledger.encoding import to_b64url

HERE = os.path.dirname(__file__)


def run_child(env, crash_at, kind):
    opts = env.options()
    opts.pop("on_event")
    opts["signer"] = [env.agent["key_id"], None]
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py")], capture_output=True, text=True, timeout=60,
                       env={**os.environ, "ADRL_CHILD": json.dumps({"options": opts, "secret": to_b64url(env.secret), "crash_at": crash_at, "kind": kind})})
    assert r.returncode == 137, r.stdout + r.stderr
    return r


@pytest.mark.parametrize("kind", ["send_message", "payment"])
def test_crash_after_store_before_send(env, kind):
    env.configured().close()
    run_child(env, "after_store", kind)
    assert len(env.entries()) == 1
    c = env.open()
    assert c.queue_depth() == 1
    rep = c.flush()
    assert (rep.sent, rep.remaining) == (1, 0)
    st = env.entries()
    assert st[1]["record"]["action_class"] == kind and st[1]["record"]["late_submission"] is True
    assert st[1]["chain"]["prev"] == "found"
    nxt = c.record_heartbeat()
    assert c.export_original(nxt.record_hash)["record"]["prev_hash"] == st[1]["record"]["record_hash"]


@pytest.mark.parametrize("kind", ["send_message", "payment"])
def test_crash_after_send_before_receipt(env, kind):
    env.configured().close()
    run_child(env, "after_send", kind)
    st = env.entries()
    assert len(st) == 2
    h = st[1]["record"]["record_hash"]
    c = env.open()
    assert c.get_record(h).status == "queued"
    c.flush()
    after = c.get_record(h)
    assert after.status == "submitted" and after.late_submission is False and after.seq == 1
    assert len(env.entries()) == 2
