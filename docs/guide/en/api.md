---
title: REST API reference
nav: REST API
description: "ADR Ledger REST API reference generated from docs/spec/openapi.yaml: intake and receipts, logs and proofs, two-path reconciliation, escrow of originals, customer console and operator endpoints."
group: reference
order: 100
generate: openapi
lede: Use the SDK whenever you can - intake requires canonicalization, salting, signing and receipt verification, and the SDK does all of it. This page is for custom implementations, debugging and clients in other languages.
---

## Conventions {#conventions}

- Base URL: the local development ledger runs at `http://127.0.0.1:8791` (see [Quickstart](quickstart.md)); the production service is invitation-only and its URL is provided to pilot participants.
- Auth: `Authorization: Bearer <token>`. Three kinds: the **tenant API token** agents use to submit, the **console credential** (`adrl_c_...`), and an **operator token** used only by the ADR Ledger operator (to create tenants in development and demo; in production for operator tasks such as setting plans — customers never receive it).
- Format: JSON (UTF-8) requests and responses. Times are `YYYY-MM-DDTHH:mm:ss.sssZ`; hashes are 64 lowercase hex characters.
- Errors: `{"error": "<code>", "message": "...", "details": ...}` - see [Errors](errors.md).
- Submission structure: JSON Schemas (spec v0.1.6) for the envelope and the five record types: [envelope](../../spec/schemas/0.1.6/envelope.schema.json), [intent](../../spec/schemas/0.1.6/record.intent.schema.json), [result](../../spec/schemas/0.1.6/record.result.schema.json), [heartbeat](../../spec/schemas/0.1.6/record.heartbeat.schema.json), [config](../../spec/schemas/0.1.6/record.config.schema.json), [incident_notice](../../spec/schemas/0.1.6/record.incident_notice.schema.json). Each file's `$id` is its download URL on the website (`https://adrledger.com/spec/0.1.6/...`). Versions before v0.1.6 use `https://adr-ledger.dev/spec/0.1/...` as `$id`; only the `$id` differs, the format is identical, and the older files are archived on the website under `/spec/0.1/`.
