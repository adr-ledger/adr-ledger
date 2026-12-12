---
title: Verifier CLI
nav: Verifier
description: "adr-verify, the open-source verifier (MIT): checks originals, inclusion proofs, ADR Ledger signatures, timestamps and Bitcoin anchors fully offline. Commands, options, exit codes, checks and the three verdicts."
group: verify
order: 90
lede: You do not need to contact ADR Ledger, or trust it, to check a record. The verifier runs on your own machine and makes no network requests; the command line and the single-file web page share the same verification code.
---

## Install {#install}

```bash
# Technical preview: install the tarball packed from the repo (single file, no runtime dependencies)
npm install -g ./adr-ledger-verifier-0.1.0-preview.tgz
adr-verify --help
# After release
npm install -g @adr-ledger/verifier@preview      # or npx @adr-ledger/verifier@preview --help

# Or build in the repo and run it directly
npm run build:all
node tools/verifier/dist/adr-verify.mjs --help
```

Web version: open `tools/verifier/dist/adr-verify.html` in a browser (`file://` works, offline is fine) and drop the files in. The same page is also served on the website at [/verifier/](https://adrledger.com/verifier/) (it still runs in your browser and never uploads files).

## Step one: compare ADR Ledger's key fingerprint {#trust-key}

The log public key inside a proof bundle is only a snapshot and **does not prove the key belongs to ADR Ledger** - anyone can create a key, build a tree and sign receipts. So the verifier asks you for the key fingerprint ADR Ledger publishes:

- Key on the verifier's built-in list (production keys): trusted automatically.
- Not on the list: compare the fingerprint in the report with the one ADR Ledger publishes (the [published key fingerprints](https://adrledger.com/en/keys/) page, public mirrors, certificates), then pass it with `--trust-key <fingerprint>`. Without it the verdict is **cannot verify**.
- The demo key (`adrl-tw-demo`, derived from a public string) is listed for recognition only and **never trusted automatically**. With `--trust-key` the report header and verdict say "demo key, not evidence".

> [!warn] Pin a fingerprint handed to you by a forger and a forged bundle will also come out "consistent". Always take the fingerprint from ADR Ledger's own published channels. Taiwan production keys are in force from 2026-12-10 (the list also keeps the demo key, labelled as such). The keys in force, the list version and the rotation / revocation log are on [published key fingerprints](https://adrledger.com/en/keys/).

## Common commands {#usage}

```bash
adr-verify intent.bundle.json --record intent.original.json --trust-key <fingerprint>   # one record
adr-verify *.json --trust-key <fingerprint>              # configuration / intent / result at once, paired automatically
adr-verify ... --json                                    # machine-readable report
adr-verify ... --strict                                  # unchecked time and anchor also mean "cannot verify"
adr-verify bundle.json -r record.json --m <master secret m>   # when the original has no salt attached
adr-verify bundle.json --escrow env.json --escrow-key key.json   # decrypt an escrow envelope to get the original
adr-verify certificate.json --record ...                 # evidence certificate
```

| Option | Notes |
|---|---|
| `--trust-key <fingerprint>` | Pin ADR Ledger's log key (repeatable) |
| `--record` / `-r <file>` | Original bundle or full record |
| `--salt` / `--m` | When the original has no salt attached |
| `--strict` | Treat timestamp and anchor as required |
| `--tsa-root <cert>` | Additional trusted timestamp-authority root (PEM or DER, repeatable); by default only the built-in roots |
| `--block-headers <json>` | Your own Bitcoin block headers `{"<height>": "<80-byte hex>"}` |
| `--bitcoin-network regtest` | Demo only: the report says "regtest demo, not evidence" |
| `--mirror <dir or file>` | Public tree-root mirror for cross-bundle comparison (repeatable) |
| `--escrow` / `--escrow-key` | Decrypt an escrow envelope |
| `--json` | JSON report |

## Exit codes and the three verdicts {#exit-codes}

| Exit code | Verdict | Meaning |
|---|---|---|
| `0` | Consistent | All required checks passed |
| `1` | Inconsistent | A check failed (e.g. the original was changed, a signature does not match, times are out of order) |
| `2` | Cannot verify | Nothing failed, but a required check could not be done (e.g. no pinned key, missing file) |
| `64` | - | Usage or file-read error |

"Not checked" never counts as passing. Timestamp and anchor are not required by default; if unchecked, the verdict states that it "does not extend to time and anchoring". With `--strict` it becomes cannot verify.

## Checks {#checks}

| # | Check | Proves | Does not prove |
|---|---|---|---|
| 0 | File format and version | Fields present, version adr-ledger/0.1; any duplicate JSON key makes the file malformed | - |
| 1 | Original unchanged | Original + salt recomputes the fingerprint ADR Ledger received; submitted plaintext fields match the original both ways; agent signature valid | That the content is true or the action lawful; falsification before sending |
| 2 | Record is in the batch | Inclusion proof reaches the signed tree root; consistency proof (if attached) | That no unsent records exist |
| 3 | Issued by ADR Ledger | Signatures on tree root and receipt; key on the built-in list or `--trust-key` | That the key really is ADR Ledger's (depends on the fingerprint you pinned) |
| 4 | Point in time | RFC 3161 timestamp: the record existed "no later than" a time | When the event actually happened |
| 5 | Unchangeable even by ADR Ledger | Log root included in the regional tree and anchored in Bitcoin via OpenTimestamps | That the content is true |
| 6 | Per-action confirmation (v0.1.8; only when the intent declares one) | The plaintext declaration matches the confirmation in the original; amount, currency and counterparty on the confirmation screen equal the executed parameters (parameters are also bound by hash) | That the user actually saw the screen or who confirmed; **a UI confirmation is not an authorization**. Needs the original; without it the check is "not verified" and not counted |
| + | Across bundles and public mirrors | Tree roots of the same log agree; same size with different roots is reported as "fork evidence" | Forks outside the files you supplied |
| + | Three-record linkage | Result points to its intent with the same trace; the intent's configuration matches the configuration record | That no unsent step happened in between |

When an original carries upstream request ids (`provider_request_id` / `provider_response_id`), the report lists them under "Upstream request ids" (JSON `upstream_ids`) so you can ask the model or platform provider for its logs. Neither ADR Ledger nor the verifier checks them with the provider; they only show the id had been recorded no later than the receipt time. They do not affect the verdict.

A timestamp more than 2 minutes earlier than the tree root it stamps, or a Bitcoin block more than 2 hours earlier than the anchored record, fails as "anchor time earlier than the anchored record".

## Where Bitcoin block headers come from {#block-headers}

For mainnet the verifier **does not** rely on the header snapshot inside a proof bundle alone (low-difficulty fake headers can be mined on a laptop). Supply your own with `--block-headers`: from your own Bitcoin Core node, or cross-checked from two public APIs. Without them the anchor check is "not checked". Regtest headers used in demos can be produced by anyone and are always labelled not evidence.

## Input files {#inputs}

| File | Recognized by | Source |
|---|---|---|
| Proof bundle | `type: "proof_bundle"` | SDK `fetchProofBundle`, console download |
| Original bundle | `type: "original"` | SDK `exportOriginal` (full record + salt) |
| Full record | has `phase` and `schema_version` | needs `--salt` / `--m` |
| Certificate | `payload.type: "certificate"` | requested in the console; embedded proof bundles are checked one by one |
| Public mirror | `format: "adrl-mirror/1"` | downloaded from a public mirror |
| Escrow envelope | `type: "escrow"` | needs `--escrow-key` |

Specs: `docs/spec/04-proof-bundle.md`, `docs/spec/06-certificate.md`.
