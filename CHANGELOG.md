# Changelog

All notable changes to this repository are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/)
(pre-release tags while in technical preview).

## [Unreleased]

### Added
- Specification v0.1.6: the JSON Schemas are also published under `docs/spec/schemas/0.1.6/` with
  `$id` `https://adrledger.com/spec/0.1.6/<file>` (the operating domain; each `$id` is the download URL on the website).
  The frozen v0.1–v0.1.5 files in `docs/spec/schemas/` keep their original `$id` (`https://adr-ledger.dev/spec/0.1/…`).
  Only `$id` differs; `$id` is not part of any signature or hash, so earlier proof bundles and certificates verify as before.
- `@adr-ledger/core`: `SCHEMA_ID_BASE`, `LEGACY_SCHEMA_ID_BASES`, `parseSchemaId`, `isAcceptedSchemaId`,
  `currentPhaseSchema`, `currentEnvelopeSchema` (recognise both `$id` forms; existing exports unchanged).
- Verifier: a JSON Schema file passed by mistake (either `$id` form) is listed as a specification file and skipped;
  the result is unchanged.

### Changed
- Copyright holder and trademark holder are now Chen Law Cultural Enterprise Co., Ltd. (the operator of ADR Ledger), in `NOTICE`,
  `TRADEMARK.md`, `README.md` and the MIT `LICENSE` files of `tools/verifier` and `examples`.
- Package metadata: `homepage` (https://adrledger.com), `repository` (https://github.com/adr-ledger/adr-ledger) and
  `bugs` in every `package.json`; `[project.urls]` in the Python SDK.
- README links to the website and the hosted developer documentation.

## [0.1.0-preview.2] - 2026-12-13

### Added
- Specification v0.1.14–v0.1.15: release authorization `adr-release-authorization/2` with the grounds for opening
  originals — the AI vendor's consent (`owner_consent`), an insurance claim (`insurer_claim`) and paper letters of a court
  or arbitral tribunal checked by an approver (`court_letter`, `arbitral_letter`); public release events carry the ground
  and a source-document fingerprint, never case numbers or names.
- Verifier: shows a `/2` release authorization (ground, source-document fingerprint, approver check) and labels `/1` as a
  retired format; certificates state the ground for each release (`releases[].trigger`).

### Changed
- `adr-release-authorization/1` (including mutual consent signed with certificates) is no longer accepted for new releases.

## [0.1.0-preview.1] - 2026-12-12

Republished to validate npm Trusted Publishing (no code changes since 0.1.0-preview). Package READMEs and
developer docs now describe installing from npm and PyPI.

## [0.1.0-preview] - 2026-12-09

First public technical preview.

### Added
- Record and proof-bundle format specification v0.1 (`docs/spec/`): records, submission, log, proof bundles,
  anchoring, tenant console data, original escrow, evidence certificates; JSON Schemas, test vectors, OpenAPI
  (SDK and verification paths).
- `@adr-ledger/core` 0.1.0-preview: canonicalization (`jcs-1/nfc`), record hashing, RFC 6962 Merkle log,
  Ed25519 signatures, HPKE escrow envelopes, reconcile tags.
- `@adr-ledger/anchor-verify` 0.1.0: offline verification of RFC 3161 timestamps and OpenTimestamps anchors,
  Bitcoin mainnet difficulty-period checkpoints.
- `@adr-ledger/sdk` 0.1.0-preview (TypeScript) and `adr-ledger-sdk` 0.1.0rc0 (Python): atomic local original
  store, fail-closed / fail-open policies, offline queue with ordered backfill, receipt verification, platform
  mode, original escrow.
- `@adr-ledger/mcp-interceptor` 0.1.0-preview: MCP client wrapper, server middleware and stdio proxy as a second
  write path; local and ledger-side reconciliation.
- `@adr-ledger/verifier` 0.1.0-preview (`adr-verify`): CLI and single-file offline web page.
- `tools/escrow`: escrow recipient key generation and envelope opening.
- Examples for Anthropic tool use, OpenAI Agents, LangGraph, MCP, plain HTTP and Python, runnable offline
  against an in-memory fake ledger.
- Developer documentation in Chinese and English (`docs/guide/`).

### Notes
- Tests that exercise the hosted ADR Ledger service implementation are not part of this repository; the SDK,
  interceptor and examples are tested against the in-memory fake ledger (`sdks/typescript/test/fake-ledger`).
