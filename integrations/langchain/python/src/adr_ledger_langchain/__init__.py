"""adr-ledger-langchain：LangChain（Python，langchain-core 1.x）接 ADR Ledger。與 npm 套件 @adr-ledger/langchain 同名同語意。

- ``with_adr_ledger(tool, client, policy)`` ／ ``wrap_tools(tools, client, policies)``：工具包裝（**會擋**）。動作前記 intent、
  同步取得收據 → 執行原工具（RunnableConfig 的 ``configurable["adr_attest_headers"]`` 帶收據標頭）→ 記 result。
  fail-closed 類別（預設付款等）在 ADR Ledger 不可用時**不執行**工具。trace_id ＝ 模型的 tool_call id。
- ``AdrLedgerCallbackHandler(client, policies)``：callback handler（**只觀察、不能擋**）。從 on_tool_start／end／error 記
  intent／result；工具照樣執行、拿不到收據標頭。LedgerClient 對所列工具的 action_class 必須是 fail-open，否則建構時報錯。

Python SDK（adr_ledger）是同步的：非同步工具（ainvoke）於事件迴圈中同步呼叫 SDK（每筆一次 HTTP，逾時依 LedgerClient 設定）。
"""
from __future__ import annotations

import inspect
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Optional
from uuid import UUID

from adr_ledger import FailClosedError, LedgerClient, recorded_action
from adr_ledger.client import RecordHandle
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import BaseTool

__all__ = [
    "ATTEST_HEADERS_KEY", "INTENT_KEY", "TOOL_CALL_ID_KEY", "AdrLedgerCallbackHandler", "RecordEvent", "ToolPolicy",
    "attest_headers_from", "intent_from", "with_adr_ledger", "wrap_tools",
]
__version__ = "0.1.0rc0"

ATTEST_HEADERS_KEY = "adr_attest_headers"
INTENT_KEY = "adr_intent"
TOOL_CALL_ID_KEY = "adr_tool_call_id"

#: 工具的明文分類：{"action_class", "risk_tier", "human_in_loop", "approval_kind"[, "error_correction_offered"]}，
#: 另可給 "intent": callable(args) -> dict，由工具參數補 amount、currency、counterparty 等欄位。
ToolPolicy = Mapping[str, Any]
_CLASS_KEYS = ("action_class", "risk_tier", "human_in_loop", "approval_kind", "error_correction_offered")


@dataclass
class RecordEvent:
    tool: str
    trace_id: Optional[str]
    intent: Optional[RecordHandle] = None
    result: Optional[RecordHandle] = None
    blocked: Optional[FailClosedError] = None
    error: Optional[BaseException] = None


def _build_intent(name: str, policy: ToolPolicy, args: Dict[str, Any], trace_id: Optional[str], session_id: Optional[str],
                  input_summary: Any = None) -> Dict[str, Any]:
    out: Dict[str, Any] = {k: policy[k] for k in _CLASS_KEYS if k in policy}
    out.update(tool_name=name, parameters=args)
    if trace_id:
        out["trace_id"] = trace_id
    if session_id:
        out["session_id"] = session_id
    if input_summary is not None:
        out["input_summary"] = input_summary
    mapper = policy.get("intent")
    if mapper:
        out.update(mapper(args))
    return out


def _args_obj(v: Any) -> Dict[str, Any]:
    if isinstance(v, dict):
        return dict(v)
    if isinstance(v, str):
        import json
        try:
            j = json.loads(v)
            if isinstance(j, dict):
                return j
        except ValueError:
            pass
    return {"input": v}


def attest_headers_from(config: Optional[Mapping[str, Any]]) -> Dict[str, str]:
    """工具函式內（宣告 ``config: RunnableConfig`` 參數）取得要帶給對方的 X-Attest-* 標頭。"""
    c = ((config or {}).get("configurable") or {}).get(ATTEST_HEADERS_KEY)
    return dict(c) if c else {}


def intent_from(config: Optional[Mapping[str, Any]]) -> Optional[RecordHandle]:
    return ((config or {}).get("configurable") or {}).get(INTENT_KEY)


