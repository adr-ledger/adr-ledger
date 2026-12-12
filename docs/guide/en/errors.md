---
title: Errors
nav: Errors
description: "ADR Ledger error reference: intake check order and error codes, console API errors, SDK exceptions, the MCP interceptor's -32050, verifier exit codes, and what to do about each."
group: reference
order: 110
lede: The intake API runs its checks in a fixed order, answers with the first failure and writes nothing. Errors are always JSON with an error code, a message and optional details.
---

## Intake API (POST /v1/records) {#intake}

Checks, in order:

| Order | Check | HTTP | `error` | What to do |
|---|---|---|---|---|
| 1 | API token valid | 401 | `unauthorized` | Check the token and environment |
| 2 | Envelope and record match the spec (phase-specific fields; no salt or reserved fields) | 422 | `schema_invalid` | See `details`; the SDK normally prevents this |
| 3 | `tenant_id` equals the token's tenant | 403 | `tenant_mismatch` | Wrong tenant id configured |
| 4 | `home_region` equals the service region | 422 | `wrong_region` | Connected to another region's service |
| 5 | Optional plaintext fields enabled by the tenant | 422 | `optional_field_disabled` | Enable them under "Optional fields" in the console, or stop sending them |
| 6 | Agent belongs to the tenant and is active | 403 | `unknown_agent` | Wrong or disabled agent id |
| 7 | Signing key belongs to the agent and is active | 403 | `unknown_key` / `key_revoked` | Use a valid key; revoked keys cannot submit |
| 8 | Ed25519 signature valid | 422 | `bad_signature` | Key and key id do not match, or the submission was altered |
| 8a | `vendor_id` / `deployer_id` match the registration; when the agent is registered to serve a party, a code that is present must be that party (a missing code is accepted and inferred from the agent registration: the response carries `party_inferred: "agent_registration"`) | 422 | `party_tag_mismatch` | See `details.problems[]`; records cannot be labelled with unregistered parties |
| 8b | When the service requires escrow, the same request must carry the encrypted original, matching this record and sealed to the current layer keys (not needed under a written fingerprints-only agreement) | 422 | `escrow_required` / `escrow_hash_mismatch` / `escrow_mismatch` / `escrow_layer_key_unknown` / `escrow_wrap_unsupported` | Set `custody` in the SDK (see [Escrow of originals](escrow.md#sdk)); `escrow_layer_key_unknown` means a pinned key was retired — compare with the key fingerprints page again |
| 9 | Same `record_hash` already present: byte-identical submission and signature returns 200 with the original receipt; otherwise | 409 | `record_hash_conflict` | Same fingerprint, different content; the SDK then fetches the original receipt with GET and compares |
| 10 | Write failed, database unavailable | 503 | `unavailable` (with `Retry-After`) | Retry with **the same** submission; do not regenerate it |

Success: 201 with the receipt. Re-sending the same submission: 200 with the same receipt (same sequence number, time and signature).

**Why retry with the same submission?** Every record has its own salt; regenerating it creates a different record. The SDK always re-sends the same signed submission from the original store.

## Other API errors {#other-api}

| `error` | HTTP | Where | Meaning |
|---|---|---|---|
| `not_found` | 404 | lookups | Not found. Console APIs also answer 404 when you have no access, never revealing whether a record exists |
| `bad_request` | 400 | query parameters | Malformed parameter |
| `escrow_format_retired` | 410 | `POST /v1/escrow`, recipient key registration | The legacy encrypted escrow was retired in v0.1.12; nothing is written. See [Legacy encrypted escrow (retired)](escrow.md#legacy) |
| `deletion_not_permitted` | 403 | `POST /v1/escrow/sealed/deletions` | A tenant cannot destroy the encrypted original ADR Ledger keeps; ADR Ledger destroys the keys when the retention ends. See [Retention](escrow.md#retention) |
| `forbidden` | 403 | console | A co-client (read-only) called an operation reserved for the contracting party |
| `conflict` / `idempotency_conflict` | 409 | console | State conflict; the same `Idempotency-Key` was sent with different content |
| `unavailable` | 503 | all | Retry later |

## SDK exceptions {#sdk}

| Exception | When | Did the action run? | What to do |
|---|---|---|---|
| `FailClosedError` `reason: 'unavailable'` | Fail-closed class; timeout, connection failure, 408 / 429 / 5xx | **No** | Tell the model or user to try later; the SDK already queued a `not_executed` result |
| `FailClosedError` `reason: 'receipt_invalid'` | The receipt's signature or content did not verify | **No** | Same; if it persists, check the `ledgerKeys` pin |
| `LedgerRejectedError` `reason: 'rejected'` | Fail-closed class rejected with a 4xx (other than 409) | **No** | Usually configuration: revoked key, optional field not enabled, identifier mismatch |
| `StoreWriteError` | Local original store write failed | **No** (any class) | Fix disk or permissions (directory must be 0700); nothing was sent |
| `RecordInputError` | Input violates the spec | **No** | Fix the input |
| `ReceiptInvalidError` | A proof from `fetchProofBundle` did not verify locally | - | Keep the files and contact us |
| `ActionNotConfirmedError` | `requireConfirmation` / `require_confirmation`: the user rejected, timed out, the callback failed, or the shown content did not match the executed parameters | **No** | The intent (with the outcome) and a `not_executed` result were still recorded; tell the user |

Fail-open classes do not throw when the service is unreachable: they return a handle with `status: 'queued'`. Rejected records return `status: 'rejected'` and emit a `rejected` event.

## MCP interceptor {#mcp}

| Code | Meaning |
|---|---|
| JSON-RPC `-32050`, `data.adr_ledger = "blocked"` | A fail-closed (or unclassifiable) tool was blocked because the service was unreachable, the receipt invalid or the record rejected; the tool was **not** called |

## Verifier exit codes {#verifier}

| Exit code | Verdict |
|---|---|
| `0` | Consistent |
| `1` | Inconsistent |
| `2` | Cannot verify |
| `64` | Usage or file-read error |

## Escrow CLI exit codes {#escrow-cli}

Used to open escrow ciphertext stored before v0.1.12. `0` success, `2` decryption or check failed, `64` usage error.
