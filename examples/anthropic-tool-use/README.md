# Anthropic SDK tool use

`@anthropic-ai/sdk` 1.18.0（真套件）。`messages.create({ tools })` 的 tool_use 迴圈中，每個 `tool_use` 經 `recordTool()`（＝ SDK `recordedAction`）記錄：intent（`trace_id` = `tool_use.id`）→ 帶 `X-Attest-*` 執行 → result；被擋下時回 `tool_result`（`is_error: true`），模型改口轉真人。

離線方式：`new Anthropic({ fetch: recordedAnthropicFetch() })`，回放 `recorded.json`（Messages API 回應形狀），並檢查請求確實帶了 `tools` 與 `tool_result`。接真模型時刪掉 `fetch` 選項、設 `ANTHROPIC_API_KEY`。

```bash
npx tsx examples/anthropic-tool-use/agent.ts examples/adrl-dev.json [輸出資料夾]
```

測試（`node examples/run-tests.mjs`）：送件成功、`X-Attest-Seq` 等於 intent 收據、驗證器「一致」；竄改原文 →「不一致」；ledger 連不到 → 發購物金被擋、恢復後補送且驗證一致。

**English.** Real `@anthropic-ai/sdk` tool-use loop with recorded Messages API responses injected through the client's `fetch` option (no API key, no network). Every `tool_use` is recorded as intent → action with `X-Attest-Seq` → result; a fail-closed payment becomes an `is_error` tool_result. Remove the `fetch` option to call the real API.
