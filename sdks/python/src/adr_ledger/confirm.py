"""Per-action confirmation for high-risk actions (spec 01 §7, v0.1.8 additive). Mirrors
sdks/typescript/src/confirm.ts and packages/core/src/confirmation.ts byte for byte (sdks/testdata/cross-lang.json).

    require_confirmation(client, run, confirm=callback, **intent)

1. ``action_class`` in the confirm set (default payment, order, delete): build the confirmation content and the
   binding from the parameters that will actually be executed, call ``confirm(request)`` (show it to the user);
2. approved and the shown content matches the executed parameters -> record_intent (plaintext
   human_in_loop=approved_this_action, approval_kind=ui_confirmation, error_correction_offered=confirm_step; the
   confirmation goes into the hashed confirmation_* fields) -> run(handle, attest_headers, confirmed) -> record_result.
   ADR Ledger unavailable -> fail-closed classes still raise FailClosedError (run is not called);
3. rejected / timeout / callback raised / shown content differs (or the parameters changed while waiting) -> NOT
   executed; the intent (with the outcome) and result_status "not_executed" are recorded; ActionNotConfirmedError.

A UI confirmation is not an authorization (IETF draft-ietf-wimse-aims-00 §10.7): nothing is
written to the authorization fields (approver_id, grant_ref ...). Give approval_kind="authz_grant" when an
authorization server also issued a grant; it is kept.
"""
from __future__ import annotations

import concurrent.futures
import copy
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence

from .crypto import sha256_hex
from .errors import ActionNotConfirmedError, FailClosedError, RecordInputError
from .hooks import RecordedActionOutcome, recorded_action
from .jcs import canonicalize, canonicalize_to_string
from .numbers import coerce_numbers
from .upstream import with_provider_ids

DEFAULT_CONFIRM_ACTION_CLASSES = ("payment", "order", "delete")
DEFAULT_CONFIRM_TIMEOUT = 120.0
CONFIRMATION_OUTCOMES = ("approved", "rejected", "timeout", "error", "mismatch")
CONFIRMATION_BOUND_FIELDS = ("action_class", "tool_name", "endpoint", "amount", "currency", "counterparty")
CONFIRMATION_REQUIRED_DISPLAY = ("amount", "currency", "counterparty")
CONFIRMATION_FIELDS = (
    "confirmation_outcome", "confirmation_method", "confirmation_requested_at", "confirmation_time", "confirmer_id",
    "confirmation_content", "confirmation_content_hash", "confirmation_binding_hash", "confirmation_error",
)


def canonical_hash(value: Any) -> str:
    """SHA-256(JCS(NFC(value))) — core canonicalHash."""
    return sha256_hex(canonicalize(value))


def _bound(v: Any) -> str:
    return v if isinstance(v, str) else canonicalize_to_string(v)


def confirmation_binding(rec: Mapping[str, Any]) -> Dict[str, str]:
    """core confirmationBinding: bound action fields as strings + parameters_hash."""
    out: Dict[str, str] = {}
    for f in CONFIRMATION_BOUND_FIELDS:
        v = rec.get(f)
        if v is not None:
            out[f] = _bound(v)
    if rec.get("parameters") is not None:
        out["parameters_hash"] = canonical_hash(rec["parameters"])
    return out


def confirmation_content_problems(content: Any, binding: Mapping[str, str]) -> List[dict]:
    """core confirmationContentProblems."""
    c = content if isinstance(content, Mapping) else {}
    out: List[dict] = []
    for f, executed in binding.items():
        v = c.get(f)
        if v is None:
            if f in CONFIRMATION_REQUIRED_DISPLAY:
                out.append({"field": f, "kind": "missing", "executed": executed})
            continue
        shown = _bound(v)
        if canonicalize_to_string(shown) != canonicalize_to_string(executed):
            out.append({"field": f, "kind": "differs", "shown": shown, "executed": executed})
    return out


