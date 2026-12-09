"""Number handling before hashing (sdks/README.md §7).

Only safe integers survive as JSON numbers. Every other number becomes a string formatted exactly like
ECMAScript Number::toString (the TypeScript SDK's String(n)), so both SDKs hash the same bytes.
"""
from __future__ import annotations

import math
from decimal import Decimal
from typing import Any

from .errors import RecordInputError
from .jcs import MAX_SAFE_INTEGER


def es_number_str(x: float) -> str:
    """ECMAScript Number::toString for a finite float (shortest round-trip digits)."""
    if isinstance(x, bool) or not isinstance(x, (int, float)):
        raise RecordInputError(f"not a number: {x!r}")
    x = float(x)
    if not math.isfinite(x):
        raise RecordInputError(f"non-finite number {x} cannot be recorded")
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    r = repr(abs(x))  # Python repr: shortest digits that round-trip (same digits as ECMAScript)
    mant, _, exp = r.partition("e")
    e10 = int(exp) if exp else 0
    ip, _, fp = mant.partition(".")
    digits = (ip + fp).lstrip("0")
    e10 -= len(fp)
    stripped = digits.rstrip("0")
    e10 += len(digits) - len(stripped)
    d = stripped
    k = len(d)
    n = e10 + k  # value = 0.d × 10^n
    if k <= n <= 21:
        s = d + "0" * (n - k)
    elif 0 < n <= 21:
        s = d[:n] + "." + d[n:]
    elif -6 < n <= 0:
        s = "0." + "0" * (-n) + d
    else:
        e = n - 1
        es = ("+" if e >= 0 else "-") + str(abs(e))
        s = (d + "e" + es) if k == 1 else (d[0] + "." + d[1:] + "e" + es)
    return sign + s


def coerce_numbers(value: Any, path: str = "$") -> Any:
    """Deep copy making a value hashable under jcs-1/nfc.

    - bool / str / None unchanged; safe int unchanged; larger int -> decimal string;
    - float: integral and safe -> int (as JavaScript sees it); otherwise es_number_str; NaN/inf -> error;
    - Decimal -> str(d) (keeps the literal, e.g. "1.10"); tuple -> list;
    - other objects (datetime, bytes, sets…) -> RecordInputError (hash bytes with content_hash()).
    """
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value if abs(value) <= MAX_SAFE_INTEGER else str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise RecordInputError(f"non-finite number {value} at {path}")
        if value.is_integer() and abs(value) <= MAX_SAFE_INTEGER:
            return int(value)
        return es_number_str(value)
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise RecordInputError(f"non-finite decimal at {path}")
        return str(value)
    if isinstance(value, (list, tuple)):
        return [coerce_numbers(v, f"{path}[{i}]") for i, v in enumerate(value)]
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if not isinstance(k, str):
                raise RecordInputError(f"member names must be strings at {path}")
            out[k] = coerce_numbers(v, f"{path}.{k}")
        return out
    raise RecordInputError(f"unsupported type {type(value).__name__} at {path}; hash binary data with content_hash()")
