"""A7 (v0.1.19, spec 01 §9) redaction option: shared vectors (sdks/testdata/redaction.json, same file as the TS SDK) and
LedgerClient integration against the fake ADR Ledger."""
import copy
import json
import pathlib

import pytest

from adr_ledger import RecordInputError, apply_redaction, compute_record_hash, redaction_manifest_hash
from adr_ledger.client import LedgerClient
from adr_ledger.encoding import from_b64url
from conftest import PAY

VECTORS = json.loads((pathlib.Path(__file__).resolve().parents[2] / "testdata" / "redaction.json").read_text("utf-8"))


@pytest.mark.parametrize("case", VECTORS["cases"], ids=[c["name"] for c in VECTORS["cases"]])
def test_vectors_match_typescript(case):
    before = copy.deepcopy(case["hashed"])
    opts = {"rules": case["rules"], **({"replacement": case["replacement"]} if "replacement" in case else {})}
    out = apply_redaction(case["hashed"], opts)
    assert out == case["expected"]
    assert redaction_manifest_hash(out["redaction_manifest"]) == case["expected"]["redaction_manifest_hash"]
    assert case["hashed"] == before  # input not mutated


def test_client_redacts_before_hashing(env):
    c = env.configured(redaction={"rules": ["parameters.customer_ref", "ext.input_summary"]})
    h = c.record_intent(**{**PAY, "input_summary": "我是王小明 0912345678"})
    o = c.export_original(h.record_hash)
    assert "0912345678" not in json.dumps(o, ensure_ascii=False)
    assert o["record"]["parameters"]["customer_ref"] == "[REDACTED]"
    assert o["record"]["redaction_manifest"]["redacted"] == [["ext", "input_summary"], ["parameters", "customer_ref"]]
    assert o["record"]["redaction_manifest_hash"] == redaction_manifest_hash(o["record"]["redaction_manifest"])
    assert compute_record_hash(o["record"], from_b64url(o["salt"])) == h.record_hash
    sub = env.at_a(h.record_hash)[0]["record"]
    assert "redaction_manifest" not in sub and "redaction_manifest_hash" not in sub  # hashed fields never reach ADR Ledger


def test_bad_rules_refused_and_default_unchanged(env):
    with pytest.raises(RecordInputError):
        LedgerClient(**env.options(redaction={"rules": []}))
    with pytest.raises(RecordInputError):
        LedgerClient(**env.options(redaction={"rules": ["a..b"]}))
    c = env.configured()
    h = c.record_intent(**PAY)
    assert "redaction_manifest" not in c.export_original(h.record_hash)["record"]
