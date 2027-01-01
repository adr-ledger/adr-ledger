"""LedgerClient — Python SDK core (frozen interface: sdks/README.md). Behaviour mirrors
sdks/typescript/src/client.ts step for step; sdks/testdata/cross-lang.json checks byte equality.

Every record_* call runs under one lock:
  1. build the full record (prev_hash = local chain head), new 32-byte m, salt = derive_salt(m),
     record_hash = SHA-256(JCS(record) || salt), sign both submission variants (sync / late);
  2. ONE SQLite transaction stores {full record, m, both envelopes} and advances the chain head;
     failure -> StoreWriteError and nothing is sent;
  3. drain older queued records first (original order, late_submission=true);
  4. send this record synchronously and verify the receipt;
  5. on failure apply the fail policy (intent only).
"""
from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Mapping, Optional, Union

from .crypto import (
    SPEC_ID,
    ZERO_HASH,
    Ed25519Signer,
    Signer,
    compute_record_hash,
    content_hash,
    derive_salt,
    tool_manifest_hash,
    key_fingerprint,
    merkle_root,  # noqa: F401  (re-exported for tests)
    new_record_secret,
    sign_object,
    verify_inclusion,
    verify_object,
)
from .encoding import from_b64url, from_hex, to_b64url
from .errors import (
    CustodyRequestError,
    CanonicalizationError,
    FailClosedError,
    LedgerRejectedError,
    ReceiptInvalidError,
    RecordInputError,
    StoreWriteError,
)
from .jcs import canonicalize_to_string
from .numbers import coerce_numbers
from .receipt import verify_receipt_against
from .redaction import apply_redaction, check_redaction_options
from .record import assemble_full_record, build_submission
from .store import ChainMovedError, OriginalStore, StoredRecord
from .proof_backfill import ProofBackfill, proof_backfill_config
from .transport import Transport

SDK_VERSION = "py/0.1.0"
ACTION_CLASSES = (
    "payment", "order", "send_message", "delete", "modify_record",
    "external_api", "file_write", "read_personal_data", "other",
)
DEFAULT_FAIL_POLICY: Mapping[str, str] = {c: ("closed" if c in ("payment", "delete") else "open") for c in ACTION_CLASSES}

_MISSING: Any = object()
# v0.1.12 (spec 06-escrow §7.13.1)
_ESCROW_RETIRED = ("the escrow option (adr-escrow/1, /2: background escrow to a recipient key) was retired in v0.1.12; remove it. "
                   "Originals are escrowed only together with the record (custody option).")
# hashes per GET /v1/dispute-holds request (server limit)
_HOLD_QUERY_MAX = 50


