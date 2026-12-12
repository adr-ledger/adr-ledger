# @adr-ledger/sdk

TypeScript SDK for **ADR Ledger (Agent Data Recorder)** — every agent action, on the record.

Before an AI agent acts, the SDK writes the full record to a local store you keep, and sends only a salted fingerprint
(hash), signed with the agent's own key, to the ADR Ledger log. The log returns a signed receipt. Later anyone holding
the original can prove — with the open-source verifier, without contacting ADR Ledger — that it was not changed.

> **Preview release (0.1.0-preview.1).** The ADR Ledger service is currently an invitation-only pilot; interfaces follow the frozen
> v0.1 SDK interface and may only gain new optional fields. Nothing here is legal advice.
>
> 預覽版。繁體中文開發者文件見官網 `/docs/`（英文 `/en/docs/`）。

## Install

```bash
npm install @adr-ledger/sdk@preview
```

Requires Node.js ≥ 22.13 (uses the built-in `node:sqlite`). ESM and CommonJS are both supported:

```ts
import { LedgerClient } from '@adr-ledger/sdk';          // ESM
const { LedgerClient } = require('@adr-ledger/sdk');      // CommonJS
```

Use one module system per process: the ESM and CommonJS builds are separate copies, so `instanceof` checks on
error classes only work against the build you imported from.

## Minimal example

```ts
import { LedgerClient, FailClosedError } from '@adr-ledger/sdk';

const client = await LedgerClient.open({
  baseUrl: process.env.ADRL_BASE_URL!, apiToken: process.env.ADRL_API_TOKEN!,
  tenantId: 'tn_…', agentId: 'ag_…', homeRegion: 'tw',
  signer: { keyId: 'ak_…', secretKey },                 // the agent's Ed25519 key (32 bytes); or a KMS/HSM Signer
  storePath: '/var/lib/agent/adrl-originals.sqlite',    // originals stay with you (0600, directory 0700)
});

await client.recordConfig({ tool_manifest: TOOLS, capture_policy: POLICY, system_prompt: PROMPT, model_id: 'my-model' });

try {
  const intent = await client.recordIntent({
    action_class: 'payment', risk_tier: 3, human_in_loop: 'none', approval_kind: 'pre_approved_batch',
    tool_name: 'issue_store_credit', parameters: { order: 'A-1001' }, amount: '500', currency: 'TWD',
  });
  const res = await fetch(url, { method: 'POST', headers: client.attestHeaders(intent), body });
  await client.recordResult(intent, { result_status: res.ok ? 'success' : 'failure', result: await res.json() });
} catch (e) {
  if (e instanceof FailClosedError) { /* the ledger was unavailable: payment/delete actions must NOT run */ }
  else throw e;
}
await client.close();
```

`recordedAction(client, intentInput, run)` wraps the intent → run → result sequence for any tool-calling framework.

## What it does

- **Three records per action**: `config` (what the agent was configured with), `intent` (before the action) and
  `result` (after). They are chained by hashes so a verifier can tell which one changed.
- **Fail-closed / fail-open**: `payment` and `delete` intents throw `FailClosedError` when the ledger is unavailable;
  other classes queue locally and are re-sent later, marked `late_submission`. Override per class with `failPolicy`.
- **Local original store**: SQLite, one file per agent process; holds each record's original and per-record secret.
  Export with `exportOriginal`, `exportEvidence`, `exportAll`; fetch a locally pre-verified proof bundle with
  `fetchProofBundle`.
- **Optional encrypted escrow** (`escrow` option): originals sealed with *your* public key (HPKE) before upload; the
  ledger never holds the decryption key.

Verify exported files with [`@adr-ledger/verifier`](https://www.npmjs.com/package/@adr-ledger/verifier) (`adr-verify`).

## License

Apache-2.0 (see LICENSE).