def _exec_fields(intent: Mapping[str, Any]) -> Dict[str, Any]:
    raw = {k: intent.get(k) for k in ("action_class", "tool_name", "endpoint", "amount", "currency", "counterparty", "parameters")}
    return coerce_numbers({k: v for k, v in raw.items() if v is not None})


def _iso(client: Any) -> str:
    from .client import _iso as iso

    return iso(client.current_time())


def require_confirmation(
    client: Any,
    run: Callable[[Any, Dict[str, str], Dict[str, Any]], Any],
    *,
    confirm: Callable[[Dict[str, Any]], Any],
    action_classes: Optional[Sequence[str]] = None,
    timeout: float = DEFAULT_CONFIRM_TIMEOUT,
    method: Optional[str] = None,
    summary: Optional[str] = None,
    result_of: Optional[Callable[[Any], Any]] = None,
    provider_response: Any = None,
    **intent: Any,
) -> RecordedActionOutcome:
    """See the module docstring. ``confirm(request)`` returns a bool or {"approved": bool, "shown"?: dict,
    "confirmer_id"?: str, "method"?: str}; ``request`` = {action_class, tool_name, content, parameters, requested_at,
    trace_id?, session_id?}. ``run(handle, attest_headers, confirmed)`` gets confirmed = {"parameters", "confirmation"}:
    execute with confirmed["parameters"]. Returns RecordedActionOutcome with an extra ``confirmation`` attribute
    (None for classes that need no confirmation). ``timeout`` is in seconds; on timeout the callback thread keeps
    running in the background but its answer is ignored."""
    if not callable(confirm):
        raise RecordInputError("require_confirmation: confirm (the confirmation callback) is required")
    classes = tuple(action_classes) if action_classes is not None else DEFAULT_CONFIRM_ACTION_CLASSES
    ac = intent.get("action_class")
    if ac not in classes:
        if intent.get("human_in_loop") is None or intent.get("approval_kind") is None:
            raise RecordInputError(f"action_class {ac} does not require confirmation: give human_in_loop and approval_kind")
        r = recorded_action(client, lambda h, hdr: run(h, hdr, {"parameters": intent.get("parameters"), "confirmation": None}),
                            result_of=result_of, provider_response=provider_response, **intent)
        r.confirmation = None  # type: ignore[attr-defined]
        return r
    for f in (intent.get("fields") or {}):
        if f in CONFIRMATION_FIELDS:
            raise RecordInputError(f"fields.{f} is set by require_confirmation")
    if intent.get("approval_kind") is not None and intent["approval_kind"] not in ("ui_confirmation", "authz_grant", "none"):
        raise RecordInputError(
            f"approval_kind {intent['approval_kind']} conflicts with a per-action confirmation (use ui_confirmation, or "
            "authz_grant when an authorization server also issued a grant)")

    # 1. binding and suggested content from the parameters that will actually run
    exe = _exec_fields(intent)
    binding = confirmation_binding(exe)
    binding_hash = canonical_hash(binding)
    content: Dict[str, Any] = {k: v for k, v in binding.items() if k != "parameters_hash"}
    if summary is not None:
        content["summary"] = summary
    requested_at = _iso(client)
    req: Dict[str, Any] = {
        "action_class": ac, "tool_name": intent.get("tool_name"), "content": dict(content),
        "parameters": copy.deepcopy(exe.get("parameters")), "requested_at": requested_at,
    }
    for k in ("trace_id", "session_id"):
        if intent.get(k) is not None:
            req[k] = intent[k]

    # 2. call the confirmation callback (timeout, exception, malformed answer -> not confirmed)
    shown: Dict[str, Any] = content
    used_method = method or "callback"
    confirmer_id: Optional[str] = None
    error: Optional[str] = None
    cause: Optional[BaseException] = None
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="adrl-confirm")
    try:
        fut = pool.submit(confirm, req)
        try:
            raw = fut.result(timeout=timeout)
        except concurrent.futures.TimeoutError:
            raw = _TIMEOUT
        if raw is _TIMEOUT:
            outcome = "timeout"
            error = f"no decision within {int(round(timeout * 1000))} ms"
        else:
            if isinstance(raw, bool):
                d: Optional[Mapping[str, Any]] = {"approved": raw}
            elif isinstance(raw, Mapping) and isinstance(raw.get("approved"), bool):
                d = raw
            else:
                d = None
            if d is None:
                outcome = "error"
                error = "confirmation callback returned neither a boolean nor { approved: boolean }"
            else:
                if isinstance(d.get("method"), str) and d["method"]:
                    used_method = d["method"]
                if isinstance(d.get("confirmer_id"), str) and d["confirmer_id"]:
                    confirmer_id = d["confirmer_id"]
                if d.get("shown") is not None:
                    if not isinstance(d["shown"], Mapping):
                        raise RecordInputError("decision.shown must be an object")
                    shown = coerce_numbers(dict(d["shown"]))
                if not d["approved"]:
                    outcome = "rejected"
                else:
                    # 3. binding check: shown content <-> executed parameters; parameters changed while waiting -> mismatch
                    probs = [
                        f"{p['field']} not shown (executed {p['executed']})" if p["kind"] == "missing"
                        else f"{p['field']} shown {p['shown']} but executed {p['executed']}"
                        for p in confirmation_content_problems(shown, binding)
                    ]
                    try:
                        live = canonical_hash(confirmation_binding(_exec_fields(intent)))
                    except Exception as e:  # noqa: BLE001
                        live = f"unhashable: {str(e)[:500]}"
                    if live != binding_hash:
                        probs.append("action parameters changed while waiting for confirmation")
                    if probs:
                        outcome = "mismatch"
                        error = "; ".join(probs)
                    else:
                        outcome = "approved"
    except Exception as e:  # noqa: BLE001 — the callback's own failure is an outcome, not a crash
        outcome = "error"
        error = str(e)[:500]
        cause = e
    finally:
        pool.shutdown(wait=False)

    confirmation: Dict[str, Any] = {
        "confirmation_outcome": outcome, "confirmation_method": used_method,
        "confirmation_requested_at": requested_at, "confirmation_time": _iso(client),
    }
    if confirmer_id is not None:
        confirmation["confirmer_id"] = confirmer_id
    confirmation.update({
        "confirmation_content": shown, "confirmation_content_hash": canonical_hash(shown),
        "confirmation_binding_hash": binding_hash,
    })
    if error is not None:
        confirmation["confirmation_error"] = error
    keep_grant = intent.get("approval_kind") == "authz_grant"
    approved = outcome == "approved"
    prepared = dict(intent)
    prepared.update({
        "human_in_loop": "approved_this_action" if approved else ("human_present" if outcome in ("rejected", "mismatch") else "none"),
        "approval_kind": "authz_grant" if keep_grant else ("ui_confirmation" if approved else "none"),
        "error_correction_offered": "confirm_step",
        "parameters": exe.get("parameters"),
        "fields": {**dict(intent.get("fields") or {}), **confirmation},
    })

    if approved:
        confirmed = {"parameters": copy.deepcopy(exe.get("parameters")), "confirmation": confirmation}
        r = recorded_action(client, lambda h, hdr: run(h, hdr, confirmed), result_of=result_of,
                            provider_response=provider_response, **prepared)
        r.confirmation = confirmation  # type: ignore[attr-defined]
        return r

    ih = rh = None
    try:
        ih = client.record_intent(**with_provider_ids(prepared, provider_response))
        rh = client.record_result(ih, result_status="not_executed", error=f"confirmation_{outcome}",
                                  trace_id=intent.get("trace_id"), session_id=intent.get("session_id"))
    except FailClosedError as e:
        ih, rh = e.handle, e.blocked_result
    raise ActionNotConfirmedError(
        f"action {intent.get('tool_name')} ({ac}) was not confirmed ({outcome}{': ' + error if error else ''}); it was NOT executed",
        outcome, ih, rh, error or outcome, cause,
    )


_TIMEOUT: Any = object()
