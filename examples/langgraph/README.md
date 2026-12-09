# LangGraph

`@langchain/langgraph` 1.7.7＋`@langchain/core` 1.5.3（真套件）。標準工具迴圈：`StateGraph(MessagesAnnotation)` 的 `model` 節點 ↔ `ToolNode(tools)`；工具用 `@langchain/core/tools` 的 `tool()`，函式內經 `recordTool()` 記錄，`trace_id` 取 `config.toolCall.id`。

離線方式：`model` 節點呼叫 `scriptedModel(messages)`，依對話狀態回傳預錄的 `AIMessage`（含 `tool_calls`），不呼叫任何模型 API。接真模型時換成 `await new ChatAnthropic(...).bindTools(tools).invoke(messages)`（或 ChatOpenAI），工具與記錄不用改。

```bash
npx tsx examples/langgraph/agent.ts examples/adrl-dev.json [輸出資料夾]
```

**English.** Real LangGraph `StateGraph` with a `ToolNode`; the model node returns scripted `AIMessage`s with `tool_calls` instead of calling a model. Tools are LangChain `tool()`s that record intent → action → result, using `config.toolCall.id` as the trace id. Swap `scriptedModel` for a real chat model's `bindTools(tools).invoke(...)`.
