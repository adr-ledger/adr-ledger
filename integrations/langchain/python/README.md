# adr-ledger-langchain（Python）

LangChain（Python，`langchain-core` 1.x）接 ADR Ledger 的外掛，與 npm 套件 `@adr-ledger/langchain` 同名同語意。技術預覽，**尚未發布到 PyPI**。模組名 `adr_ledger_langchain`，相依 `adr-ledger-sdk`（模組 `adr_ledger`）與 `langchain-core`。

| | `with_adr_ledger`／`wrap_tools`（工具包裝，會擋） | `AdrLedgerCallbackHandler`（callback，只觀察） |
|---|---|---|
| 記錄 | intent（動作前，同步收據）→ 執行 → result | on_tool_start／end／error 記 intent／result |
| ADR Ledger 連不到 | fail-closed 類別（付款、刪除）**不執行**，回給模型 `blocked: …` | 擋不下，工具照樣執行，紀錄入佇列 |
| 收據標頭 | 工具函式宣告 `config: RunnableConfig`，以 `attest_headers_from(config)` 取得 | 沒有 |

callback 無法阻止工具執行，所以 `AdrLedgerCallbackHandler` 要求 `LedgerClient` 對所列工具的 `action_class` 都是 fail-open（例：`LedgerClient(..., fail_policy={"payment": "open"})`），否則建構時 `ValueError`。

```python
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from adr_ledger import LedgerClient
from adr_ledger_langchain import wrap_tools, attest_headers_from, AdrLedgerCallbackHandler

client = LedgerClient(base_url=..., api_token=..., tenant_id=..., agent_id=..., home_region="tw", signer=(key_id, sk), store_path="originals.sqlite")
POLICIES = {
    "lookup_order": dict(action_class="read_personal_data", risk_tier=1, human_in_loop="none", approval_kind="none"),
    "issue_store_credit": dict(action_class="payment", risk_tier=3, human_in_loop="pre_approved_scope", approval_kind="pre_approved_batch",
                               intent=lambda a: {"amount": str(a["amount"]), "currency": "TWD"}),
}

@tool
def issue_store_credit(order_id: str, amount: str, reason: str, config: RunnableConfig) -> dict:
    """發放購物金"""
    return shop_api.issue_credit(order_id, amount, headers=attest_headers_from(config))  # X-Attest-Seq

tools = wrap_tools([lookup_order, issue_store_credit], client, POLICIES, session_id="sess-1")
model.bind_tools(tools)   # 或交給 ToolNode／create_agent

# 只觀察：
observer = LedgerClient(..., fail_policy={"payment": "open"})
agent.invoke(inputs, config={"callbacks": [AdrLedgerCallbackHandler(observer, POLICIES)]})
```

- `trace_id`＝tool call id（以 `ToolCall` 呼叫時）。包裝回傳原工具的 `model_copy()`：同類別、同名、同 `args_schema`；原工具不受影響。
- 非同步工具（`ainvoke`）亦支援；Python SDK 為同步，記錄時於事件迴圈中同步送出（每筆一次 HTTP，逾時依 `LedgerClient(timeout=…)`）。
- 工具本身丟錯：result 記 `failure`，例外照樣往外丟。

## 安裝（未發布）

```bash
pip install /path/to/adr-ledger/sdks/python /path/to/adr-ledger/integrations/langchain/python
```

## 測試

```bash
python -m venv ~/.cache/adr-ledger/venv-langchain
~/.cache/adr-ledger/venv-langchain/bin/pip install -r sdks/python/requirements-test.lock 'langchain-core>=1,<2'
~/.cache/adr-ledger/venv-langchain/bin/python -m pytest -q integrations/langchain/python/tests
```

測試沿用 `sdks/python/tests` 的假 ADR Ledger（Node，真 Ed25519 收據、可注入停機）；`node examples/run-tests.mjs` 也會跑這組（找不到 venv 時印 SKIP；`ADRL_LANGCHAIN_PYTHON` 可指定直譯器）。未裝 langchain-core 時整組略過並印原因。

---

**English.** `adr-ledger-langchain` (module `adr_ledger_langchain`) is the Python counterpart of `@adr-ledger/langchain`: `with_adr_ledger` / `wrap_tools` wrap a LangChain tool so each call records an intent (synchronous receipt, headers available via `attest_headers_from(config)`), runs the tool and records the result, blocking fail-closed classes when the ledger is unreachable; `AdrLedgerCallbackHandler` records from callbacks but cannot block, so it requires a fail-open client. Technical preview, **not published to PyPI** — install from a local path. Apache-2.0.
