---
title: Framework examples
nav: Framework examples
description: "ADR Ledger integration examples for the OpenAI Agents SDK, Anthropic SDK tool use, LangGraph, MCP (client and server side), plain HTTP (curl) and Python - all offline with recorded model responses, with tests."
group: integrate
order: 60
lede: Every framework has exactly one hook - wherever a tool is actually executed, record once before and once after. All examples run offline with the real framework packages but recorded model responses; no external API is called and no API key is needed.
---

## The shared scenario {#scenario}

An online store's AI support agent is asked "My order is a week late - can you make up for it?". The model calls two tools in turn:

| Tool | Action class | When the service is unreachable |
|---|---|---|
| `lookup_order` | `read_personal_data` | fail-open: the lookup runs, the record is queued and re-sent later |
| `issue_store_credit` (500 in store credit) | `payment` | fail-closed: **blocked, not issued**; the model hands over to a human instead |

Every tool call is: intent (synchronous receipt), then the receipt number goes into the outgoing request as the `X-Attest-Seq` header (the example's "store back-office API" records the headers it receives), then the tool runs, then the result is recorded. Finally the original and proof bundles are exported and checked offline with the verifier.

## The examples {#list}

Run everything from the repo root. Start the local ledger first as in the [Quickstart](quickstart.md) (`npm run dev-ledger --prefix examples`), and install the framework packages used by the examples:

```bash
npm ci --prefix examples
```

| Framework | Packages | How the model is simulated |
|---|---|---|
| Anthropic SDK tool use | `@anthropic-ai/sdk` 1.18.0 (real) | Recorded Messages API responses replayed through the `fetch` option |
| OpenAI Agents SDK | `@openai/agents` 0.23.1, `openai` 7.71.0 (real) | Recorded Chat Completions responses through the `fetch` option; tracing off |
| LangGraph | `@langchain/langgraph` 1.7.7, `@langchain/core` 1.5.3 (real) | The model node returns a recorded `AIMessage` with `tool_calls`; tools run through a real `ToolNode` |
| MCP (server / client side) | `@modelcontextprotocol/sdk`, `@adr-ledger/mcp-interceptor` | Scripted tool_use; client and server connected by an in-memory transport |
| Plain HTTP (curl) | Only `@adr-ledger/core` for local hashing and signing | No model |
| Python (Anthropic Python SDK) | `anthropic` 2.18.0 (real) plus `adr_ledger` | The same recorded responses replayed through an httpx MockTransport |
| Per-action confirmation (AI booking agent) | `@adr-ledger/sdk` `requireConfirmation` | Scripted tool_use; the user is simulated with `--answer yes\|no\|edited\|timeout` |

```bash Run (repo root; an optional second argument sets the output folder)
npx tsx examples/anthropic-tool-use/agent.ts examples/adrl-dev.json
npx tsx examples/openai-agents/agent.ts examples/adrl-dev.json
npx tsx examples/langgraph/agent.ts examples/adrl-dev.json
npx tsx examples/mcp/agent.ts examples/adrl-dev.json --mode server  # or --mode client
bash examples/http-curl/run.sh examples/adrl-dev.json
PYTHONPATH=sdks/python/src python examples/python-anthropic/agent.py examples/adrl-dev.json
npx tsx examples/confirm-booking/agent.ts examples/adrl-dev.json --answer yes   # or no, edited, timeout
```

Each example prints the verifier command when it finishes; output goes to `examples/adrl-<name>-out/`. Every folder has its own README.

## The hook {#hook}

All examples share one function, `recordTool()` in `examples/_shared/shop.ts`, which is essentially the SDK's `recordedAction`:

```ts
try {
  const r = await recordedAction(client,
    { ...TOOL_POLICY[name],                 // this tool's action_class, risk_tier, human_in_loop, approval_kind
      tool_name: name, parameters: input,
      trace_id: toolCallId,                 // the model's tool call id: shared by intent, result and the MCP interceptor
      session_id, input_summary: userText },
    (_intent, attestHeaders) => shop.call(name, input, attestHeaders));
  return JSON.stringify(r.value);
} catch (e) {
  if (e instanceof FailClosedError)
    return 'blocked: evidence ledger unavailable; action NOT executed - tell the customer a human will follow up';
  throw e;
}
```

The frameworks differ only in where the tool name, arguments and tool call id come from:

| Framework | Where the hook goes | Tool call id |
|---|---|---|
| Anthropic | The loop that handles `tool_use` blocks and returns `tool_result` | `block.id` |
| OpenAI Agents SDK | Inside `tool({ execute })` | `details.toolCall.callId`, the third argument of `execute` |
| LangGraph | Inside the `@langchain/core` `tool()` function, called by `ToolNode` | `config.toolCall.id` |
| MCP | The agent records as above; the interceptor attaches to the server (`interceptServer`) or the client (`interceptClient`) | Put into `_meta["dev.adr-ledger/trace_id"]`; two-path reconciliation relies on it |
| Plain HTTP | Your code submits before and after calling the tool | Your choice |

When an action is blocked, return a clear message to the model so it changes course (for example "let me pass this to a colleague") instead of pretending the action happened.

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

To use a real model, replace `new OpenAI({ fetch: recordedOpenAIFetch() })` with `new OpenAI()` and remove `setTracingDisabled(true)` if you want tracing. The recording code does not change.

## Anthropic SDK tool use {#anthropic}

The loop calls `messages.create`, runs `recordTool` for every `tool_use` block (`traceId: block.id`), sends the outcomes back as `tool_result`, and stops when `stop_reason` is no longer `tool_use`. To use a real model, replace `new Anthropic({ fetch: recordedAnthropicFetch() })` with `new Anthropic()`.

## LangGraph {#langgraph}

A `StateGraph` model node and a `ToolNode` form the standard tool loop; recording happens inside each tool's function, and `ToolNode` passes the tool call in `config.toolCall`. To use a real model, replace the model node's `scriptedModel(...)` with `await chatModel.bindTools(tools).invoke(messages)`.

## MCP {#mcp}

This example shows both write paths: the agent's own SDK records (with reconcile tags), plus the [MCP interceptor](mcp.md) recording again on the tool server (`--mode server`) or the agent's MCP client (`--mode client`) under a separate agent identity and key. Afterwards ADR Ledger's reconciliation report shows both paths as `paired`. When the interceptor cannot reach the ledger, it blocks the payment tool (JSON-RPC `-32050`).

## Plain HTTP (curl) {#http}

A reference for languages without an SDK. Building the record, salted hashing and signing are done locally by a small helper, `adrl-http.ts` (implement the same logic in your language); all transport is curl:

```bash
curl -X POST "$BASE/v1/records" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' --data-binary @1-config.envelope.json   # 201 new receipt / 200 original receipt on re-send
curl -H "authorization: Bearer $TOKEN" "$BASE/v1/logs/$LOG/sth"                 # latest signed tree head
curl -H "authorization: Bearer $TOKEN" "$BASE/v1/logs/$LOG/entries/$SEQ"        # log entry
curl -H "authorization: Bearer $TOKEN" "$BASE/v1/logs/$LOG/proof/inclusion?seq=$SEQ"
curl "$BASE/v1/keys"                                                            # log public keys (a snapshot; ownership is checked by fingerprint)
```

Re-sending the same envelope returns HTTP 200 and the same receipt. Endpoint details: [REST API](api.md).

## Python {#python}

`examples/python-anthropic/agent.py` uses the Anthropic Python SDK with `adr_ledger`; same scenario and tool list as the TypeScript examples. It needs a Python environment with `anthropic` installed.

## Tests {#tests}

```bash
node examples/run-tests.mjs        # or: npm test --prefix examples
```

The tests start their own local ledger (random port), run every example under a fresh agent identity and print `PASS` / `FAIL` per item:

- Submission: configuration and every intent and result are `submitted` with a `seq`; the `X-Attest-Seq` the store API received equals the intent's receipt
- Verifier verdict "consistent" (exit 0); one tampered original gives "inconsistent" (exit 1)
- Ledger unreachable: the order lookup runs and is queued, the store credit is blocked (the store API never sees it), the model hands over to a human; after recovery records are re-sent in order, marked late, and verify as consistent
- MCP: the interceptor blocks the payment tool while the ledger is unreachable; both paths reconcile as `paired`
- curl: re-sending the same envelope returns the same receipt
- No connection to anything other than 127.0.0.1 during the whole run
