---
title: Data and privacy
nav: Data and privacy
description: "Everything ADR Ledger receives or keeps: what each item contains, why it is needed, how long it is kept, whether it is plaintext and whether it may be personal data - and what would and would not leak in a breach."
group: policy
order: 130
lede: ADR Ledger receives or keeps only the data listed below; anything else is refused. Each row says why it is needed, how long it is kept and whether it is plaintext.
---

> [!note] This page describes the design during the invitation-only pilot. The binding terms will be the data processing agreement signed with the contract. Whether something is personal data depends on the facts of each case; nothing here is legal advice.

## What ADR Ledger gets, and what it doesn't {#never}

1. **Record originals: only as ciphertext.** Conversations, arguments, amounts, counterparties and the user's own words are encrypted on your side and handed to ADR Ledger together with the fingerprint (see [Escrow of originals](escrow.md)); the plaintext stays only in your local original store. The ciphertext stays closed in the normal course and is opened only with the consent of the side holding the originals, for an insurance claim (records related to the claim only), or on a court order or arbitral award, under a procedure that is publicly logged first. During the transition period ADR Ledger holds both keys and could technically open it, which is why every opening must leave a public entry. Enterprise customers with a written fingerprints-only agreement send no ciphertext.
2. **Each record's master secret m and salt: never in plain form.** The plaintext submission fields have no such fields, and any key containing `salt` or `secret` in a submission is rejected; m exists only inside the encrypted original and reaches only the requester when a copy is opened.
3. **Legacy escrow private keys** (retired in v0.1.12): the SDK encrypted on your side, and the private key stays with the business.

## Record store: kept with each record {#records}

| Data | Content | Why | Retention | Plaintext? | Personal data? |
|---|---|---|---|---|---|
| Fingerprint `record_hash` | SHA-256 of the canonical record plus salt | The core of the evidence, compared with the original later | Permanent | No (salted hash) | Possibly. The fingerprint alone can't be worked back, but the salt is inside the encrypted original ADR Ledger keeps; ADR Ledger handles it as a processor |
| Previous fingerprint `prev_hash` | The same agent's previous fingerprint | Shows whether records are missing | Permanent | No | As above |
| Identifiers | `tenant_id`, `vendor_id`, `deployer_id`, `agent_id`, `signer_key_id`, agent public key | Indexing, access rights, signature checks | Permanent | Yes (opaque codes) | Usually not for companies; sole proprietors can be linked via account data |
| Action attributes | `phase`, `intent_seq`, `action_class`, `risk_tier`, `human_in_loop`, `approval_kind`, `error_correction_offered` | Reports, coverage statements | Permanent | Yes (enumerations, sequence numbers) | Not about a person, except personal-assistant agents serving a single individual |
| Technical metadata | Spec version, canonicalization, SDK version, tool-list and capture-policy hashes, completeness / byte count / enumerated exclusion reasons, data region | Verification rules, coverage, data residency | Permanent | Yes | No; exclusion reasons are enumerations only and free text is refused |
| Client time `client_time` | Your server clock | Recorded but not relied on; used to compare clock drift | Permanent | Yes | For personal-assistant agents it may reveal routines |
| Data categories `data_categories` (optional, off by default) | Enumerated personal-data categories | Showing which kinds of personal data were processed | Permanent | Yes | Categories do not identify anyone; commercially sensitive |
| Recipient domain `recipient_domain` (optional, off by default) | Recipient domain or an assigned recipient code | Showing where something was sent | Permanent | Yes | A personal domain can identify someone; use a recipient code instead |
| Heartbeats | Records since last, queue depth, uptime seconds | Continuity of recording | Permanent | Yes | No |
| Receipts | Sequence number, tree size, signature, receipt time, maximum merge delay | Proof the record was written before the action | Permanent; you keep copies | Yes | No |

Fingerprints are kept **permanently**, including on the free plan; plans limit monthly record volume, not retention.

## Log and outside proofs: permanent, mostly public {#proofs}

| Data | Content | Retention | Plaintext? |
|---|---|---|---|
| Merkle tree nodes, signed tree roots | Hashes of hashes | Permanent | No |
| Timestamp tokens | A timestamp authority's signature and time over a tree root | Permanent | Yes (contains only the root hash) |
| Bitcoin anchor proofs, public mirrors | Combined tree roots, Bitcoin transaction proofs | Permanent, public | Yes (contains only combined roots) |
| Continuity reports, coverage | Statistics, outage records | Same as records | Yes |

None of these contain any original content or personal data.

## Escrow store {#custody}

