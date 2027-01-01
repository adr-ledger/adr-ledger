---
title: Concepts
nav: Concepts
description: "ADR Ledger core concepts: four layers, three records (configuration, intent, result), how the fingerprint is computed, who holds what, and which files a check needs."
group: start
order: 30
lede: "Four things in plain language: which records exist, what ADR Ledger receives, who vouches for the time, and who can produce what after an incident. Every term in the rest of the docs comes from this page."
---

## Parties {#roles}

| Party | Where it sits | Identifier in code |
|---|---|---|
| The business (the company that deploys the AI, e.g. an online store) | Sets the AI's rules (for example "store credit up to 1,000") and answers for what the AI does | `deployer_id` (`dp_...`) |
| AI vendor | Provides the AI agent system; the SDK is usually installed here | `vendor_id` (`vd_...`) |
| Model company | Provides the underlying large language model; the configuration record names the model version | `model_provider`, `model_id` |
| Customer | The person talking to the AI; never touches this system | - |
| ADR Ledger | Independent third party: receives fingerprints, returns signed receipts, adds them to a log and gets outside proof of time | `log_id`, `signer_key_id` |

When a business connects to a model and builds the agent itself, it is both the deploying business and the SDK installer; no AI vendor is involved.

A **tenant** is the unit you sign up and get billed as; each tenant has its own log. An **agent** is one AI process that takes actions; each agent has its own key and its own chain of records.

## Three records {#three-records}

Every action produces at least two records, plus the configuration in effect at the time - three in total:

| Record | When | What it holds | SDK method |
|---|---|---|---|
| Configuration (`config`) | At start-up and whenever settings change | System prompt, policy documents, tool list, capture policy, authorization scope, model version, fail policy | `recordConfig` |
| Intent (`intent`) | **Before** the action runs | What is about to happen (tool and arguments), action class, risk tier, human approval, amount and counterparty | `recordIntent` |
| Result (`result`) | After the action finished or failed | Outcome status, result content, which intent it belongs to | `recordResult` |

The records point at each other by fingerprint: an intent carries `config_hash` (the fingerprint of the configuration record in effect), a result carries `intent_hash`. Every record of an agent also carries `prev_hash`, the fingerprint of that agent's previous record, so the records form a chain and a missing one shows up as a gap.

Two supporting record types: **heartbeat** (`heartbeat`, every 60 seconds by default, showing the agent was running and recording during that period) and **incident notice** (`incident_notice`: a problem was found and who was told).

> Why separate "before" and "after"? Because "written before the action" is what stops records from being made up afterwards. The SDK also puts the receipt's sequence number into the action itself (HTTP header `X-Attest-Seq`, a payment memo, an email header), so the other side's systems keep that number too - proof that the record came first.

## How the fingerprint is computed {#fingerprint}

1. The SDK canonicalizes the whole record with RFC 8785 (JCS); strings are normalized to Unicode NFC first.
2. Each record gets its own 32-byte **master secret m**; the record's **salt** is derived from m with HKDF-SHA256.
3. `record_hash = SHA-256(canonical bytes || salt)`. That is the "fingerprint".
4. The master secret and the original record are written to the local **original store** in one SQLite transaction, and only then sent.

The salt stops short contents (for example "I agree") from being guessed by trying every possibility. The price: **if m is lost, that record can no longer be verified.** Back up the original store like any other critical data (see the [FAQ](faq.md#backup)).

### Plaintext fields and hashed fields

Record fields come in two kinds:

- **Plaintext fields** are sent to ADR Ledger and it can read them. Only enumerated values, identifiers, hashes, integers and booleans are allowed - **never free text**. For example `action_class: "payment"`, `risk_tier: 2`, `human_in_loop: "none"`.
- **Hashed fields** stay in plain form only in your original store; ADR Ledger gets the fingerprint of the whole record and a copy of the whole record encrypted on your side (see [Escrow of originals](escrow.md)). For example the tool name, arguments, amount, counterparty, a summary of the user's message.

The full field list is in `docs/spec/01-record.md`. The SDK puts each input on the right side automatically - see [TypeScript SDK](sdk-typescript.md#inputs).

## Four layers {#layers}

| Layer | Where | What happens | What it solves |
|---|---|---|---|
| Layer 0: client-side fingerprint | Your code (the SDK) | The fingerprint is computed before the action; the original and m stay local | The original is encrypted locally before it is sent and ADR Ledger keeps it closed; personal data and trade secrets never leave in plain form |
| Layer 1: instant receipt | ADR Ledger | The fingerprint goes into an append-only Merkle log and a receipt with sequence number and signature comes straight back | Proof the record was written before the action; sequence numbers make gaps visible |
| Layer 2: outside timestamp | A timestamp authority (RFC 3161) | Each batch's tree root is stamped by an independent timestamp authority | The time is vouched for by a third party with no stake in ADR Ledger |
| Layer 3: public anchor | Bitcoin (OpenTimestamps) and public mirrors | The combined tree root is regularly written into a Bitcoin block and published to public mirrors | Still verifiable if ADR Ledger shuts down, loses a key, or the timestamp authority closes; not even ADR Ledger can rewrite it |

In the demo environment and the local development ledger, layers 2 and 3 use a simulated local timestamp authority and a Bitcoin test network (regtest). The verifier labels them "not evidence".

## Who holds what {#who-holds-what}

| Data | The business | AI vendor (where the SDK runs) | ADR Ledger | Anyone |
|---|---|---|---|---|
| Original record and master secret m | No (Yes when the business runs the SDK itself) | Yes - local original store | Encrypted copy (closed in the normal course; opened with the consent of the side holding it, for an insurance claim, or on a court order or arbitral award, publicly logged first) | No |
| Fingerprints, plaintext fields, receipts | Can download with access rights | Yes - receipt copies in the original store | Yes | No |
| Signed tree roots, timestamps, Bitcoin anchors | Yes | Yes | Yes | Yes - public |
| Verifier | Yes | Yes | Yes | Yes - open source |

ADR Ledger never gets the original, the master secret m or the salt in plain form; it keeps an encrypted copy of the original. The complete inventory is in [Data and privacy](data-privacy.md).

## How a check works {#verify}

Checking one record takes three things, all usable offline:

1. **Original bundle** (`*.original.json`): the full record plus its salt, exported by whoever holds the original (`exportOriginal`). The salt is handed over, never m.
2. **Proof bundle** (`*.bundle.json`): receipt, inclusion proof, signed tree root, timestamp and anchor proofs (`fetchProofBundle`, or download from the console).
3. **The log-key fingerprint ADR Ledger publishes**, to confirm the proof bundle really was signed by ADR Ledger; passed to the verifier with `--trust-key`.

The verifier opens with a one-line verdict - **consistent**, **inconsistent** or **cannot verify** - then lists each check. See [Verifier](verifier.md).

## What this cannot prove {#limits}

- **Records falsified before they are sent.** If the party running the SDK records something false at the source, ADR Ledger can only prove it was not changed afterwards. The remedy is a second channel: the business keeps fingerprints of the settings it sent, and the [MCP interceptor](mcp.md) records tool calls under its own key - forging then means making several records agree. The interceptor also runs in the audited party's environment, so it makes forging harder but is not a third-party witness.
- **Actions that were never sent.** An unrecorded action does not appear. Heartbeats, sequence numbers and the `prev_hash` chain make a missing stretch visible, but cannot prove no action bypassed the SDK.
- **Whether the content is right or lawful.** A record proves what the AI did, not whether it should have.
