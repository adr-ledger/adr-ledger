// v0.1.17 (spec 04 §4) proof backfill: local checks of a proof bundle assembled by ADR Ledger before the SDK keeps it.
//
// The SDK stores a bundle only when everything it can check without a third party holds, tied to what it already has:
//   * entry.leaf_input is exactly the log entry of THIS record (built from the stored signed submission + the verified
//     receipt), and leaf_hash = SHA-256(0x00 || JCS(leaf_input)) = receipt.leaf_hash; bundle.receipt = the stored receipt;
//   * the STH and every consistency STH are signed by a pinned ADR Ledger log key, belong to the same log, the inclusion
//     proof reaches the STH root and the consistency proofs chain the STHs in increasing size;
//   * a_log_keys never contradict the pinned keys; agent_key matches the key that signed the submission (when it is ours);
//   * every timestamps[] entry names a tree size of that chain; every anchors[].region_head is a log_head leaf of this log
//     at a size (and root) of that chain and its inclusion proof reaches region_root.
// RFC 3161 tokens and OpenTimestamps proofs are NOT validated here (that needs TSA trust anchors and Bitcoin headers): the
// verifier (tools/verifier) does it, offline, from the stored bundle.

import { canonicalize, canonicalizeToString, leafHash, SPEC_ID, toHex, verifyConsistencyHex, verifyInclusionHex, verifySth, type Receipt, type Sth } from '@adr-ledger/core';

/** The parts of a stored record the backfill reads (same as StoredRecord; declared here so this module has no Node imports). */
export interface StoredRecordLike {
  local_id: number;
  record_hash: string;
  submission: string;
  sig_sync: string;
  sig_late: string;
  late_submission: number | null;
  receipt: string | null;
}

export interface ProofRow {
  record_hash: string;
  log_id: string;
  seq: number;
  bundle: string | null;
  source: 'bundle' | 'inclusion' | null;
  sth_tree_size: number | null;
  timestamped: number;
  anchor_status: string | null;
  fetched_at: string | null;
  checked_at: string;
  attempts: number;
  last_error: string | null;
}

/** The part of a store the proof backfill needs (optional for custom store backends: without it the backfill is off). */
export interface ProofStore {
  /** Submitted records of `agentId` that need a (better) bundle: none yet, or a failed / not-yet-anchored one last checked before `cutoff`. */
  /** Keyset page (local_id > afterLocalId, ascending). */
  proofCandidates(agentId: string, cutoff: string, upgradeSince: string, afterLocalId: number, limit: number): StoredRecordLike[];
  proofRow(recordHash: string): ProofRow | null;
  putProof(row: Omit<ProofRow, 'attempts' | 'last_error'>): void;
  noteProofFailure(recordHash: string, logId: string, seq: number, at: string, error: string): void;
  touchProof(recordHash: string, at: string): void;
}

export type KeyLookup = (keyId: string) => Uint8Array | undefined;

export interface BundleSummary {
  sth_tree_size: number;
  timestamped: boolean;
  anchor_status: null | 'pending' | 'bitcoin_unconfirmed' | 'confirmed';
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v); // eslint-disable-line @typescript-eslint/no-explicit-any
const HEX64 = /^[0-9a-f]{64}$/;
const canonEq = (a: unknown, b: unknown): boolean => {
  try {
    return canonicalizeToString(a) === canonicalizeToString(b);
  } catch {
    return false;
  }
};
const ANCHOR_RANK = { pending: 1, bitcoin_unconfirmed: 2, confirmed: 3 } as const;

