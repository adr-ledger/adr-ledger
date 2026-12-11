"""Framework-neutral hook (mirrors sdks/typescript/src/hooks.ts): record intent -> run -> record result."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional

from .client import LedgerClient, RecordHandle
from .upstream import with_provider_ids


@dataclass
class RecordedActionOutcome:
    value: Any
    intent: RecordHandle
    result: RecordHandle


def recorded_action(
    client: LedgerClient,
    run: Callable[[RecordHandle, Dict[str, str]], Any],
    *,
    result_of: Optional[Callable[[Any], Any]] = None,
    provider_response: Any = None,
    **intent: Any,
) -> RecordedActionOutcome:
    """record_intent(**intent) (FailClosedError -> run is NOT called) -> run(handle, attest_headers) ->
    record_result(success, or failure with the error message; the action's exception is re-raised).
    v0.1.8: ``provider_response`` = the model response that proposed this tool call; its request ids go into the
    intent's provider_request_id / provider_response_id unless the intent already gives them."""
    ih = client.record_intent(**with_provider_ids(intent, provider_response))
    try:
        value = run(ih, client.attest_headers(ih))
    except Exception as e:
        client.record_result(ih, result_status="failure", error=str(e), trace_id=intent.get("trace_id"), session_id=intent.get("session_id"))
        raise
    res = client.record_result(ih, result_status="success", result=result_of(value) if result_of else value,
                               trace_id=intent.get("trace_id"), session_id=intent.get("session_id"))
    return RecordedActionOutcome(value, ih, res)
