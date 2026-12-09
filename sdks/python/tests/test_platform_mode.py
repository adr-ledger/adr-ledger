"""平台模式：平台 API 設定變更 → config；執行時版本 → intent；主控台手動修改 → 版本跳動事件。
與 TS 逐位元一致另由 test_cross_lang.py（cross-lang.json 之 platform_config／platform ops）保證。"""
import sys
from pathlib import Path

import pytest

from adr_ledger import RecordInputError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
from platform_mode import CAPTURE, TOOLS, bedrock_flow  # noqa: E402

PLATFORM_KEYS = ["platform_name", "platform_agent_id", "platform_agent_version", "platform_operation", "platform_request_hash", "platform_response_hash"]
PLAT = dict(platform_name="aws-bedrock-agents", platform_agent_id="AGENT0EXAMPLE", platform_agent_version="1",
            platform_operation="UpdateAgent", platform_request={"instruction": "x"}, platform_response={"agent": {"agentVersion": "DRAFT"}})
INTENT = dict(risk_tier=1, human_in_loop="none", approval_kind="none", tool_name="reply")


def unrecorded(env):
    return [e for e in env.events if e["type"] == "platform_version_unrecorded"]


def test_bedrock_flow(env):
    c = env.open()
    intents = bedrock_flow(c)
    entries = env.entries()
    configs = [e for e in entries if e["record"]["phase"] == "config"]
    assert len(configs) == 2
    cfg = c.export_original(configs[1]["record"]["record_hash"])["record"]
    assert cfg["platform_agent_version"] == "1" and cfg["platform_operation"] == "CreateAgentAlias" and cfg["change_reason"] == "platform_api"
    assert cfg["ext"]["platform_response"]["agentAlias"]["routingConfiguration"][0]["agentVersion"] == "1"
    assert configs[1]["record"]["tool_manifest_hash"] == configs[0]["record"]["tool_manifest_hash"]
    i3 = c.export_original(intents[2].record_hash)["record"]
    assert (i3["platform_agent_id"], i3["platform_agent_version"], i3["model_id"]) == ("AGENT0EXAMPLE", "2", "example.model-v1:0")
    for e in entries:
        for k in PLATFORM_KEYS:
            assert k not in e["record"], f"{k} must never reach ADR Ledger"
    assert len(unrecorded(env)) == 1 and "AGENT0EXAMPLE@2" in unrecorded(env)[0]["detail"]


def test_input_checks(env):
    c = env.open()
    with pytest.raises(RecordInputError, match="tool_manifest"):
        c.record_platform_config(**PLAT)
    with pytest.raises(RecordInputError):
        c.record_platform_config(**{**PLAT, "platform_agent_version": ""}, tool_manifest=TOOLS, capture_policy=CAPTURE)
    with pytest.raises(RecordInputError, match="platform_request"):
        c.record_platform_config(**{**PLAT, "platform_request": None}, tool_manifest=TOOLS, capture_policy=CAPTURE)
    c.record_config(tool_manifest=TOOLS, capture_policy=CAPTURE)
    with pytest.raises(RecordInputError, match="platform_name"):
        c.record_intent("send_message", **INTENT, platform={"platform_agent_version": "3"})
    assert env.entries() and all(e["record"]["phase"] == "config" for e in env.entries())


def test_no_raw_payload(env):
    c = env.open(include_raw_platform_payload=False)
    h = c.record_platform_config(**PLAT, tool_manifest=TOOLS, capture_policy=CAPTURE)
    rec = c.export_original(h.record_hash)["record"]
    assert "ext" not in rec and len(rec["platform_response_hash"]) == 64


def test_outage_queues_platform_config(env):
    c = env.open()
    env.ctl("POST", "/down")
    cfg = c.record_platform_config(**PLAT, tool_manifest=TOOLS, capture_policy=CAPTURE)
    assert cfg.status == "queued"
    i1 = c.record_intent("send_message", **INTENT, platform={"platform_agent_version": "1"})
    c.record_intent("send_message", **INTENT, platform={"platform_agent_version": "9"})
    assert i1.status == "queued" and len(unrecorded(env)) == 1
    env.ctl("POST", "/up")
    rep = c.flush()
    assert rep.stopped_reason is None and rep.remaining == 0
    assert c.export_original(i1.record_hash)["record"]["config_hash"] == cfg.record_hash
