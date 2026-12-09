"""docs/spec/test-vectors/*.json — every vector through the Python SDK's own implementation."""
import json
from pathlib import Path

import pytest

from adr_ledger import canonicalize_to_string, compute_record_hash, derive_field_key, derive_salt, Ed25519Signer, sign_object, signing_input, verify_object
from adr_ledger.crypto import leaf_hash, merkle_root, verify_consistency, verify_inclusion
from adr_ledger.encoding import from_b64url, from_hex, to_b64url

VEC = Path(__file__).resolve().parents[3] / "docs" / "spec" / "test-vectors"
COUNTS: dict = {}


def load(name):
    return json.loads((VEC / name).read_text("utf-8"))


def count(k):
    COUNTS[k] = COUNTS.get(k, 0) + 1


class _Dup(dict):
    """Keeps duplicate member names so the canonicalizer (not the JSON parser) has to reject them."""

    def __init__(self, pairs):
        super().__init__(pairs)
        self._pairs = pairs

    def items(self):
        return iter(self._pairs)


def test_canonicalization():
    v = load("canonicalization.json")
    for c in v["ok"]:
        assert canonicalize_to_string(c["input"]) == c["canonical"], c["name"]
        count("canonicalization")
    for e in v["errors"]:
        with pytest.raises(Exception):
            canonicalize_to_string(json.loads(e["input_json"], object_pairs_hook=_Dup))
        count("canonicalization")


def test_record_hash():
    for c in load("record-hash.json")["vectors"]:
        if "canonical" in c:
            assert canonicalize_to_string(c["record"]) == c["canonical"], c["name"]
        assert compute_record_hash(c["record"], from_b64url(c["salt_b64url"])) == c["record_hash"], c["name"]
        if "equals_record_hash_of" in c:
            assert compute_record_hash(c["equals_record_hash_of"], from_b64url(c["salt_b64url"])) == c["record_hash"]
        count("record-hash")


def test_record_secret():
    for c in load("record-secret.json")["vectors"]:
        m = from_hex(c["record_secret_hex"])
        assert derive_salt(m).hex() == c["salt_hex"]
        assert to_b64url(derive_salt(m)) == c["salt_b64url"]
        for name, k in c["field_keys_hex"].items():
            assert derive_field_key(m, name).hex() == k
        assert compute_record_hash(c["record"], derive_salt(m)) == c["record_hash"]
        count("record-secret")


def test_signatures():
    for c in load("signatures.json")["vectors"]:
        s = Ed25519Signer(c["key_id"], from_hex(c["secret_key_hex"]))
        assert to_b64url(s.public_key) == c["public_key_b64url"]
        assert signing_input(c["kind"], c["object"]).hex() == c["signing_input_hex"]
        sig = sign_object(s, c["kind"], c["object"])
        assert sig == c["signature"]
        assert verify_object(s.public_key, c["kind"], c["object"], sig)
        count("signatures")


def test_merkle():
    v = load("merkle.json")
    leaves = [leaf_hash(s.encode("utf-8")) for s in v["leaf_inputs_utf8"]]
    for i, l in enumerate(leaves):
        assert l.hex() == v["leaf_hashes"][i]
        count("merkle")
    roots = {r["tree_size"]: r["root_hash"] for r in v["roots"]}
    for n, h in roots.items():
        assert merkle_root(leaves[:n]).hex() == h
        count("merkle")
    for c in v["inclusion"]:
        assert verify_inclusion(leaves[c["index"]], c["index"], c["tree_size"], [from_hex(x) for x in c["audit_path"]], from_hex(roots[c["tree_size"]]))
        count("merkle")
    for c in v["consistency"]:
        assert verify_consistency(c["first"], c["second"], [from_hex(x) for x in c["proof"]], from_hex(roots[c["first"]]), from_hex(roots[c["second"]]))
        count("merkle")


def test_reconcile_tag():
    from adr_ledger.reconcile import reconcile_content_check, reconcile_pair_key, reconcile_tag

    v = load("reconcile-tag.json")
    key = from_hex(v["key_hex"])
    for c in v["vectors"]:
        tag = reconcile_tag(key, c["trace_id"], c["content_digest"])
        assert tag == c["reconcile_tag"], c["name"]
        assert reconcile_pair_key(tag) + reconcile_content_check(tag) == tag
        count("reconcile-tag")
    with pytest.raises(ValueError):
        reconcile_tag(key[:31], "t", "ab" * 32)
    with pytest.raises(ValueError):
        reconcile_tag(key, "", "ab" * 32)
    with pytest.raises(ValueError):
        reconcile_tag(key, "t", "AB" * 32)


def test_zz_counts(capsys):
    with capsys.disabled():
        print("\nTEST-VECTOR COUNTS (py)", json.dumps(COUNTS))
    assert COUNTS == {"canonicalization": 12, "record-hash": 4, "record-secret": 1, "signatures": 2, "merkle": 29, "reconcile-tag": 3}
