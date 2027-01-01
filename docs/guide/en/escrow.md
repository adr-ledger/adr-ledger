---
title: Escrow of originals
nav: Escrow of originals
description: "Each record's original is encrypted inside your systems and handed to ADR Ledger together with its fingerprint; it is opened only with the consent of the side holding the originals, for a claim by the insurer you are covered by, or on a court order or arbitral award, and every opening is publicly logged first. SDK custody settings, retrieving your own copy, the opening procedure, the transition period and retention."
group: integrate
order: 80
lede: When a record is sent, the SDK encrypts the original into a sealed package and sends it in the same request as the fingerprint. ADR Ledger stores it and, in the normal course, neither can nor does open it. This page covers the settings, how to retrieve your own copy, and when a copy can be opened.
---

> [!note] **Transition period (announced 13 December 2026).** The "custodian" (the party holding the inner key) is currently ADR Ledger itself, and one person can approve an opening, so technically ADR Ledger could open a copy. Every opening must first be written to the public opening log; without that entry nothing can be decrypted. Next comes two-person approval, then an outside custodian holding the inner key. Each change is announced in advance, and copies already sent never need to be re-sent.

## Why the original is escrowed {#why}

After an incident the originals are normally handed over by whoever installed the SDK (for example the AI vendor) under the parties' contract, with a deadline written into it (fourteen days in the three-party agreement). The escrowed copy is the fallback: if the originals aren't handed over, or the two sides dispute what was handed over, ADR Ledger can be asked to open its copy (see [When a copy can be opened](#release)).

Every plan sends the encrypted copy, including the free plan; only an Enterprise plan can agree in writing to keep fingerprints only (see [Fingerprints only](#hash-only)).

## How it works {#how}

- Each original (the full record and its master secret m) is encrypted with a random content key (AES-256-GCM) and padded to a multiple of 4096 bytes, so the size doesn't reveal how long the content is.
- The content key is then locked twice: once for you (with your public key, so you can retrieve and open it any time), and once with two locks for opening: an outer lock with ADR Ledger's operator key and an inner lock with the custodian's key. Both are needed.
- The encrypted copy and the fingerprint are written in the same request and the same database transaction; if either is missing the record is refused. The receipt carries a hash of the encrypted copy (`escrow_sha256`), so anyone can later check that what ADR Ledger holds is exactly what it received.
- Both opening private keys are stored only encrypted under cloud key management service (KMS) keys; the server running the website and API has no permission to decrypt, and every use leaves a cloud audit log entry.

## SDK settings {#sdk}

TypeScript:

```ts
const client = new LedgerClient({
  // ...your existing settings...
  custody: {
    ownerPublicKey,      // your own public key; the private key stays with you
    operatorPublicKey,   // outer (ADR Ledger operator) public key
    custodianPublicKey,  // inner (custodian) public key
    operatorKeyId,       // fingerprint of the outer key, checked against the key fingerprints page
    custodianKeyId,      // fingerprint of the inner key
  },
});
```

Python uses the same names in snake_case: `custody={"owner_public_key": ..., "operator_public_key": ..., "custodian_public_key": ..., "operator_key_id": ..., "custodian_key_id": ...}`.

- Generate your own key pair with `python -m adr_ledger.escrow keygen owner-key.json` (or `npx tsx tools/escrow/cli.mts keygen owner-key.json` in the repo): keep the private key file, and put the printed `public_key` into `ownerPublicKey`.
- Compare the outer and inner public keys with the [key fingerprints page](https://adrledger.com/en/keys/) (listed once the key ceremony is complete) and `GET /v1/public/escrow-layer-keys`, then **pin them in your configuration**; put the fingerprints in `operatorKeyId` / `custodianKeyId`, and the SDK refuses to start if they don't match the keys.
- `includeRawInput` / `include_raw_input` (default `true`): the user's own words (`input_summary`) are kept in the full record, so they are escrowed too. With `false` they are not written to the record at all, neither locally nor in escrow.
- If the service requires escrow and `custody` is not set, submissions are refused (422 `escrow_required`); actions held by default, such as payments and deletions, do not run.
- The MCP interceptor (the second recording channel) takes the same `custody` fields; see [MCP interceptor](mcp.md).

## Retrieving your own copy {#owner}

`GET /v1/escrow/sealed/{record_hash}` (tenant API token) returns the envelope; open it locally with your own private key:

```bash
adr-verify bundle.json --escrow envelope.json --escrow-key owner-key.json
```

The verifier recomputes the fingerprint and checks it against the receipt and proof bundle. Every retrieval is written to your access log.

## When a copy can be opened {#release}

Only three cases, and none uses digital certificates or notarization:

| Case | Who asks | Who decides, and how it is confirmed |
|---|---|---|
| **The AI vendor agrees** | The consumer in the records, the other side of the transaction, or their representative, on the site page [Request the originals](/en/request-originals/) (one-time e-mail sign-in; a one-time key made in their own browser) | The side holding the originals (the owner of the escrow account, usually the AI vendor) decides in its console under "Requests to open originals": agree to all, agree to some, decline, or hand over the originals itself. Agreeing takes two confirmations: a two-step code on the spot, then "Confirm" on the console page reached from a confirmation e-mail sent to that person. **No answer within 14 days counts as declining** (one 7-day extension). ADR Ledger does not judge whether the requester is a party |
| **Insurance claim** | The insurer linked to your policy, from its insurer account with a claim number; the person who prepares the request and the person who submits it must be two different claims handlers | You agreed in advance under the policy and confirmed the policy link in your console, so you cannot refuse. The system selects records by the incident period, AI agents and action types the insurer enters (nobody reads the content), limited to records related to that claim, and e-mails you at the same time. Within 5 business days you may object that individual records are unrelated to the claim; ADR Ledger checks the objection on its face and removes or keeps those records |
| **Court order or arbitral award** | The court or tribunal writes to ADR Ledger (official letter, ruling, arbitral award), or a party presents the original | An ADR Ledger approver checks the paper by hand — calling the court registry only on numbers published by the Judicial Yuan, looking the ruling up in the Judicial Yuan database, or checking with the arbitration institution — then registers the check and signs it with the approver key |

Handing the originals over yourself is always quickest: whoever installed the SDK can retrieve them with its own key at any time (see [retrieving your own copy](#owner)) and choose "hand over ourselves" on the request page — no ADR opening, no fee, no public opening entry.

How ADR Ledger opens a copy:

1. one of the authorizations above is in place (the vendor's consent, an insurance claim whose objection period has ended with every objection decided, or the approver's check of a court or arbitral document), and every record is escrowed with its keys not destroyed;
2. an approver approves (one during the transition period; two later);
3. the opening is written to the [public opening log](#log) **first**;
4. the outer and inner layers each check that entry before decrypting; the content is immediately re-encrypted to a one-time public key supplied by the requester, and ADR Ledger keeps no opened content;
5. your custody log records the request, the consent (or the letter) and the opening, and later certificates state "released under authorization" and the number of approvers. A court letter that asks for confidentiality is not notified or written to your custody log, but the public opening log is still written.

The requester opens the release package in the verifier with its one-time private key and recomputes the fingerprints. An opening by ADR Ledger is quoted per case, the same as an evidence certificate (NT$ 15,000–30,000), and paid by the requesting side; insurance claims are billed under the insurer's agreement; handing over by the vendor itself is free.

## Public opening log {#log}

`GET /v1/public/escrow-releases` (no sign-in) and the public mirror file `regions/<region>/escrow-releases.json`. Each entry holds only record fingerprints, a hash of the authorizing document, the type of authorization (`owner_consent` the AI vendor agreed, `insurer_claim` insurance claim, `court_letter`, `arbitral_letter`), the source document fingerprint (for courts and tribunals the fingerprint of the scanned paper, which anyone holding the paper can recompute), approver codes and their number, and the time; no content, customer codes or case numbers, and nothing about the requester's e-mail or reason. The older types (court, arbitration, mutual consent) appear only in entries written before 13 December 2026. Entries written during the single-approver period carry `approvals_required: 1` and the disclosure date `single_approver_disclosed: "2026-12-13"`. The layer key fingerprints, the KMS keys protecting them and the current opening rules are at `GET /v1/public/escrow-layer-keys` (`policy`) and on the [key fingerprints page](https://adrledger.com/en/keys/).

## Retention {#retention}

As agreed, at least five years from receipt. After that the opening keys are destroyed and the encrypted copy can never be opened again. Deleting originals on your side (`destroyOriginals` / `destroy_originals`) deletes only the local copy and does not affect the copy ADR Ledger keeps; a tenant cannot ask ADR Ledger to destroy it early (`POST /v1/escrow/sealed/deletions` always answers 403 `deletion_not_permitted`).

## Fingerprints only {#hash-only}

An Enterprise plan can agree in writing to keep fingerprints only, with no encrypted copy. The ADR Ledger operator sets this under the contract; `GET /v1/escrow/sealed-mode` shows the current mode (`required` or `hash_only`). Certificates mark each such record "original not in escrow", and after an incident only whoever installed the SDK can supply the original.

## Legacy encrypted escrow (retired) {#legacy}

The rest of this page covers a different, older escrow (formats adr-escrow/1 and /2, encrypted to the business's own recipient key) that was in use before v0.1.12. It is not the escrow of originals described above, and it was retired in spec v0.1.12 (2026-12-12).

> [!warn] **Retired - do not configure it.** If the SDK is given the `escrow` option (TypeScript) or `escrow=` (Python), `LedgerClient` throws `RecordInputError` and refuses to start.

### What was retired {#retired}

| Interface | From v0.1.12 |
|---|---|
| `POST /v1/escrow` (upload escrow ciphertext) | Always 410 `escrow_format_retired`; nothing is written |
| Recipient key registration | Also 410 `escrow_format_retired`; keys registered before are still listed and can still be revoked |
| SDK `escrow` option | Throws `RecordInputError` and `LedgerClient` does not start; background sealing and upload were removed |
| `flushEscrow()` / `flush_escrow()`, `exportEscrow(h)` / `export_escrow(h)` | Throw `RecordInputError` |
| `escrowPending()` / `escrow_pending()` | Always return an empty list |
| `escrowRecipientKeyId` / `escrow_recipient_key_id` | Always `null` / `None` |

Fingerprint evidence is unaffected: `record*` submissions, receipts, proof bundles and verification work exactly as before.

### Ciphertext stored before {#existing}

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

### What to change when upgrading the SDK {#migrate}

1. Remove the `escrow` option from the `LedgerClient` configuration, or it will not start.
2. Remove any calls to `flushEscrow` / `exportEscrow` (or the Python equivalents).
3. Originals and the master secret m live only in your own original store: back it up regularly as described in [How do I back up the original store?](faq.md#backup). Records whose m is lost cannot be verified.
