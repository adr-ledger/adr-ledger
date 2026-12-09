"""reconcile_tag (docs/spec/01-record.md §5) — mirrors packages/core/src/reconcile.ts and the SDK-side
helpers of packages/mcp-interceptor/src/digest.ts. Cross-checked by docs/spec/test-vectors/reconcile-tag.json and
sdks/testdata/cross-lang.json.

    pair_half    = HMAC-SHA256(K, "adr/reconcile/pair\\n"    || NFC(trace_id))                          [0..16)
    content_half = HMAC-SHA256(K, "adr/reconcile/content\\n" || NFC(trace_id) || "\\n" || content_digest) [0..16)
    reconcile_tag = hex(pair_half || content_half)

K is the TENANT's reconcile key (>= 32 bytes) and never reaches ADR Ledger. ADR Ledger accepts the plaintext field only when the tenant
enabled it (allow_reconcile_tag, default off -> 422 optional_field_disabled).
"""
from __future__ import annotations

import hashlib
import hmac
import re
import unicodedata
from typing import Any, Dict, Mapping, Optional

from .crypto import content_hash

RECONCILE_TAG_FIELD = "reconcile_tag"
RECONCILE_TAG_PHASES = ("intent", "result")
RECONCILE_KEY_MIN_BYTES = 32
_HEX64 = re.compile(r"^[0-9a-f]{64}$")


def reconcile_tag(key: bytes, trace_id: str, content_digest_hex: str) -> str:
    if not isinstance(key, (bytes, bytearray)) or len(key) < RECONCILE_KEY_MIN_BYTES:
        raise ValueError(f"reconcile key must be at least {RECONCILE_KEY_MIN_BYTES} bytes")
    if not isinstance(trace_id, str) or not trace_id:
        raise ValueError("trace_id required for reconcile_tag")
    if not isinstance(content_digest_hex, str) or not _HEX64.match(content_digest_hex):
        raise ValueError("content digest must be 64 lowercase hex")
    t = unicodedata.normalize("NFC", trace_id)
    pair = hmac.new(bytes(key), ("adr/reconcile/pair\n" + t).encode("utf-8"), hashlib.sha256).digest()[:16]
    content = hmac.new(bytes(key), ("adr/reconcile/content\n" + t + "\n" + content_digest_hex).encode("utf-8"), hashlib.sha256).digest()[:16]
    return (pair + content).hex()


def reconcile_pair_key(tag: str) -> str:
    return tag[:32]


def reconcile_content_check(tag: str) -> str:
    return tag[32:64]


def _normalize_error_message(m: str) -> str:
    return re.sub(r"^(MCP error -?\d+: )+", "", m)


def mcp_call_digest(tool_name: str, arguments: Any = None) -> str:
    """Digest of an MCP call as requested (tool name + arguments; missing arguments = {}). Same as the interceptor."""
    return content_hash({"tool_name": tool_name, "arguments": {} if arguments is None else arguments})


def mcp_outcome_digest(outcome: Mapping[str, Any]) -> str:
    """outcome = {"kind": "result", "result": {...}} or {"kind": "error", "error": {"code", "message"}}."""
    if outcome.get("kind") == "error":
        e = outcome["error"]
        return content_hash({"kind": "error", "code": e["code"], "message": _normalize_error_message(e["message"])})
    r = outcome.get("result") or {}
    return content_hash({
        "kind": "result", "isError": r.get("isError") is True, "content": r.get("content", []) if r.get("content") is not None else [],
        "structuredContent": r.get("structuredContent"),
    })


def _fields(key: Optional[bytes], trace_id: str, digest: str) -> Dict[str, Any]:
    out: Dict[str, Any] = {"trace_id": trace_id, "ext": {"adr_reconcile": {"content_digest": digest}}}
    if key:
        out["reconcile_tag"] = reconcile_tag(key, trace_id, digest)
    return out


def reconcile_fields_for_call(key: Optional[bytes], trace_id: str, tool_name: str, arguments: Any = None) -> Dict[str, Any]:
    """kwargs to merge into record_intent for an MCP tool call (tag only when a key is given)."""
    return _fields(key, trace_id, mcp_call_digest(tool_name, arguments))


def reconcile_fields_for_outcome(key: Optional[bytes], trace_id: str, outcome: Mapping[str, Any]) -> Dict[str, Any]:
    """kwargs to merge into record_result for the outcome of an MCP tool call."""
    return _fields(key, trace_id, mcp_outcome_digest(outcome))


def with_reconcile(kwargs: Mapping[str, Any], fields: Mapping[str, Any]) -> Dict[str, Any]:
    """Merges reconcile fields into record_* kwargs, keeping the caller's own ext entries."""
    out = dict(kwargs)
    out["trace_id"] = fields["trace_id"]
    if fields.get("reconcile_tag"):
        out["reconcile_tag"] = fields["reconcile_tag"]
    out["ext"] = {**dict(kwargs.get("ext") or {}), **fields["ext"]}
    return out