| Data | Content | Why | Retention | Plaintext? | Personal data? |
|---|---|---|---|---|---|
| Encrypted original | The full record (including the user's own words) and its m, encrypted on your side and padded to a fixed size | To supply the original in a dispute with the consent of the side holding the originals, for an insurance claim (related records only), or on a court order or arbitral award | At least five years as agreed; keys destroyed afterwards | No | Yes. Encryption isn't anonymization; ADR Ledger keeps it as a processor |
| Key wraps | The content key, locked once for you and once (two layers) for opening | Your own retrieval; opening under the procedure | Same | No | Same |
| Public opening log | Record fingerprints, a hash of the authorization, its type, approver codes and number, time | So every opening leaves a public, permanent trace | Permanent, public | Yes | No content, customer codes or case numbers |

At current volumes the ciphertext lives in the database (append-only, with point-in-time recovery and daily backups); at larger volumes it moves to write-once object storage in the same format. All of it stays in the Taiwan region.

## Escrow store (legacy, retired in v0.1.12) {#escrow}

The legacy encrypted escrow no longer accepts new ciphertext as of spec v0.1.12 (see [Legacy encrypted escrow (retired)](escrow.md#legacy)); the table below applies only to ciphertext stored before.

| Data | Content | Retention | Plaintext? |
|---|---|---|---|
| Escrow ciphertext | The original and its m, encrypted on your side with the business's public key | Per plan, by default the same as records; deleting the private key makes it unopenable forever | No (ADR Ledger has no key) |

Encryption is not anonymization: under the GDPR the ciphertext is still personal data and ADR Ledger acts as processor.

## Personal data ADR Ledger holds for itself {#own}

What ADR Ledger collects for its own operations - and the part that really contains personal data. It is kept in **separate databases, with separate access and separate keys** from the record store:

| Data | Content | Why | Retention |
|---|---|---|---|
| Tenant accounts and contacts | Company name, registration number, contact names, email, phone, console accounts, MFA, login history, code mapping | Contracts, notices, access control; the only place codes link back to companies | Term of contract plus 5 years, or longer where the law requires |
| Billing | Invoices, payment history, billing contacts (card numbers are handled by the payment provider, never by ADR Ledger) | Charging, tax | Accounting vouchers 5 years, ledgers 10 years |
| API access logs | Source IP, client certificate serial, request time, response code | Security, abuse detection | 1 year |
| Record access, certificate requests, preservation notices | Requester (company and handling person's name, title, contact), case reference, sequence numbers involved, access history | Chain of custody, conflict-of-interest review | Same as the records involved |
| Certificates and proof-bundle copies | Facts, verification results, custodian statement | Re-issue, court review | Same as the records involved |

## What a breach of the platform would expose {#breach}

- **Record store**: salted fingerprints, enumerations and codes. Without salts the originals cannot be worked out (each salt is at least 128 bits and must be attacked record by record). At most an attacker learns each coded tenant's action volume, type mix and timing; tenants that enabled optional fields also expose data categories and recipient domains.
- **Escrow store**: ciphertext only. Reading it also requires the use of both the outer and the inner key, which are protected by a cloud key management service; the server running the website and API has no permission to decrypt.
- **Legacy escrow store**: only ciphertext stored before the retirement; the private keys are with the businesses.
- **Account store as well**: codes could be linked to named companies, attributing the information above to specific customers - which is why the account and record stores are separated. The actual personal data at risk is in accounts, billing, access logs and access requests; breach notification follows Taiwan's Personal Data Protection Act and the GDPR.
- **Not exposed by a database breach alone**: record originals, master secrets and salts, system prompts, arguments, counterparties and amounts (all inside the ciphertext). An attacker who also gained the use of both keys could decrypt them — the main risk during the transition period, reduced by separating permissions and auditing every use of the keys.

## Deletion requests {#deletion}

ADR Ledger's log is append-only and fingerprints are never deleted. To make a record impossible to link to its original, whoever holds the original deletes it together with its m (so the salt can no longer be recomputed); where escrow ciphertext was stored before, the business also deletes its private key. Encrypted originals in the escrow store are handled under the agreed retention period.

## How you can send less {#minimize}

- The optional plaintext fields (`data_categories`, `recipient_domain`, `reconcile_tag`) are off by default; leave them off unless you need them.
- Use a recipient code instead of `recipient_domain` for personal domains.
- Use the capture policy (`capture_policy`) to decide what the original store keeps; fields left out are marked in `excluded` with an enumerated reason and disclosed on certificates.
