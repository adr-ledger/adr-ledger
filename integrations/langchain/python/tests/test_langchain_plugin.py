import asyncio

import pytest
from langchain_core.messages import ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool

from adr_ledger_langchain import AdrLedgerCallbackHandler, attest_headers_from, with_adr_ledger, wrap_tools

POLICIES = {
    "lookup_order": dict(action_class="read_personal_data", risk_tier=1, human_in_loop="none", approval_kind="none"),
    "issue_store_credit": dict(action_class="payment", risk_tier=3, human_in_loop="pre_approved_scope", approval_kind="pre_approved_batch",
                               intent=lambda a: {"amount": str(a["amount"]), "currency": "TWD"}),
}


def make_tools(calls):
    @tool
    def lookup_order(order_id: str, config: RunnableConfig) -> dict:
        """查詢訂單狀態"""
        calls.append(("lookup_order", attest_headers_from(config)))
        return {"order_id": order_id, "status": "delivered"}

    @tool
    def issue_store_credit(order_id: str, amount: str, reason: str, config: RunnableConfig) -> dict:
        """發放購物金"""
        calls.append(("issue_store_credit", attest_headers_from(config)))
        return {"credit_id": "SC-1", "amount": amount}

    @tool
    async def issue_store_credit_async(order_id: str, amount: str, reason: str, config: RunnableConfig) -> dict:
        """發放購物金（非同步）"""
        calls.append(("issue_store_credit_async", attest_headers_from(config)))
        return {"credit_id": "SC-2", "amount": amount}

    return lookup_order, issue_store_credit, issue_store_credit_async


def call(name, args, cid):
    return {"type": "tool_call", "id": cid, "name": name, "args": args}


def test_wrapper_records_and_passes_receipt_headers(env):
    c = env.configured()
    calls, events = [], []
    lookup, credit, _ = make_tools(calls)
    wl, wc = wrap_tools([lookup, credit], c, POLICIES, session_id="s1", on_record=events.append)
    assert wl.name == "lookup_order" and type(wl) is type(lookup) and wc.args == credit.args
    m1 = wl.invoke(call("lookup_order", {"order_id": "A1001"}, "call_1"))
    m2 = wc.invoke(call("issue_store_credit", {"order_id": "A1001", "amount": "500", "reason": "delay"}, "call_2"))
    assert isinstance(m1, ToolMessage) and m1.tool_call_id == "call_1" and "delivered" in m1.content
    assert [e.intent.status for e in events] == ["submitted", "submitted"] and [e.result.status for e in events] == ["submitted", "submitted"]
    log = env.tenant["log_id"]
    assert [h["X-Attest-Seq"] for _, h in calls] == [f"{log}/{e.intent.seq}" for e in events]
    intent = c.export_original(events[1].intent.record_hash)["record"]
    assert intent["tool_name"] == "issue_store_credit" and intent["action_class"] == "payment" and intent["trace_id"] == "call_2"
    assert intent["amount"] == "500" and intent["currency"] == "TWD" and intent["session_id"] == "s1"
    res = c.export_original(events[1].result.record_hash)["record"]
    assert res["result_status"] == "success" and res["trace_id"] == "call_2"
    assert "SC-1" in m2.content
    # 原工具不受影響（沒被記錄）
    credit.invoke({"order_id": "A1", "amount": "1", "reason": "x"})
    assert len(env.entries()) == 5  # config + 2×(intent, result)


def test_wrapper_fail_closed_blocks_payment(env):
    c = env.configured()
    calls, events = [], []
    lookup, credit, _ = make_tools(calls)
    wl, wc = wrap_tools([lookup, credit], c, POLICIES, on_record=events.append)
    env.ctl("POST", "/down")
    m1 = wl.invoke(call("lookup_order", {"order_id": "A1001"}, "c1"))
    m2 = wc.invoke(call("issue_store_credit", {"order_id": "A1001", "amount": "500", "reason": "d"}, "c2"))
    assert [n for n, _ in calls] == ["lookup_order"]  # 付款沒執行
    assert "delivered" in m1.content and m2.content.startswith("blocked:")
    assert events[0].intent.status == "queued" and events[1].blocked is not None and events[1].blocked.reason == "unavailable"
    assert c.export_original(events[1].result.record_hash)["record"]["result_status"] == "not_executed"


def test_wrapper_tool_error_records_failure(env):
    c = env.configured()

    @tool
    def lookup_order(order_id: str) -> str:
        """壞掉的查詢"""
        raise RuntimeError("db down")

    w = with_adr_ledger(lookup_order, c, POLICIES["lookup_order"])
    with pytest.raises(RuntimeError):
        w.invoke(call("lookup_order", {"order_id": "A"}, "c9"))
    last = env.entries()[-1]["record"]
    assert last["phase"] == "result" and c.export_original(last["record_hash"])["record"]["error"] == "db down"


def test_wrapper_async(env):
    c = env.configured()
    calls, events = [], []
    _, _, acredit = make_tools(calls)
    w = with_adr_ledger(acredit, c, POLICIES["issue_store_credit"], on_record=events.append)
    m = asyncio.run(w.ainvoke(call("issue_store_credit_async", {"order_id": "A", "amount": "500", "reason": "d"}, "ac1")))
    assert "SC-2" in m.content and events[0].result.status == "submitted"
    assert calls[0][1]["X-Attest-Seq"] == f"{env.tenant['log_id']}/{events[0].intent.seq}"
    env.ctl("POST", "/down")
    m2 = asyncio.run(w.ainvoke(call("issue_store_credit_async", {"order_id": "A", "amount": "500", "reason": "d"}, "ac2")))
    assert m2.content.startswith("blocked:") and len(calls) == 1


def test_callback_requires_fail_open(env):
    c = env.configured()
    with pytest.raises(ValueError, match="cannot block"):
        AdrLedgerCallbackHandler(c, POLICIES)


def test_callback_observes_but_cannot_block(env):
    c = env.configured(fail_policy={"payment": "open"})
    calls, events = [], []
    lookup, credit, _ = make_tools(calls)
    h = AdrLedgerCallbackHandler(c, POLICIES, session_id="s2", on_record=events.append)
    lookup.invoke(call("lookup_order", {"order_id": "A1001"}, "cb1"), config={"callbacks": [h]})
    assert events[0].intent.status == "submitted" and events[0].result.status == "submitted"
    intent = c.export_original(events[0].intent.record_hash)["record"]
    assert intent["trace_id"] == "cb1" and intent["parameters"] == {"order_id": "A1001"}
    assert calls[0][1] == {}  # callback 拿不到收據標頭
    env.ctl("POST", "/down")
    credit.invoke(call("issue_store_credit", {"order_id": "A1001", "amount": "500", "reason": "d"}, "cb2"), config={"callbacks": [h]})
    assert [n for n, _ in calls] == ["lookup_order", "issue_store_credit"]  # 付款照樣執行：callback 擋不下
    assert events[1].intent.status == "queued" and events[1].result.status == "queued" and not h.errors
