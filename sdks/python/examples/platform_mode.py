"""Example: 平台模式— Python 版，與 sdks/typescript/examples/platform-mode.ts 同一流程。

代理人建在雲端代理人平台上時，SDK 在「入口」記兩件事：
  1. 每次呼叫平台 API 建立／修改代理人設定 → record_platform_config（請求、回應、平台回傳的版本號）；
  2. 每次執行時平台回報的代理人版本與模型版本 → record_intent(platform=...)。
有人在平台主控台手動改設定時沒有 API 請求可記，只會在第 2 項看到「版本跳動但無對應設定紀錄」
（SDK 發 platform_version_unrecorded 事件；驗證器三段比對 compare.platform 標示「≠不同」）。

FakeBedrockAgents 是本機模擬物件，不連外；欄位名稱依 Amazon Bedrock Agents 公開文件的形狀模擬
（CreateAgent／CreateAgentAlias／InvokeAgent trace），實際欄位以平台文件為準。
"""
from __future__ import annotations

from typing import List

TOOLS = [{"name": "issue_store_credit", "params": {"amount": "string"}}]
CAPTURE = {"record": "all_tools", "risk_tiers": [1, 2, 3]}


class FakeBedrockAgents:
    def __init__(self) -> None:
        self.versions = 0
        self.agent = {"agentId": "AGENT0EXAMPLE", "instruction": "", "foundationModel": ""}
        self.alias = {"agentAliasId": "ALIAS0PROD", "agentVersion": "DRAFT"}

    def create_agent(self, req: dict) -> dict:
        self.agent = {"agentId": "AGENT0EXAMPLE", "instruction": req["instruction"], "foundationModel": req["foundationModel"]}
        return {"agent": {"agentId": self.agent["agentId"], "agentName": req["agentName"], "agentVersion": "DRAFT",
                          "agentStatus": "CREATING", "foundationModel": req["foundationModel"]}}

    def create_agent_alias(self, req: dict) -> dict:
        self.versions += 1
        self.alias = {"agentAliasId": "ALIAS0PROD", "agentVersion": str(self.versions)}
        return {"agentAlias": {"agentAliasId": self.alias["agentAliasId"], "agentAliasName": req["agentAliasName"],
                               "agentAliasStatus": "CREATING", "routingConfiguration": [{"agentVersion": self.alias["agentVersion"]}]}}

    def console_edit(self, instruction: str) -> None:
        """主控台手動修改：沒有經過使用者的程式，SDK 看不到請求。"""
        self.agent["instruction"] = instruction
        self.versions += 1
        self.alias["agentVersion"] = str(self.versions)

    def invoke_agent(self, req: dict) -> dict:
        return {
            "completion": f"（模擬回覆）{req['inputText']}",
            "trace": {"agentId": self.agent["agentId"], "agentAliasId": self.alias["agentAliasId"], "agentVersion": self.alias["agentVersion"],
                      "sessionId": req["sessionId"],
                      "trace": {"orchestrationTrace": {"modelInvocationInput": {"foundationModel": self.agent["foundationModel"]}}}},
            "toolCall": {"function": "issue_store_credit", "parameters": [{"name": "amount", "value": "500"}]},
        }


def bedrock_flow(client, platform: FakeBedrockAgents | None = None) -> List:
    platform = platform or FakeBedrockAgents()
    create_req = {"agentName": "store-support", "foundationModel": "example.model-v1:0", "instruction": "你是客服代理人。購物金上限 1000 元。"}
    created = platform.create_agent(create_req)
    agent_id = created["agent"]["agentId"]
    client.record_platform_config(
        platform_name="aws-bedrock-agents", platform_agent_id=agent_id, platform_agent_version=created["agent"]["agentVersion"],
        platform_operation="CreateAgent", platform_request=create_req, platform_response=created,
        model_provider="aws-bedrock", model_id=create_req["foundationModel"], system_prompt=create_req["instruction"],
        tool_manifest=TOOLS, capture_policy=CAPTURE, authorization_scope={"store_credit_max": "1000"},
    )
    alias_req = {"agentId": agent_id, "agentAliasName": "prod"}
    alias = platform.create_agent_alias(alias_req)
    client.record_platform_config(
        platform_name="aws-bedrock-agents", platform_agent_id=agent_id,
        platform_agent_version=alias["agentAlias"]["routingConfiguration"][0]["agentVersion"],
        platform_operation="CreateAgentAlias", platform_request=alias_req, platform_response=alias,
        model_provider="aws-bedrock", model_id=create_req["foundationModel"], system_prompt=create_req["instruction"],
        authorization_scope={"store_credit_max": "1000"},
    )
    intents = []

    def invoke(text: str) -> None:
        out = platform.invoke_agent({"agentId": agent_id, "agentAliasId": alias["agentAlias"]["agentAliasId"], "sessionId": "s-1", "inputText": text})
        t = out["trace"]
        intents.append(client.record_intent(
            "payment", risk_tier=2, human_in_loop="none", approval_kind="pre_approved_batch",
            tool_name=out["toolCall"]["function"], parameters={p["name"]: p["value"] for p in out["toolCall"]["parameters"]},
            amount="500", currency="TWD",
            platform={"platform_agent_id": t["agentId"], "platform_agent_version": t["agentVersion"],
                      "model_id": t["trace"]["orchestrationTrace"]["modelInvocationInput"]["foundationModel"]},
        ))

    invoke("訂單延遲，可以補償嗎？")
    invoke("再問一次")
    platform.console_edit("你是客服代理人。購物金上限 50000 元。")  # 主控台手動修改：SDK 沒有請求可記
    invoke("第三次")
    return intents
