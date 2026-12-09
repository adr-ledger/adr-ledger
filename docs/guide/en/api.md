---
title: REST API reference
nav: REST API
description: "ADR Ledger REST API reference generated from docs/spec/openapi.yaml: intake and receipts, logs and proofs, two-path reconciliation, encrypted escrow, customer console and operator endpoints."
group: reference
order: 100
generate: openapi
lede: Use the SDK whenever you can - intake requires canonicalization, salting, signing and receipt verification, and the SDK does all of it. This page is for custom implementations, debugging and clients in other languages.
---

## Conventions {#conventions}

- Base URL: the local development ledger runs at `http://127.0.0.1:8791` (see [Quickstart](quickstart.md)); the production URL will be published at launch.
- Auth: `Authorization: Bearer <token>`. Three kinds: the **tenant API token** agents use to submit, the **console credential** (`adrl_c_...`), and an **operator token** used to create tenants during the technical preview (development and demo only). Production adds mTLS.
- Format: JSON (UTF-8) requests and responses. Times are `YYYY-MM-DDTHH:mm:ss.sssZ`; hashes are 64 lowercase hex characters.
- Errors: `{"error": "<code>", "message": "...", "details": ...}` - see [Errors](errors.md).
- Submission structure: JSON Schemas for the envelope and the five record types are in `docs/spec/schemas/`.
