---
title: Quickstart
nav: Quickstart
description: About 10 minutes - start a local development ADR Ledger, send your first records (configuration, intent, result), get a consistent verdict from the open-source verifier, then change one character and watch it turn inconsistent.
group: start
order: 20
lede: About 10 minutes, all on your own machine - start a local ledger, send three records, have the verifier report "consistent", then change one character and watch it report "inconsistent". No account, no API key, no network.
---

> [!warn] The local development ledger is an in-memory fake of the ADR Ledger API (no database); its log is signed with a public demo key and has no outside timestamp or Bitcoin anchor. Its records are **not evidence** - for development and testing only.

## 0. Prerequisites {#prepare}

- Node.js 22.13 or later (the SDK uses the built-in `node:sqlite`)
- The full ADR Ledger source, including the local development ledger service (currently shared with early partners; contact hello@adrledger.com). The open-source spec, SDKs and verifier are on [GitHub: adr-ledger/adr-ledger](https://github.com/adr-ledger/adr-ledger).

Install and build from the repo root (2-3 minutes the first time):

```bash
npm install
npm run build:all
```

## 1. Start the local ledger {#dev-ledger}

In a first terminal:

```bash
npm run dev-ledger --prefix examples
```

It starts the service at `http://127.0.0.1:8791`, creates a tenant, an agent and an agent key, and writes the connection details to `examples/adrl-dev.json` (mode 0600, contains the agent's private key). The last lines show the **log key fingerprint** for the verifier; the demo key's fingerprint is always:

```text
33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875
```

Leave this terminal running. Ctrl-C stops the fake ledger (its in-memory data is gone) and deletes `adrl-dev.json` and the local original stores. To use another port: `npm run dev-ledger --prefix examples -- --port 8795`.

## 2. Send your first records {#first-record}

In a second terminal (also at the repo root):

```bash
npx tsx examples/quickstart/first-record.ts examples/adrl-dev.json
```

```text output (abridged)
config submitted  seq=0  b9954c68...
intent submitted  seq=1  95dbfa6f...
result submitted  seq=2  1995500e...
```

All three are `submitted`: ADR Ledger has accepted the fingerprints and returned signed receipts with sequence numbers (`seq`). The script also prints the `X-Attest-Record` / `X-Attest-Seq` headers that went on the outgoing action, and exports six files to `examples/adrl-quickstart-out/`.

## 3. Verify {#verify}

```bash
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json \
  --trust-key 33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875
```

The verifier's output is in Traditional Chinese for now. The verdict line reads "consistent (demo key, not evidence)" and the exit code is `0`. Checks "4. point in time" and "5. unchangeable even by ADR Ledger" show "not checked" because the local ledger has no outside timestamp or Bitcoin anchor - that does not affect the verdict, which then covers the other checks only. Add `--json` for a machine-readable report.

## 4. Change one character {#tamper}

Edit one argument in the intent's original and verify again:

```bash
sed -i 's/shipping_delay_apology/full_refund_offer/' examples/adrl-quickstart-out/2-intent.original.json
node tools/verifier/dist/adr-verify.mjs examples/adrl-quickstart-out/*.json \
  --trust-key 33b039dd4945d766b9cbc866172e910eee30046daea315a0d0010f81fbacc875
```

Check "1. original unchanged" now fails - the recomputed fingerprint differs from the one ADR Ledger received - the verdict is "inconsistent" and the exit code is `1`. That is the whole mechanism: change one character of the original and the fingerprint no longer matches.

## 5. What the code does {#code}

The essentials of `examples/quickstart/first-record.ts` - the same code works in your own project:

```ts
import { readFileSync } from 'node:fs';
import { LedgerClient } from '@adr-ledger/sdk';
import { fromB64url } from '@adr-ledger/core';

const cfg = JSON.parse(readFileSync('examples/adrl-dev.json', 'utf8'));
const client = await LedgerClient.open({
  baseUrl: cfg.baseUrl, apiToken: cfg.apiToken, tenantId: cfg.tenantId, agentId: cfg.agentId, homeRegion: cfg.homeRegion,
  signer: { keyId: cfg.keyId, secretKey: fromB64url(cfg.secretKey) },
  ledgerKeys: cfg.ledgerKeys,                       // pin the log public key
  storePath: './adrl-store/agent.sqlite',           // local original store: full records and master secrets live only here
});

// Configuration record: once before the first action
await client.recordConfig({ model_provider: 'example', model_id: 'scripted-model',
  system_prompt: 'You are the support agent of an online store.', tool_manifest: [{ name: 'send_email' }], capture_policy: { record: 'all_tools' } });

// Before the action: synchronous receipt
const intent = await client.recordIntent({ action_class: 'send_message', risk_tier: 1, human_in_loop: 'none', approval_kind: 'none',
  tool_name: 'send_email', parameters: { to: 'customer-123', template: 'shipping_delay_apology' }, trace_id: 'trace-001' });

// Perform the action, carrying the receipt number on the outgoing request
await sendEmail({ headers: client.attestHeaders(intent) });

// After the action: points back to the intent automatically
const result = await client.recordResult(intent, { result_status: 'success', result: { message_id: 'msg-001' }, trace_id: 'trace-001' });

// Export for the verifier: original bundle (full record + salt) and proof bundle (receipt, inclusion proof, signed tree root)
const original = client.exportOriginal(intent.record_hash);
const bundle = await client.fetchProofBundle(intent.record_hash);
await client.close();
```

> [!warn] **Give the intent and its result the same `trace_id`** (the model's tool call id is ideal). Without it the verifier cannot confirm the two records belong to the same action, and the verdict is "cannot verify" (exit code 2). `recordedAction` carries the same trace to both automatically.

## Next steps {#next}

- Hook it into your framework: [Framework examples](examples.md) (OpenAI Agents SDK, Anthropic, LangGraph, MCP, plain HTTP, Python)
- Every option: [TypeScript SDK](sdk-typescript.md), [Python SDK](sdk-python.md)
- Decide what happens when the service is unreachable: [fail-closed and fail-open](failure-modes.md)

## Installing from packed tarballs (optional) {#packages}

The packages are not yet on npm or PyPI. To try them outside the repo, pack them first:

```bash
npm pack -w @adr-ledger/core -w @adr-ledger/sdk -w @adr-ledger/mcp-interceptor --pack-destination ./adrl-packages
npm pack ./tools/verifier --pack-destination ./adrl-packages
# in your project
npm install /path/to/adrl-packages/adr-ledger-core-0.1.0-preview.tgz /path/to/adrl-packages/adr-ledger-sdk-0.1.0-preview.tgz
```

Python wheel: `python -m build sdks/python --wheel --outdir ./adrl-packages` (needs `pip install build`), then `pip install ./adrl-packages/adr_ledger_sdk-0.1.0rc0-py3-none-any.whl`.
