// reconcile_tag (spec 01 §5 增補 v0.1.1). ADDITIVE ONLY.
//
// ADR Ledger cannot see trace_id (a hashed field), so to let ADR Ledger pair the SDK's record with the MCP interceptor's
// record of the same tool call, both writers may send an OPTIONAL plaintext `reconcile_tag` (intent and
// result phases only). It is computed with a TENANT-held reconcile key that ADR Ledger never receives:
//
//   pair_half    = HMAC-SHA256(K, "adr/reconcile/pair\n"    || NFC(trace_id))                          [0..16)
//   content_half = HMAC-SHA256(K, "adr/reconcile/content\n" || NFC(trace_id) || "\n" || content_digest) [0..16)
//   reconcile_tag = hex(pair_half || content_half)          (64 lowercase hex, same shape as other hashes)
//
// ADR Ledger groups records by pair_half (same call) and compares content_half (did both writers see the same
// call / result?). Without K, ADR Ledger cannot recompute or reverse either half (trace ids and arguments stay
// hidden); content_half is keyed by the trace, so equal arguments of different calls are not linkable.
// ADR Ledger accepts the field only when the tenant enabled it (`allow_reconcile_tag`, default false).

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, toHex, utf8 } from './encoding.js';

export const RECONCILE_TAG_FIELD = 'reconcile_tag' as const;
/** Phases in which reconcile_tag may appear (when the tenant enabled it). */
export const RECONCILE_TAG_PHASES = ['intent', 'result'] as const;
export const RECONCILE_TAG_PATTERN = '^[0-9a-f]{64}$';
export const RECONCILE_KEY_MIN_BYTES = 32;
const PAIR_INFO = 'adr/reconcile/pair\n';
const CONTENT_INFO = 'adr/reconcile/content\n';

function checkKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length < RECONCILE_KEY_MIN_BYTES) {
    throw new Error(`reconcile key must be at least ${RECONCILE_KEY_MIN_BYTES} bytes`);
  }
}

/**
 * reconcile_tag for one record. `contentDigestHex` is a digest of what the writer saw (e.g. the tool
 * name + arguments for an intent, the normalized result for a result); both writers must use the same
 * digest function (the MCP interceptor package exports mcpCallDigest / mcpOutcomeDigest).
 */
export function reconcileTag(key: Uint8Array, traceId: string, contentDigestHex: string): string {
  checkKey(key);
  if (typeof traceId !== 'string' || traceId.length === 0) throw new Error('trace_id required for reconcile_tag');
  if (!/^[0-9a-f]{64}$/.test(contentDigestHex)) throw new Error('content digest must be 64 lowercase hex');
  const t = traceId.normalize('NFC');
  const pair = hmac(sha256, key, utf8(PAIR_INFO + t)).subarray(0, 16);
  const content = hmac(sha256, key, utf8(CONTENT_INFO + t + '\n' + contentDigestHex)).subarray(0, 16);
  return toHex(concatBytes(pair, content));
}

/** First half: identical for every record (either writer, either phase) of the same trace. */
export function reconcilePairKey(tag: string): string {
  return tag.slice(0, 32);
}

/** Second half: equal across writers iff they saw the same content (keyed by the trace). */
export function reconcileContentCheck(tag: string): string {
  return tag.slice(32, 64);
}
