---
title: FAQ
nav: FAQ
description: "Developer FAQ: latency, offline behaviour, backing up the original store, key management, multiple agents, mixing Python and TypeScript, implementing without the SDK, the demo key, pricing and general availability."
group: policy
order: 140
lede: The questions we hear most before an integration. Anything else - write to hello@adrledger.com.
---

## Does it slow the AI down? {#latency}

An intent waits for its receipt synchronously - normally one HTTP round trip (design target 50-150 ms); computing the fingerprint and writing the store take under 5 ms. Only actions wait; model reasoning and conversation are unaffected. While the service is unreachable, fail-open records are queued without waiting during the circuit-breaker window - see [fail-closed and fail-open](failure-modes.md#breaker).

## Do I record every action? Reads too? {#what-to-record}

Record every **action with outside effect**: payments, orders, emails, deletions, data changes, external API calls, file writes, and reads of personal data (`read_personal_data`). Plain lookups that involve no personal data can be skipped. Write your choice down in `capture_policy`; it goes into the configuration record, so later you can show "we decided not to record these".

## How do I back up the original store? {#backup}

The store is one SQLite file (plus `-wal` and `-shm`). Use SQLite's online backup, or copy the three files while the process is stopped, keeping mode 0600. Records whose master secret m is lost cannot be verified, so back it up regularly and keep a copy off-site, like any other critical data. With escrow you can also retrieve the encrypted original (including m) from ADR Ledger with your own key (see [Retrieving your own copy](escrow.md#owner)), but that doesn't replace your own backups.

## Several agents on one machine? {#multi-agent}

Each agent process gets its own `agentId`, its own key and its own `storePath`. Never open the same store file from two processes.

## Where should the agent key live? {#keys}

A 32-byte software key is fine for development. In production keep it in your own KMS or HSM and implement the `Signer` interface (TypeScript: `keyId`, `publicKey`, `async sign(bytes)`; Python: `key_id`, `public_key`, `sign(bytes)`). If a key leaks, revoke it in the console; submissions signed with it then get 403 `key_revoked`.

## Why set the log public keys (ledgerKeys)? {#ledger-keys}

The SDK uses them to check that every receipt really was signed by ADR Ledger. If unset, the first connection remembers the key the service presents (trust on first use) and unknown keys are refused afterwards. In production set them explicitly and compare with the fingerprints ADR Ledger publishes.

## Can I mix TypeScript and Python? {#mixed}

Yes. Both SDKs use the same record format, fingerprint algorithm and store format, and produce byte-identical records for the same inputs; either can read a store written by the other.

## Can I implement it without the SDK? {#no-sdk}

Yes, but you must get all of it right: JCS canonicalization, a master secret and salt per record, atomic storage of original and m, Ed25519 signatures, receipt verification, and re-sending the same submission. The spec is in `docs/spec/` and test vectors in `docs/spec/test-vectors/`. The [plain HTTP example](examples.md#http) shows the HTTP calls for submitting and fetching proofs. In most cases the SDK is less work.

## Does the SDK prove the AI did not lie? {#limits}

No. ADR Ledger proves a record existed by a certain time and has not changed since; it does not prove the record faithfully reflects what the AI did. If the party running the SDK records something false at the source, you need a second channel (the [MCP interceptor](mcp.md), the business keeping fingerprints of its own settings) to cross-check. The interceptor also runs in your own environment, so it makes forging harder but is not a third-party witness.

## Can I use records signed with the demo key? {#demo-key}

No. The demo environment and the local development ledger use a public demo key (derived from a public string, so anyone can sign with it), a simulated timestamp authority and a Bitcoin test network. The verifier labels them "demo key, not evidence".

## How is it priced? {#pricing}

The free plan covers up to 100,000 records a month and up to 5 AI agents; fingerprints are kept permanently, the encrypted originals for at least five years under your agreement, proof bundles can be downloaded at any time, and the verifier is always free. Volume beyond that is billed separately by arrangement. Enterprise plans (a written three-party agreement with service levels, single sign-on, higher limits) are by arrangement, and evidence certificates are priced per request; opening the encrypted copy ADR Ledger keeps is quoted per case, the same as a certificate - see [Pricing](https://adrledger.com/en/#pricing). "Three-party mode" means the AI vendor and the business using the AI both connect and get equal access to the same records: inviting the other side from the console works on any plan, while the written three-party agreement is part of the Enterprise plan. We are in an invitation-only pilot and nothing is charged during the pilot; nothing here is a formal quote.

## When will it be generally available? {#ga}

The production service went live on December 10, 2026 and is available by invitation for now; public sign-up opens once lawyers have reviewed the terms and other legal agreements. Production signing key fingerprints are on the [key fingerprints](https://adrledger.com/en/keys/) page. To join the pilot, write to hello@adrledger.com.
