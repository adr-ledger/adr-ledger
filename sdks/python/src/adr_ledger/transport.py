"""HTTP transport to ADR Ledger (docs/spec/openapi.yaml), stdlib only. Same failure buckets as the TS SDK:
unavailable (timeout, refused/reset, DNS, 408/429/5xx, unparsable 2xx) / conflict (409) / not_found /
rejected (other 4xx) / ok (200, 201)."""
from __future__ import annotations

import http.client
import json
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Optional


@dataclass
class HttpOutcome:
    kind: str  # ok | unavailable | conflict | not_found | rejected
    status: int = 0
    body: Any = None
    detail: str = ""
    error: str = ""


class Transport:
    def __init__(self, base_url: str, token: str, timeout: float):
        self.base = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def _request(self, method: str, path: str, body: Optional[Any] = None) -> HttpOutcome:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("authorization", f"Bearer {self.token}")
        if data is not None:
            req.add_header("content-type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                status, text = res.status, res.read()
        except urllib.error.HTTPError as e:
            status = e.code
            try:
                text = e.read()
            except Exception:  # noqa: BLE001
                text = b""
        except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError, http.client.HTTPException, OSError) as e:
            reason = getattr(e, "reason", e)
            return HttpOutcome("unavailable", detail=f"network: {type(reason).__name__}: {reason}")
        try:
            js = json.loads(text) if text else None
        except ValueError:
            js = None
        if status in (200, 201):
            if js is None:
                return HttpOutcome("unavailable", status=status, detail=f"unparsable {status} body")
            return HttpOutcome("ok", status=status, body=js)
        if status == 409:
            return HttpOutcome("conflict", status=status, body=js)
        if status == 404:
            return HttpOutcome("not_found", status=status)
        if status in (408, 429) or status >= 500:
            err = js.get("error") if isinstance(js, dict) else None
            return HttpOutcome("unavailable", status=status, detail=f"http {status}" + (f" {err}" if err else ""))
        err = (js.get("error") if isinstance(js, dict) else None) or f"http_{status}"
        return HttpOutcome("rejected", status=status, body=js, error=str(err))

    def post_record(self, envelope: Any) -> HttpOutcome:
        return self._request("POST", "/v1/records", envelope)

    def get_record(self, record_hash: str) -> HttpOutcome:
        return self._request("GET", f"/v1/records/{record_hash}")

    def post_escrow(self, envelope: Any) -> HttpOutcome:
        """原文加密託管: upload one escrow envelope (ciphertext)."""
        return self._request("POST", "/v1/escrow", envelope)

    def post(self, path: str, body: Any) -> HttpOutcome:
        """v0.1.9 (E1): generic POST (custody deletions)."""
        return self._request("POST", path, body)

    def get(self, path: str) -> HttpOutcome:
        return self._request("GET", path)
