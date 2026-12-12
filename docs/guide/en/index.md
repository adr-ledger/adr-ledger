---
title: Developer docs
nav: Overview
description: "ADR Ledger developer docs: quickstart, concepts, TypeScript and Python SDKs, MCP interceptor, verifier, REST API, error codes and the data inventory."
group: start
order: 10
lede: Record every AI agent action twice - before and after it runs - send only a fingerprint to ADR Ledger, and get a signed receipt back. After an incident, anyone can check the records offline with the open-source verifier. This section is for the engineers doing the integration.
---

> [!warn] **Invitation-only pilot.** The production service is available by invitation only, and the packages are not yet on npm or PyPI. Every command here runs on your own machine: the local development ledger uses a public demo key and a simulated timestamp authority, so the records it produces are **not evidence**.

## Where to start

<div class="doc-cards">
<a href="/en/docs/quickstart/"><b>Quickstart (about 10 minutes)</b><span>Start a local ledger, send your first record, and get "consistent" from the verifier.</span></a>
<a href="/en/docs/concepts/"><b>Concepts</b><span>Four layers, three records, who holds what. Read this first and the rest of the docs will make sense.</span></a>
<a href="/en/docs/sdk-typescript/"><b>TypeScript SDK</b><span>@adr-ledger/sdk: options, methods, input fields, events.</span></a>
<a href="/en/docs/sdk-python/"><b>Python SDK</b><span>adr-ledger-sdk: the same interface as TypeScript, in Python.</span></a>
<a href="/en/docs/examples/"><b>Framework examples</b><span>OpenAI Agents SDK, Anthropic tool use, LangGraph, MCP, plain HTTP.</span></a>
<a href="/en/docs/verifier/"><b>Verifier</b><span>Open source, offline, no need to trust ADR Ledger: CLI and single-file web page.</span></a>
</div>

## What an integration looks like

An AI support agent that can issue store credit, recording its actions (TypeScript; for Python see [Python SDK](sdk-python.md)):

```ts
import { LedgerClient, recordedAction } from '@adr-ledger/sdk';

const ledger = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId, homeRegion: 'tw',
  signer: { keyId, secretKey }, storePath: './adrl-originals.sqlite' });

// 1. Configuration record: which instructions, tool list and authorization scope the agent runs with
await ledger.recordConfig({ system_prompt, tool_manifest: tools, capture_policy: { version: 1 },
  authorization_scope: { issue_store_credit: { max_amount: '1000' } } });

// 2. Intent record -> run the action -> 3. Result record (recordedAction does all three)
const { value } = await recordedAction(ledger,
  { action_class: 'payment', risk_tier: 2, human_in_loop: 'none', approval_kind: 'pre_approved_batch',
    tool_name: 'issue_store_credit', parameters: { order: 'A-1024', amount: '500' }, amount: '500', currency: 'TWD',
    trace_id: toolCall.id },
  (_handle, attestHeaders) => issueCredit({ order: 'A-1024', amount: 500 }, attestHeaders));
```

The only plaintext ADR Ledger receives is the fingerprint and a few enumerated values (for example "this is a payment" and "risk tier 2"). The instructions, the amount and the order number stay in your local original store, and a copy encrypted on your side is kept by ADR Ledger, closed in the normal course (see [Escrow of originals](escrow.md)).

## Components

| Component | Package / location | License | Purpose |
|---|---|---|---|
| TypeScript SDK | `@adr-ledger/sdk` (depends on `@adr-ledger/core`) | Apache-2.0 | Recording inside the agent process |
| Python SDK | `adr-ledger-sdk` (import `adr_ledger`) | Apache-2.0 | Same |
| MCP interceptor | `@adr-ledger/mcp-interceptor` (includes `adrl-mcp-proxy`) | Apache-2.0 | A second record at the MCP tool call (second write path) |
| Verifier | `@adr-ledger/verifier` (command `adr-verify`) plus a single-file web page | MIT | Offline check of originals, receipts, proofs, timestamps and anchors |
| REST API | `docs/spec/openapi.yaml` | - | Intake and lookup without the SDK |

## What these docs do not cover

- Who is at fault. ADR Ledger makes records impossible to change after the fact; it does not decide who was right, and it does not promise any outcome in a dispute.
- The quality of the AI itself. It records what the agent did; it does not stop the agent from doing the wrong thing. (The one exception: payments and deletions are blocked by default while the service is unreachable - see [fail-closed and fail-open](failure-modes.md).)
- Pricing details. See [Pricing](https://adrledger.com/en/#pricing). We are in early partnerships; nothing here is a formal quote.
