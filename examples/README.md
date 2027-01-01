# ADR Ledger 接入範例

技術預覽。每個範例都能**離線**跑通：模型回應是錄好的（或照腳本產生），不呼叫 OpenAI、Anthropic 或任何外部服務，也不需要 API key。ADR Ledger 本身用本機的開發伺服器（記憶體內的假服務，日誌金鑰為公開的 demo 金鑰，**不具證據力**；正式服務需要 ADR Ledger 帳戶）。

所有範例都是同一個情境：網路商店的 AI 客服收到「訂單晚了一週，可以補償嗎？」，先「查訂單」（讀取個資，ledger 不可用時照做、事後補送），再「發 500 元購物金」（付款，ledger 不可用時**擋下不做**）。差別只在由哪個框架驅動工具迴圈。每次工具呼叫都是：

1. 動作前記 **intent**，同步拿到收據（`seq`）
2. 把收據編號以 `X-Attest-Seq` 標頭帶進對外動作（範例中的「商店後台 API」會記下收到的標頭）
3. 執行工具
4. 動作後記 **result**

最後把原文包與證明包匯出，交給開源驗證器 `adr-verify` 離線比對。

| 資料夾 | 框架 | 套件（examples/package-lock.json） | 模型怎麼模擬 | 執行（repo 根目錄） |
|---|---|---|---|---|
| [`dev-ledger/`](dev-ledger/) | 本機開發用 ADR Ledger | — | — | `npm run dev-ledger --prefix examples` |
| [`quickstart/`](quickstart/) | 只用 SDK（快速上手） | `@adr-ledger/sdk` | 不需要模型 | `npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json` |
| [`anthropic-tool-use/`](anthropic-tool-use/) | Anthropic SDK tool use | `@anthropic-ai/sdk` 1.18.0（真套件） | Messages API 錄製回應，經 `fetch` 選項回放 | `npx tsx examples/anthropic-tool-use/agent.ts examples/adrl-dev.json` |
| [`openai-agents/`](openai-agents/) | OpenAI Agents SDK | `@openai/agents` 0.23.1、`openai` 7.71.0（真套件） | Chat Completions 錄製回應，經 `fetch` 選項回放；關閉 tracing | `npx tsx examples/openai-agents/agent.ts examples/adrl-dev.json` |
| [`langgraph/`](langgraph/) | LangGraph | `@langchain/langgraph` 1.7.7、`@langchain/core` 1.5.3（真套件） | `StateGraph` 的 model 節點回傳預錄的 `AIMessage`＋`tool_calls`；工具走真的 `ToolNode` | `npx tsx examples/langgraph/agent.ts examples/adrl-dev.json` |
| [`langchain-plugin/`](langchain-plugin/) | LangGraph＋外掛 `@adr-ledger/langchain`（[`integrations/langchain`](../integrations/langchain/)；工具包裝或 callback，兩種掛法） | 同上＋外掛（未發布，從 repo 原始碼） | 同 LangGraph 範例的預錄 `AIMessage` | `npx tsx examples/langchain-plugin/agent.ts examples/adrl-dev.json [--mode wrapper\|callback]` |
| [`vercel-ai/`](vercel-ai/) | Vercel AI SDK＋外掛 `@adr-ledger/vercel-ai`（[`integrations/vercel-ai`](../integrations/vercel-ai/)） | `ai` 7.1.23（真套件） | `ai/test` 的 `MockLanguageModelV3` 依對話回傳預錄 tool-call | `npx tsx examples/vercel-ai/agent.ts examples/adrl-dev.json` |
| [`mcp/`](mcp/) | MCP（client 端與 server 端） | `@modelcontextprotocol/sdk`（repo 既有）、`@adr-ledger/mcp-interceptor` | 照腳本的 tool_use；MCP client／server 以 `InMemoryTransport` 相連 | `npx tsx examples/mcp/agent.ts examples/adrl-dev.json --mode server`（或 `--mode client`） |
| [`http-curl/`](http-curl/) | 純 HTTP（curl） | 只用 `@adr-ledger/core` 做本地雜湊與簽章 | 不需要模型 | `bash examples/http-curl/run.sh examples/adrl-dev.json` |
| [`confirm-booking/`](confirm-booking/) | 高風險動作逐筆確認（`requireConfirmation`，v0.1.8）：AI 訂票代理人付款前請使用者確認 | `@adr-ledger/sdk` | 照腳本的 tool_use；使用者以 `--answer yes\|no\|edited\|timeout` 模擬 | `npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json --answer yes` |
| [`python-anthropic/`](python-anthropic/) | Python：Anthropic Python SDK＋`adr_ledger` | `anthropic` 2.18.0（真套件，另裝 venv） | 同一份錄製回應，經 `httpx2.MockTransport` 回放 | `PYTHONPATH=sdks/python/src python examples/python-anthropic/agent.py examples/adrl-dev.json` |

每個範例跑完會印出驗證指令，例如：

```bash
node tools/verifier/dist/adr-verify.mjs examples/adrl-anthropic-out/*.json --trust-key <adrl-dev.json 的 ledgerKeyFingerprint>
# 結論：一致（demo 金鑰，不具證據力）
```

