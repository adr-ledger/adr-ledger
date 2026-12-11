// E2 驗證器託管測試資料：帶 escrow_sha256 之證明包（03 §8）與釋出包（服務端 executeRelease 之產出形狀）。
// escrow-custody.test.ts 與網頁 e2e（web-e2e-fixtures.ts）共用。

import {
  canonicalize,
  escrowContentHeaderOf,
  escrowSha256,
  hexList,
  MemoryMerkleTree,
  sealForRequester,
  signObject,
  SPEC_ID,
  toB64url,
  toHex,
  unwrapCustodianLayer,
  unwrapOperatorLayer,
  type EscrowCustodyEnvelope,
  type LogEntry,
  type Receipt,
  type ReceiptPayload,
  type Sth,
  type SthPayload,
} from '../src/core.js';
import { assembleBundle } from '../src/assemble.js';
import { AGENT_KEY_ID, clone, LOG_ID, LOG_KEY_ID, type DemoCase } from './fixtures.js';

export const RID = 'rl_aaaaaaaaaaaaaaaa';

/** 一筆帶 escrow_sha256 之日誌項目（03 §8）：葉與收據皆承諾同一值；同一示範日誌金鑰。 */
export async function bundleWithEscrow(d: DemoCase, escrowSha: string) {
  const rec = d.byName('intent');
  const entry = { ...clone(rec.entry), seq: 0, escrow_sha256: escrowSha } as LogEntry;
  const tree = new MemoryMerkleTree();
  const lh = tree.append(canonicalize(entry));
  const at = entry.received_at;
  const payload: ReceiptPayload = {
    spec: SPEC_ID, type: 'receipt', log_id: LOG_ID, seq: 0, tree_size: 1, leaf_hash: toHex(lh), record_hash: rec.record_hash,
    agent_id: 'ag_servicebotservic', signer_key_id: AGENT_KEY_ID, received_at: at, mmd_seconds: 10, chain: { prev: 'genesis', fork: false }, mirrors: [],
    escrow_sha256: escrowSha,
  } as ReceiptPayload;
  const receipt: Receipt = { payload, signature: (await signObject(d.logSigner, 'receipt', payload)) as Receipt['signature'] };
  const sp: SthPayload = { spec: SPEC_ID, type: 'sth', log_id: LOG_ID, tree_size: 1, root_hash: toHex(tree.root(1)), timestamp: at };
  const sth: Sth = { payload: sp, signature: (await signObject(d.logSigner, 'sth', sp)) as Sth['signature'] };
  return assembleBundle({
    created_at: at, region: 'tw', entry, receipt, sth, audit_path: hexList(tree.inclusionProof(0, 1)),
    a_log_keys: [{ key_id: LOG_KEY_ID, alg: 'Ed25519', public_key: toB64url(d.logSigner.publicKey), not_before: '2026-01-01T00:00:00.000Z', not_after: '2027-12-31T23:59:59.999Z' }],
    agent_key: { key_id: AGENT_KEY_ID, alg: 'Ed25519', public_key: toB64url(d.agentSigner.publicKey) },
  });
}

/** 服務端 executeRelease 之產出（ADR Ledger 層∘保管方層解開後以申請人一次性公鑰重封、綁 release_id）。 */
export async function releasePackage(e: EscrowCustodyEnvelope, k: { operator: Uint8Array; custodian: Uint8Array; requester: Uint8Array }, releaseId = RID) {
  const h = escrowContentHeaderOf(e);
  const rel = e.wraps.find((w) => w.holder === 'release')!;
  const ck = await unwrapCustodianLayer(k.custodian, h, rel, await unwrapOperatorLayer(k.operator, h, rel));
  const rewrap = await sealForRequester(ck, k.requester, h, releaseId);
  return {
    spec: SPEC_ID, type: 'escrow_release_package', release_id: releaseId,
    transparency: { log_id: 'lg_aaaaaaaaaaaaaaaa', seq: 3, event_hash: 'ab'.repeat(32) },
    items: [{ record_hash: e.record_hash, escrow_sha256: escrowSha256(e), content: { ...h, nonce: e.nonce, ct: e.ct }, rewrap }],
  };
}
