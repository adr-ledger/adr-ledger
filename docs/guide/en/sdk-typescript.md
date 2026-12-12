---
title: TypeScript SDK reference
nav: TypeScript SDK
description: "@adr-ledger/sdk reference: LedgerClient.open options, methods, input fields, RecordHandle, events, error classes and the local original store."
group: integrate
order: 40
lede: "The @adr-ledger/sdk interface v0.1 is frozen: the names, parameters, return shapes and error classes below will not change; only optional additions are made. The Python SDK has the same interface - see Python SDK."
---

## Install {#install}

Requires Node.js 22.13 or later (uses the built-in `node:sqlite`; no native modules). Works from ESM and CommonJS.

```bash
# Previews are published on npm under the preview tag; @adr-ledger/core comes along
npm install @adr-ledger/sdk@preview
```

## Open a client {#open}

```ts
import { LedgerClient } from '@adr-ledger/sdk';

const client = await LedgerClient.open({
  baseUrl: 'http://127.0.0.1:8791',
  apiToken: process.env.ADRL_API_TOKEN!,
  tenantId: 'tn_...',
  agentId: 'ag_...',
  homeRegion: 'tw',
  signer: { keyId: 'ak_...', secretKey },           // 32-byte Ed25519 secret key (Uint8Array); use a KMS/HSM Signer in production
  storePath: '/var/lib/agent/adrl-originals.sqlite',
});
```

