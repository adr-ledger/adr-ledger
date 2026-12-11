// Log entry, receipt and STH formats (spec 03) plus offline verification helpers.

import { canonicalize } from './jcs.js';
import { fromHex, toHex } from './encoding.js';
import { leafHash, verifyConsistency, verifyInclusion } from './merkle.js';
import { SPEC_ID, verifyObject, type SignatureObject } from './sign.js';
import type { SubmissionRecord } from './schema.js';

export type ChainPrev = 'genesis' | 'found' | 'foreign' | 'not_yet_seen';

export interface LogEntry {
  spec: typeof SPEC_ID;
  log_id: string;
  seq: number;
  received_at: string;
  record: SubmissionRecord;
  submission_sig: SignatureObject;
  /** v0.1.9 (spec 03 §2, 06-escrow §7): SHA-256 of the adr-escrow/3 envelope accepted in the same request. Present only then. */
  escrow_sha256?: string;
}

export interface ReceiptPayload {
  spec: typeof SPEC_ID;
  type: 'receipt';
  log_id: string;
  seq: number;
  tree_size: number;
  leaf_hash: string;
  record_hash: string;
  agent_id: string;
  signer_key_id: string;
  received_at: string;
  mmd_seconds: number;
  chain: { prev: ChainPrev; fork: boolean };
  mirrors: string[];
  /** v0.1.9: same value as the log entry's escrow_sha256 (present only when an escrow envelope was accepted with the record). */
  escrow_sha256?: string;
}

export interface SthPayload {
  spec: typeof SPEC_ID;
  type: 'sth';
  log_id: string;
  tree_size: number;
  root_hash: string;
  timestamp: string;
}

export interface Signed<T> {
  payload: T;
  signature: { key_id: string; alg: 'Ed25519'; value: string };
}

export type Receipt = Signed<ReceiptPayload>;
export type Sth = Signed<SthPayload>;

export function leafInputBytes(entry: LogEntry): Uint8Array {
  return canonicalize(entry);
}

export function entryLeafHashHex(entry: LogEntry): string {
  return toHex(leafHash(leafInputBytes(entry)));
}

export type KeyLookup = (keyId: string) => Uint8Array | undefined;

export function verifyReceipt(receipt: Receipt, keys: KeyLookup): boolean {
  const pk = keys(receipt.signature.key_id);
  return !!pk && receipt.payload.type === 'receipt' && verifyObject(pk, 'receipt', receipt.payload, receipt.signature);
}

export function verifySth(sth: Sth, keys: KeyLookup): boolean {
  const pk = keys(sth.signature.key_id);
  return !!pk && sth.payload.type === 'sth' && verifyObject(pk, 'sth', sth.payload, sth.signature);
}

export function verifyInclusionHex(
  leafHashHex: string,
  seq: number,
  treeSize: number,
  auditPath: string[],
  rootHex: string,
): boolean {
  try {
    return verifyInclusion(fromHex(leafHashHex), seq, treeSize, auditPath.map(fromHex), fromHex(rootHex));
  } catch {
    return false;
  }
}

export function verifyConsistencyHex(
  first: number,
  second: number,
  proof: string[],
  firstRootHex: string,
  secondRootHex: string,
): boolean {
  try {
    return verifyConsistency(first, second, proof.map(fromHex), fromHex(firstRootHex), fromHex(secondRootHex));
  } catch {
    return false;
  }
}