def _with_configurable(config: Optional[Mapping[str, Any]], **extra: Any) -> Dict[str, Any]:
    c = dict(config or {})
    c["configurable"] = {**(c.get("configurable") or {}), **extra}
    return c


def _call_original(fn: Callable[..., Any], args: tuple, kwargs: Dict[str, Any], config: Mapping[str, Any], run_manager: Any) -> Any:
    params = inspect.signature(fn).parameters
    kw = dict(kwargs)
    if "config" in params:
        kw["config"] = config
    if "run_manager" in params:
        kw["run_manager"] = run_manager
    return fn(*args, **kw)


def _default_blocked(e: FailClosedError, _name: str) -> str:
    return f"blocked: evidence ledger unavailable ({e.reason}); action NOT executed — tell the user a human will follow up"


def with_adr_ledger(
    tool: BaseTool,
    client: LedgerClient,
    policy: ToolPolicy,
    *,
    session_id: Optional[str] = None,
    input_summary: Optional[Callable[[Mapping[str, Any]], Any]] = None,
    on_blocked: Optional[Callable[[FailClosedError, str], Any]] = None,
    on_record: Optional[Callable[[RecordEvent], None]] = None,
) -> BaseTool:
    """回傳原工具的副本（同類別、同名、同 schema），只替換執行；可直接交給 bind_tools、ToolNode、create_agent。"""
    if not isinstance(tool, BaseTool):
        raise TypeError("with_adr_ledger: expected a langchain_core BaseTool")
    name = tool.name
    orig_run, orig_arun = tool._run, tool._arun
    w = tool.model_copy()
    blocked_fn = on_blocked or _default_blocked
    cls = type(tool)

    def run(tool_input: Any, *a: Any, **kw: Any) -> Any:  # 把 tool_call_id 放進 config，_run 才拿得到
        kw["config"] = _with_configurable(kw.get("config"), **{TOOL_CALL_ID_KEY: kw.get("tool_call_id")})
        return cls.run(w, tool_input, *a, **kw)

    async def arun(tool_input: Any, *a: Any, **kw: Any) -> Any:
        kw["config"] = _with_configurable(kw.get("config"), **{TOOL_CALL_ID_KEY: kw.get("tool_call_id")})
        return await cls.arun(w, tool_input, *a, **kw)

    def _intent(args: tuple, kwargs: Dict[str, Any], config: Mapping[str, Any]) -> Dict[str, Any]:
        trace_id = ((config or {}).get("configurable") or {}).get(TOOL_CALL_ID_KEY)
        tool_args = dict(kwargs) if kwargs else _args_obj(args[0] if len(args) == 1 else list(args))
        return _build_intent(name, policy, tool_args, trace_id, session_id, input_summary(config) if input_summary else None)

    def _run(*args: Any, config: RunnableConfig, run_manager: Any = None, **kwargs: Any) -> Any:
        intent = _intent(args, kwargs, config)
        trace_id = intent.get("trace_id")
        try:
            r = recorded_action(
                client,
                lambda ih, headers: _call_original(orig_run, args, kwargs, _with_configurable(config, **{ATTEST_HEADERS_KEY: headers, INTENT_KEY: ih}), run_manager),
                **intent,
            )
        except FailClosedError as e:
            if on_record:
                on_record(RecordEvent(name, trace_id, e.handle, e.blocked_result, blocked=e))
            return blocked_fn(e, name)
        except Exception as e:
            if on_record:
                on_record(RecordEvent(name, trace_id, error=e))
            raise
        if on_record:
            on_record(RecordEvent(name, trace_id, r.intent, r.result))
        return r.value

    async def _arun(*args: Any, config: RunnableConfig, run_manager: Any = None, **kwargs: Any) -> Any:
        intent = _intent(args, kwargs, config)
        trace_id = intent.get("trace_id")
        try:
            ih = client.record_intent(**intent)
        except FailClosedError as e:
            if on_record:
                on_record(RecordEvent(name, trace_id, e.handle, e.blocked_result, blocked=e))
            return blocked_fn(e, name)
        try:
            value = await _call_original(orig_arun, args, kwargs, _with_configurable(config, **{ATTEST_HEADERS_KEY: client.attest_headers(ih), INTENT_KEY: ih}), run_manager)
        except Exception as e:
            res = client.record_result(ih, result_status="failure", error=str(e), trace_id=intent.get("trace_id"), session_id=intent.get("session_id"))
            if on_record:
                on_record(RecordEvent(name, trace_id, ih, res, error=e))
            raise
        res = client.record_result(ih, result_status="success", result=value, trace_id=intent.get("trace_id"), session_id=intent.get("session_id"))
        if on_record:
            on_record(RecordEvent(name, trace_id, ih, res))
        return value

    for attr, fn in (("run", run), ("arun", arun), ("_run", _run), ("_arun", _arun)):
        object.__setattr__(w, attr, fn)
    return w


