---
title: fail-closed and fail-open
nav: fail-closed / fail-open
description: "What the SDK does when ADR Ledger is unreachable: payments and deletions are blocked by default (fail-closed), other actions proceed and their records are queued (fail-open). Overrides, the circuit breaker, re-sending and expected behaviour for each failure."
group: reference
order: 120
lede: If the recording service cannot be reached, should the AI act anyway? The default answer - block payments and deletions; let everything else proceed, queue the records and re-send them marked as late. You can change it per action class.
---

## Defaults {#defaults}

| Action class | Default | When the service is unreachable |
|---|---|---|
| `payment`, `delete` | **fail-closed** | `recordIntent` throws `FailClosedError` and **the caller must not perform the action**. The intent is already in the store and queue; the SDK appends a result (`result_status: "not_executed"`, `error: "ledger_<reason>_fail_closed"`) and both are re-sent later, marked late |
| the other 7 classes | **fail-open** | Returns a handle with `status: 'queued'` and the action proceeds; records are re-sent in the background and ADR Ledger receives them with `late_submission: true` |

"Unreachable" means: timeout, connection failure, HTTP 408 / 429 / 5xx, or a receipt that fails verification.

Only **intents** follow the fail policy. Results, heartbeats, configuration and incident notices always fail open - the action has already happened, so blocking the record achieves nothing.

> [!note] **Fail-closed is not a review.** ADR Ledger only records and proves; it does not decide whether an AI may do something. It makes no approve-or-reject decisions on AI actions and provides no policies for AI behavior. The SDK holds payments and deletions only when ADR Ledger cannot write the record, so that no action happens without a record; it does not judge whether the action itself should happen. That is still up to your own system and settings.

## Overrides {#override}

```ts
LedgerClient.open({ ..., failPolicy: { send_message: 'closed', delete: 'open' } });
```

```python
LedgerClient(..., fail_policy={"send_message": "closed", "delete": "open"})
```

The effective policy is written into the configuration record (`fail_policy`). If it differs from last time when the client reopens, the SDK adds a configuration record (`change_reason: "fail_policy_changed"`), so it is always clear which rules applied when.

> When should outgoing messages fail closed? When "sent but not recorded" is worse than "could not send right now" - for example notices with legal effect, or quotes to customers.

## Circuit breaker {#breaker}

After one unavailability, fail-open records skip the synchronous attempt and go straight to the queue for a back-off window (2 seconds, doubling on repeated failure, up to 30 seconds), so an outage does not add a timeout to every action.

- Fail-closed intents are **always attempted**, regardless of the breaker.
- `flush()` (manual or background) ignores the breaker; any success closes it.
- `breakerBaseMs: 0` / `breaker_base=0` disables it.

## Re-sending {#flush}

- While the queue is non-empty the SDK re-sends every 5 seconds, in the original order; it stops at the first unavailability and tries again next round.
- Re-sends always use **the same** signed submission from the original store; the salt is never regenerated.
- If an earlier attempt was actually accepted and only the response was lost, the re-send gets a 409; the SDK then fetches the original receipt with `GET /v1/records/{record_hash}`, compares it, and records which version the service holds (`late_submission` is then false, because it really was received in time).

## Rejected is not unreachable {#rejected}

When the service explicitly rejects a record (4xx other than 409), the record is marked `rejected`, never re-sent, and does not block the queue:

- fail-closed classes throw `LedgerRejectedError`;
- fail-open classes return `status: 'rejected'` and emit a `rejected` event.

Rejections are almost always configuration errors (revoked key, optional field not enabled). Monitor `rejected` events - they do not fix themselves.

## A local write failure always blocks {#store-failure}

If the original store cannot be written, the SDK throws `StoreWriteError` whatever the fail policy, **sends no fingerprint**, and does not advance the chain head. Fail-open covers "ADR Ledger is unreachable", not "local evidence could not be saved" - a fingerprint without its original can never be verified.

## Expected behaviour per failure {#faults}

Every row below has a fault-injection test in the SDK.

| Failure | Expected behaviour |
|---|---|
| Service timeout (not received) | Payment / delete: `FailClosedError` plus automatic `not_executed`; email: queued, re-sent later and marked late |
| Service returns 5xx | Same |
| Network down | Same; re-sent in original order once back, chain unbroken |
| Received, but response lost | Same; the re-send gets 409, original receipt recovered, one record on the service |
| Same submission sent twice | 200 with the original receipt (same sequence number and signature) |
| Process crash: original written, not sent | Re-sent after restart; chain unbroken |
| Process crash: sent, receipt not stored | Re-sent after restart, 200 or 409, original receipt recovered, no duplicate |
| Original store write fails | `StoreWriteError`; service receives nothing; the next record continues from the old chain head |
| Tampered receipt, leaf hash mismatch, unknown service key | Receipt rejected; handled per fail policy; correct receipt recovered on re-send |
| Many emails during an outage | The first waits for one timeout and is queued; the rest are queued immediately inside the back-off window; payments are still attempted |
| Revoked key and other 4xx | Marked `rejected`, queue not blocked; payments throw `LedgerRejectedError` |

## How outages appear on certificates {#outages}

Re-sent records are marked `late_submission` in proof bundles and certificates. ADR Ledger's own outages are recorded in the log and published; continuity reports subtract them so they do not count as your gaps.
