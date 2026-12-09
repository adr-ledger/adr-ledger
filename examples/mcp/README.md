# MCP：client 端與 server 端

代理人透過 MCP 呼叫商店工具伺服器（`lookup_order`、`issue_store_credit`），同一個呼叫由**兩條寫入路徑**各記一次：

1. 代理人自己的 SDK：`recordIntent`／`recordResult`，帶 `reconcile_tag`（`withReconcile(...)`）
2. MCP 攔截器（`@adr-ledger/mcp-interceptor`）：另一個代理人身分（`adrl-dev.json` 的 `interceptor`，`writer_kind=mcp_interceptor`）、另一把金鑰、另一個原文庫

| `--mode` | 攔截器掛在 | 函式 |
|---|---|---|
| `server`（預設） | 工具伺服器 | `interceptServer(mcpServer, ic)` |
| `client` | 代理人的 MCP client | `interceptClient(client, ic)` |

代理人把模型的 `tool_use.id` 放進 `_meta["dev.adr-ledger/trace_id"]`（`TRACE_META_KEY`），攔截器就用同一個 trace；ADR Ledger 端對帳報表（`GET /v1/reconcile/report`）兩路皆 `paired`。收據標頭放在 `_meta["dev.adr-ledger/attest"]`（本範例慣例），工具伺服器再帶進對外的商店 API。

付款類工具在攔截器記不進 ledger 時被擋下：JSON-RPC 錯誤 `-32050`（`data.adr_ledger = "blocked"`），工具沒有執行；代理人 SDK 記 result `not_executed`。攔截器與代理人同在被稽核方環境，獨立性有限：兩路一致只表示兩條路徑看到同一件事，不證明所有動作都有紀錄（見 `packages/mcp-interceptor/README.md`）。

離線方式：MCP client／server 以 `InMemoryTransport` 在同一行程內相連；模型為照腳本的 tool_use。

```bash
npx tsx examples/mcp/agent.ts examples/adrl-dev.json --mode server
npx tsx examples/mcp/agent.ts examples/adrl-dev.json --mode client
```

**English.** One MCP call, two write paths: the agent's own SDK records (with `reconcile_tag`) and the MCP interceptor records again under its own agent identity, key and store — mounted either on the tool server (`interceptServer`, `--mode server`) or on the agent's MCP client (`interceptClient`, `--mode client`). The trace id travels in `_meta`, so the ledger's reconcile report pairs both paths. A payment tool is blocked with JSON-RPC `-32050` when the interceptor cannot record it.
