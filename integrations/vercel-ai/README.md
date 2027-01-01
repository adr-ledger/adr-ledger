# @adr-ledger/vercel-ai

Vercel AI SDK（`ai`，v5 以上；測試用 7.1）接 ADR Ledger 的外掛：包裝 `tools` 的 `execute`。技術預覽，**尚未發布到 npm**。

每次工具呼叫：

1. 動作前記 **intent**，同步拿到收據（`seq`）；`trace_id`＝AI SDK 的 `toolCallId`
2. 執行原本的 `execute`，第二參數多一個 `adrLedger`（`attestHeaders`、`intent`）；以 `attestHeadersOf(options)` 取出 `X-Attest-Seq`／`X-Attest-Record` 帶給對方 API
3. 動作後記 **result**（成功值或錯誤訊息）

ADR Ledger 連不到時依 SDK `failPolicy`：付款、刪除等 fail-closed 類別**不執行** `execute`，工具結果改為 `{ blocked: true, reason, message }`（模型可改口轉真人）；其餘類別照做並入佇列，恢復後補送。

```ts
import { generateText, stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { LedgerClient } from '@adr-ledger/sdk';
import { withAdrLedger, attestHeadersOf } from '@adr-ledger/vercel-ai';

const client = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId, homeRegion: 'tw', signer, storePath });

const tools = withAdrLedger(
  {
    issue_store_credit: tool({
      description: '發放購物金',
      inputSchema: z.object({ order_id: z.string(), amount: z.string(), reason: z.string() }),
      execute: async (input, options) => shopApi.issueCredit(input, { headers: attestHeadersOf(options) }),
    }),
  },
  client,
  {
    issue_store_credit: {
      action_class: 'payment', risk_tier: 3, human_in_loop: 'pre_approved_scope', approval_kind: 'pre_approved_batch',
      intent: (a) => ({ amount: String(a.amount), currency: 'TWD' }),
    },
  },
  { sessionId: 'sess-1' },
);

const r = await generateText({ model, tools, prompt, stopWhen: stepCountIs(6) });
```

- 有 `execute` 但 `policies` 沒列到的工具：直接報錯（不記錄就執行不安全）。沒有 `execute` 的工具（由前端或模型供應商執行）原樣保留、不記錄。
- `input_summary`（只雜湊）預設取 `messages` 中最後一則 user 訊息；`inputSummary: null` 不記。
- 串流工具（`execute` 回傳 AsyncIterable）：收完全部片段後記 result（最後一個值），再依原順序重播。
- 擋下時要讓例外往外丟（AI SDK 會變成 tool-error），傳 `onBlocked: (e) => { throw e; }`。
- 執行期不 import `ai`（tool 是一般物件），`ai` 為選用 peer dependency；`@adr-ledger/sdk` 為必要 peer dependency。

## 安裝（未發布）

```bash
npm run build --prefix integrations/vercel-ai && (cd integrations/vercel-ai && npm pack)   # repo 根目錄執行 → adr-ledger-vercel-ai-0.1.0-preview.1.tgz
npm install /path/to/adr-ledger-core-*.tgz /path/to/adr-ledger-sdk-*.tgz /path/to/adr-ledger-vercel-ai-0.1.0-preview.1.tgz ai
```

## 測試

`node examples/run-tests.mjs`（`vercel-ai（withAdrLedger）` 各項：真 `ai` 套件的 `generateText`＋`MockLanguageModelV3` 錄製回應、真 ledger 服務、驗證器、停機時付款被擋與恢復後補送）。範例：[`examples/vercel-ai/`](../../examples/vercel-ai/)。

---

**English.** `@adr-ledger/vercel-ai` wraps the `execute` of Vercel AI SDK tools: each call records an intent (synchronous receipt, `toolCallId` as trace id), runs the original `execute` with `options.adrLedger.attestHeaders` (read them with `attestHeadersOf(options)` and pass them to the counterparty), then records the result. Fail-closed classes are not executed when the ledger is unreachable and return `{ blocked: true, … }` to the model. No runtime import of `ai`. Technical preview, **not published to npm**. Apache-2.0.
