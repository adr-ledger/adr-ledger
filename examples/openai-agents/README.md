# OpenAI Agents SDK

`@openai/agents` 0.23.1＋`openai` 7.71.0（真套件）。`Agent` 的 function tools（`tool({ parameters, strict: true, execute })`）在 `execute` 內經 `recordTool()` 記錄；`trace_id` 用 `details.toolCall.callId`。

離線方式：每次執行自建 `Runner({ modelProvider: new OpenAIProvider({ openAIClient: new OpenAI({ fetch: recordedOpenAIFetch() }), useResponses: false }) })`，回放 `recorded.json`（Chat Completions 回應形狀）；並 `setTracingDisabled(true)`——Agents SDK 預設會把 trace 送到 OpenAI。接真模型時改成 `new OpenAI()`（讀 `OPENAI_API_KEY`），tracing 依貴司政策決定。

```bash
npx tsx examples/openai-agents/agent.ts examples/adrl-dev.json [輸出資料夾]
```

**English.** Real OpenAI Agents SDK with function tools; recorded Chat Completions responses are replayed through a custom `fetch` on the OpenAI client passed to a per-run `OpenAIProvider`, and tracing is disabled so nothing leaves the machine. Each tool's `execute` records intent → action → result with the tool call id as `trace_id`.
