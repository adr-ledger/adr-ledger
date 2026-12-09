// Custody log (保管紀錄) and tool-manifest hashing — spec 05 (the tenant console addendum; additive, no change to v0.1 definitions).
//
// ADR Ledger custody event records what happened AROUND the evidence (who accessed which record, dispute preservation
// notices, option toggles, agent/key changes). Events are hash-chained per tenant log and signed by ADR Ledger:
//   event_hash      = SHA-256( JCS(NFC(event)) )               (hex)
//   signing input   = UTF-8("adr-ledger/0.1/custody_event\n") || JCS(NFC(event))
// The custody chain is NOT part of the record Merkle log, so verifiers of records (spec 03/04) are unaffected.

import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalize } from './jcs.js';
import { concatBytes, fromB64url, toB64url, toHex, utf8 } from './encoding.js';
import { ZERO_HASH, sha256 } from './hash.js';
import { SPEC_ID, type SignatureObject, type Signer } from './sign.js';

export const CUSTODY_SIGNATURE_KIND = 'custody_event' as const;

export const CUSTODY_EVENT_TYPES = [
  'record_accessed',
  'dispute_notice_filed',
  'dispute_notice_acknowledged',
  'options_changed',
  'agent_registered',
  'agent_key_added',
  'agent_key_revoked',
  'tool_manifest_registered',
  'party_linked',
] as const;
export type CustodyEventType = (typeof CUSTODY_EVENT_TYPES)[number];

export interface CustodyActor {
  kind: 'party' | 'operator';
  party_id?: string;
}

export interface CustodyEvent {
  spec: typeof SPEC_ID;
  type: 'custody_event';
  log_id: string;
  seq: number;
  prev_event_hash: string;
  recorded_at: string;
  event_type: CustodyEventType;
  actor: CustodyActor;
  /** Parties (vd_/dp_) besides the tenant owner who may read this event. */
  parties: string[];
  body: Record<string, unknown>;
}

export const CUSTODY_GENESIS = ZERO_HASH;

export function custodySigningInput(event: CustodyEvent): Uint8Array {
  return concatBytes(utf8(`${SPEC_ID}/${CUSTODY_SIGNATURE_KIND}\n`), canonicalize(event));
}

export function custodyEventHash(event: CustodyEvent): string {
  return toHex(sha256(canonicalize(event)));
}

export async function signCustodyEvent(signer: Signer, event: CustodyEvent): Promise<SignatureObject> {
  const sig = await signer.sign(custodySigningInput(event));
  return { key_id: signer.keyId, alg: 'Ed25519', value: toB64url(sig) };
}

export function verifyCustodyEvent(publicKey: Uint8Array, event: CustodyEvent, sig: SignatureObject): boolean {
  if (sig.alg !== 'Ed25519' || publicKey.length !== 32) return false;
  try {
    const s = fromB64url(sig.value);
    return s.length === 64 && ed25519.verify(s, custodySigningInput(event), publicKey);
  } catch {
    return false;
  }
}

export interface CustodyChainIssue {
  seq: number;
  kind: 'seq_gap' | 'prev_hash_mismatch' | 'event_hash_mismatch' | 'signature_invalid' | 'log_id_mismatch' | 'time_regression';
}

/**
 * Verifies a complete custody chain (events ordered by seq, starting at 0).
 * `stored[i].event_hash` is the hash recorded next to the event; it is recomputed and compared.
 */
export function verifyCustodyChain(
  logId: string,
  stored: Array<{ event: CustodyEvent; event_hash: string; signature: SignatureObject }>,
  keyLookup: (keyId: string) => Uint8Array | undefined,
): CustodyChainIssue[] {
  const issues: CustodyChainIssue[] = [];
  let prev = CUSTODY_GENESIS;
  let lastTime = '';
  stored.forEach((s, i) => {
    const e = s.event;
    if (e.seq !== i) issues.push({ seq: e.seq, kind: 'seq_gap' });
    if (e.log_id !== logId) issues.push({ seq: e.seq, kind: 'log_id_mismatch' });
    if (e.prev_event_hash !== prev) issues.push({ seq: e.seq, kind: 'prev_hash_mismatch' });
    const h = custodyEventHash(e);
    if (h !== s.event_hash) issues.push({ seq: e.seq, kind: 'event_hash_mismatch' });
    const pk = keyLookup(s.signature.key_id);
    if (!pk || !verifyCustodyEvent(pk, e, s.signature)) issues.push({ seq: e.seq, kind: 'signature_invalid' });
    if (e.recorded_at < lastTime) issues.push({ seq: e.seq, kind: 'time_regression' });
    lastTime = e.recorded_at;
    prev = h; // chain continues from the recomputed hash, so one edit is reported once, plus its successor link
  });
  return issues;
}

/** Tool manifest registered in the tenant console (spec 05 §4). */
export interface ToolManifest {
  tools: Array<{ name: string; action_class: string; risk_tier: number }>;
}

/** tool_manifest_hash = SHA-256(JCS(NFC(manifest))) — SDKs compute the same value for `tool_manifest_hash`. */
export function toolManifestHash(manifest: ToolManifest): string {
  const sorted = { tools: [...manifest.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
  return toHex(sha256(canonicalize(sorted)));
}
