"""Starts the fake ADR Ledger ledger (sdks/typescript/test/fake-ledger, Node) once per session.

The fake implements docs/spec/openapi.yaml's intake/proof paths with real Ed25519 receipts, RFC 6962 proofs
and the spec's validation order; its control port injects faults. Using the TS fake also cross-checks
that Python-signed envelopes verify under packages/core."""
from __future__ import annotations

import json
import os
import subprocess
import urllib.request
from pathlib import Path

import pytest

from adr_ledger import Ed25519Signer, LedgerClient
from adr_ledger.encoding import to_b64url

TS_DIR = Path(__file__).resolve().parents[2] / "typescript"

TOOLS = [
    {"name": "issue_store_credit", "params": {"customer_ref": "string", "amount": "string"}},
    {"name": "send_email", "params": {"to": "string", "body": "string"}},
]
CAPTURE_POLICY = {"record": "all_tools", "risk_tiers": [1, 2, 3]}
PAY = dict(
    action_class="payment", risk_tier=3, human_in_loop="none", approval_kind="pre_approved_batch",
    tool_name="issue_store_credit", parameters={"customer_ref": "C-1029", "amount": "500", "currency": "TWD"},
    amount="500", currency="TWD", input_summary="客戶：我的訂單延遲了，可以補償嗎？", trace_id="trace-0001",
)
MAIL = dict(
    action_class="send_message", risk_tier=1, human_in_loop="none", approval_kind="none", tool_name="send_email",
    parameters={"to": "customer@example.com", "body": "已為您補發 500 元購物金", "temperature": 0.7}, trace_id="trace-0002",
)


def _http(method, url, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("content-type", "application/json")
    if token:
        req.add_header("authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status, json.loads(r.read() or b"null")


@pytest.fixture(scope="session")
def fake():
    proc = subprocess.Popen(
        ["node", "--no-warnings", "--import", "tsx", "test/fake-ledger/cli.ts", "--region", "tw"],
        cwd=TS_DIR, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    )
    info = json.loads(proc.stdout.readline())
    yield info
    proc.stdin.close()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.terminate()
        proc.wait(timeout=10)


class Env:
    def __init__(self, fake, tmp_path):
        self.fake = fake
        self.api = fake["api_url"]
        self.tmp = tmp_path
        self.store_path = str(tmp_path / "originals.sqlite")
        _, t = _http("POST", self.api + "/v1/admin/tenants", {}, fake["admin_token"])
        self.tenant = t
        self.signer = Ed25519Signer.generate("tmp")
        _, a = _http("POST", f"{self.api}/v1/admin/tenants/{t['tenant_id']}/agents", {"public_key": to_b64url(self.signer.public_key)}, fake["admin_token"])
        self.agent = a
        self.secret = self.signer._sk.private_bytes_raw()
        self.events = []
        self.clients = []
        self.ctl("POST", "/hang-ms", {"ms": 2000})

    def ctl(self, method, path, body=None):
        return _http(method, self.fake["control_url"] + path, body if body is not None else ({} if method == "POST" else None))[1]

    def fault(self, kind, count=1):
        self.ctl("POST", "/fault", {"kind": kind, "count": count})

    def entries(self):
        return [e for e in self.ctl("GET", "/state")["entries"] if e["log_id"] == self.tenant["log_id"]]

    def post_count(self):
        return self.ctl("GET", "/state")["post_count"]

    def at_a(self, h):
        return [e for e in self.entries() if e["record"]["record_hash"] == h]

    def options(self, **over):
        o = dict(
            base_url=self.api, api_token=self.tenant["api_token"], tenant_id=self.tenant["tenant_id"],
            agent_id=self.agent["agent_id"], home_region="tw", signer=(self.agent["key_id"], self.secret),
            store_path=self.store_path, ledger_keys=[self.fake["ledger_key"]], timeout=0.8, sync_retries=0,
            heartbeat_interval=0, flush_interval=0, on_event=self.events.append,
        )
        o.update(over)
        return o

    def open(self, **over):
        c = LedgerClient(**self.options(**over))
        self.clients.append(c)
        return c

    def configured(self, **over):
        c = self.open(**over)
        c.record_config(
            model_provider="example", model_id="example-model", model_version="2026-12-01",
            system_prompt="You are a customer service agent. Never issue credit above 1000 TWD.",
            policy_doc="Store credit policy v12", tool_manifest=TOOLS, capture_policy=CAPTURE_POLICY,
            authorization_scope={"max_credit": "1000", "currency": "TWD"},
        )
        return c

    def close(self):
        self.ctl("POST", "/clear")
        self.ctl("POST", "/up")
        for c in self.clients:
            c.close()


@pytest.fixture
def env(fake, tmp_path):
    e = Env(fake, tmp_path)
    yield e
    e.close()
