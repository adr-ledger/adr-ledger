---
title: Python SDK reference
nav: Python SDK
description: "adr-ledger-sdk (Python) reference: LedgerClient parameters, record_* methods, recorded_action, error classes and the CLI for opening legacy escrow ciphertext. Same interface as the TypeScript SDK."
group: integrate
order: 50
lede: "The Python SDK mirrors the TypeScript SDK: methods are snake_case (record_intent) and input field names are identical. Stores written by either language can be read by the other, and the same inputs produce byte-identical records and fingerprints."
---

## Install {#install}

Requires Python 3.10 or later. The only dependency is `cryptography` (>=41, <52); SQLite comes from the standard library.

```bash
# The preview is published on PyPI
pip install adr-ledger-sdk
```

The PyPI version is written `0.1.0rc0` (PEP 440), matching npm's `0.1.0-preview`. The import name is `adr_ledger`.

## Open a client {#open}

```python
from adr_ledger import LedgerClient, Ed25519Signer, FailClosedError

with LedgerClient(
    base_url="http://127.0.0.1:8791",
    api_token=os.environ["ADRL_API_TOKEN"],
    tenant_id="tn_...", agent_id="ag_...", home_region="tw",
    signer=Ed25519Signer(key_id="ak_...", secret_key=secret32),   # or any object with key_id / public_key / sign(bytes)
    store_path="/var/lib/agent/adrl-originals.sqlite",
) as client:
    ...
```

