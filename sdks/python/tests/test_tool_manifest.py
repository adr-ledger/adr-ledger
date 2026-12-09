"""tool_manifest_hash equals packages/core toolManifestHash (spec 05 §3).
Vectors: sdks/testdata/tool-manifest.json (expected values generated from core, not from the TS SDK)."""
import json
from pathlib import Path

import pytest

from adr_ledger import RecordInputError, content_hash
from adr_ledger.crypto import tool_manifest_hash

V = json.loads((Path(__file__).resolve().parents[2] / "testdata" / "tool-manifest.json").read_text("utf-8"))


def test_vectors_match_core():
    assert len(V["cases"]) >= 6
    for c in V["cases"]:
        assert tool_manifest_hash(c["input"]) == c["hash"], c["name"]


def test_forms_and_fallback():
    tools = [{"name": "b", "action_class": "other", "risk_tier": 1}, {"name": "a", "action_class": "payment", "risk_tier": 3}]
    assert tool_manifest_hash(tools) == tool_manifest_hash({"tools": tools}) == tool_manifest_hash(tuple(tools))
    assert tool_manifest_hash(tools) != content_hash(tools)
    assert tool_manifest_hash("free text manifest") == content_hash("free text manifest")
    with pytest.raises(RecordInputError):
        tool_manifest_hash([{"action_class": "other"}])
    with pytest.raises(RecordInputError):
        tool_manifest_hash(["send_email"])


def test_record_config_sends_core_hash(env):
    reg = next(x for x in V["cases"] if x["name"].startswith("registered manifest"))
    c = env.open()
    c.record_config(tool_manifest=reg["input"], capture_policy={"record": "all"})
    cfg = env.entries()[0]["record"]
    assert cfg["tool_manifest_hash"] == reg["hash"]  # value from packages/core, not from this SDK
