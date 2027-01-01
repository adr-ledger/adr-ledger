# @adr-ledger/langchain

LangChain／LangGraph（JavaScript／TypeScript，`@langchain/core` 1.x）接 ADR Ledger 的外掛。技術預覽，**尚未發布到 npm**（見下方「安裝」）。Python 同名套件在 [`python/`](python/)（`adr-ledger-langchain`）。

提供兩種掛法：

| | `withAdrLedger`／`wrapTools`（工具包裝） | `AdrLedgerCallbackHandler`（callback） |
|---|---|---|
| 記錄 | 每次工具呼叫：intent（動作前，同步取得收據）→ 執行 → result | 從 `handleToolStart`／`End`／`Error` 記 intent／result |
| ADR Ledger 連不到時 | 依 SDK `failPolicy`：付款、刪除等 fail-closed 類別**不執行工具**，回給模型「已擋下」；其餘入佇列、事後補送 | **擋不下**：工具照樣執行，紀錄入佇列、事後補送 |
| 收據回寫動作（`X-Attest-Seq`） | 有：工具函式以 `attestHeadersFrom(config)` 取得，帶給對方 API | 沒有 |
| 要改工具嗎 | 不用改工具本身，只在交給 ToolNode／`bindTools` 前包一層 | 不用改，只在 `invoke` 的 `callbacks` 加上 handler |
| 適用 | 自己的工具，特別是付款、寄信、刪除等有後果的動作 | 無法包裝的第三方工具；只需要留紀錄、不需要擋 |

callback 只是 LangChain 的事後通知，本身不能阻止工具執行。為了不留下「記為未執行、實際卻執行了」的紀錄，`AdrLedgerCallbackHandler` 要求 `LedgerClient` 對所列工具的 `action_class` 都是 fail-open，否則建構時直接報錯；要擋，請用工具包裝。

## 用法

```ts
import { tool } from '@langchain/core/tools';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { LedgerClient } from '@adr-ledger/sdk';
import { wrapTools, attestHeadersFrom, AdrLedgerCallbackHandler, type ToolPolicies } from '@adr-ledger/langchain';

const client = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId, homeRegion: 'tw', signer, storePath });

// 每個工具的明文分類（導入方決定一次）；intent() 由參數補金額等欄位（雜湊欄位，ADR Ledger 看不到原值）
const policies: ToolPolicies = {
  lookup_order: { action_class: 'read_personal_data', risk_tier: 1, human_in_loop: 'none', approval_kind: 'none' },
  issue_store_credit: {
    action_class: 'payment', risk_tier: 3, human_in_loop: 'pre_approved_scope', approval_kind: 'pre_approved_batch',
    intent: (a) => ({ amount: String(a.amount), currency: 'TWD' }),
  },
};

const issueStoreCredit = tool(
  async (input, config) => shopApi.issueCredit(input, { headers: attestHeadersFrom(config) }), // X-Attest-Seq／X-Attest-Record
  { name: 'issue_store_credit', description: '發放購物金', schema },
);

// 1) 工具包裝（會擋）
const tools = wrapTools([lookupOrder, issueStoreCredit], client, policies, { sessionId: 'sess-1' });
const toolNode = new ToolNode(tools);            // 或 model.bindTools(tools)、createAgent({ tools })

// 2) callback（只觀察）：client 須把付款設 fail-open
const observer = await LedgerClient.open({ ...opts, failPolicy: { payment: 'open' } });
await graph.invoke(input, { callbacks: [new AdrLedgerCallbackHandler(observer, policies)] });
```

- `trace_id`＝模型的 tool_call id（LangGraph `ToolNode` 放在 `config.toolCall.id`），與 MCP 攔截器、對帳報表同一個鍵。
- 包裝後的工具以 `Object.create(原工具)` 產生：同類別（`instanceof` 成立）、同名、同 schema；輸入驗證、callbacks、`ToolMessage` 組裝都照 LangChain 原本流程。原工具物件不受影響。
- 擋下時預設回傳 `blocked: evidence ledger unavailable (…)` 文字給模型（工具迴圈繼續，模型可改口轉真人）；要讓例外往外丟，傳 `onBlocked: (e) => { throw e; }`。
- 工具本身丟錯：result 記 `failure`（錯誤訊息），例外照樣往外丟。
- 執行期不 import `@langchain/core`（只用型別），所以 `@langchain/core` 是選用 peer dependency；`@adr-ledger/sdk` 為必要 peer dependency。

## 安裝（未發布）

本套件目前不在 npm registry，從 repo 打包安裝：

```bash
# repo 根目錄
npm ci && npm run build:all
npm run build --prefix integrations/langchain && (cd integrations/langchain && npm pack)   # 用根目錄的 typescript → adr-ledger-langchain-0.1.0-preview.1.tgz
# 你的專案
npm install /path/to/adr-ledger-core-*.tgz /path/to/adr-ledger-sdk-*.tgz /path/to/adr-ledger-langchain-0.1.0-preview.1.tgz @langchain/core
```

（`@adr-ledger/core`、`@adr-ledger/sdk` 的 tgz 以 `node scripts/pack-smoke.mjs --out <目錄>` 產生。）

## 測試

離線整合測試在 `examples/`（真 ledger 服務＋拋棄式 embedded PostgreSQL、錄製的模型回應、開源驗證器）：

```bash
npm run build:all && node examples/run-tests.mjs     # 含 langchain-plugin（wrapTools／callback）各項
```

範例程式：[`examples/langchain-plugin/`](../../examples/langchain-plugin/)。

---

**English.** `@adr-ledger/langchain` connects LangChain / LangGraph (JS, `@langchain/core` 1.x) tools to ADR Ledger. Technical preview, **not published to npm** — build and `npm pack` it from this repo. Two ways to attach: `withAdrLedger(tool, client, policy)` / `wrapTools(tools, client, policies)` wraps a tool so every call records an intent before the action (synchronous receipt), runs the tool with the receipt headers available via `attestHeadersFrom(config)`, then records the result; fail-closed classes (payment, delete by default) are **not executed** when the ledger is unreachable and the model gets a `blocked: …` tool message. `AdrLedgerCallbackHandler(client, policies)` records intent/result from LangChain callbacks but **cannot block** a tool or pass receipt headers; it therefore refuses to start unless the client treats every listed action class as fail-open. The trace id is the model's tool-call id. The wrapper does not import `@langchain/core` at runtime (duck typing on `name`/`_call`). Apache-2.0.