| Option | Required | Default | Notes |
|---|---|---|---|
| `baseUrl` `apiToken` `tenantId` `agentId` `homeRegion` | yes | | Connection and identity. `homeRegion` is `tw`, `us` or `eu` and must match the service's region |
| `signer` | yes | | `{ keyId, secretKey }`, or any object implementing the `@adr-ledger/core` `Signer` interface (`keyId`, `alg: 'Ed25519'`, `publicKey`, `async sign(bytes)`), e.g. backed by a KMS/HSM |
| `storePath` | yes | | Local original store file. One file per agent process; its directory must be 0700 |
| `vendorId` `deployerId` | | | AI vendor / business identifiers (`vd_...` / `dp_...`); must match what ADR Ledger has registered |
| `failPolicy` | | see [fail policy](failure-modes.md) | Per-class override, e.g. `{ send_message: 'closed' }` |
| `ledgerKeys` | | trust on first use | Pin ADR Ledger's log public keys `[{ key_id, public_key }]`; set explicitly in production |
| `timeoutMs` | | `5000` | Per-submission timeout |
| `syncRetries` | | `1` | Synchronous retries |
| `heartbeatIntervalMs` | | `60000` | Heartbeat interval |
| `flushIntervalMs` | | `5000` | Background re-send interval while the queue is non-empty |
| `includeRawResult` | | `true` | Also keep the raw result in a hashed field of the result record |
| `breakerBaseMs` `breakerMaxMs` | | `2000` / `30000` | Circuit-breaker back-off; `0` disables |
| `custody` | when the service requires escrow | | Escrow of originals: `{ ownerPublicKey, operatorPublicKey, custodianPublicKey, operatorKeyId, custodianKeyId }`; pin the keys in your configuration and check them against the [key fingerprints page](https://adrledger.com/en/keys/) — a mismatch refuses to start. See [Escrow of originals](escrow.md#sdk) |
| `includeRawInput` | | `true` | Whether the user's own words are kept in the full record (and so escrowed too); with `false` they are kept neither locally nor in escrow |
| `escrow` | | | Retired in v0.1.12: setting it throws `RecordInputError` and the client refuses to start. See [Legacy encrypted escrow (retired)](escrow.md#legacy) |
| `onEvent` | | | Event callback, see [Events](#events) |
| `fetch` `now` | | globals | Injection for tests |

## Methods {#methods}

| Method | Returns | Notes |
|---|---|---|
| `recordConfig(input)` | `Promise<RecordHandle>` | **Must be called once before the first intent**, and again when settings change. Later records carry `config_hash` and related fields automatically |
| `recordIntent(input)` | `Promise<RecordHandle>` | Call before the action. For fail-closed classes it throws `FailClosedError` when the service is unreachable - **the caller must not perform the action** |
| `recordResult(intent, input)` | `Promise<RecordHandle>` | Call after the action. `intent` is a handle or its `record_hash`. Never fails closed (the action already happened) |
| `recordHeartbeat()` | `Promise<RecordHandle>` | Called by a background timer |
| `recordIncidentNotice(input)` | `Promise<RecordHandle>` | Records that an incident was found and who was notified |
| `attestHeaders(handle)` | `Record<string,string>` | `{ 'X-Attest-Record': record_hash, 'X-Attest-Seq': '<log_id>/<seq>' }` - put these on the outgoing request |
| `flush()` | `Promise<FlushReport>` | Re-send the queue in order; stops at the first unavailability |
| `queueDepth()` | `number` | Records waiting to be sent |
| `getRecord(record_hash)` | `RecordHandle \| null` | Look up a local record |
| `exportOriginal(record_hash)` | `OriginalBundle` | Original bundle `{spec, type:'original', record, salt}` for the verifier; **m is never exported** |
| `exportEvidence(record_hash)` | `EvidencePackage` | Original bundle plus the submission version ADR Ledger holds, the receipt and the agent public key |
| `exportAll(dir)` | `number` | Writes `<record_hash>.original.json` and `.evidence.json` for every record (mode 0600) |
| `fetchProofBundle(record_hash)` | `Promise<object>` | Fetches the inclusion proof and tree head, **verifies them locally first**, returns the proof bundle |
| `custodyEnvelope(record_hash)` | `object \| null` | The encrypted-original envelope sent with this record (`null` if it wasn't escrowed or was deleted locally) |
| `destroyOriginals(record_hashes)` | `Promise<{destroyed, scope:'local', adr_escrow:'kept'}>` | Deletes the local original and m only; the fingerprint and receipt stay, and the encrypted original ADR Ledger keeps is not affected. See [Retention](escrow.md#retention) |
| `close()` | `Promise<void>` | Stops timers, waits for in-flight calls, closes the store |

### recordedAction: before and after in one call {#recorded-action}

```ts
import { recordedAction, FailClosedError } from '@adr-ledger/sdk';

try {
  const { value, intent, result } = await recordedAction(client, intentInput, async (handle, attestHeaders) => {
    return fetch(url, { method: 'POST', headers: { ...attestHeaders, 'content-type': 'application/json' }, body });
  });
} catch (e) {
  if (e instanceof FailClosedError) {
    // The action did NOT run. Tell the model or the user to try again later.
  } else throw e;
}
```

If `run` throws, a result with `result_status: "failure"` is recorded first and the error is re-thrown. When the intent fails closed, `run` is never called.

> [!note] Fail-closed happens only when ADR Ledger cannot write the record. Its purpose is to prevent actions that leave no record, not to review what the action is: ADR Ledger only records and proves, does not decide whether an AI may do something, makes no approve-or-reject decisions and provides no AI behavior policy. See [fail-closed and fail-open](failure-modes.md#defaults).

### requireConfirmation: per-action user confirmation for high-risk actions {#confirmation}

For payments, orders, deletions and similar actions (default `payment`, `order`, `delete`; configurable), the SDK calls your confirmation callback before the AI acts. The confirmation is written into the intent record, so the verifier and certificates can show whether the action was confirmed one by one, how, and whether what was confirmed matches what was executed.

```ts
import { requireConfirmation, ActionNotConfirmedError, FailClosedError } from '@adr-ledger/sdk';

try {
  await requireConfirmation(
    client,
    { action_class: 'payment', risk_tier: 3, tool_name: 'book_ticket', parameters, amount: '1400', currency: 'TWD', counterparty: 'THSR', trace_id },
    async (handle, attestHeaders, confirmed) => api.book(confirmed.parameters, attestHeaders), // run with the confirmed parameters
    { confirm: async (req) => ({ approved: await ui.ask(req.content), confirmer_id: user.id, method: 'in_app_dialog' }) },
  );
} catch (e) {
  if (e instanceof ActionNotConfirmedError) { /* not confirmed (rejected, timeout, error, mismatch): not executed, still recorded */ }
  else if (e instanceof FailClosedError) { /* confirmed, but ADR Ledger unavailable: the payment is still blocked */ }
  else throw e;
}
```

- The SDK builds the confirmation content (`req.content`: amount, currency, counterparty, tool, summary) from the parameters that will **actually** run and binds it with a hash. If your screen lays it out differently, return what was actually shown as `shown`. Amount, currency and counterparty must be shown and equal; parameters changed while waiting also count as a mismatch. A mismatch is never executed.
- Approved: plaintext `approval_kind: ui_confirmation`, `human_in_loop: approved_this_action`, `error_correction_offered: confirm_step`; the details (method, time, shown content, binding hash) stay in the hashed `confirmation_*` fields.
- **A UI confirmation is not an authorization**: nothing is written to the authorization fields (`approval`), and certificates never call it one. If an authorization server also issued a grant, pass `approval_kind: 'authz_grant'`; it is kept.
- Options: `actionClasses`, `timeoutMs` (default 120000), `method`, `summary`, `providerResponse`. Example: `examples/confirm-booking/`.

### Upstream request ids {#provider-request-id}

Intent and result records may carry `provider_request_id` and `provider_response_id` (hashed fields): the request id returned by the upstream model or platform API, so an incident can be cross-checked against the provider's own logs. `providerRequestIds(response)` reads `_request_id` on Anthropic / OpenAI SDK responses, AWS `$metadata.requestId`, and the response body `id`; pass `providerResponse: msg` to `recordedAction` or `requireConfirmation` to record them automatically. ADR Ledger never asks the provider to confirm the id; it only fixes that the id had been recorded no later than the receipt time.

## Input fields {#inputs}

Input field names are always the spec field names (snake_case), identical in TypeScript and Python. "Goes to" says whether the value is sent to ADR Ledger (plaintext) or only enters the fingerprint (hashed).

### IntentInput

| Field | Goes to | Notes |
|---|---|---|
| `action_class` | plaintext, required | `payment` `order` `send_message` `delete` `modify_record` `external_api` `file_write` `read_personal_data` `other` |
| `risk_tier` | plaintext, required | 1-3, your own definition |
| `human_in_loop` | plaintext, required | `none` `pre_approved_scope` `approved_this_action` `human_present` |
| `approval_kind` | plaintext, required | `none` `ui_confirmation` `authz_grant` `pre_approved_batch` |
| `error_correction_offered` | plaintext | `none` `confirm_step` `cancel_window` `review_hold` |
| `data_categories` `recipient_domain` | plaintext, optional | Rejected unless the tenant enabled them (422 `optional_field_disabled`) |
| `payload_complete` `payload_bytes` `excluded` | plaintext, optional | Whether the record is complete, and which fields were left out and why (enumerated reasons only) |
| `tool_name` `parameters` `endpoint` `amount` `currency` `counterparty` | hashed | Pass amounts as strings; floats are converted by rule |
| `approval` | hashed | `{approver_id, approval_method, approval_time, approval_token_hash, grant_ref, authz_server_id, grant_scope_hash}` |
| `input_summary` or `input_summary_hash` | hashed | Given the text, the SDK stores only its hash in the record |
| `trace_id` `session_id` `parent_action_seq` `pre_state_hash` | hashed | Use the model's tool call id as `trace_id` |
| `provider_request_id` `provider_response_id` | hashed | Upstream request ids (v0.1.8), see [Upstream request ids](#provider-request-id) |
| `fields` | hashed | Other hashed spec fields (e.g. `guardrail_verdicts`) |
| `ext` | hashed | Anything of your own |

### ResultInput

`result_status` (required; use `success`, `failure`, `partial` or `not_executed`), `result` (raw; the SDK computes `result_payload_hash`) or `result_payload_hash`, `pre_state_hash`, `post_state_hash`, `error`, `trace_id`, `session_id`, `action_class`, optional plaintext fields, `fields`, `ext`. `intent_hash` and `config_hash` are added by the SDK. **`trace_id` is not copied over**: pass the same value as on the intent (`recordedAction` does this for you), otherwise the verifier cannot confirm the two records belong to one action and the verdict is "cannot verify".

### ConfigInput

| Field | Notes |
|---|---|
| `tool_manifest` or `tool_manifest_hash` | **One is required.** A tool array is sorted by name before hashing, so it can be compared with the tool list registered in the console |
| `capture_policy` or `capture_policy_hash` | **One is required.** Your policy on what is and is not recorded |
| `system_prompt` / `system_prompt_hash` | System prompt |
| `policy_doc` / `policy_doc_hash` | Policy document (e.g. store-credit rules) |
| `authorization_scope` | Stored as-is in a hashed field; certificates use it to answer "what was the agent allowed to do" |
| `model_provider` `model_id` `model_version` | Model information |
| `fields` `ext` | Other |

Passing both a raw value and its `_hash` throws `RecordInputError`.

### RecordHandle

```ts
{ record_hash, phase, action_class, local_id,
  status: 'submitted' | 'queued' | 'rejected',
  late_submission, receipt, log_id, seq }
```

## Events {#events}

`onEvent(e)` receives `{ type, record_hash?, detail?, severity? }`:

| type | When |
|---|---|
| `stored` | The original is in the store (before sending) |
| `submitted` `late_submitted` | Receipt verified; the latter for queued re-sends |
| `queued` | Service unreachable; a fail-open record was queued |
| `fail_closed` | A fail-closed action was blocked |
| `rejected` | The service explicitly rejected the record (usually configuration) |
| `receipt_invalid` | The receipt did not verify |
| `unavailable` | Service unreachable |
| `recovered_receipt` | A re-send found the record had already been accepted; original receipt recovered |
| `heartbeat_error` | Heartbeat failed |

## Error classes {#errors}

| Class | When | What to do |
|---|---|---|
| `FailClosedError` (`reason: 'unavailable' \| 'receipt_invalid' \| 'rejected'`) | A fail-closed intent could not get a valid receipt | **Do not perform the action.** The SDK has already queued a `not_executed` result |
| `LedgerRejectedError` (subclass of `FailClosedError`) | The service rejected a fail-closed intent with a 4xx | Check the key, identifiers and optional-field settings |
| `StoreWriteError` | The local store could not be written | Nothing was sent; fix disk or permissions and retry. Thrown regardless of fail policy |
| `RecordInputError` | Input violates the spec | Fix the input; nothing was written or sent |
| `ReceiptInvalidError` | Only from `fetchProofBundle` | The proof is inconsistent; keep the files and contact us |
| `ActionNotConfirmedError` (`outcome: 'rejected' \| 'timeout' \| 'error' \| 'mismatch'`) | `requireConfirmation`: the user did not confirm | The action did **not** run and the records were still written; tell the user |

See [Errors](errors.md) and [fail-closed and fail-open](failure-modes.md).

## Local original store {#store}

- Format `adr-ledger-store/1`, SQLite (WAL, `synchronous=FULL`), readable by both the TypeScript and Python SDKs.
- A record's original, its master secret m, both signed submission versions and the chain head are written in **one transaction**; sending happens only after it commits.
- The file and its `-wal` / `-shm` are always 0600; the directory must be 0700 and owned by the running user, or the SDK refuses to start.
- The offline queue is simply the unsent rows of the same table, so re-send order can never diverge from `prev_hash` order.
- **Back it up**: a record whose m is lost cannot be verified.

## Other exports {#exports}

`contentHash(value)`, `coerceNumbers(value)`, `esNumberString(n)`, `DEFAULT_FAIL_POLICY`, `effectiveFailPolicy()`, `verifyReceiptAgainst()`, `assembleFullRecord()`, `buildSubmission()`, `plaintextFields(phase)`, `SDK_VERSION`, `STORE_FORMAT`, and the error classes above. Type definitions ship with the package.
