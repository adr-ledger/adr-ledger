"""Full record / submission record construction (docs/spec/01-record.md §1–§2); mirrors sdks/typescript/src/record.ts.

Plaintext whitelists come from _spec_fields.py, generated from docs/spec/schemas (never hand-copied).
"""
from __future__ import annotations

import json
import re
from typing import Any, Dict, Optional, Set

from ._spec_fields import PHASE_SCHEMAS, PHASES
from .errors import RecordInputError

ALL_PLAINTEXT_NAMES: Set[str] = set()
for _ph in PHASES:
    ALL_PLAINTEXT_NAMES.update(PHASE_SCHEMAS[_ph]["properties"].keys())
# v0.1.8: user_confirm_hash is reserved for the v2 user-side receipt (spec 01 §7.4; not enabled) and may not appear in a record
_RESERVED_HASHED = {"$c", "user_confirm_hash"}


def plaintext_fields(phase: str) -> Set[str]:
    return set(PHASE_SCHEMAS[phase]["properties"].keys())


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _check(defn: dict, v: Any, path: str) -> Optional[str]:
    if "const" in defn:
        return None if v == defn["const"] and type(v) is type(defn["const"]) else f"{path} must be {json.dumps(defn['const'])}"
    if "enum" in defn:
        return None if any(v == e and type(v) is type(e) for e in defn["enum"]) else f"{path} must be one of {'/'.join(map(str, defn['enum']))}"
    if "anyOf" in defn:
        base = {k: x for k, x in defn.items() if k != "anyOf"}
        e = _check(base, v, path)
        if e:
            return e
        ok = any(_check({"type": defn.get("type"), **alt}, v, path) is None for alt in defn["anyOf"])
        return None if ok else f"{path} does not match any allowed format"
    t = defn.get("type")
    if t == "string":
        if not isinstance(v, str):
            return f"{path} must be a string"
        if "maxLength" in defn and len(v.encode("utf-16-le")) // 2 > defn["maxLength"]:
            return f"{path} too long"
        pat = defn.get("pattern")
        if pat is not None and pat.endswith("$"):
            pat = pat[:-1] + r"\Z"  # Python's $ also matches before a trailing newline; JSON Schema's does not
        if pat is not None and not re.search(pat, v):
            return f"{path} has invalid format"
        return None
    if t == "integer":
        if not _is_int(v) or abs(v) > 2**53 - 1:
            return f"{path} must be an integer"
        if "minimum" in defn and v < defn["minimum"]:
            return f"{path} below minimum"
        if "maximum" in defn and v > defn["maximum"]:
            return f"{path} above maximum"
        return None
    if t == "boolean":
        return None if isinstance(v, bool) else f"{path} must be a boolean"
    if t == "array":
        if not isinstance(v, (list, tuple)):
            return f"{path} must be an array"
        if "maxItems" in defn and len(v) > defn["maxItems"]:
            return f"{path} has too many items"
        if defn.get("uniqueItems") and len({json.dumps(x, sort_keys=True) for x in v}) != len(v):
            return f"{path} items must be unique"
        for i, x in enumerate(v):
            e = _check(defn["items"], x, f"{path}[{i}]")
            if e:
                return e
        return None
    if t == "object":
        if not isinstance(v, dict):
            return f"{path} must be an object"
        props = defn.get("properties", {})
        for r in defn.get("required", []):
            if r not in v:
                return f"{path}.{r} is required"
        for k, x in v.items():
            if k not in props:
                return f"{path}.{k} is not allowed"
            e = _check(props[k], x, f"{path}.{k}")
            if e:
                return e
        return None
    return None


def validate_plaintext(phase: str, plain: Dict[str, Any]) -> None:
    if phase not in PHASE_SCHEMAS:
        raise RecordInputError(f"unknown phase {phase}")
    sch = PHASE_SCHEMAS[phase]
    for r in sch["required"]:
        if r != "record_hash" and plain.get(r) is None:
            raise RecordInputError(f"missing required field {r} for phase {phase}")
    for k, v in plain.items():
        if k not in sch["properties"] or k == "record_hash":
            raise RecordInputError(f"field {k} is not allowed in phase {phase}")
        e = _check(sch["properties"][k], v, k)
        if e:
            raise RecordInputError(e)


def assemble_full_record(phase: str, plain: Dict[str, Any], hashed: Dict[str, Any]) -> Dict[str, Any]:
    clean = {k: v for k, v in plain.items() if v is not None}
    validate_plaintext(phase, clean)
    full = dict(clean)
    for k, v in hashed.items():
        if v is None:
            continue
        if k in ALL_PLAINTEXT_NAMES or k in _RESERVED_HASHED:
            raise RecordInputError(f"hashed field name {k} collides with a plaintext/reserved field name")
        full[k] = v
    return full


def build_submission(full: Dict[str, Any], record_hash: str, late: bool) -> Dict[str, Any]:
    allowed = plaintext_fields(full["phase"])
    sub = {k: v for k, v in full.items() if k in allowed}
    sub["record_hash"] = record_hash
    if late:
        sub["late_submission"] = True
    return sub
