# adr-ledger-sdk (Python)

Python SDK for **ADR Ledger (Agent Data Recorder)** — every agent action, on the record. Same frozen v0.1 interface as
the TypeScript SDK (`@adr-ledger/sdk`): method names in snake_case, input field names identical.

> **Technical preview.** Distribution version `0.1.0rc0` is the PEP 440 spelling of the npm packages' `0.1.0-preview`
> (pip normalises `0.1.0-preview` to `0.1.0rc0`). The `sdk_version` field the SDK writes into records (`py/0.1.0`) is
> part of the frozen record format and independent of the distribution version.
> 技術預覽版。繁體中文開發者文件見官網 `/docs/`（英文 `/en/docs/`）。

## Install

```bash
pip install --pre adr-ledger-sdk
```

Python ≥ 3.10. Only dependency: `cryptography` (≥41, <52). SQLite comes from the standard library.

## Minimal example

```python
from adr_ledger import LedgerClient, Ed25519Signer, FailClosedError

with LedgerClient(
    base_url=BASE_URL, api_token=API_TOKEN, tenant_id="tn_…", agent_id="ag_…", home_region="tw",
    signer=Ed25519Signer(key_id="ak_…", secret_key=secret32),   # or any object with key_id / public_key / sign(bytes)
    store_path="/var/lib/agent/adrl-originals.sqlite",          # originals stay with you
) as client:
    client.record_config(tool_manifest=TOOLS, capture_policy=POLICY, system_prompt=PROMPT)
    try:
        intent = client.record_intent("payment", risk_tier=3, human_in_loop="none",
                                      approval_kind="pre_approved_batch", tool_name="issue_store_credit",
                                      parameters={"order": "A-1001"}, amount="500", currency="TWD")
    except FailClosedError:
        ...  # ledger unavailable: payment / delete actions must NOT run
    else:
        response = call_the_api(headers=client.attest_headers(intent))
        client.record_result(intent, result_status="success", result=response)
```

`recorded_action(client, run, **intent)` wraps intent → run → result for any tool-calling framework. Background
heartbeat and re-send run on daemon threads; all `record_*` calls are serialised and thread-safe.

Escrow key tools: `python -m adr_ledger.escrow keygen|open`.

## License

Apache-2.0 (see LICENSE).