Other optional parameters match TypeScript (in seconds): `vendor_id`, `deployer_id`, `fail_policy`, `ledger_keys`, `timeout=5.0`, `sync_retries=1`, `heartbeat_interval=60.0`, `flush_interval=5.0`, `include_raw_result=True`, `include_raw_input=True`, `custody=` (escrow of originals, see [Escrow of originals](escrow.md#sdk)), `breaker_base=2.0`, `breaker_max=30.0`, `on_event`. See [TypeScript SDK](sdk-typescript.md#open) for what each does.

## Record an action {#record}

```python
client.record_config(
    tool_manifest=TOOLS, capture_policy={"version": 1},
    system_prompt=PROMPT, policy_doc=POLICY,
    authorization_scope={"issue_store_credit": {"max_amount": "1000"}},
)

try:
    intent = client.record_intent(
        "payment", risk_tier=3, human_in_loop="none", approval_kind="pre_approved_batch",
        tool_name="issue_store_credit", parameters={"order": "A-1024", "amount": "500"},
        amount="500", currency="TWD", input_summary=user_message, trace_id=tool_call_id,
    )
except FailClosedError:
    return "The recording service is unavailable, so this store credit was not issued."   # must not act

resp = requests.post(url, json=payload, headers=client.attest_headers(intent))
client.record_result(intent, result_status="success", result=resp.json())
```

> [!note] `FailClosedError` happens only when ADR Ledger cannot write the record. Its purpose is to prevent actions that leave no record, not to review what the action is: ADR Ledger only records and proves, does not decide whether an AI may do something, makes no approve-or-reject decisions and provides no AI behavior policy. See [fail-closed and fail-open](failure-modes.md#defaults).

The first positional argument of `record_intent` is `action_class`; everything else is a keyword argument named as in [TypeScript input fields](sdk-typescript.md#inputs).

### recorded_action

```python
from adr_ledger import recorded_action

outcome = recorded_action(
    client, lambda handle, headers: issue_credit(order="A-1024", amount=500, headers=headers),
    action_class="payment", risk_tier=2, human_in_loop="none", approval_kind="pre_approved_batch",
    tool_name="issue_store_credit", parameters={"order": "A-1024", "amount": "500"},
)
outcome.value, outcome.intent, outcome.result
```

### require_confirmation: per-action user confirmation for high-risk actions {#confirmation}

```python
from adr_ledger import require_confirmation, ActionNotConfirmedError, FailClosedError

try:
    out = require_confirmation(
        client, lambda handle, headers, confirmed: api.book(confirmed["parameters"], headers),   # run with the confirmed parameters
        confirm=lambda req: {"approved": ui.ask(req["content"]), "confirmer_id": user_id, "method": "in_app_dialog"},
        provider_response=msg,   # optional: the model response that proposed the action; its request ids go into the intent
        action_class="payment", risk_tier=3, tool_name="book_ticket", parameters=params,
        amount="1400", currency="TWD", counterparty="THSR", trace_id=tool_call_id,
    )
except ActionNotConfirmedError as e:   # e.outcome: rejected / timeout / error / mismatch; not executed, still recorded
    ...
except FailClosedError:                # confirmed, but ADR Ledger unavailable: the payment is still blocked
    ...
```

Same rules as TypeScript (see [requireConfirmation](sdk-typescript.md#confirmation)): `payment`, `order` and `delete` need confirmation by default (`action_classes=` to change); `timeout` is in seconds, default 120; the confirmation content is built from the real parameters and bound by hash, and a mismatch is never executed; **a UI confirmation is not an authorization**. Upstream request ids: `provider_request_ids(response)`; `recorded_action(..., provider_response=msg)` works too.

## Methods {#methods}

| Python | TypeScript |
|---|---|
| `record_config(**ConfigInput)` | `recordConfig` |
| `record_intent(action_class, *, risk_tier, human_in_loop, approval_kind, tool_name, ...)` | `recordIntent` |
| `record_result(intent, *, result_status, ...)` | `recordResult` |
| `record_heartbeat()` | `recordHeartbeat` |
| `record_incident_notice(*, discovered_at, ...)` | `recordIncidentNotice` |
| `flush() -> FlushReport` | `flush` |
| `attest_headers(handle)` | `attestHeaders` |
| `get_record(hash)`, `queue_depth()` | `getRecord`, `queueDepth` |
| `export_original(hash)`, `export_evidence(hash)`, `export_all(dir)` | `exportOriginal`, `exportEvidence`, `exportAll` |
| `fetch_proof_bundle(hash)` | `fetchProofBundle` |
| `custody_envelope(hash)`, `destroy_originals(hashes)` | `custodyEnvelope`, `destroyOriginals`; the latter deletes only the local copy, see [Retention](escrow.md#retention) |
| `close()` (or `with`) | `close` |
| `escrow_pending()`, `flush_escrow()`, `export_escrow(h)`, `escrow_recipient_key_id` | same names in camelCase; retired in v0.1.12, see [Legacy encrypted escrow (retired)](escrow.md#legacy) |

`RecordHandle` and `FlushReport` are dataclasses with the same fields as in TypeScript. Error classes: `FailClosedError`, `LedgerRejectedError`, `StoreWriteError`, `RecordInputError`, `ReceiptInvalidError`, `ActionNotConfirmedError` (v0.1.8) - see [Errors](errors.md#sdk).

Other exports: `content_hash`, `coerce_numbers`, `es_number_str`, `canonicalize`, `compute_record_hash`, `new_record_secret`, `derive_salt`, `derive_field_key`, `DEFAULT_FAIL_POLICY`, `SDK_VERSION`.

## Threads {#threads}

Heartbeats and re-sends run on daemon threads; all `record_*` calls are serialized by one lock, so you can call them from several threads.

## Numbers and cross-language consistency {#numbers}

The spec's canonical form only accepts safe integers. Before hashing, the SDK turns every other number into a string (formatted like JavaScript's `Number.prototype.toString`: `0.7` becomes `"0.7"`, `1e21` becomes `"1e+21"`). Python's `2.0` is treated as the integer `2`; integers beyond +/-(2^53 - 1) become decimal strings; `NaN` and `Infinity` raise `RecordInputError`. **Pass amounts as strings** and none of this matters.

## Not yet supported {#gaps}

- `reconcile_tag` (the optional field for server-side reconciliation with the MCP interceptor) is TypeScript-only for now. Python agents can reconcile client-side (`reconcileStores`, see [MCP interceptor](mcp.md#reconcile)).

## Escrow CLI {#escrow-cli}

The legacy encrypted escrow was retired in v0.1.12; this CLI is only for opening escrow ciphertext stored before, with the recipient's private key:

```bash
python -m adr_ledger.escrow open key.json envelope.json original.json
```

See [Legacy encrypted escrow (retired)](escrow.md#legacy).
