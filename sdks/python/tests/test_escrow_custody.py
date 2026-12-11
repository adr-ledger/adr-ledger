"""v0.1.9 adr-escrow/3 — Python side: byte-identical with the TS vectors (sdks/testdata/escrow-custody.json) + fault injection."""
import json
import pathlib

import pytest

from adr_ledger.encoding import from_b64url
from adr_ledger.escrow import EscrowError, hpke_derive_key_pair
from adr_ledger.escrow_custody import (
    content_header_of, escrow_sha256, open_content, open_for_requester, open_with_key, seal_escrow_custody,
    seal_for_requester, unwrap_custodian_layer, unwrap_operator_layer,
)

V = json.loads((pathlib.Path(__file__).resolve().parents[2] / "testdata" / "escrow-custody.json").read_text("utf-8"))
KP = {k: hpke_derive_key_pair(bytes.fromhex(v)) for k, v in V["key_ikm_hex"].items()}  # name -> (sk, pk)


@pytest.mark.parametrize("vec", V["vectors"], ids=lambda v: v["name"])
def test_seal_matches_ts_byte_for_byte(vec):
    i = vec["inputs"]
    keys = {"owner": KP["owner"][1], "operator": KP["operator"][1], "custodian": KP["custodian"][1]}
    if i["with_optional"]:
        keys.update(custodian_backup=KP["custodian_backup"][1], deployer=KP["deployer"][1])
    env = seal_escrow_custody(keys, tenant_id=i["record"]["tenant_id"], agent_id=i["record"]["agent_id"],
                              record_hash=vec["envelope"]["record_hash"], record=i["record"],
                              record_secret=bytes.fromhex(i["record_secret_hex"]),
                              rng={"ck": bytes.fromhex(i["ck_hex"]), "nonce": bytes.fromhex(i["nonce_hex"]),
                                   "ikm": {k: bytes.fromhex(v) for k, v in i["ephemeral_ikm_hex"].items()}})
    assert env == vec["envelope"]
    assert escrow_sha256(env) == vec["escrow_sha256"]


@pytest.mark.parametrize("vec", V["vectors"], ids=lambda v: v["name"])
def test_open_and_release_chain(vec):
    env = vec["envelope"]
    h = content_header_of(env)
    o = open_with_key("owner", KP["owner"][0], env)
    assert o["record"] == vec["inputs"]["record"]
    inner = unwrap_operator_layer(KP["operator"][0], h, env["wraps"][1])
    assert inner.hex() == vec["release"]["operator_inner_hex"]
    ck = unwrap_custodian_layer(KP["custodian"][0], h, env["wraps"][1], inner)
    assert ck.hex() == vec["inputs"]["ck_hex"]
    rw = seal_for_requester(ck, KP["requester"][1], h, vec["release"]["release_id"], bytes.fromhex(vec["release"]["requester_ephemeral_ikm_hex"]))
    assert rw == vec["release"]["requester_rewrap"]
    assert open_for_requester(KP["requester"][0], rw, h, vec["release"]["release_id"]) == ck


def test_faults():
    vec = V["vectors"][0]
    env = vec["envelope"]
    h = content_header_of(env)
    # operator key cannot open the custodian layer; custodian key cannot open the operator layer
    with pytest.raises(EscrowError):
        unwrap_operator_layer(KP["custodian"][0], h, env["wraps"][1])
    inner = unwrap_operator_layer(KP["operator"][0], h, env["wraps"][1])
    with pytest.raises(EscrowError):
        unwrap_custodian_layer(KP["operator"][0], h, env["wraps"][1], inner)
    # tampered header breaks the content layer
    with pytest.raises(EscrowError):
        open_content(bytes.fromhex(vec["inputs"]["ck_hex"]), {**env, "agent_id": "ag_dddddddddddddddd"})
    # destroyed wraps: no owner wrap -> cannot open
    with pytest.raises(EscrowError):
        open_with_key("owner", KP["owner"][0], {**env, "wraps": [env["wraps"][1]]})
    # wrong preimage refused
    i = vec["inputs"]
    with pytest.raises(EscrowError):
        seal_escrow_custody({"owner": KP["owner"][1], "operator": KP["operator"][1], "custodian": KP["custodian"][1]},
                            tenant_id="tn_aaaaaaaaaaaaaaaa", agent_id="ag_cccccccccccccccc", record_hash="ab" * 32,
                            record=i["record"], record_secret=bytes.fromhex(i["record_secret_hex"]))
    assert from_b64url(env["wraps"][1]["ct"]).__len__() == 96
