"""Byte encodings of spec v0.1: lowercase hex, unpadded base64url (canonical form only)."""
from __future__ import annotations

import base64
import re

_HEX = re.compile(r"^(?:[0-9a-f]{2})*$")
_B64 = re.compile(r"^[A-Za-z0-9_-]*$")


def to_hex(b: bytes) -> str:
    return bytes(b).hex()


def from_hex(s: str) -> bytes:
    if not isinstance(s, str) or not _HEX.match(s):
        raise ValueError("invalid lowercase hex")
    return bytes.fromhex(s)


def to_b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(bytes(b)).decode("ascii").rstrip("=")


def from_b64url(s: str) -> bytes:
    if not isinstance(s, str) or not _B64.match(s) or len(s) % 4 == 1:
        raise ValueError("invalid unpadded base64url")
    out = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    if to_b64url(out) != s:
        raise ValueError("non-canonical base64url")
    return out
