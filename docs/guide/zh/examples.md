---
title: 框架接入範例
nav: 框架接入範例
description: OpenAI Agents SDK、Anthropic SDK tool use、LangGraph、MCP（client 端與 server 端）、純 HTTP（curl）與 Python 的 ADR Ledger 接入範例；全部離線、以錄好的模型回應執行，附測試。
group: integrate
order: 60
lede: 每個框架只有一個接點：在「工具真正被執行」的地方，前後各記一筆。範例全部離線——用真的框架套件，但模型回應是錄好的，不呼叫任何外部 API、不需要 API key。
---

## 共同情境 {#scenario}

網路商店的 AI 客服收到「訂單晚了一週，可以補償嗎？」，模型依序呼叫兩個工具：

| 工具 | 動作類別 | 服務不可用時 |
|---|---|---|
| `lookup_order`（查訂單） | `read_personal_data` | fail-open：照查，紀錄排隊、事後補送 |
| `issue_store_credit`（發 500 元購物金） | `payment` | fail-closed：**擋下不發**，模型改口轉真人 |

每次工具呼叫都是：動作前紀錄（同步拿到收據）→ 把收據編號以 `X-Attest-Seq` 標頭帶進對外請求（範例裡的「商店後台 API」會記下收到的標頭）→ 執行工具 → 動作後紀錄。最後匯出原文包與證明包，交驗證器離線比對。

## 範例一覽 {#list}

所有指令在 repo 根目錄執行，先依[快速上手](quickstart.md)啟動本機 ledger（`npm run dev-ledger --prefix examples`），並安裝範例用的框架套件：

```bash
npm ci --prefix examples
```

| 框架 | 套件 | 模型怎麼模擬 |
|---|---|---|
| Anthropic SDK tool use | `@anthropic-ai/sdk` 1.18.0（真套件） | Messages API 錄製回應，經 `fetch` 選項回放 |
| OpenAI Agents SDK | `@openai/agents` 0.23.1、`openai` 7.71.0（真套件） | Chat Completions 錄製回應，經 `fetch` 選項回放；關閉 tracing |
| LangGraph | `@langchain/langgraph` 1.7.7、`@langchain/core` 1.5.3（真套件） | model 節點回傳預錄的 `AIMessage`＋`tool_calls`；工具走真的 `ToolNode` |
| MCP（server 端／client 端） | `@modelcontextprotocol/sdk`、`@adr-ledger/mcp-interceptor` | 照腳本的 tool_use；client 與 server 以記憶體內傳輸相連 |
| 純 HTTP（curl） | 只用 `@adr-ledger/core` 做本地雜湊與簽章 | 不需要模型 |
| Python（Anthropic Python SDK） | `anthropic` 2.18.0（真套件）＋`adr_ledger` | 同一份錄製回應，經 httpx 的 MockTransport 回放 |
| 高風險動作逐筆確認（AI 訂票代理人） | `@adr-ledger/sdk` `requireConfirmation` | 照腳本的 tool_use；使用者以 `--answer yes\|no\|edited\|timeout` 模擬 |

```bash 執行（repo 根目錄；第二個參數可指定輸出資料夾）
npx tsx examples/anthropic-tool-use/agent.ts examples/adrl-dev.json
npx tsx examples/openai-agents/agent.ts examples/adrl-dev.json
npx tsx examples/langgraph/agent.ts examples/adrl-dev.json
npx tsx examples/mcp/agent.ts examples/adrl-dev.json --mode server  # 或 --mode client
bash examples/http-curl/run.sh examples/adrl-dev.json
PYTHONPATH=sdks/python/src python examples/python-anthropic/agent.py examples/adrl-dev.json
npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json --answer yes   # 或 no、edited、timeout
```

每個範例跑完會印出驗證指令；輸出在 `examples/adrl-<名稱>-out/`。各資料夾另有 README。

## 接點長什麼樣 {#hook}

範例共用一個函式 `recordTool()`（`examples/_shared/shop.ts`），本質就是 SDK 的 `recordedAction`：

```ts
try {
  const r = await recordedAction(client,
    { ...TOOL_POLICY[name],                 // 這個工具的 action_class、risk_tier、human_in_loop、approval_kind
      tool_name: name, parameters: input,
      trace_id: toolCallId,                 // 模型的 tool call id：動作前後與 MCP 攔截器都用同一個
      session_id, input_summary: userText },
    (_intent, attestHeaders) => shop.call(name, input, attestHeaders));
  return JSON.stringify(r.value);
} catch (e) {
  if (e instanceof FailClosedError)
    return 'blocked: evidence ledger unavailable; action NOT executed - tell the customer a human will follow up';
  throw e;
}
```

各框架只差在「從哪裡拿到工具名稱、參數與 tool call id」：

