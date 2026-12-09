"""Canonicalization profile "jcs-1/nfc" (docs/spec/01-record.md §3), identical to packages/core/src/jcs.ts.

1. JSON types only; numbers must be safe integers (|n| <= 2^53-1). An integral float within range is
   treated as that integer (JavaScript cannot tell 2.0 from 2); any other float is an error.
2. NFC on every string value and member name; duplicate names after NFC, lone surrogates, and the
   reserved member name "$c" are errors.
3. RFC 8785 serialization: members sorted by UTF-16 code units, ECMAScript JSON string escaping, no whitespace.
4. UTF-8 bytes.
"""
from __future__ import annotations

import json
import math
import unicodedata
from typing import Any

from .errors import CanonicalizationError

CANONICALIZATION = "jcs-1/nfc"
MAX_SAFE_INTEGER = 2**53 - 1
RESERVED_MEMBER_NAMES = frozenset({"$c"})


def _norm_str(s: str, path: str) -> str:
    for ch in s:
        if 0xD800 <= ord(ch) <= 0xDFFF:
            raise CanonicalizationError("lone surrogate in string", path)
    return unicodedata.normalize("NFC", s)


def nfc_normalize(value: Any, path: str = "") -> Any:
    if value is None or value is True or value is False:
        return value
    if isinstance(value, str):
        return _norm_str(value, path)
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INTEGER:
            raise CanonicalizationError("integer outside ±(2^53-1)", path)
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise CanonicalizationError("non-finite number", path)
        if not value.is_integer():
            raise CanonicalizationError("non-integer number (encode as string)", path)
        if abs(value) > MAX_SAFE_INTEGER:
            raise CanonicalizationError("integer outside ±(2^53-1)", path)
        return int(value)  # folds -0.0 into 0
    if isinstance(value, (list, tuple)):
        return [nfc_normalize(v, f"{path}[{i}]") for i, v in enumerate(value)]
    if isinstance(value, dict):
        out: dict = {}
        for k, v in value.items():
            if not isinstance(k, str):
                raise CanonicalizationError("member names must be strings", path)
            nk = _norm_str(k, f"{path}.{k}")
            if nk in RESERVED_MEMBER_NAMES:
                raise CanonicalizationError(f"reserved member name {nk}", path)
            if nk in out:
                raise CanonicalizationError(f"duplicate member name after NFC: {nk}", path)
            out[nk] = nfc_normalize(v, f"{path}.{nk}")
        return out
    raise CanonicalizationError(f"unsupported type {type(value).__name__}", path)


def _str(s: str) -> str:
    # ensure_ascii=False == ECMAScript JSON.stringify escaping for well-formed strings
    # (\" \\ \b \f \n \r \t, other C0 controls as \u00xx lowercase; nothing else escaped).
    return json.dumps(s, ensure_ascii=False)


def _utf16_key(k: str) -> bytes:
    return k.encode("utf-16-be")


def _serialize(v: Any) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, str):
        return _str(v)
    if isinstance(v, list):
        return "[" + ",".join(_serialize(x) for x in v) + "]"
    keys = sorted(v.keys(), key=_utf16_key)
    return "{" + ",".join(_str(k) + ":" + _serialize(v[k]) for k in keys) + "}"


def canonicalize_to_string(value: Any) -> str:
    return _serialize(nfc_normalize(value))


def canonicalize(value: Any) -> bytes:
    return canonicalize_to_string(value).encode("utf-8")
