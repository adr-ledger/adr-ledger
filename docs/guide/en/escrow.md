---
title: Encrypted escrow of originals
nav: Encrypted escrow
description: "Encrypted escrow: the SDK encrypts each original and its master secret locally with the business's public key and hands the ciphertext to ADR Ledger, which never holds a key. Setup, modes, the pending list, decryption and error handling."
group: integrate
order: 80
lede: If only the AI vendor keeps the originals and declines to hand them over, the business is left with a string of fingerprints. With escrow the SDK locks each original with the business's lock and gives it to ADR Ledger to keep - the vendor can lock it, ADR Ledger can store it, and only the business can open it.
---

## How it works {#how}

1. The business generates an X25519 key pair and gives the **public key** to the AI vendor to configure in the SDK (and registers it with ADR Ledger). The **private key** stays with the business.
2. For every record, the SDK encrypts "full record + that record's master secret m" in the background into an envelope using HPKE (RFC 9180, X25519 / HKDF-SHA256 / AES-128-GCM).
3. **After** ADR Ledger has accepted the record's fingerprint, the SDK uploads the envelope. ADR Ledger stores ciphertext only, and notes whether the record was already in the log at upload time.
4. After an incident the business downloads the envelope, opens it with its private key, gets the original bundle and passes it to the verifier - no help from the AI vendor needed.

The envelope's associated data binds the tenant, agent, `record_hash` and recipient key; moved to another record or another owner, it fails to decrypt.

## Turn it on {#enable}

```ts
const client = await LedgerClient.open({
  ...,
  escrow: {
    recipientPublicKey: '<business X25519 public key, base64url>',   // provided by the business outside ADR Ledger
    recipientKeyId: '<hex64>',                                       // optional cross-check
    mode: 'upload',                                                  // 'upload' (default) | 'file' | 'both'
    outDir: '/path',                                                 // required for file/both: writes <record_hash>.escrow.json
    retryIntervalMs: 10000,                                          // 0 = no background timer; call flushEscrow() yourself
  },
});
```

```python
LedgerClient(..., escrow={"recipient_public_key": "...", "mode": "upload", "out_dir": None, "retry_interval": 10.0})
```

| Mode | Effect |
|---|---|
| `upload` | Upload to ADR Ledger for safekeeping |
| `file` | No upload; write to `outDir` for you to deliver to the business directly |
| `both` | Both |

## Rules {#rules}

| Rule | Detail |
|---|---|
| Never blocks the main flow | Sealing and upload run in the background; an escrow failure only emits `escrow_failed`, and `record*` results are unchanged. Whether a payment fails closed depends only on whether its fingerprint was accepted |
| Sealed once | The envelope is stored in the original store; retries send the same bytes, so repeated uploads are safe |
| Fingerprint first, escrow second | While the service is unreachable the pending list shows `waiting_for: record_submission`; uploads resume after the re-send |
| Coverage | Every record (including heartbeats and configuration) from the moment escrow was first enabled on that store, except rejected records |
| Configuration errors fail fast | A malformed public key, mismatched key id, or `file` mode without `outDir` makes `open` throw `RecordInputError` |
| Key not registered on the service | Each record stays pending with `last_error: unknown_recipient_key` |
| A different ciphertext already exists | On 409 `escrow_conflict` the SDK compares the SHA-256 of both envelopes; if they differ it emits the **high-severity** event `escrow_conflict_mismatch`, marks the record and stops re-uploading. Deliver with `exportEscrow` or `file` mode instead |

## Status and re-sending {#status}

```ts
client.escrowPending();       // [{record_hash, local_id, phase, waiting_for, recipient_key_id, attempts, last_error, anomaly}]
await client.flushEscrow();   // {sealed, uploaded, written, failed, remaining, stopped_reason}
await client.exportEscrow(h); // that record's envelope (sealed on demand) for direct delivery
client.escrowRecipientKeyId;  // key id of the pinned public key
```

## The business side: keys, download, decryption {#recipient}

```bash
# Python
python -m adr_ledger.escrow keygen key.json                  # secret file mode 0600 - keep it offline
python -m adr_ledger.escrow open key.json envelope.json original.json

# Or the TypeScript CLI in the repo
npx tsx tools/escrow/cli.mts keygen key.json
npx tsx tools/escrow/cli.mts download <base_url> <api_token> <record_hash> envelope.json
npx tsx tools/escrow/cli.mts open key.json envelope.json original.json
```

The verifier can take the envelope directly: `adr-verify bundle.json --escrow envelope.json --escrow-key key.json`. The private key is only used in local memory.

> [!warn] **Lose the private key and the escrow can never be opened.** ADR Ledger holds no key material and cannot recover it. Conversely, deleting the private key is how you make records permanently unrecoverable (for example after a personal-data deletion request).

## Related API {#api}

`GET /v1/escrow/keys` (registered recipient keys; in the technical preview the operator registers them with `POST /v1/admin/tenants/{tenant_id}/escrow-keys`), `POST /v1/escrow` (upload), `GET /v1/escrow`, `GET /v1/escrow/{record_hash}`, `GET /v1/escrow/reconciliation`. See [REST API](api.md#api-escrow).