def wrap_tools(tools: List[BaseTool], client: LedgerClient, policies: Mapping[str, ToolPolicy], **opts: Any) -> List[BaseTool]:
    missing = [t.name for t in tools if t.name not in policies]
    if missing:
        raise ValueError(f"wrap_tools: no ToolPolicy for {', '.join(missing)}")
    return [with_adr_ledger(t, client, policies[t.name], **opts) for t in tools]


class AdrLedgerCallbackHandler(BaseCallbackHandler):
    """只觀察、不能擋。run_inline＝True：同一執行緒內、工具執行前寫入 intent。記錄失敗不影響工具（存在 ``errors``）。"""

    raise_error = False
    run_inline = True
    ignore_llm = True
    ignore_chain = True
    ignore_retriever = True
    ignore_chat_model = True

    def __init__(self, client: LedgerClient, policies: Mapping[str, ToolPolicy], *, session_id: Optional[str] = None,
                 on_record: Optional[Callable[[RecordEvent], None]] = None) -> None:
        closed = [(n, p["action_class"]) for n, p in policies.items() if client.fail_mode_for(p["action_class"]) == "closed"]
        if closed:
            classes = sorted({c for _, c in closed})
            raise ValueError(
                "AdrLedgerCallbackHandler only observes and cannot block a tool; these tools are fail-closed in the client's "
                f"fail_policy: {', '.join(f'{n}({c})' for n, c in closed)}. Use with_adr_ledger()/wrap_tools() to block, or open the "
                f"client with fail_policy={{{', '.join(repr(c) + ': ' + repr('open') for c in classes)}}} for observe-only recording."
            )
        self.client = client
        self.policies = policies
        self.session_id = session_id
        self.on_record = on_record
        self.errors: List[BaseException] = []
        self._pending: Dict[UUID, tuple] = {}

    def on_tool_start(self, serialized: Dict[str, Any], input_str: str, *, run_id: UUID, inputs: Optional[Dict[str, Any]] = None,
                      tool_call_id: Optional[str] = None, **kwargs: Any) -> None:
        name = (serialized or {}).get("name") or kwargs.get("name") or "unknown_tool"
        policy = self.policies.get(name)
        if not policy:
            return
        args = dict(inputs) if isinstance(inputs, dict) else _args_obj(input_str)
        try:
            ih = self.client.record_intent(**_build_intent(name, policy, args, tool_call_id, self.session_id))
            self._pending[run_id] = (name, tool_call_id, ih)
        except Exception as e:  # noqa: BLE001 - observe-only
            self.errors.append(e)
            if self.on_record:
                self.on_record(RecordEvent(name, tool_call_id, error=e))

    def _finish(self, run_id: UUID, **result: Any) -> None:
        p = self._pending.pop(run_id, None)
        if not p:
            return
        name, trace_id, ih = p
        try:
            res = self.client.record_result(ih, trace_id=trace_id, session_id=self.session_id, **result)
            if self.on_record:
                self.on_record(RecordEvent(name, trace_id, ih, res))
        except Exception as e:  # noqa: BLE001
            self.errors.append(e)

    def on_tool_end(self, output: Any, *, run_id: UUID, **kwargs: Any) -> None:
        self._finish(run_id, result_status="success", result=getattr(output, "content", output))

    def on_tool_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        self._finish(run_id, result_status="failure", error=str(error))
