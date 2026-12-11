// Receipt verification (spec 03 §2.1, §3). A receipt is accepted only if ALL hold:
//   1. signed by a pinned ADR Ledger log key (unknown key id -> refuse);
//   2. payload.spec / type correct, record_hash / agent_id / signer_key_id equal what we sent;
//   3. tree_size == seq + 1;
//   4. leaf_hash == SHA-256(0x00 || JCS({spec, log_id, seq, received_at, record, submission_sig}))
//      recomputed from the exact envelope we signed — this binds the receipt to our bytes.
// With two signed variants (sync / late_submission=true) the matching variant is reported.

import { canonicalize, leafHash, SPEC_ID, toHex, verifyObject, type Receipt } from '@adr-ledger/core';
import { ReceiptInvalidError } from './errors.js';

export interface Variant {
  late: boolean;
  record: Record<string, unknown>;
  signature: { key_id: string; alg: 'Ed25519'; value: string };
}

export function verifyReceiptAgainst(
  receipt: unknown,
  variants: Variant[],
  expect: { recordHash: string; agentId: string; signerKeyId: string; /** v0.1.9 (E1): sent with the record → must be committed */ escrowSha256?: string },
  ledgerKey: (keyId: string) => Uint8Array | undefined,
): { receipt: Receipt; late: boolean } {
  const r = receipt as Receipt;
  if (!r || typeof r !== 'object' || !r.payload || !r.signature) throw new ReceiptInvalidError('receipt missing payload/signature', 'malformed');
  const p = r.payload;
  const pk = ledgerKey(r.signature.key_id);
  if (!pk) throw new ReceiptInvalidError(`receipt signed by unknown/unpinned ADR Ledger key ${r.signature.key_id}`, 'unknown_ledger_key');
  if (!verifyObject(pk, 'receipt', p, r.signature)) throw new ReceiptInvalidError('receipt signature does not verify', 'bad_signature');
  if (p.spec !== SPEC_ID || p.type !== 'receipt') throw new ReceiptInvalidError('receipt spec/type mismatch', 'malformed');
  if (p.record_hash !== expect.recordHash) throw new ReceiptInvalidError('receipt record_hash mismatch', 'record_hash_mismatch');
  if (p.agent_id !== expect.agentId) throw new ReceiptInvalidError('receipt agent_id mismatch', 'agent_mismatch');
  if (p.signer_key_id !== expect.signerKeyId) throw new ReceiptInvalidError('receipt signer_key_id mismatch', 'signer_mismatch');
  if (!Number.isSafeInteger(p.seq) || p.seq < 0 || p.tree_size !== p.seq + 1) throw new ReceiptInvalidError('receipt tree_size != seq + 1', 'malformed');
  if (expect.escrowSha256 !== undefined && (p as { escrow_sha256?: string }).escrow_sha256 !== expect.escrowSha256) {
    throw new ReceiptInvalidError('receipt does not commit to the escrow envelope that was sent (escrow_sha256)', 'escrow_not_committed');
  }
  for (const v of variants) {
    const leaf = toHex(
      leafHash(
        canonicalize({
          spec: SPEC_ID,
          log_id: p.log_id,
          seq: p.seq,
          received_at: p.received_at,
          record: v.record,
          submission_sig: v.signature,
          ...(expect.escrowSha256 !== undefined ? { escrow_sha256: expect.escrowSha256 } : {}),
        }),
      ),
    );
    if (leaf === p.leaf_hash) return { receipt: r, late: v.late };
  }
  throw new ReceiptInvalidError('receipt leaf_hash does not match the submitted envelope', 'leaf_mismatch');
}
