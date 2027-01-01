# @adr-ledger/verifier (`adr-verify`)

Open-source, fully offline verifier for **ADR Ledger** records. Give it the original record you kept and the proof
bundle; it checks — without contacting any ADR Ledger service — that the original was not changed, that it is included
in the signed log, who signed it, and (when provided) the RFC 3161 timestamp and Bitcoin anchor.

> **Preview release (0.1.0-preview.2).** Full manual in Traditional Chinese: `README.zh-TW.md` in the source
> repository; developer docs on the ADR Ledger website at `/docs/` (English `/en/docs/`).

## Install / run

```bash
npm install -g @adr-ledger/verifier@preview     # or: npx @adr-ledger/verifier@preview --help
adr-verify --help
```

Node.js ≥ 22. A single bundled file (`dist/adr-verify.mjs`) with **no runtime dependencies**. The package also ships
`dist/adr-verify.html`, the same verifier as a single offline web page (open it from disk and drop files in; nothing is
uploaded).

## Usage

```bash
adr-verify bundle.json --record original.json --trust-key <ledger key fingerprint>
adr-verify config.*.json intent.*.json result.*.json --trust-key <fp>   # several records at once, chained
adr-verify ... --json          # machine-readable report
adr-verify ... --strict        # timestamp and anchor become required
adr-verify ... --tsa-root <root.crt> --block-headers <headers.json>
adr-verify bundle.json --escrow envelope.json --escrow-key key.json      # decrypt an escrow envelope first
adr-verify bundle.json --escrow release-package.json --escrow-key requester-key.json --escrow-export out/
```

**Step one is always the key fingerprint.** The ledger key attached to a proof bundle is only a snapshot: anyone can
generate a key and sign a fake log. Compare the fingerprint printed in the report with the one ADR Ledger publishes and
pass it as `--trust-key`. Without it the result is "cannot verify". The demo key (`adrl-tw-demo`) is never trusted
automatically and is always labelled "demo key, not evidence".

Exit codes: `0` consistent · `1` inconsistent · `2` cannot verify · `64` usage or file error.

Published fingerprints: the ADR Ledger website lists the keys in force, the built-in list version and the rotation /
revocation log at `/keys/` (English `/en/keys/`; machine-readable `/keys/keys.json`). Today only the demo key exists.

## What it checks (phase 2 additions)

- **Bitcoin header checkpoints.** The verifier ships a table of mainnet difficulty-period checkpoints
  (`packages/anchor-verify`, 142 periods, cross-checked against two independent sources). A header snapshot inside a
  proof bundle is only accepted on mainnet if every header's period is in the table with the same difficulty and the
  headers link by prev-hash to a checkpoint; a single header proves nothing (a difficulty-1 fake can be mined on a
  laptop). Bundles produced by the ADR Ledger anchoring service include enough headers to reach the nearest
  checkpoint (from the period start to H+5, or from H to the next checkpoint, whichever is shorter). Headers you supply
  with `--block-headers` are checked against the table leniently. When a height is newer than the table, the report
  says so and asks for your own headers or a newer verifier.
- **Certificate version chain.** A re-issued evidence certificate names the one it replaces (`issuance.supersedes`:
  id, content hash, issue time). Give the verifier several certificates and it lists the versions in order and checks
  every link (`cert.supersedes`); a broken or tampered link is a failure. A superseded certificate still verifies on
  its own; the report says which version replaced it.
- **Escrow envelopes `adr-escrow/2`.** Encrypted originals are now length-padded to 4096-byte blocks so their size
  does not reveal the content; `--escrow` decrypts both `/1` and `/2` envelopes. Recipient keys can be revoked; an
  envelope sealed to a revoked key still decrypts with the private key you hold — revocation only stops new uploads.
