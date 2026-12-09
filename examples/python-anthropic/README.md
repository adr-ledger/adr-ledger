# Python：Anthropic Python SDK＋adr_ledger

`anthropic` 2.18.0（真套件）＋ADR Ledger Python SDK（`sdks/python`，`adr_ledger`）。與 TS 範例同一個情境、同一份錄製回應（`../anthropic-tool-use/recorded.json`）、同一份工具清單（`tools.json`，測試比對與 TS 相同）。每個 `tool_use` 用 `recorded_action(client, run, **intent)` 記錄；`FailClosedError` 時回 `is_error` 的 tool_result。

離線方式：`anthropic.Anthropic(http_client=httpx2.Client(transport=httpx2.MockTransport(...)))` 回放錄製回應（anthropic 2.x 的 HTTP 層是 `httpx2`；1.x 為 `httpx`，介面相同）。

```bash
python3 -m venv ~/.cache/adr-ledger/venv-examples
~/.cache/adr-ledger/venv-examples/bin/pip install -r examples/python-anthropic/requirements.txt
PYTHONPATH=sdks/python/src ~/.cache/adr-ledger/venv-examples/bin/python examples/python-anthropic/agent.py examples/adrl-dev.json
```

原文庫與 TS 範例共用 `examples/.adrl-stores/<agent_id>.sqlite`（兩語言同一格式 `adr-ledger-store/1`），同一代理人身分的鏈頭接續。範例測試以 `ADRL_EXAMPLES_PYTHON`（預設上面的 venv）執行；找不到時 `SKIP`。

**English.** The same scenario in Python: the real `anthropic` SDK with recorded responses replayed through `httpx2.MockTransport`, and `adr_ledger.recorded_action` around each tool call. The local store format is shared with the TypeScript SDK.
