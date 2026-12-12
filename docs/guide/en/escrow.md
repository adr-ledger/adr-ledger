---
title: Encrypted escrow of originals (retired)
nav: Encrypted escrow (retired)
description: "The legacy encrypted escrow of originals (adr-escrow/1 and /2) is retired as of spec v0.1.12 (2026-12-12): no new escrow ciphertext is accepted and the SDK's escrow option refuses to start; ciphertext stored before can still be listed, downloaded and decrypted."
group: integrate
order: 80
lede: The legacy encrypted escrow of originals (formats adr-escrow/1 and /2) is retired as of spec v0.1.12 (2026-12-12) and no longer accepts new ciphertext. This page explains how each interface behaves now, how to retrieve and decrypt ciphertext stored before, and what to change when you upgrade the SDK.
---

> [!warn] **Retired - do not configure it.** If the SDK is given the `escrow` option (TypeScript) or `escrow=` (Python), `LedgerClient` throws `RecordInputError` and refuses to start.

## What was retired {#retired}

| Interface | From v0.1.12 |
|---|---|
| `POST /v1/escrow` (upload escrow ciphertext) | Always 410 `escrow_format_retired`; nothing is written |
| Recipient key registration | Also 410 `escrow_format_retired`; keys registered before are still listed and can still be revoked |
| SDK `escrow` option | Throws `RecordInputError` and `LedgerClient` does not start; background sealing and upload were removed |
| `flushEscrow()` / `flush_escrow()`, `exportEscrow(h)` / `export_escrow(h)` | Throw `RecordInputError` |
| `escrowPending()` / `escrow_pending()` | Always return an empty list |
| `escrowRecipientKeyId` / `escrow_recipient_key_id` | Always `null` / `None` |

Fingerprint evidence is unaffected: `record*` submissions, receipts, proof bundles and verification work exactly as before.

## Ciphertext stored before {#existing}

Escrow ciphertext stored with ADR Ledger before v0.1.12 stays stored. You can:

- List and download it: `GET /v1/escrow` (list), `GET /v1/escrow/{record_hash}` (download the envelope), `GET /v1/escrow/reconciliation` (reconciliation), `GET /v1/escrow/keys` (registered recipient keys). Every download is written to the access log first. See the [REST API](api.md#api-escrow).
- Open it locally with the recipient's private key:

```bash
# Python
python -m adr_ledger.escrow open key.json envelope.json original.json

# or the TypeScript CLI in the repo
npx tsx tools/escrow/cli.mts download <base_url> <api_token> <record_hash> envelope.json
npx tsx tools/escrow/cli.mts open key.json envelope.json original.json
```

The verifier also accepts envelopes directly: `adr-verify bundle.json --escrow envelope.json --escrow-key key.json`. The private key is only used in local memory. CLI exit codes are listed under [Error codes](errors.md#escrow-cli).

> [!warn] **Lose the private key and the escrow ciphertext can never be opened.** ADR Ledger holds no key material and cannot recover it for you.

## What to change when upgrading the SDK {#migrate}

1. Remove the `escrow` option from the `LedgerClient` configuration, or it will not start.
2. Remove any calls to `flushEscrow` / `exportEscrow` (or the Python equivalents).
3. Originals and the master secret m live only in your own original store: back it up regularly as described in [How do I back up the original store?](faq.md#backup). Records whose m is lost cannot be verified.