- **Escrow `adr-escrow/3` (spec v0.1.10).** `--escrow` (web page: "decrypt escrow") also accepts an `/3` envelope — or
  the response of `GET /v1/escrow/sealed/{record_hash}` (`{"envelope": …}`) — opened with the agent operator's own key
  (`owner` wrap) or the deployer's key (`deployer` wrap), and a release package (`type: escrow_release_package`) opened
  with the one-time private key generated for that release request (the content key is re-sealed to it and bound to the
  `release_id`). Decryption is local; nothing is uploaded. The record hash is recomputed from the record and its secret
  and must equal the envelope header; the decrypted original (record + salt, never the secret) joins the normal checks
  and can be saved (`--escrow-export <dir>`, or the download button on the page). When the record's proof bundle or
  certificate is also given, `escrow.commitment` compares `escrow_sha256` with what ADR Ledger committed to at intake
  (log entry and receipt, or the certificate's `original_custody`): for an envelope it is recomputed from the envelope;
  a release package carries no wraps, so only its stated value is compared. A mismatch is a failure (exit 1); without a
  bundle or certificate it is "not verified". If the custodian layer was handed over, ADR Ledger returns the new wraps
  and the recomputed value differs — compare with the envelope as received. An input that cannot be decrypted (wrong
  key, altered ciphertext or `release_id`, bad padding, `/2` relabelled `/3`) exits 64.
- **Cloud agent platforms (platform mode).** When the agent runs on a hosted agent platform, the SDK records the
  platform name, agent id and version as hashed fields. With the deployer's stored configuration, the configuration the
  agent loaded and the action, the three-way comparison also reports `compare.platform`: a runtime version that differs
  from every recorded configuration (for example someone changed the agent in the platform console) is flagged. These
  comparisons explain differences; they never change the verdict.
- **Per-action confirmation (spec v0.1.8).** When an intent declares a per-action user confirmation
  (`approval_kind = ui_confirmation` or `error_correction_offered = confirm_step`), group "6. per-action confirmation"
  checks, from the holder's original, that the plaintext declaration matches the recorded outcome (`confirm.declared`)
  and that the amount, currency and counterparty on the confirmation screen equal the executed parameters, which are
  also bound by hash (`confirm.binding`; a confirmed action whose screen differs fails). Without the original both are
  "not verified" and not required. A UI confirmation is not an authorization.
- **Upstream request ids (spec v0.1.8).** Originals that carry `provider_request_id` / `provider_response_id` are
  listed in `upstream_ids` so the holder can ask the model or platform provider for its logs. Neither ADR Ledger nor
  the verifier checks them with the provider; they only show the id was recorded no later than the receipt time.

- **Apportionment report (spec v0.1.18, `docs/spec/07-apportionment.md`).** `--apportionment` prints, instead of the
  verification report, a per-action fact table for claims and reinsurance readers (`--json` for the
  `adr-apportionment/1` JSON, `--lang en` for English text, `--apportionment-out <dir>` to also write
  `apportionment.json`, `apportionment.zh.html` and `apportionment.en.html`; the web page offers the same downloads and
  the HTML prints to PDF). Scope is the records provided. For each intent it lists whether the loaded setting equals the
  deployer's stored setting, whether the action was within the loaded (and the deployer's) authorization scope, whether a
  human confirmed it (declaration plus the original's confirmation record) and whether anything was submitted late or
  has gaps (late-submission flags, chain checks, the coverage statement of an attached certificate), mapped to four fact
  cells: insured's own setting / vendor did not load the new setting / AI deviated / human approved. Cells read
  Yes / No / Undeterminable / Contradicted with basis records and are not mutually exclusive; a missing record is always
  "Undeterminable". The report states facts only: no liability finding, no percentages, and the conclusion field is
  always blank (apportionment is decided by the insurer under the policy rules). It is not issued or signed by ADR
  Ledger; `content` excludes file names and the generation time, so re-running on the same files yields the same
  `content_hash`. Exit codes follow the verification verdict.

## License

MIT (see LICENSE). The single-file builds also contain `@adr-ledger/core` (Apache-2.0) and `@noble/*` (MIT); see
`THIRD_PARTY_NOTICES.md`. The ADR Ledger mark embedded in `dist/adr-verify.html` is a brand asset and is **not** covered by the
MIT license; remove it or follow the ADR Ledger brand guidelines when redistributing a modified version.
