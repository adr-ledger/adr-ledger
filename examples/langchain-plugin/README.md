# LangChain 外掛（@adr-ledger/langchain）

與 [`langgraph/`](../langgraph/) 同一個 `StateGraph`＋`ToolNode` 工具迴圈，差別是記錄不寫在工具裡，而是用外掛 [`integrations/langchain`](../../integrations/langchain/)：

- `--mode wrapper`（預設）：`wrapTools(tools, client, POLICIES)`；intent 先同步取得收據，工具以 `attestHeadersFrom(config)` 把 `X-Attest-Seq` 帶進商店 API；ledger 連不到時付款被擋。
- `--mode callback`：`new AdrLedgerCallbackHandler(client, POLICIES)` 放進 `graph.invoke(…, { callbacks })`；工具不用包，但只觀察、擋不下、拿不到收據標頭（client 把付款設 fail-open）。

```bash
npx tsx examples/langchain-plugin/agent.ts examples/adrl-dev.json [輸出資料夾] [--mode wrapper|callback]
```

**English.** Same LangGraph loop as `langgraph/`, recorded by the `@adr-ledger/langchain` plugin instead of code inside the tools: `--mode wrapper` (blocks fail-closed tools, passes receipt headers) or `--mode callback` (observe-only).
