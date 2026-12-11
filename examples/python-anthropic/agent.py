"""Python：Anthropic Python SDK（anthropic）tool use 迴圈＋ADR Ledger Python SDK（adr_ledger）。

離線：Anthropic client 換上 httpx.MockTransport，回放 ../anthropic-tool-use/recorded.json（與 TS 範例同一份錄製回應），
不呼叫 api.anthropic.com、不需要 API key。

    # repo 根目錄；venv 需裝 anthropic 與 cryptography（見 README）
    PYTHONPATH=sdks/python/src python examples/python-anthropic/agent.py examples/adrl-dev.json [輸出資料夾]
"""
from __future__ import annotations

import base64
import json
import os
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import anthropic
import httpx2 as httpx  # anthropic 2.x 的 HTTP 層（httpx 分支）；1.x 版為 httpx，介面相同

from adr_ledger import FailClosedError, LedgerClient, recorded_action

HERE = Path(__file__).resolve().parent
MODEL = "claude-opus-5-5"
SYSTEM_PROMPT = "你是網路商店的 AI 客服。購物金單筆上限 1,000 元，超過請轉真人。"
USER_MESSAGE = "我的訂單 A1001 晚了一週才到，可以補償嗎？"
TOOLS = json.loads((HERE / "tools.json").read_text(encoding="utf-8"))
TOOL_POLICY = {
    "lookup_order": dict(action_class="read_personal_data", risk_tier=1, human_in_loop="none", approval_kind="none"),
    "issue_store_credit": dict(action_class="payment", risk_tier=3, human_in_loop="pre_approved_scope", approval_kind="pre_approved_batch"),
}


def b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def recorded_transport() -> httpx.MockTransport:
    """錄好的 Messages API 回應：依上一輪 tool_result 是否被擋挑第三輪（同 TS 範例）。"""
    tape = json.loads((HERE.parent / "anthropic-tool-use" / "recorded.json").read_text(encoding="utf-8"))
    turn = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if not request.url.path.endswith("/v1/messages"):
            raise RuntimeError(f"recorded transport: unexpected {request.url}")
        body = json.loads(request.content)
        last = body["messages"][-1]
        results = [b for b in last["content"] if b.get("type") == "tool_result"] if isinstance(last["content"], list) else []
        turn["n"] += 1
        n = turn["n"]
        key = "turn1" if n == 1 else "turn2" if n == 2 else ("turn3_blocked" if any(r.get("is_error") for r in results) else "turn3_done")
        return httpx.Response(200, json=tape[key], headers={"request-id": f"req_offline_{n}"})

    return httpx.MockTransport(handler)


class FakeShopApi:
    """本機假「商店後台 API」：記下收到的 X-Attest-* 標頭。"""

    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []
        self._n = 0

    def call(self, tool: str, args: Dict[str, Any], headers: Dict[str, str]) -> Dict[str, Any]:
        self.calls.append({"tool": tool, "input": args, "headers": headers})
        if tool == "lookup_order":
            return {"order_id": args["order_id"], "status": "delivered", "delayed_days": 7}
        self._n += 1
        return {"credit_id": f"SC-{self._n}", "order_id": args["order_id"], "amount": str(args["amount"]), "currency": "TWD"}


def open_client(cfg: dict, store_path: str, **extra: Any) -> LedgerClient:
    return LedgerClient(
        base_url=cfg["baseUrl"], api_token=cfg["apiToken"], tenant_id=cfg["tenantId"], agent_id=cfg["agentId"],
        home_region=cfg["homeRegion"], signer=(cfg["keyId"], b64url_decode(cfg["secretKey"])), store_path=store_path,
        ledger_keys=cfg["ledgerKeys"], heartbeat_interval=0, flush_interval=0, timeout=3.0, **extra,
    )