/** Throws Error(reason) when the bundle does not check out; returns its summary otherwise. */
export function checkBundle(
  bundle: unknown,
  expected: { leafInput: Record<string, unknown>; receipt: Receipt; agentKey?: { key_id: string; public_key: string } },
  pinned: KeyLookup,
  pinnedB64: (keyId: string) => string | undefined,
): BundleSummary {
  if (!isObj(bundle) || bundle.spec !== SPEC_ID || bundle.type !== 'proof_bundle') throw new Error('not a proof bundle');
  const p = expected.receipt.payload;
  const entry = bundle.entry;
  if (!isObj(entry) || !canonEq(entry.leaf_input, expected.leafInput)) throw new Error('entry.leaf_input is not this record\'s log entry');
  if (entry.leaf_hash !== p.leaf_hash || toHex(leafHash(canonicalize(entry.leaf_input))) !== p.leaf_hash) throw new Error('leaf_hash mismatch');
  if (!canonEq(bundle.receipt, expected.receipt)) throw new Error('receipt differs from the stored receipt');

  const sth = bundle.sth as Sth;
  if (!isObj(sth) || !isObj(sth.payload) || sth.payload.log_id !== p.log_id) throw new Error('STH of another log');
  if (!verifySth(sth, pinned)) throw new Error('STH signature does not verify with the pinned keys');
  const inc = bundle.inclusion;
  if (!isObj(inc) || inc.seq !== p.seq || inc.tree_size !== sth.payload.tree_size || !Array.isArray(inc.audit_path)) throw new Error('bad inclusion');
  if (!verifyInclusionHex(p.leaf_hash, p.seq, inc.tree_size, inc.audit_path, sth.payload.root_hash)) throw new Error('inclusion proof does not verify');

  const chain = new Map<number, string>([[sth.payload.tree_size, sth.payload.root_hash]]);
  let prev = { size: sth.payload.tree_size, root: sth.payload.root_hash };
  if (!Array.isArray(bundle.consistency)) throw new Error('consistency must be an array');
  for (const c of bundle.consistency) {
    const s = c?.sth as Sth;
    if (!isObj(c) || !isObj(s) || !isObj(s.payload) || s.payload.log_id !== p.log_id) throw new Error('consistency STH of another log');
    if (c.first !== prev.size || c.second !== s.payload.tree_size || c.second <= c.first) throw new Error('consistency chain out of order');
    if (!verifySth(s, pinned)) throw new Error('consistency STH signature does not verify with the pinned keys');
    if (!Array.isArray(c.proof) || !verifyConsistencyHex(c.first, c.second, c.proof, prev.root, s.payload.root_hash)) throw new Error('consistency proof does not verify');
    chain.set(s.payload.tree_size, s.payload.root_hash);
    prev = { size: s.payload.tree_size, root: s.payload.root_hash };
  }

  if (!Array.isArray(bundle.timestamps)) throw new Error('timestamps must be an array');
  for (const t of bundle.timestamps) {
    if (!isObj(t) || !chain.has(t.sth_tree_size) || typeof t.token !== 'string' || typeof t.tsa !== 'string') throw new Error('timestamp for a tree size outside the bundle');
  }
  if (!Array.isArray(bundle.anchors)) throw new Error('anchors must be an array');
  let anchor: BundleSummary['anchor_status'] = null;
  for (const a of bundle.anchors) {
    const rh = a?.region_head;
    const li = rh?.leaf_input;
    if (!isObj(a) || a.kind !== 'opentimestamps' || typeof a.ots !== 'string' || !isObj(rh) || !isObj(li)) throw new Error('bad anchor');
    if (li.type !== 'log_head' || li.log_id !== p.log_id || chain.get(li.tree_size) !== li.root_hash) throw new Error('region_head is not a head of this bundle\'s STH chain');
    if (rh.leaf_hash !== toHex(leafHash(canonicalize(li)))) throw new Error('region_head leaf_hash mismatch');
    const ri = rh.inclusion;
    if (!isObj(ri) || typeof rh.region_root !== 'string' || !HEX64.test(rh.region_root) || !Array.isArray(ri.audit_path)) throw new Error('bad region_head inclusion');
    if (!verifyInclusionHex(rh.leaf_hash, ri.index, ri.tree_size, ri.audit_path, rh.region_root)) throw new Error('region_head inclusion does not verify');
    const st = (a.status ?? 'pending') as keyof typeof ANCHOR_RANK;
    if (!(st in ANCHOR_RANK)) throw new Error('bad anchor status');
    if (!anchor || ANCHOR_RANK[st] > ANCHOR_RANK[anchor]) anchor = st;
  }

  const keys = bundle.keys;
  if (!isObj(keys) || !Array.isArray(keys.a_log_keys)) throw new Error('keys missing');
  for (const k of keys.a_log_keys) {
    const mine = isObj(k) ? pinnedB64(String(k.key_id)) : undefined;
    if (mine !== undefined && mine !== k.public_key) throw new Error(`a_log_keys ${String(k.key_id)} differs from the pinned key`);
  }
  const ak = expected.agentKey;
  if (ak && isObj(keys.agent_key) && keys.agent_key.key_id === ak.key_id && keys.agent_key.public_key !== ak.public_key) throw new Error('agent_key differs from this agent\'s key');
  return { sth_tree_size: sth.payload.tree_size, timestamped: bundle.timestamps.length > 0, anchor_status: anchor };
}

/** True when `b` carries more evidence than `a` (a timestamp, an anchor, or a better anchor status). */
export function isBetter(a: { timestamped: boolean; anchor_status: BundleSummary['anchor_status']; source: string | null }, b: BundleSummary & { source: string }): boolean {
  const rank = (s: BundleSummary['anchor_status']) => (s ? ANCHOR_RANK[s] : 0);
  if (a.source === 'inclusion' && b.source === 'bundle') return true;
  if (rank(b.anchor_status) !== rank(a.anchor_status)) return rank(b.anchor_status) > rank(a.anchor_status);
  return b.timestamped && !a.timestamped;
}
