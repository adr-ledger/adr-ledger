# @adr-ledger/mcp-interceptor

Records every MCP `tools/call` to **ADR Ledger** as a *second write path*, with its own agent identity, key and local
original store — separate from the agent's own SDK records. Comparing the two paths later shows whether both saw the
same tool calls.

> **Technical preview (0.1.0-preview).** Developer docs: ADR Ledger website, `/docs/` (English `/en/docs/`).

**Scope of the claim.** The interceptor runs in the same environment as the agent it records, so its independence is
limited. Matching records from both paths mean "both write paths saw the same thing"; they do not prove every action
was recorded (actions that bypass MCP, or a setup where both paths are disabled, are invisible to reconciliation).

## Install

```bash
npm install @adr-ledger/mcp-interceptor@preview @adr-ledger/sdk@preview
```

Node.js ≥ 22.13; depends on `@modelcontextprotocol/sdk` 1.x. ESM and CommonJS builds.

## Three ways to attach

| Mode | API | Use when |
|---|---|---|
| Client side | `interceptClient(client, ic)` wraps `client.callTool` | inside the agent process |
| Server side | `interceptServer(server, ic)` wraps the `tools/call` handler | you run the tool server |
| stdio proxy | `adrl-mcp-proxy --config proxy.json -- <server command>` | change neither side's code |

```ts
import { LedgerClient } from '@adr-ledger/sdk';
import { McpLedgerInterceptor, interceptServer } from '@adr-ledger/mcp-interceptor';

const ledger = await LedgerClient.open({ baseUrl, apiToken, tenantId, agentId: 'ag_interceptor', homeRegion: 'tw',
  signer: { keyId: 'ak_interceptor', secretKey }, storePath: '/var/lib/agent/adrl-mcp-interceptor.sqlite' });
const ic = await McpLedgerInterceptor.create({
  ledger, position: 'server',
  tools: { issue_coupon: 'payment', send_email: 'send_message', get_weather: 'other' },
});
interceptServer(mcpServer, ic);
```

Each `tools/call`: an `intent` is recorded **before** forwarding; a `result` after the response (`isError` and
JSON-RPC errors are recorded as `failure`). `payment` / `delete` tools — and, by default, tools whose class cannot be
inferred from the name (`unclassifiedPolicy: 'closed'`) — are **blocked** when the ledger is unavailable: the call is
not forwarded and the caller receives JSON-RPC error `-32050` with `data.adr_ledger = "blocked"`. Other tools fail open
(queued locally, re-sent later). At startup a `tool_classification` event lists how every tool was classified.

To pair interceptor and SDK records, put the same trace id (e.g. the model's `tool_use.id`) in the SDK record and in
`_meta["dev.adr-ledger/trace_id"]` of the MCP call; see `withReconcile()` and `reconcileStores()`.

## Working with the phase 2 features

- **Cloud agent platforms.** If the agent runs on a hosted platform, record its configuration with the SDK's platform
  mode (`recordPlatformConfig`; runtime version on each intent). The interceptor keeps recording tool calls on its own
  write path; the verifier compares both (`compare.platform`) and flags a runtime version with no matching recorded
  configuration.
- **Escrow.** Escrow is configured on the `LedgerClient` you pass in. Envelopes are sealed as `adr-escrow/2`
  (length-padded to 4096-byte blocks). If the recipient key is revoked, uploads are refused with
  `422 escrow_key_revoked`; the client pauses escrow and re-seals once a new recipient key is pinned.
- **Shared agents.** After a counterparty accepts an invitation, an agent registered to serve it may omit
  `deployer_id` / `vendor_id`: ADR Ledger accepts the record and marks the party as inferred from the agent
  registration (`party_inferred: "agent_registration"`); a code that does not match is still rejected (422).
- **Evidence certificates** issued later for these records can be re-issued as new versions that name the one they
  replace; the verifier checks the chain.
- **Key fingerprints** to pin are published on the ADR Ledger website at `/en/keys/`.

## License

Apache-2.0 (see LICENSE).
