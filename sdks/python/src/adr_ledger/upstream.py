"""Upstream request ids (spec 01 §8, v0.1.8 additive; mirrors sdks/typescript/src/upstream.ts).

Pull the request id out of a model / platform SDK response so it can be recorded in the hashed fields
provider_request_id / provider_response_id. ADR Ledger never asks the upstream provider to confirm it; it only fixes
"this id had been recorded no later than the receipt time", so it can later be cross-checked with the provider's logs.
"""
from __future__ import annotations

from typing import Any, Dict, Mapping, Optional


def _s(v: Any) -> Optional[str]:
    return v if isinstance(v, str) and 0 < len(v) <= 512 else None


def _get(obj: Any, name: str) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(name)
    return getattr(obj, name, None)


def provider_request_ids(response: Any) -> Dict[str, str]:
    """Tried in order (first hit wins, missing ones are skipped):

    provider_request_id  <- ``_request_id`` (anthropic / openai Python SDKs: the request-id / x-request-id header)
                            -> ``$metadata.requestId`` (AWS SDK v3 JSON) -> ``ResponseMetadata.RequestId`` (boto3, e.g. Bedrock)
                            -> ``request_id`` / ``requestId``
    provider_response_id <- the response body's string ``id`` (msg_..., chatcmpl-..., resp_...)
    Returns {} for None / unknown shapes.
    """
    if response is None or isinstance(response, (str, bytes, int, float, bool)):
        return {}
    out: Dict[str, str] = {}
    req = (
        _s(_get(response, "_request_id"))
        or _s(_get(_get(response, "$metadata") or {}, "requestId"))
        or _s(_get(_get(response, "ResponseMetadata") or {}, "RequestId"))
        or _s(_get(response, "request_id"))
        or _s(_get(response, "requestId"))
    )
    if req:
        out["provider_request_id"] = req
    rid = _s(_get(response, "id"))
    if rid:
        out["provider_response_id"] = rid
    return out


def with_provider_ids(intent: Mapping[str, Any], response: Any) -> Dict[str, Any]:
    """Copy of ``intent`` with the response's request ids filled in where the intent gives none."""
    out = dict(intent)
    if response is None:
        return out
    for k, v in provider_request_ids(response).items():
        if out.get(k) is None:
            out[k] = v
    return out