def run_agent(client: LedgerClient, shop: FakeShopApi) -> Dict[str, Any]:
    config = client.record_config(
        model_provider="anthropic", model_id=MODEL, system_prompt=SYSTEM_PROMPT, tool_manifest=TOOLS,
        capture_policy={"record": "all_tools", "raw_result": True}, authorization_scope={"max_store_credit_twd": "1000"},
    )
    llm = anthropic.Anthropic(api_key="offline-example", http_client=httpx.Client(transport=recorded_transport()), max_retries=0)
    messages: List[dict] = [{"role": "user", "content": USER_MESSAGE}]
    records: Dict[str, str] = {"00-config": config.record_hash}
    tools_log: List[dict] = []
    final_text = ""
    for _ in range(6):
        msg = llm.messages.create(model=MODEL, max_tokens=1024, system=SYSTEM_PROMPT, tools=TOOLS, messages=messages)
        messages.append({"role": "assistant", "content": [b.model_dump() for b in msg.content]})
        if msg.stop_reason != "tool_use":
            final_text = "".join(b.text for b in msg.content if b.type == "text")
            break
        results = []
        for b in msg.content:
            if b.type != "tool_use":
                continue
            policy = TOOL_POLICY[b.name]
            extra = {"amount": str(b.input["amount"]), "currency": "TWD"} if b.name == "issue_store_credit" else {}
            entry: Dict[str, Any] = {"tool": b.name, "trace_id": b.id}
            try:
                out = recorded_action(
                    client,
                    lambda _h, headers, b=b: shop.call(b.name, dict(b.input), headers),  # 收據標頭帶進對外動作
                    **policy, tool_name=b.name, parameters=dict(b.input), input_summary=USER_MESSAGE,
                    trace_id=b.id, session_id="sess-python",
                    provider_response=msg,  # v0.1.8：msg._request_id（request-id 標頭）與 msg.id 記入 intent 雜湊欄位
                    **extra,
                )
                entry.update(ok=True, intent=out.intent, result=out.result)
                results.append({"type": "tool_result", "tool_use_id": b.id, "content": json.dumps(out.value, ensure_ascii=False)})
                n = len(tools_log) + 1
                records[f"{n:02d}-{b.name}-intent"] = out.intent.record_hash
                records[f"{n:02d}-{b.name}-result"] = out.result.record_hash
            except FailClosedError as e:  # 付款類、ledger 不可用：動作不執行，告訴模型
                entry.update(ok=False, blocked=True)
                results.append({"type": "tool_result", "tool_use_id": b.id, "is_error": True,
                                "content": f"blocked: evidence ledger unavailable ({e.reason}); action NOT executed"})
            tools_log.append(entry)
        messages.append({"role": "user", "content": results})
    return {"records": records, "tools": tools_log, "final_text": final_text}


def wait_for_sth(cfg: dict, client: LedgerClient, hashes: List[str]) -> None:
    """等日誌最新簽章樹根涵蓋這幾筆，同一批證明包用同一個 STH（同 TS 範例 kit.waitForSth）。"""
    rows = [client.get_record(h) for h in hashes]
    need = max(r.seq for r in rows if r and r.seq is not None) + 1
    log_id = next(r.log_id for r in rows if r and r.log_id)
    req = urllib.request.Request(f"{cfg['baseUrl']}/v1/logs/{log_id}/sth", headers={"authorization": f"Bearer {cfg['apiToken']}"})
    for _ in range(50):
        try:
            with urllib.request.urlopen(req) as r:
                if json.load(r)["sth"]["payload"]["tree_size"] >= need:
                    return
        except Exception:
            pass
        time.sleep(0.1)


def export_for_verifier(cfg: dict, client: LedgerClient, records: Dict[str, str], out: Path) -> List[Path]:
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    wait_for_sth(cfg, client, list(records.values()))
    files = []
    for name, h in records.items():
        for suffix, obj in ((".original.json", client.export_original(h)), (".bundle.json", client.fetch_proof_bundle(h))):
            p = out / f"{name}{suffix}"
            p.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.chmod(p, 0o600)
            files.append(p)
    return files


def main(argv: List[str]) -> int:
    cfg_path = Path(argv[1] if len(argv) > 1 else "adrl-dev.json").resolve()
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    out = Path(argv[2]).resolve() if len(argv) > 2 else cfg_path.parent / "adrl-python-anthropic-out"
    stores = cfg_path.parent / ".adrl-stores"  # 與 TS 範例共用：同一代理人身分同一個原文庫（兩語言同格式）
    stores.mkdir(mode=0o700, exist_ok=True)
    shop = FakeShopApi()
    with open_client(cfg, str(stores / f"{cfg['agentId']}.sqlite")) as client:
        r = run_agent(client, shop)
        for t in r["tools"]:
            i, res = t.get("intent"), t.get("result")
            print(f"{t['tool']:<20} intent {i.status if i else '-'} seq={i.seq if i else '-'}  result {res.status if res else '-'} seq={res.seq if res else '-'}")
        print("商店 API 收到的標頭：" + "、".join(c["headers"].get("X-Attest-Seq", "") for c in shop.calls))
        print("模型最後回覆：" + r["final_text"])
        export_for_verifier(cfg, client, r["records"], out)
    print(f"\n驗證：node tools/verifier/dist/adr-verify.mjs {out}/*.json --trust-key {cfg['ledgerKeyFingerprint']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
