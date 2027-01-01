# Vercel AI SDK（@adr-ledger/vercel-ai）

`ai` 7.1（真套件）的 `generateText` 工具迴圈（`stopWhen: stepCountIs(6)`）；`tools` 以外掛 [`integrations/vercel-ai`](../../integrations/vercel-ai/) 的 `withAdrLedger()` 包裝，`trace_id`＝`toolCallId`，原 `execute` 以 `attestHeadersOf(options)` 把 `X-Attest-Seq` 帶進商店 API。

離線方式：模型是 `ai/test` 的 `MockLanguageModelV3`，依 prompt 中已有幾則 tool-result 回傳預錄的 tool-call／文字。接真模型時把 `scriptedModel()` 換成 `openai('…')`、`anthropic('…')` 等，工具與包裝不用改。

```bash
npx tsx examples/vercel-ai/agent.ts examples/adrl-dev.json [輸出資料夾]
```

**English.** Real Vercel AI SDK `generateText` tool loop with tools wrapped by `@adr-ledger/vercel-ai`; the model is a scripted `MockLanguageModelV3`, so it runs offline.
