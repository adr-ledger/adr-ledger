"""Receipt verification (spec 03 §2.1, §3); identical rules to sdks/typescript/src/receipt.ts."""
from __future__ import annotations

from typing import Callable, Dict, List, Optional, Tuple

from .crypto import SPEC_ID, leaf_hash, verify_object
from .encoding import to_hex
from .errors import ReceiptInvalidError
from .jcs import canonicalize


def verify_receipt_against(
    receipt, variants: List[Dict], *, record_hash: str, agent_id: str, signer_key_id: str,
    ledger_key: Callable[[str], Optional[bytes]], escrow_sha256: Optional[str] = None,
) -> Tuple[dict, bool]:
    """variants: [{"late": bool, "record": {...}, "signature": {...}}]. Returns (receipt, late)."""
    if not isinstance(receipt, dict) or not isinstance(receipt.get("payload"), dict) or not isinstance(receipt.get("signature"), dict):
        raise ReceiptInvalidError("receipt missing payload/signature", "malformed")
    p, sig = receipt["payload"], receipt["signature"]
    pk = ledger_key(sig.get("key_id"))
    if pk is None:
        raise ReceiptInvalidError(f"receipt signed by unknown/unpinned ADR Ledger key {sig.get('key_id')}", "unknown_ledger_key")
    if not verify_object(pk, "receipt", p, sig):
        raise ReceiptInvalidError("receipt signature does not verify", "bad_signature")
    if p.get("spec") != SPEC_ID or p.get("type") != "receipt":
        raise ReceiptInvalidError("receipt spec/type mismatch", "malformed")
    if p.get("record_hash") != record_hash:
        raise ReceiptInvalidError("receipt record_hash mismatch", "record_hash_mismatch")
    if p.get("agent_id") != agent_id:
        raise ReceiptInvalidError("receipt agent_id mismatch", "agent_mismatch")
    if p.get("signer_key_id") != signer_key_id:
        raise ReceiptInvalidError("receipt signer_key_id mismatch", "signer_mismatch")
    seq = p.get("seq")
    if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0 or p.get("tree_size") != seq + 1:
        raise ReceiptInvalidError("receipt tree_size != seq + 1", "malformed")
    if escrow_sha256 is not None and p.get("escrow_sha256") != escrow_sha256:
        raise ReceiptInvalidError("receipt does not commit to the escrow envelope that was sent (escrow_sha256)", "escrow_not_committed")
    for v in variants:
        leaf = to_hex(leaf_hash(canonicalize({
            "spec": SPEC_ID, "log_id": p.get("log_id"), "seq": seq, "received_at": p.get("received_at"),
            "record": v["record"], "submission_sig": v["signature"],
            **({"escrow_sha256": escrow_sha256} if escrow_sha256 is not None else {}),
        })))
        if leaf == p.get("leaf_hash"):
            return receipt, bool(v["late"])
    raise ReceiptInvalidError("receipt leaf_hash does not match the submitted envelope", "leaf_mismatch")