## 準備

```bash
# repo 根目錄
npm install && npm run build:all          # SDK、攔截器、驗證器
npm ci --prefix examples                  # 範例的框架套件（examples/ 不是 workspace，有自己的 lockfile）
npm run dev-ledger --prefix examples      # 終端機 1：本機 ADR Ledger（http://127.0.0.1:8791），寫出 examples/adrl-dev.json
```

終端機 2 依上表執行任一範例。同一個 `adrl-dev.json` 可以依序跑所有範例（同一個代理人身分共用 `examples/.adrl-stores/` 裡的原文庫，鏈頭接續）。Ctrl-C 停止 dev ledger 會刪除 `adrl-dev.json` 與 `.adrl-stores/`；輸出資料夾 `examples/adrl-*-out/` 留著，請自行刪除（已在 `.gitignore`）。

## 測試

```bash
node examples/run-tests.mjs               # 或 npm test --prefix examples
```

自己起一個 dev ledger（隨機埠），每個範例用新的代理人身分各跑一次，逐項印 `PASS`／`FAIL`／`SKIP`：

- 送件成功：設定與每筆 intent／result 皆 `submitted`、有 `seq`；商店 API 收到的 `X-Attest-Seq` 等於 intent 收據
- 驗證器（`tools/verifier/dist/adr-verify.mjs --trust-key <demo 指紋> --json`）結論「一致」exit 0
- 故障注入：竄改一份原文 → 「不一致」exit 1；ledger 連不到 → 查訂單照做並入佇列、發購物金被擋（商店 API 沒收到）、模型改口轉真人；恢復後依原順序補送、標 `late_submission`、驗證一致；MCP 攔截器連不到 ledger → 付款工具被攔截器擋下（JSON-RPC `-32050`）；curl 重送同一份信封 → HTTP 200 同一份收據
- MCP：ADR Ledger 端對帳報表兩條寫入路徑皆 `paired`
- 外掛：`@adr-ledger/langchain` 工具包裝與 `@adr-ledger/vercel-ai` 跑與框架範例相同的送件／驗證／停機擋下／恢復補送；LangChain callback handler 另測「只觀察、擋不下」（停機時付款照樣執行、拿不到收據標頭、fail-closed client 建構即報錯）；Python `adr-ledger-langchain` 跑 pytest（需 `~/.cache/adr-ledger/venv-langchain` 或 `ADRL_LANGCHAIN_PYTHON`，找不到印 `SKIP`）
- 全程沒有對 127.0.0.1 以外的連線（測試行程攔截 `fetch`）

Python 範例需要裝了 `anthropic` 的直譯器（預設 `~/.cache/adr-ledger/venv-examples/bin/python`，或設 `ADRL_EXAMPLES_PYTHON`）；找不到時印 `SKIP`。型別檢查：`npm run typecheck --prefix examples`。

## 接到真的模型

範例裡和「離線」有關的只有一處，換掉即可，記錄的程式碼不用改：

- Anthropic：`new Anthropic({ fetch: recordedAnthropicFetch() })` → `new Anthropic()`
- OpenAI Agents：`new OpenAI({ fetch: recordedOpenAIFetch() })` → `new OpenAI()`，並視需要移除 `setTracingDisabled(true)`
- LangGraph：model 節點的 `scriptedModel(...)` → `await chatModel.bindTools(tools).invoke(messages)`（`langchain-plugin/` 同）
- Vercel AI SDK：`scriptedModel()` → `openai('…')`、`anthropic('…')` 等 provider 模型
- `adrl-dev.json` → 正式環境的 ADR Ledger 位址、租戶 token、代理人金鑰；日誌公鑰以正式指紋釘選（`ledgerKeys`）

## 授權

本目錄範例程式碼以 MIT 授權（見 `LICENSE`），可直接複製到自己的專案。SDK（`@adr-ledger/sdk`、Python `adr-ledger`）與 MCP 攔截器為 Apache-2.0，驗證器為 MIT。

---

**English.** Offline integration examples for ADR Ledger (technical preview). Every example runs without network access or API keys: model turns are recorded responses replayed through the real framework SDKs (`@anthropic-ai/sdk`, `@openai/agents`, `@langchain/langgraph`, `ai`, `@modelcontextprotocol/sdk`, Python `anthropic`), and the ledger is a local dev server (`npm run dev-ledger --prefix examples`: an in-memory fake of the ADR Ledger API, signed with the public demo key — not evidence). Each tool call records an intent before the action (synchronous receipt), passes the receipt as `X-Attest-Seq` into the outbound call, runs the tool, then records the result; the exported originals and proof bundles verify as "consistent" with the open-source verifier. `node examples/run-tests.mjs` runs all examples with fault injection (tampered original, ledger unreachable → payment blocked and later backfilled, interceptor blocking, idempotent resend). The framework plugins in `integrations/` (`@adr-ledger/langchain` with a Python twin, `@adr-ledger/vercel-ai`; not published) are exercised by `langchain-plugin/` and `vercel-ai/`.

License: the example code in this directory is MIT (see `LICENSE`) so it can be copied into your own project; the SDKs and the MCP interceptor are Apache-2.0, the verifier is MIT.