def effective_fail_policy(override: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
    out = dict(DEFAULT_FAIL_POLICY)
    for k, v in (override or {}).items():
        if k not in out:
            raise RecordInputError(f"unknown action class in fail_policy: {k}")
        if v not in ("closed", "open"):
            raise RecordInputError(f'fail_policy.{k} must be "closed" or "open"')
        out[k] = v
    return out


def _iso(dt: datetime) -> str:
    dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def _is_hex64(s: Any) -> bool:
    try:
        return isinstance(s, str) and len(s) == 64 and len(from_hex(s)) == 32
    except ValueError:
        return False


@dataclass
class RecordHandle:
    record_hash: str
    phase: str
    action_class: Optional[str]
    local_id: int
    status: str  # submitted | queued | rejected
    late_submission: bool
    receipt: Optional[dict]
    log_id: Optional[str]
    seq: Optional[int]


@dataclass
class FlushReport:
    sent: int
    rejected: int
    remaining: int
    stopped_reason: Optional[str]  # None | "unavailable" | "receipt_invalid"


@dataclass
class _Send:
    kind: str  # submitted | unavailable | receipt_invalid | rejected
    detail: str = ""


class LedgerClient:
    def __init__(
        self,
        *,
        base_url: str,
        api_token: str,
        tenant_id: str,
        agent_id: str,
        home_region: str,
        signer: Union[Signer, tuple],
        store_path: str,
        vendor_id: Optional[str] = None,
        deployer_id: Optional[str] = None,
        fail_policy: Optional[Mapping[str, str]] = None,
        ledger_keys: Optional[List[Mapping[str, str]]] = None,
        timeout: float = 5.0,
        sync_retries: int = 1,
        heartbeat_interval: float = 60.0,
        flush_interval: float = 5.0,
        include_raw_result: bool = True,
        include_raw_platform_payload: bool = True,
        include_raw_input: bool = True,
        custody: Optional[Mapping[str, str]] = None,
        redaction: Optional[Mapping[str, Any]] = None,
        breaker_base: float = 2.0,
        breaker_max: float = 30.0,
        on_event: Optional[Callable[[dict], None]] = None,
        escrow: Optional[Mapping[str, Any]] = None,
        destroy_originals_hold_check: str = "fail_closed",
        proof_backfill: Union[bool, Mapping[str, float]] = True,
        now: Optional[Callable[[], datetime]] = None,
        _test_hooks: Optional[Dict[str, Callable]] = None,
    ):
        # v0.1.12: adr-escrow/1, /2 retired — refuse to start rather than silently not escrowing (TS SDK: same rule).
        if escrow is not None:
            raise RecordInputError(_ESCROW_RETIRED)
        if destroy_originals_hold_check not in ("fail_closed", "fail_open"):
            raise RecordInputError("destroy_originals_hold_check must be 'fail_closed' or 'fail_open'")
        self._hold_check = destroy_originals_hold_check
        # A7 (v0.1.19, spec 01 §9): redaction of hashed fields before hashing (intent / result / incident_notice)
        self._redaction = check_redaction_options(redaction)
        # v0.1.17 (spec 04 §4) proof backfill settings (validated before anything is opened)
        try:
            self._proof_cfg = proof_backfill_config(proof_backfill)
        except ValueError as e:
            raise RecordInputError(str(e)) from None
        self._proof_disabled = proof_backfill is False
        self.tenant_id, self.agent_id, self.home_region = tenant_id, agent_id, home_region
        self.vendor_id, self.deployer_id = vendor_id, deployer_id
        self.fail_policy = effective_fail_policy(fail_policy)
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._started = self._now()
        self.signer: Signer = Ed25519Signer(signer[0], signer[1]) if isinstance(signer, tuple) else signer
        self._transport = Transport(base_url, api_token, timeout)
        self._sync_retries = sync_retries
        self._include_raw = include_raw_result
        self._include_raw_platform = include_raw_platform_payload
        # v0.1.9 (E1): raw user input kept in the full record (hashed; escrowed), and adr-escrow/3 custody keys
        self._include_raw_input = include_raw_input
        self._custody_keys = _custody_keys_from(custody) if custody else None
        self._on_event = on_event
        self._hooks = _test_hooks or {}
        self._lock = threading.RLock()
        self._closed = False
        self._records_since_heartbeat = 0
        self._breaker_base, self._breaker_max = breaker_base, breaker_max
        self._breaker_open_until = 0.0
        self._breaker_failures = 0
        self.store = OriginalStore(store_path)
        pins = list(ledger_keys or []) or json.loads(self.store.get_meta("ledger_keys") or "[]")
        self._ledger_keys: Dict[str, bytes] = {k["key_id"]: from_b64url(k["public_key"]) for k in pins}
        self._maybe_reissue_config_for_policy()
        self._stop = threading.Event()
        self._threads: List[threading.Thread] = []
        if heartbeat_interval and heartbeat_interval > 0:
            self._start_loop(heartbeat_interval, self._heartbeat_tick, "adrl-heartbeat")
        if flush_interval and flush_interval > 0:
            self._start_loop(flush_interval, self._flush_tick, "adrl-flush")
        # v0.1.17: own SQLite connection + own thread; never takes self._lock (see proof_backfill.py)
        self._proofs: Optional[ProofBackfill] = None
        if self._proof_cfg is not None and store_path not in (":memory:", ""):
            self._proofs = ProofBackfill(self._proof_cfg, store_path, self)

    # ------------------------------------------------------------------ lifecycle

    def __enter__(self) -> "LedgerClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._stop.set()
        if self._proofs:
            self._proofs.close()
        for t in self._threads:
            t.join(timeout=10)
        with self._lock:
            self.store.close()

    def _start_loop(self, interval: float, fn: Callable[[], None], name: str) -> None:
        def run() -> None:
            while not self._stop.wait(interval):
                try:
                    fn()
                except Exception as e:  # noqa: BLE001  background errors never kill the agent
                    self._emit({"type": "heartbeat_error", "detail": repr(e)})

        t = threading.Thread(target=run, name=name, daemon=True)
        t.start()
        self._threads.append(t)

    def _heartbeat_tick(self) -> None:
        if not self._closed:
            self.record_heartbeat()

    def _flush_tick(self) -> None:
        if not self._closed and self.queue_depth() > 0:
            self.flush()

    # ------------------------------------------------------------------ public API

    @property
    def agent_key_id(self) -> str:
        return self.signer.key_id

    def current_time(self) -> datetime:
        """v0.1.8: the SDK clock (``now`` option; default system time). require_confirmation records confirmation times with it."""
        return self._now()

    def fail_mode_for(self, action_class: str) -> str:
        return self.fail_policy[action_class]

    def queue_depth(self) -> int:
        with self._lock:
            return self.store.count_pending(self.agent_id)

    def record_config(
        self,
        *,
        model_provider: Optional[str] = None,
        model_id: Optional[str] = None,
        model_version: Optional[str] = None,
        system_prompt: Any = _MISSING,
        system_prompt_hash: Optional[str] = None,
        policy_doc: Any = _MISSING,
        policy_doc_hash: Optional[str] = None,
        tool_manifest: Any = _MISSING,
        tool_manifest_hash: Optional[str] = None,
        capture_policy: Any = _MISSING,
        capture_policy_hash: Optional[str] = None,
        authorization_scope: Any = None,
        fields: Optional[dict] = None,
        ext: Optional[dict] = None,
    ) -> RecordHandle:
        with self._guard():
            return self._record_config_locked(dict(
                model_provider=model_provider, model_id=model_id, model_version=model_version,
                system_prompt=system_prompt, system_prompt_hash=system_prompt_hash,
                policy_doc=policy_doc, policy_doc_hash=policy_doc_hash,
                tool_manifest=tool_manifest, tool_manifest_hash=tool_manifest_hash,
                capture_policy=capture_policy, capture_policy_hash=capture_policy_hash,
                authorization_scope=authorization_scope, fields=fields, ext=ext,
            ), None)

    def record_platform_config(
        self,
        *,
        platform_name: str,
        platform_agent_id: str,
        platform_agent_version: str,
        platform_operation: str,
        platform_request: Any,
        platform_response: Any,
        model_provider: Optional[str] = None,
        model_id: Optional[str] = None,
        model_version: Optional[str] = None,
        system_prompt: Any = _MISSING,
        system_prompt_hash: Optional[str] = None,
        policy_doc: Any = _MISSING,
        policy_doc_hash: Optional[str] = None,
        tool_manifest: Any = _MISSING,
        tool_manifest_hash: Optional[str] = None,
        capture_policy: Any = _MISSING,
        capture_policy_hash: Optional[str] = None,
        authorization_scope: Any = None,
        fields: Optional[dict] = None,
        ext: Optional[dict] = None,
    ) -> RecordHandle:
        """平台模式: records one API call that created / modified the agent's settings on a cloud agent
        platform (request + response, incl. the version the platform returned) as a config record. tool_manifest /
        capture_policy (or their _hash) default to the current config's. Mirrors TS recordPlatformConfig."""
        with self._guard():
            vals = dict(platform_name=platform_name, platform_agent_id=platform_agent_id,
                        platform_agent_version=platform_agent_version, platform_operation=platform_operation)
            for k, v in vals.items():
                if not isinstance(v, str) or not v:
                    raise RecordInputError(f"{k} must be a non-empty string")
            if platform_request is None or platform_response is None:
                raise RecordInputError("platform_request and platform_response are required (the API call being recorded)")
            ctx = self._context() or {}
            if tool_manifest is _MISSING and tool_manifest_hash is None:
                tool_manifest_hash = ctx.get("tool_manifest_hash")
            if capture_policy is _MISSING and capture_policy_hash is None:
                capture_policy_hash = ctx.get("capture_policy_hash")
            if self._include_raw_platform:
                ext = {**dict(ext or {}), "platform_request": platform_request, "platform_response": platform_response}
            platform = {**vals, "platform_request_hash": content_hash(platform_request), "platform_response_hash": content_hash(platform_response)}
            return self._record_config_locked(dict(
                model_provider=model_provider, model_id=model_id, model_version=model_version,
                system_prompt=system_prompt, system_prompt_hash=system_prompt_hash,
                policy_doc=policy_doc, policy_doc_hash=policy_doc_hash,
                tool_manifest=tool_manifest, tool_manifest_hash=tool_manifest_hash,
                capture_policy=capture_policy, capture_policy_hash=capture_policy_hash,
                authorization_scope=authorization_scope, fields=fields, ext=ext,
            ), "platform_api", platform)

    def record_intent(
        self,
        action_class: str,
        *,
        risk_tier: int,
        human_in_loop: str,
        approval_kind: str,
        tool_name: str,
        error_correction_offered: Optional[str] = None,
        parameters: Any = None,
        endpoint: Optional[str] = None,
        amount: Any = None,
        currency: Optional[str] = None,
        counterparty: Optional[str] = None,
        approval: Optional[Mapping[str, Any]] = None,
        input_summary: Any = _MISSING,
        input_summary_hash: Optional[str] = None,
        trace_id: Optional[str] = None,
        session_id: Optional[str] = None,
        parent_action_seq: Optional[int] = None,
        pre_state_hash: Optional[str] = None,
        data_categories: Optional[List[str]] = None,
        recipient_domain: Optional[str] = None,
        payload_complete: Optional[bool] = None,
        payload_bytes: Optional[int] = None,
        excluded: Optional[List[dict]] = None,
        reconcile_tag: Optional[str] = None,
        platform: Optional[Mapping[str, Any]] = None,
        provider_request_id: Optional[str] = None,
        provider_response_id: Optional[str] = None,
        fields: Optional[dict] = None,
        ext: Optional[dict] = None,
    ) -> RecordHandle:
        """``provider_request_id`` / ``provider_response_id`` (v0.1.8, hashed fields): upstream request ids, see
        adr_ledger.provider_request_ids. ``platform`` (平台模式): runtime versions reported by the cloud agent platform —
        {"platform_agent_version", optional "platform_name", "platform_agent_id", "model_id", "model_version"}.
        ``reconcile_tag``: optional plaintext tag (see adr_ledger.reconcile); ADR Ledger rejects it unless the tenant enabled it."""
        with self._guard():
            ctx = self._context()
            if not ctx:
                raise RecordInputError("record_config() must be called once before the first intent")
            if input_summary is not _MISSING and input_summary_hash is not None:
                raise RecordInputError("give input_summary or input_summary_hash, not both")
            plain = {
                **self._common_plain("intent"),
                "action_class": action_class, "risk_tier": risk_tier, "human_in_loop": human_in_loop,
                "approval_kind": approval_kind, "error_correction_offered": error_correction_offered,
                "tool_manifest_hash": ctx["tool_manifest_hash"], "capture_policy_hash": ctx["capture_policy_hash"],
                "config_hash": ctx["config_hash"],
                **_optional_plain(data_categories, recipient_domain, payload_complete, payload_bytes, excluded, reconcile_tag),
            }
            hashed = {
                "model_provider": ctx.get("model_provider"), "model_id": ctx.get("model_id"),
                "model_version": ctx.get("model_version"), "system_prompt_hash": ctx.get("system_prompt_hash"),
                "policy_doc_hash": ctx.get("policy_doc_hash"),
                "tool_name": tool_name, "endpoint": endpoint, "parameters": parameters, "amount": amount,
                "currency": currency, "counterparty": counterparty,
                **dict(approval or {}),
                "input_summary_hash": content_hash(input_summary) if input_summary is not _MISSING else input_summary_hash,
                "trace_id": trace_id, "session_id": session_id, "parent_action_seq": parent_action_seq,
                "pre_state_hash": pre_state_hash,
                **_provider_id_fields(provider_request_id, provider_response_id),
                **_platform_runtime_fields(platform, ctx),
                **dict(fields or {}),
                "ext": ({**dict(ext or {}), "input_summary": input_summary}
                        if self._include_raw_input and input_summary is not _MISSING else ext),
            }
            if platform and ctx.get("platform_agent_version") is not None and (
                hashed["platform_agent_version"] != ctx["platform_agent_version"] or hashed["platform_agent_id"] != ctx.get("platform_agent_id")
            ):
                self._emit({
                    "type": "platform_version_unrecorded",
                    "detail": f"platform reported {hashed['platform_agent_id']}@{hashed['platform_agent_version']} but the last recorded config has "
                              f"{ctx.get('platform_agent_id')}@{ctx['platform_agent_version']}; that setting was not recorded by the SDK (console change?)",
                })
            row = self._create_record("intent", plain, hashed, action_class)
            res = self._deliver_new(row, force=self.fail_policy.get(action_class) == "closed")
            if res.kind == "submitted":
                return self._handle(row.record_hash)
            if self.fail_policy.get(action_class) == "closed":
                reason = res.kind if res.kind in ("rejected", "receipt_invalid") else "unavailable"
                blocked = None
                if res.kind != "rejected":
                    blocked = self._create_result_locked(
                        row, {"result_status": "not_executed", "error": f"ledger_{reason}_fail_closed"}, deliver=False
                    )
                self._emit({"type": "fail_closed", "record_hash": row.record_hash, "detail": f"{reason}: {res.detail}"})
                cls = LedgerRejectedError if res.kind == "rejected" else FailClosedError
                raise cls(
                    f"ADR Ledger {reason} for fail-closed action_class={action_class}; the action must not be executed ({res.detail})",
                    self._handle(row.record_hash), reason, self._handle(blocked.record_hash) if blocked else None,
                )
            return self._handle(row.record_hash)

    def record_result(
        self,
        intent: Union[RecordHandle, str],
        *,
        result_status: str,
        result: Any = _MISSING,
        result_payload_hash: Optional[str] = None,
        pre_state_hash: Optional[str] = None,
        post_state_hash: Optional[str] = None,
        error: Optional[str] = None,
        action_class: Optional[str] = None,
        trace_id: Optional[str] = None,
        session_id: Optional[str] = None,
        data_categories: Optional[List[str]] = None,
        recipient_domain: Optional[str] = None,
        payload_complete: Optional[bool] = None,
        payload_bytes: Optional[int] = None,
        excluded: Optional[List[dict]] = None,
        reconcile_tag: Optional[str] = None,
        provider_request_id: Optional[str] = None,
        provider_response_id: Optional[str] = None,
        fields: Optional[dict] = None,
        ext: Optional[dict] = None,
    ) -> RecordHandle:
        with self._guard():
            ih = intent if isinstance(intent, str) else intent.record_hash
            if not _is_hex64(ih):
                raise RecordInputError("intent must be a RecordHandle or a 64-hex record_hash")
            row = self.store.get(ih)
            if row and row.phase != "intent":
                raise RecordInputError(f"record {ih} is a {row.phase}, not an intent")
            target = row or StoredRecord(0, self.agent_id, ih, "", "intent", action_class, "", b"", "", "", "", "", None, None, 0, None, "", None)
            inp = dict(
                result_status=result_status, result=result, result_payload_hash=result_payload_hash,
                pre_state_hash=pre_state_hash, post_state_hash=post_state_hash, error=error,
                action_class=action_class, trace_id=trace_id, session_id=session_id,
                data_categories=data_categories, recipient_domain=recipient_domain,
                payload_complete=payload_complete, payload_bytes=payload_bytes, excluded=excluded,
                reconcile_tag=reconcile_tag, provider_request_id=provider_request_id,
                provider_response_id=provider_response_id, fields=fields, ext=ext,
            )
            r = self._create_result_locked(target, inp, deliver=True)
            return self._handle(r.record_hash)

    def record_heartbeat(self) -> RecordHandle:
        with self._guard():
            plain = {
                **self._common_plain("heartbeat"),
                "records_since_last": self._records_since_heartbeat,
                "queue_depth": self.store.count_pending(self.agent_id),
                "agent_uptime": max(0, int((self._now() - self._started).total_seconds())),
            }
            row = self._create_record("heartbeat", plain, {}, None)
            self._records_since_heartbeat = 0
            self._deliver_new(row)
            return self._handle(row.record_hash)

    def record_incident_notice(
        self,
        *,
        discovered_at: str,
        notified_at: Optional[str] = None,
        notified_party: Optional[str] = None,
        notice_content: Any = _MISSING,
        notice_content_hash: Optional[str] = None,
        related_record_hashes: Optional[List[str]] = None,
        fields: Optional[dict] = None,
        ext: Optional[dict] = None,
    ) -> RecordHandle:
        with self._guard():
            for h in related_record_hashes or []:
                if not _is_hex64(h):
                    raise RecordInputError(f"related_record_hashes: {h} is not a hex64 hash")
            hashed = {
                "discovered_at": discovered_at, "notified_at": notified_at, "notified_party": notified_party,
                "notice_content_hash": content_hash(notice_content) if notice_content is not _MISSING else notice_content_hash,
                "related_record_hashes": related_record_hashes,
                **dict(fields or {}),
                "ext": ext,
            }
            row = self._create_record("incident_notice", self._common_plain("incident_notice"), hashed, None)
            self._deliver_new(row)
            return self._handle(row.record_hash)

    def flush(self) -> FlushReport:
        with self._guard():
            return self._flush_rows(self.store.pending(self.agent_id))

    def attest_headers(self, h: RecordHandle) -> Dict[str, str]:
        out = {"X-Attest-Record": h.record_hash}
        if h.log_id is not None and h.seq is not None:
            out["X-Attest-Seq"] = f"{h.log_id}/{h.seq}"
        return out

    def get_record(self, record_hash: str) -> Optional[RecordHandle]:
        with self._lock:
            return self._handle(record_hash) if self.store.get(record_hash) else None

    def custody_envelope(self, record_hash: str) -> Optional[dict]:
        """v0.1.9 (E1): the adr-escrow/3 envelope sent with a record (None when custody was off, or after deletion)."""
        with self._lock:
            c = self.store.custody_envelope(record_hash)
            return json.loads(c["envelope"]) if c else None

    def destroy_originals(self, record_hashes: List[str], basis: Optional[str] = None) -> dict:
        """Deletes the LOCAL copy only (v0.1.11, spec 06-escrow §7.12): the local original and m are overwritten and the local
        custody envelope dropped; fingerprint, receipt and chain stay. The escrowed copy held by ADR Ledger is NOT affected — a
        tenant cannot destroy it (only the end of the contractual retention, at least 5 years, or an erasure request made by
        the data subject in person destroys it). Records without a receipt are refused so the escrowed copy is never lost
        before delivery. ``basis`` is accepted for source compatibility and ignored."""
        del basis
        with self._lock:
            for h in record_hashes:
                if not isinstance(h, str) or len(h) != 64:
                    raise RecordInputError(f"{h} is not a hex64 record_hash")
                row = self.store.get(h)
                if row is None:
                    raise RecordInputError(f"{h} is not in the local store")
                if row.receipt is None:
                    raise RecordInputError(f"{h} has not been accepted by ADR Ledger yet (no receipt); its original cannot be destroyed before delivery")
            self._check_dispute_holds(sorted(set(record_hashes)))
            self.store.purge_originals(list(record_hashes), _iso(self._now()))
            self._emit({"type": "originals_destroyed", "detail": ",".join(record_hashes)})
            return {"destroyed": list(record_hashes), "scope": "local", "adr_escrow": "kept"}

    def _check_dispute_holds(self, hashes: List[str]) -> None:
        """v0.1.12 (spec 06-escrow §7.13.4): refuse to delete local originals a dispute preservation notice covers
        (CustodyRequestError 'legal_hold'); ADR Ledger not answering → CustodyRequestError 'hold_check_unavailable'
        (fail_closed, default) or delete anyway with a 'hold_check_skipped' event (fail_open)."""
        held: List[dict] = []
        for i in range(0, len(hashes), _HOLD_QUERY_MAX):
            chunk = hashes[i:i + _HOLD_QUERY_MAX]
            out = self._transport.get("/v1/dispute-holds?record_hashes=" + ",".join(chunk))
            items = out.body.get("items") if out.kind == "ok" and isinstance(out.body, dict) and isinstance(out.body.get("items"), list) else None
            if items is None or any(not any(isinstance(x, dict) and x.get("record_hash") == h and isinstance(x.get("held"), bool) for x in items) for h in chunk):
                why = ("unexpected answer" if out.kind == "ok" else out.detail if out.kind == "unavailable"
                       else f"{out.status} {out.error}" if out.kind == "rejected" else out.kind)
                if self._hold_check == "fail_open":
                    self._emit({"type": "hold_check_skipped", "detail": f"{why}; deleted without checking dispute holds: {','.join(chunk)}"})
                    continue
                raise CustodyRequestError(f"cannot check dispute holds with ADR Ledger ({why}); nothing was deleted (destroy_originals_hold_check 'fail_closed')",
                                          "hold_check_unavailable", {"detail": why})
            held.extend({"record_hash": x["record_hash"], "notice_ids": x.get("notice_ids", [])} for x in items if x.get("held") is True)
        if held:
            raise CustodyRequestError("a dispute preservation notice covers these records; their local originals must be kept (nothing was deleted)",
                                      "legal_hold", {"held": held})

    def export_original(self, record_hash: str) -> dict:
        with self._lock:
            row = self._must_get(record_hash)
            self._assert_not_destroyed(record_hash)
            return _original_from_row(row)

    def _assert_not_destroyed(self, record_hash: str) -> None:
        at = self.store.get_meta(f"destroyed:{record_hash}")
        if at:
            raise RecordInputError(f"the original of {record_hash} was destroyed (lawful deletion) at {at}; only the fingerprint and receipt remain")

    def export_evidence(self, record_hash: str) -> dict:
        with self._lock:
            row = self._must_get(record_hash)
            self._assert_not_destroyed(record_hash)
            late = row.late_submission == 1 if row.status == "submitted" else True
            return {
                "original": _original_from_row(row),
                "envelope": _envelope_of(row, late),
                "receipt": json.loads(row.receipt) if row.receipt else None,
                **({"escrow": json.loads(self.store.custody_envelope(record_hash)["envelope"])} if self.store.custody_envelope(record_hash) else {}),
                "agent_key": {"key_id": self.signer.key_id, "alg": "Ed25519", "public_key": to_b64url(self.signer.public_key)},
                **({"proof_bundle": pb} if (pb := self.stored_proof_bundle(record_hash)) else {}),
            }

    def export_all(self, directory: str) -> int:
        os.makedirs(directory, mode=0o700, exist_ok=True)
        n = 0
        with self._lock:
            for row in self.store.all(self.agent_id):
                if self.store.get_meta(f"destroyed:{row.record_hash}"):
                    continue  # v0.1.9: lawfully deleted originals are gone
                files = [("original", _original_from_row(row)), ("evidence", self.export_evidence(row.record_hash))]
                pb = self.stored_proof_bundle(row.record_hash)
                if pb:  # v0.1.17: the backfilled proof bundle, as the verifier reads it
                    files.append(("bundle", pb))
                for suffix, obj in files:
                    p = os.path.join(directory, f"{row.record_hash}.{suffix}.json")
                    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                    with os.fdopen(fd, "w", encoding="utf-8") as f:
                        json.dump(obj, f, ensure_ascii=False, indent=2)
                n += 1
        return n

    def fetch_proof_bundle(self, record_hash: str) -> dict:
        with self._lock:
            row = self._must_get(record_hash)
            if row.status != "submitted" or not row.receipt:
                raise RecordInputError("record has no verified receipt yet")
            receipt = json.loads(row.receipt)
            env = _envelope_of(row, row.late_submission == 1)
            p = receipt["payload"]
            leaf_input = {"spec": SPEC_ID, "log_id": p["log_id"], "seq": p["seq"], "received_at": p["received_at"],
                          "record": env["record"], "submission_sig": env["signature"],
                          **({"escrow_sha256": p["escrow_sha256"]} if p.get("escrow_sha256") else {})}
            out = self._transport.get(f"/v1/logs/{p['log_id']}/proof/inclusion?seq={p['seq']}")
            if out.kind != "ok":
                raise ReceiptInvalidError(f"inclusion proof unavailable: {out.kind} {out.detail}", "proof_unavailable")
            proof = out.body
            self._ensure_keys()
            sth = proof["sth"]
            pk = self._ledger_keys.get(sth["signature"]["key_id"])
            if pk is None or sth["payload"].get("type") != "sth" or not verify_object(pk, "sth", sth["payload"], sth["signature"]):
                raise ReceiptInvalidError("STH signature does not verify", "bad_sth")
            if sth["payload"]["tree_size"] != proof["tree_size"]:
                raise ReceiptInvalidError("inclusion tree_size != STH tree_size", "bad_proof")
            try:
                ok = verify_inclusion(from_hex(p["leaf_hash"]), p["seq"], proof["tree_size"],
                                      [from_hex(x) for x in proof["audit_path"]], from_hex(sth["payload"]["root_hash"]))
            except ValueError:
                ok = False
            if not ok:
                raise ReceiptInvalidError("inclusion proof does not verify", "bad_proof")
            return {
                "spec": SPEC_ID, "type": "proof_bundle", "created_at": _iso(self._now()), "region": self.home_region,
                "entry": {"leaf_input": leaf_input, "leaf_hash": p["leaf_hash"]},
                "receipt": receipt,
                "inclusion": {"seq": p["seq"], "tree_size": proof["tree_size"], "audit_path": proof["audit_path"]},
                "sth": sth, "consistency": [], "timestamps": [], "anchors": [],
                "keys": {
                    "a_log_keys": [{"key_id": k, "alg": "Ed25519", "public_key": to_b64url(v)} for k, v in self._ledger_keys.items()],
                    "agent_key": {"key_id": self.signer.key_id, "alg": "Ed25519", "public_key": to_b64url(self.signer.public_key)},
                },
            }

    # ------------------------------------------------------------------ v0.1.17 proof backfill (added; spec 04 §4)

    def backfill_proofs(self) -> dict:
        """One proof backfill pass (the background thread calls this too). Never raises; returns
        {checked, stored, upgraded, not_yet_covered, failed, skipped_reason}. Does not take the recording lock."""
        if self._proofs is None:
            reason = "closed" if self._closed else "disabled" if self._proof_disabled else "store_unsupported"
            return {"checked": 0, "stored": 0, "upgraded": 0, "not_yet_covered": 0, "failed": 0, "skipped_reason": reason}
        if self._closed:
            return {"checked": 0, "stored": 0, "upgraded": 0, "not_yet_covered": 0, "failed": 0, "skipped_reason": "closed"}
        return self._proofs.run()

    def stored_proof_bundle(self, record_hash: str) -> Optional[dict]:
        """v0.1.17: the proof bundle kept by the backfill (None when none yet)."""
        r = self._proofs.row(record_hash) if self._proofs and not self._closed else None
        return json.loads(r["bundle"]) if r and r["bundle"] else None

    def proof_backfill_status(self, record_hash: str) -> Optional[dict]:
        """v0.1.17: {record_hash, source, sth_tree_size, timestamped, anchor_status, fetched_at, checked_at, attempts, last_error}."""
        r = self._proofs.row(record_hash) if self._proofs and not self._closed else None
        if not r:
            return None
        r = dict(r)
        r.pop("bundle", None)
        return r

    def _breaker_open(self) -> bool:
        return time.monotonic() < self._breaker_open_until

    # ------------------------------------------------------------------ internals

    def _guard(self):
        if self._closed:
            raise RuntimeError("LedgerClient is closed")
        return self._lock

    def _emit(self, e: dict) -> None:
        if self._on_event:
            try:
                self._on_event(e)
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------------------ 原文加密託管 escrow (added)

    @property
    def escrow_recipient_key_id(self) -> Optional[str]:
        return None  # v0.1.12: adr-escrow/1, /2 retired

    def escrow_pending(self) -> List[dict]:
        """RETIRED (v0.1.12): always empty."""
        return []

    def flush_escrow(self) -> dict:
        raise RecordInputError(_ESCROW_RETIRED)

    def export_escrow(self, record_hash: str) -> dict:
        """RETIRED (v0.1.12): the deployer copy was removed in v0.1.11."""
        del record_hash
        raise RecordInputError(_ESCROW_RETIRED)

    def _common_plain(self, phase: str) -> dict:
        return {
            "schema_version": "0.1", "canonicalization": "jcs-1/nfc", "tenant_id": self.tenant_id,
            "vendor_id": self.vendor_id, "deployer_id": self.deployer_id, "agent_id": self.agent_id,
            "phase": phase, "home_region": self.home_region, "client_time": _iso(self._now()), "sdk_version": self._hooks.get("sdk_version", SDK_VERSION),
        }

    def _context(self) -> Optional[dict]:
        s = self.store.get_meta(f"ctx:{self.agent_id}")
        return json.loads(s) if s else None

    def _maybe_reissue_config_for_policy(self) -> None:
        ctx = self._context()
        if not ctx or canonicalize_to_string(ctx["fail_policy"]) == canonicalize_to_string(self.fail_policy):
            return
        with self._lock:
            self._record_config_locked(dict(
                model_provider=ctx.get("model_provider"), model_id=ctx.get("model_id"), model_version=ctx.get("model_version"),
                system_prompt_hash=ctx.get("system_prompt_hash"), policy_doc_hash=ctx.get("policy_doc_hash"),
                tool_manifest_hash=ctx["tool_manifest_hash"], capture_policy_hash=ctx["capture_policy_hash"],
            ), "fail_policy_changed")

    def _record_config_locked(self, inp: dict, change_reason: Optional[str], platform: Optional[dict] = None) -> RecordHandle:
        def pick(name: str) -> Optional[str]:
            raw, h = inp.get(name, _MISSING), inp.get(f"{name}_hash")
            if raw is not _MISSING and h is not None:
                raise RecordInputError(f"give {name} or {name}_hash, not both")
            v = ((tool_manifest_hash(raw) if name == "tool_manifest" else content_hash(raw)) if raw is not _MISSING else h)
            if v is not None and not _is_hex64(v):
                raise RecordInputError(f"{name}_hash must be 64 lowercase hex")
            return v

        tmh, cph = pick("tool_manifest"), pick("capture_policy")
        if not tmh:
            raise RecordInputError("config requires tool_manifest or tool_manifest_hash")
        if not cph:
            raise RecordInputError("config requires capture_policy or capture_policy_hash")
        sph, pdh = pick("system_prompt"), pick("policy_doc")
        plain = {**self._common_plain("config"), "tool_manifest_hash": tmh, "capture_policy_hash": cph}
        hashed = {
            "model_provider": inp.get("model_provider"), "model_id": inp.get("model_id"), "model_version": inp.get("model_version"),
            "system_prompt_hash": sph, "policy_doc_hash": pdh, "authorization_scope": inp.get("authorization_scope"),
            "fail_policy": self.fail_policy, "change_reason": change_reason,
            **dict(platform or {}),
            **dict(inp.get("fields") or {}),
            "ext": inp.get("ext"),
        }

        def meta_for(h: str) -> Dict[str, str]:
            ctx = {
                "config_hash": h, "tool_manifest_hash": tmh, "capture_policy_hash": cph, "system_prompt_hash": sph,
                "policy_doc_hash": pdh, "model_provider": inp.get("model_provider"), "model_id": inp.get("model_id"),
                "model_version": inp.get("model_version"), "fail_policy": self.fail_policy,
                **({k: platform[k] for k in ("platform_name", "platform_agent_id", "platform_agent_version")} if platform else {}),
            }
            return {f"ctx:{self.agent_id}": json.dumps({k: v for k, v in ctx.items() if v is not None}, ensure_ascii=False)}

        row = self._create_record("config", plain, hashed, None, meta_for)
        self._deliver_new(row)
        return self._handle(row.record_hash)

    def _create_result_locked(self, intent: StoredRecord, inp: dict, deliver: bool) -> StoredRecord:
        ac = intent.action_class or inp.get("action_class")
        if not ac:
            raise RecordInputError("intent not in local store: pass action_class")
        if inp.get("action_class") and intent.action_class and inp["action_class"] != intent.action_class:
            raise RecordInputError(f"action_class {inp['action_class']} differs from the intent's {intent.action_class}")
        result = inp.get("result", _MISSING)
        if result is not _MISSING and inp.get("result_payload_hash") is not None:
            raise RecordInputError("give result or result_payload_hash, not both")
        ctx = self._context() or {}
        intent_seq = json.loads(intent.receipt)["payload"]["seq"] if intent.receipt else None
        plain = {
            **self._common_plain("result"),
            "action_class": ac, "intent_hash": intent.record_hash, "intent_seq": intent_seq,
            "capture_policy_hash": ctx.get("capture_policy_hash"), "config_hash": ctx.get("config_hash"),
            **_optional_plain(inp.get("data_categories"), inp.get("recipient_domain"), inp.get("payload_complete"),
                              inp.get("payload_bytes"), inp.get("excluded"), inp.get("reconcile_tag")),
        }
        ext = dict(inp.get("ext") or {})
        if self._include_raw and result is not _MISSING:
            ext["result_payload"] = result
        hashed = {
            "result_status": inp["result_status"],
            "result_payload_hash": content_hash(result) if result is not _MISSING else inp.get("result_payload_hash"),
            "pre_state_hash": inp.get("pre_state_hash"), "post_state_hash": inp.get("post_state_hash"),
            "error": inp.get("error"), "trace_id": inp.get("trace_id"), "session_id": inp.get("session_id"),
            **_provider_id_fields(inp.get("provider_request_id"), inp.get("provider_response_id")),
            **dict(inp.get("fields") or {}),
            "ext": ext or None,
        }
        row = self._create_record("result", plain, hashed, ac)
        if deliver:
            self._deliver_new(row)
        return row

    def _create_record(self, phase: str, plain_in: dict, hashed_in: dict, action_class: Optional[str],
                       meta_for: Optional[Callable[[str], Dict[str, str]]] = None) -> StoredRecord:
        for _ in range(5):
            head = self.store.chain_head(self.agent_id)
            prev = head["head"] if head else ZERO_HASH
            hashed = coerce_numbers({k: v for k, v in hashed_in.items() if v is not None})
            if self._redaction and phase in ("intent", "result", "incident_notice"):
                hashed = apply_redaction(hashed, self._redaction)
            full = assemble_full_record(phase, {**plain_in, "prev_hash": prev}, hashed)
            m = self._hooks["new_secret"]() if "new_secret" in self._hooks else new_record_secret()
            try:
                full_text = canonicalize_to_string(full)
                rh = compute_record_hash(full, derive_salt(m))
            except CanonicalizationError as e:
                raise RecordInputError(f"record cannot be canonicalized: {e}") from e
            custody = None
            if self._custody_keys is not None:
                from .escrow_custody import escrow_sha256, seal_escrow_custody
                env = seal_escrow_custody(self._custody_keys, tenant_id=self.tenant_id, agent_id=self.agent_id, record_hash=rh,
                                          record=full, record_secret=m,
                                          rng=self._hooks["custody_rng"]() if "custody_rng" in self._hooks else None)
                custody = {"envelope": canonicalize_to_string(env), "escrow_sha256": escrow_sha256(env)}
            sub_sync, sub_late = build_submission(full, rh, False), build_submission(full, rh, True)
            sig_sync, sig_late = sign_object(self.signer, "submission", sub_sync), sign_object(self.signer, "submission", sub_late)
            try:
                self.store.insert_record(
                    {
                        "agent_id": self.agent_id, "record_hash": rh, "prev_hash": prev, "phase": phase,
                        "action_class": action_class, "full_record": full_text, "record_secret": m,
                        "submission": canonicalize_to_string(sub_sync),
                        "sig_sync": json.dumps(sig_sync, separators=(",", ":")),
                        "sig_late": json.dumps(sig_late, separators=(",", ":")),
                        "created_at": _iso(self._now()),
                    },
                    prev, ZERO_HASH, meta_for(rh) if meta_for else None, self._hooks.get("before_commit"), custody,
                )
            except ChainMovedError:
                continue
            if phase != "heartbeat":
                self._records_since_heartbeat += 1
            self._emit({"type": "stored", "record_hash": rh, "detail": phase})
            if "after_store" in self._hooks:
                self._hooks["after_store"](rh)
            return self.store.get(rh)
        raise StoreWriteError("chain head kept moving (is another process writing this agent?)")

    # Circuit breaker (same rules as the TS SDK): after ADR Ledger was unavailable, fail-open records skip the sync
    # attempt for a doubling back-off window; fail-closed intents always attempt; flush() ignores it.
    def _note_availability(self, ok: bool) -> None:
        if ok or self._breaker_base <= 0:
            self._breaker_failures, self._breaker_open_until = 0, 0.0
            return
        self._breaker_failures += 1
        wait = min(self._breaker_max, self._breaker_base * 2 ** min(self._breaker_failures - 1, 20))
        self._breaker_open_until = time.monotonic() + wait

    def _deliver_new(self, row: StoredRecord, force: bool = False) -> _Send:
        if not force and time.monotonic() < self._breaker_open_until:
            self._emit({"type": "queued", "record_hash": row.record_hash, "detail": "circuit open (ADR Ledger recently unavailable)"})
            return _Send("unavailable", "circuit open")
        older = [r for r in self.store.pending(self.agent_id) if r.local_id < row.local_id]
        if older:
            rep = self._flush_rows(older)
            if rep.stopped_reason:
                self._emit({"type": "queued", "record_hash": row.record_hash, "detail": f"queue not drained: {rep.stopped_reason}"})
                return _Send(rep.stopped_reason, "older queued records could not be delivered")
        res = _Send("unavailable", "not attempted")
        for i in range(self._sync_retries + 1):
            res = self._send_row(self.store.get(row.record_hash), late=False)
            if res.kind != "unavailable":
                break
            if i < self._sync_retries:
                time.sleep(0.15 * (i + 1))
        if res.kind in ("unavailable", "receipt_invalid"):
            self._emit({"type": "queued", "record_hash": row.record_hash, "detail": res.detail})
        return res

    def _flush_rows(self, rows: List[StoredRecord]) -> FlushReport:
        sent = rejected = 0
        for r in rows:
            res = self._send_row(r, late=True)
            if res.kind == "submitted":
                sent += 1
            elif res.kind == "rejected":
                rejected += 1
            else:
                return FlushReport(sent, rejected, self.store.count_pending(self.agent_id), res.kind)
        return FlushReport(sent, rejected, self.store.count_pending(self.agent_id), None)

    def _ensure_keys(self) -> bool:
        if self._ledger_keys:
            return True
        out = self._transport.get("/v1/keys")
        if out.kind != "ok" or not isinstance(out.body, dict) or not isinstance(out.body.get("keys"), list):
            return False
        pins = []
        for k in out.body["keys"]:
            try:
                if k.get("alg") != "Ed25519":
                    continue
                pk = from_b64url(k["public_key"])
                if len(pk) != 32 or (k.get("fingerprint") and k["fingerprint"] != key_fingerprint(pk)):
                    continue
                pins.append({"key_id": k["key_id"], "public_key": k["public_key"]})
            except (KeyError, ValueError, AttributeError):
                continue
        if not pins:
            return False
        self.store.set_meta("ledger_keys", json.dumps(pins))  # trust on first use; later new key ids are refused
        self._ledger_keys = {k["key_id"]: from_b64url(k["public_key"]) for k in pins}
        return True

    def _send_row(self, row: StoredRecord, late: bool) -> _Send:
        custody = self.store.custody_envelope(row.record_hash)
        env = _envelope_of(row, late)
        if custody:
            env = {**env, "escrow": json.loads(custody["envelope"]), "escrow_sha256": custody["escrow_sha256"]}
        out = self._transport.post_record(env)
        if "after_send" in self._hooks:
            self._hooks["after_send"](row.record_hash)
        if out.kind == "ok":
            body = out.body.get("receipt", out.body) if isinstance(out.body, dict) else out.body
        elif out.kind == "conflict":
            got = self._transport.get_record(row.record_hash)
            if got.kind != "ok":
                d = f"409 then lookup {got.kind}"
                self.store.note_attempt(row.record_hash, d)
                if got.kind == "unavailable":
                    self._note_availability(False)
                return _Send("unavailable" if got.kind == "unavailable" else "receipt_invalid", d)
            body = got.body.get("receipt", got.body) if isinstance(got.body, dict) else got.body
            self._emit({"type": "recovered_receipt", "record_hash": row.record_hash})
        elif out.kind == "unavailable":
            self.store.note_attempt(row.record_hash, out.detail)
            self._note_availability(False)
            self._emit({"type": "unavailable", "record_hash": row.record_hash, "detail": out.detail})
            return _Send("unavailable", out.detail)
        elif out.kind == "rejected":
            d = f"{out.status} {out.error}"
            self.store.note_attempt(row.record_hash, d)
            self.store.mark_rejected(row.record_hash, d)
            self._emit({"type": "rejected", "record_hash": row.record_hash, "detail": d})
            return _Send("rejected", d)
        else:
            self.store.note_attempt(row.record_hash, "unexpected 404")
            return _Send("unavailable", "unexpected 404 on POST /v1/records")
        if not self._ensure_keys():
            self.store.note_attempt(row.record_hash, "A keys unavailable")
            return _Send("unavailable", "cannot fetch ADR Ledger log keys to verify receipt")
        try:
            variants = [dict(late=False, **_envelope_of(row, False)), dict(late=True, **_envelope_of(row, True))]
            receipt, was_late = verify_receipt_against(
                body, variants, record_hash=row.record_hash, agent_id=self.agent_id,
                signer_key_id=self.signer.key_id, ledger_key=self._ledger_keys.get,
                escrow_sha256=custody["escrow_sha256"] if custody else None,
            )
        except ReceiptInvalidError as e:
            d = f"receipt_invalid:{e.code}"
            self.store.note_attempt(row.record_hash, d)
            self._emit({"type": "receipt_invalid", "record_hash": row.record_hash, "detail": str(e)})
            return _Send("receipt_invalid", d)
        self.store.mark_submitted(row.record_hash, was_late, json.dumps(receipt, ensure_ascii=False), _iso(self._now()))
        self._note_availability(True)
        self._emit({"type": "late_submitted" if was_late else "submitted", "record_hash": row.record_hash})
        return _Send("submitted")

    def _must_get(self, record_hash: str) -> StoredRecord:
        row = self.store.get(record_hash)
        if not row:
            raise RecordInputError(f"record {record_hash} not in local store")
        return row

    def _handle(self, record_hash: str) -> RecordHandle:
        row = self._must_get(record_hash)
        rc = json.loads(row.receipt) if row.receipt else None
        return RecordHandle(
            record_hash=row.record_hash, phase=row.phase, action_class=row.action_class, local_id=row.local_id,
            status="queued" if row.status == "pending" else row.status, late_submission=row.late_submission == 1,
            receipt=rc, log_id=rc["payload"]["log_id"] if rc else None, seq=rc["payload"]["seq"] if rc else None,
        )


def _optional_plain(data_categories, recipient_domain, payload_complete, payload_bytes, excluded, reconcile_tag=None) -> dict:
    return {"data_categories": data_categories, "recipient_domain": recipient_domain,
            "payload_complete": payload_complete, "payload_bytes": payload_bytes, "excluded": excluded,
            "reconcile_tag": reconcile_tag}


def _provider_id_fields(request_id: Any, response_id: Any) -> dict:
    """v0.1.8 upstream request ids (hashed fields; mirrors TS providerIdFields): non-empty strings of at most 512 characters."""
    out = {}
    for name, v in (("provider_request_id", request_id), ("provider_response_id", response_id)):
        if v is None:
            continue
        if not isinstance(v, str) or not v or len(v) > 512:
            raise RecordInputError(f"{name} must be a non-empty string (at most 512 characters)")
        out[name] = v
    return out


_PLATFORM_CONFIG_FIELDS = ("platform_name", "platform_agent_id", "platform_agent_version", "platform_operation")


def _platform_runtime_fields(p: Optional[Mapping[str, Any]], ctx: dict) -> dict:
    """Hashed intent fields of the platform-reported runtime versions (平台模式; mirrors TS platformRuntimeFields)."""
    if not p:
        return {}
    v = p.get("platform_agent_version")
    if not isinstance(v, str) or not v:
        raise RecordInputError("platform.platform_agent_version must be a non-empty string")
    name = p.get("platform_name") or ctx.get("platform_name")
    aid = p.get("platform_agent_id") or ctx.get("platform_agent_id")
    if name is None or aid is None:
        raise RecordInputError("platform.platform_name / platform_agent_id required (no record_platform_config yet)")
    out = {"platform_name": name, "platform_agent_id": aid, "platform_agent_version": v}
    if p.get("model_id") is not None:
        out["model_id"] = p["model_id"]
    if p.get("model_version") is not None:
        out["model_version"] = p["model_version"]
    return out


def _envelope_of(row: StoredRecord, late: bool) -> dict:
    record = json.loads(row.submission)
    if late:
        record["late_submission"] = True
    return {"record": record, "signature": json.loads(row.sig_late if late else row.sig_sync)}


def _original_from_row(row: StoredRecord) -> dict:
    return {"spec": SPEC_ID, "type": "original", "record": json.loads(row.full_record), "salt": to_b64url(derive_salt(row.record_secret))}


def _custody_keys_from(c: Mapping[str, str]) -> Dict[str, bytes]:
    """v0.1.9 (E1): pins the custody keys (owner_public_key, operator_public_key, custodian_public_key; optional
    custodian_backup_public_key, operator_key_id, custodian_key_id). deployer_public_key is refused since v0.1.11."""
    from .escrow import escrow_key_id, parse_escrow_public_key

    def key(name: str, required: bool) -> Optional[bytes]:
        v = c.get(name)
        if v is None and not required:
            return None
        pk = parse_escrow_public_key(v)
        if pk is None:
            raise RecordInputError(f"custody.{name} must be a base64url X25519 public key (32 bytes)")
        return pk

    # v0.1.11 (spec 06-escrow §7.12.4): the deployer (enterprise) wrap is no longer accepted — originals are held by the
    # third-party custodian only; refuse to start instead of being refused (422 escrow_wrap_unsupported) later.
    if c.get("deployer_public_key") is not None:
        raise RecordInputError("custody.deployer_public_key is not supported since v0.1.11: originals are held by the third-party custodian only (remove the option)")
    out = {"owner": key("owner_public_key", True), "operator": key("operator_public_key", True), "custodian": key("custodian_public_key", True)}
    v = key("custodian_backup_public_key", False)
    if v is not None:
        out["custodian_backup"] = v
    if c.get("operator_key_id") and escrow_key_id(out["operator"]) != c["operator_key_id"]:
        raise RecordInputError("custody.operator_public_key does not match custody.operator_key_id")
    if c.get("custodian_key_id") and escrow_key_id(out["custodian"]) != c["custodian_key_id"]:
        raise RecordInputError("custody.custodian_public_key does not match custody.custodian_key_id")
    return out


__all__ = ["LedgerClient", "RecordHandle", "FlushReport", "DEFAULT_FAIL_POLICY", "SDK_VERSION", "effective_fail_policy"]