| 框架 | 掛在哪裡 | tool call id 從哪來 |
|---|---|---|
| Anthropic | 處理 `tool_use` 區塊、回 `tool_result` 的迴圈 | `block.id` |
| OpenAI Agents SDK | `tool({ execute })` 內 | `execute` 第三個參數 `details.toolCall.callId` |
| LangGraph | `@langchain/core` 的 `tool()` 函式內，由 `ToolNode` 呼叫 | `config.toolCall.id` |
| MCP | 代理人端照上式記錄；攔截器另掛在 server（`interceptServer`）或 client（`interceptClient`） | 放進 `_meta["dev.adr-ledger/trace_id"]`，兩路對帳靠它 |
| 純 HTTP | 你的程式在呼叫工具前後自己送 | 自行指定 |

被擋下時回給模型一段明確文字，模型就會改口（例如「我先請真人同事處理」），不會假裝已完成。

## OpenAI Agents SDK {#openai}

```ts
const tools = TOOLS.map((t) => tool({
  name: t.name, description: t.description, parameters: t.input_schema, strict: true,
  execute: async (input, _ctx, details) => (await recordTool(client, shop, log, {
    tool: t.name, input, traceId: details?.toolCall?.callId, sessionId: 'sess-openai-agents', userText: USER_MESSAGE,
  })).content,
}));
const agent = new Agent({ name: 'shop-support', instructions: SYSTEM_PROMPT, model: MODEL, tools });
```

接真的模型：把 `new OpenAI({ fetch: recordedOpenAIFetch() })` 換成 `new OpenAI()`，並視需要移除 `setTracingDisabled(true)`。記錄的程式碼不用改。

## Anthropic SDK tool use {#anthropic}

迴圈：呼叫 `messages.create` → 對每個 `tool_use` 區塊呼叫 `recordTool`（`traceId: block.id`）→ 把結果包成 `tool_result` 送回 → 直到 `stop_reason` 不是 `tool_use`。接真的模型：`new Anthropic({ fetch: recordedAnthropicFetch() })` 換成 `new Anthropic()`。

## LangGraph {#langgraph}

`StateGraph` 的 model 節點與 `ToolNode` 組成標準工具迴圈；記錄放在每個工具的函式裡，`ToolNode` 會把 tool call 放在 `config.toolCall`。接真的模型：model 節點的 `scriptedModel(...)` 換成 `await chatModel.bindTools(tools).invoke(messages)`。

## MCP {#mcp}

範例同時示範兩條記錄管道：代理人自己的 SDK 紀錄（帶對帳標記），加上 [MCP 攔截器](mcp.md)在工具伺服器（`--mode server`）或代理人的 MCP client（`--mode client`）另記一份，用另一個代理人身分與金鑰。跑完後 ADR Ledger 端的對帳報表兩路皆為 `paired`。攔截器連不到 ledger 時，付款工具被攔截器擋下（JSON-RPC `-32050`）。

## 純 HTTP（curl） {#http}

給沒有 SDK 的語言參考。本地的組紀錄、加鹽雜湊與簽章由一支小工具 `adrl-http.ts` 處理（照它的邏輯實作即可），傳輸全部是 curl：

```bash
curl -X POST "$BASE/v1/records" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' --data-binary @1-config.envelope.json   # 201 新收據／200 重送取回原收據
curl -H "authorization: Bearer $TOKEN" "$BASE/v1/logs/$LOG/sth"                 # 最新簽章樹根
curl -H "authorization: Bearer $TOKEN" "$BASE/v1/logs/$LOG/entries/$SEQ"        # 日誌項目
curl -H "authorization: Bearer $TOKEN" "$BASE/v1/logs/$LOG/proof/inclusion?seq=$SEQ"
curl "$BASE/v1/keys"                                                            # 日誌公鑰（快照，是否屬於 ADR Ledger 以指紋比對為準）
```

重送同一份信封會得到 HTTP 200 與同一張收據。各端點細節見 [REST API](api.md)。

## Python {#python}

`examples/python-anthropic/agent.py` 用 Anthropic Python SDK 與 `adr_ledger`，情境與 TypeScript 版相同、工具清單一致。需要已安裝 `anthropic` 的 Python 環境。

## 測試 {#tests}

```bash
node examples/run-tests.mjs        # 或 npm test --prefix examples
```

測試自己起一個本機 ledger（隨機埠），每個範例用新的代理人身分跑一次，逐項印 `PASS`／`FAIL`，涵蓋：

- 送件成功：設定與每筆動作前、動作後紀錄皆 `submitted`、有 `seq`；商店 API 收到的 `X-Attest-Seq` 等於動作前紀錄的收據
- 驗證器結論「一致」（結束碼 0）；竄改一份原文 → 「不一致」（結束碼 1）
- ledger 連不到：查訂單照做並排隊、發購物金被擋（商店 API 沒收到）、模型改口轉真人；恢復後依原順序補送、標示補送，驗證一致
- MCP：攔截器在 ledger 連不到時擋下付款工具；兩路對帳皆 `paired`
- curl 重送同一份信封得到同一張收據
- 全程沒有對 127.0.0.1 以外的連線
