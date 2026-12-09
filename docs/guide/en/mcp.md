---
title: MCP interceptor
nav: MCP interceptor
description: "@adr-ledger/mcp-interceptor: a second, independently keyed record at the MCP tool call (second write path) - three ways to attach it, tool classification, the blocking error code and two-path reconciliation."
group: integrate
order: 70
lede: The SDK records what the agent says it did. The interceptor records again where the MCP tool is actually called. If both agree, two channels saw the same thing; calls that only the interceptor saw bypassed the SDK.
---

> [!note] **The interceptor's independence is limited.** It has its own key, its own agent identity and its own original store, but it still runs inside the audited party's environment. Agreement between the two paths means both saw the same event; it does not prove every action was recorded. Actions that do not go through MCP, or periods where both paths were switched off, are invisible to reconciliation. Certificates and the verifier say so.

## Install {#install}

```bash
# Technical preview: install the tarballs packed from the repo (depends on @adr-ledger/sdk and @adr-ledger/core)
npm install ./adr-ledger-core-0.1.0-preview.tgz ./adr-ledger-sdk-0.1.0-preview.tgz ./adr-ledger-mcp-interceptor-0.1.0-preview.tgz
# After release
npm install @adr-ledger/mcp-interceptor@preview @adr-ledger/sdk@preview
```

## Three ways to attach it {#modes}

| Mode | Function / command | Sees the JSON-RPC id | Use when |
|---|---|---|---|
| Client side | `interceptClient(client, ic)` wraps `client.callTool` | No - the trace comes from `_meta` or is generated | Inside the agent process |
| Server side | `interceptServer(server, ic)` wraps the `tools/call` handler (before or after registration) | Yes | On the tool server |
| stdio proxy | `adrl-mcp-proxy --config proxy.json -- <server command>` | Yes | Neither side's code changes; sits in between |

For every `tools/call`:

1. **Before** forwarding, the interceptor's own `LedgerClient` records an intent (tool name, arguments, trace, session).
2. `payment` and `delete` tools - and, by default, tools whose class cannot be inferred - are **blocked** when the service is unreachable, the receipt is invalid or the record is rejected: the call is not forwarded and the caller gets JSON-RPC error `-32050` with `data.adr_ledger = "blocked"`. Other tools are forwarded and their records queued.
3. **After** the response, a result is recorded: `success` for normal results; `failure` for `isError: true` and JSON-RPC errors. The result record never blocks the response.

## Code {#usage}

```ts
import { LedgerClient } from '@adr-ledger/sdk';
import { McpLedgerInterceptor, interceptServer } from '@adr-ledger/mcp-interceptor';

// The interceptor's own identity: a separate agent, key and original store
const icLedger = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId: 'ag_interceptor', homeRegion: 'tw',
  signer: { keyId: 'ak_interceptor', secretKey }, storePath: '/var/lib/agent/adrl-mcp-interceptor.sqlite' });

const ic = await McpLedgerInterceptor.create({
  ledger: icLedger,
  position: 'server',
  reconcileKey,                                   // tenant reconciliation key (>= 32 bytes; ADR Ledger never has it); omit = no tag
  tools: { issue_coupon: 'payment', send_email: 'send_message' },
});
interceptServer(mcpServer, ic);                   // or interceptClient(client, ic)
```

### stdio proxy config

```json proxy.json
{ "ledger": { "baseUrl": "http://127.0.0.1:8791", "apiToken": "...", "tenantId": "tn_...", "agentId": "ag_...",
              "homeRegion": "tw", "keyId": "ak_...", "secretKeyFile": "/etc/adrl/agent.key",
              "storePath": "/var/lib/adrl/proxy.sqlite" },
  "reconcileKeyFile": "/etc/adrl/reconcile.key",
  "tools": { "issue_coupon": "payment", "get_weather": "other" },
  "unclassifiedPolicy": "closed" }
```

Key files hold base64url and must be mode 0600, or the proxy refuses to start.

## How tools are classified {#classify}

Order: the `tools` map, then your `classify(name, args)`, then name rules, then `other`.

- Name rules first split the name into words (underscores, hyphens, dots, slashes, camelCase and acronym boundaries), then look for payment and delete keywords (pay, refund, charge, credit, coupon, transfer... / delete, remove, destroy, purge...) before generic verbs such as create, set or send. `createPayment` and `stripe_createRefund` become payment; `userDelete` becomes delete.
- **Tools that cannot be classified fail closed by default** (`unclassifiedPolicy: 'closed'`). To let a tool fail open, list it in `tools`, e.g. `{ "get_weather": "other" }`.
- At start-up each mode emits one `tool_classification` event as the `tools/list` response passes through, listing how every tool was classified; the stdio proxy prints it to stderr. Review it before going live.

## Pairing with SDK records {#pairing}

To pair interceptor records with SDK records, the agent must put **the same trace** (use the model's tool call id) into the SDK record and into the MCP call's `_meta`:

```ts
import { reconcileFieldsForCall, reconcileFieldsForOutcome, withReconcile, TRACE_META_KEY } from '@adr-ledger/mcp-interceptor';

const ih = await sdk.recordIntent(withReconcile(
  { action_class: 'payment', risk_tier: 2, human_in_loop: 'none', approval_kind: 'pre_approved_batch', tool_name, parameters: args },
  reconcileFieldsForCall(reconcileKey, toolUse.id, tool_name, args)));
const res = await mcp.callTool({ name: tool_name, arguments: args, _meta: { [TRACE_META_KEY]: toolUse.id } });
await sdk.recordResult(ih, withReconcile(
  { result_status: res.isError ? 'failure' : 'success', result: res },
  reconcileFieldsForOutcome(reconcileKey, toolUse.id, { kind: 'result', result: res })));
```

Trace resolution order: explicit, then `_meta["dev.adr-ledger/trace_id"]`, then `mcp:<session>:<JSON-RPC id>`, then generated.

## Two-path reconciliation {#reconcile}

| Where | How | What it sees |
|---|---|---|
| Your side (whoever holds both original stores) | `reconcileStores({ sdkStores, interceptorStores, reconcileKey? })` | Real traces and content; which records are still queued |
| ADR Ledger side (when the tenant enabled reconcile tags) | `GET /v1/reconcile/report` | `paired`, `content_mismatch`, `sdk_only`, `interceptor_only`, `pending`; ADR Ledger never sees traces, tool names or arguments |

`reconcile_tag` is an HMAC under the tenant's reconciliation key: the first half pairs records, the second half compares content. This plaintext field is off by default and is switched on by the tenant under "Optional fields" in the console. While it is off, records carrying a tag are rejected (422 `optional_field_disabled`) - which blocks payments - so turn it on first.

## Known limitations {#limits}

- The Python SDK does not support `reconcile_tag` yet; Python agents can only reconcile client-side.
- Client-side mode cannot see the JSON-RPC id; calls recorded only by the interceptor get a generated trace.
- Server-side mode uses an internal handler table of the MCP TypeScript SDK 1.x. Tests guard against SDK changes; if the table is missing it throws instead of silently doing nothing.
- During the circuit-breaker window right after an outage (2 seconds and up by default), unclassified tools are blocked without a synchronous attempt (conservative).
