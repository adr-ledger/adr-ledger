"""A7 (v0.1.19, spec 01 §9) redaction option — same rule as the TypeScript SDK (src/redaction.ts).

Before the fingerprint is computed, values of the hashed fields that match a rule are replaced by a fixed string; the
redaction manifest goes into the hashed field ``redaction_manifest`` and SHA-256(JCS(manifest)) into
``redaction_manifest_hash``. The verifier lists it (does not affect the verdict). Meant for the free developer tier
(fingerprints only): the original kept by the customer then holds no redacted value. Cross-language vectors:
sdks/testdata/redaction.json.

Rules are dotted paths into the hashed fields; ``*`` matches any key of an object or any element of an array; keys that
contain a dot are not supported. The whole matched value (any type) is replaced. Digests are computed over the
redacted value: ``ext.input_summary`` → ``input_summary_hash``, ``ext.result_payload`` → ``result_payload_hash``.
"""
from __future__ import annotations

import copy
from typing import Any, Dict, List, Mapping, Optional

from .crypto import content_hash, sha256_hex
from .errors import RecordInputError
from .jcs import canonicalize

REDACTION_FORMAT = "adr-redaction/1"
DEFAULT_REDACTION_REPLACEMENT = "[REDACTED]"
_DIGEST_OF = [("input_summary", "input_summary_hash"), ("result_payload", "result_payload_hash")]


def check_redaction_options(o: Optional[Mapping[str, Any]]) -> Optional[Dict[str, Any]]:
    if o is None:
        return None
    rules = o.get("rules")
    if not isinstance(rules, list) or not rules or any(not isinstance(r, str) or not r or any(not s for s in r.split(".")) for r in rules):
        raise RecordInputError("redaction.rules must be non-empty dotted paths")
    if any(r.split(".")[0] in ("redaction_manifest", "redaction_manifest_hash") for r in rules):
        raise RecordInputError("redaction.rules cannot target redaction_manifest")
    rep = o.get("replacement")
    if rep is not None and not isinstance(rep, str):
        raise RecordInputError("redaction.replacement must be a string")
    return {"rules": list(rules), **({"replacement": rep} if rep is not None else {})}


def _walk(node: Any, segs: List[str], at: List[str], hits: List[List[str]]) -> None:
    if not segs:
        hits.append(at)
        return
    head, rest = segs[0], segs[1:]
    if isinstance(node, list):
        if head == "*":
            idx = list(range(len(node)))
        else:
            idx = [int(head)] if head.isdigit() and int(head) < len(node) else []
        for i in idx:
            _walk(node[i], rest, at + [str(i)], hits)
    elif isinstance(node, dict):
        keys = list(node.keys()) if head == "*" else ([head] if head in node else [])
        for k in keys:
            _walk(node[k], rest, at + [k], hits)


def _set_at(root: Dict[str, Any], path: List[str], value: Any) -> None:
    cur: Any = root
    for seg in path[:-1]:
        cur = cur[int(seg)] if isinstance(cur, list) else cur[seg]
    last = path[-1]
    if isinstance(cur, list):
        cur[int(last)] = value
    else:
        cur[last] = value


def redaction_manifest_hash(manifest: Mapping[str, Any]) -> str:
    return sha256_hex(canonicalize(manifest))


def apply_redaction(hashed: Mapping[str, Any], options: Mapping[str, Any]) -> Dict[str, Any]:
    replacement = options.get("replacement") or DEFAULT_REDACTION_REPLACEMENT
    if options.get("replacement") == "":
        replacement = ""
    out: Dict[str, Any] = copy.deepcopy(dict(hashed))
    hits: List[List[str]] = []
    for rule in options["rules"]:
        _walk(out, rule.split("."), [], hits)
    uniq: Dict[str, List[str]] = {}
    for p in hits:
        uniq["\u0000".join(p)] = p
    applied: List[List[str]] = []
    for p in sorted(uniq.values(), key=len):
        if any(len(q) < len(p) and p[: len(q)] == q for q in applied):
            continue
        _set_at(out, p, replacement)
        applied.append(p)
    applied.sort(key=lambda p: canonicalize(p))  # UTF-8 bytes of JCS
    ext = out.get("ext")
    for ext_key, digest in _DIGEST_OF:
        if any(p[:2] == ["ext", ext_key] for p in applied) and isinstance(ext, dict) and ext.get(ext_key) is not None and out.get(digest) is not None:
            out[digest] = content_hash(ext[ext_key])
    manifest = {"format": REDACTION_FORMAT, "replacement": replacement, "rules": list(options["rules"]), "redacted": applied}
    out["redaction_manifest"] = manifest
    out["redaction_manifest_hash"] = redaction_manifest_hash(manifest)
    return out
