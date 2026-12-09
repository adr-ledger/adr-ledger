// contentHash: the hash helper for hashed fields such as system_prompt_hash, policy_doc_hash,
// tool_manifest_hash, capture_policy_hash, input_summary_hash, result_payload_hash.
// These hashes sit INSIDE the salted full record, so they need no salt of their own.
//
//   string      -> SHA-256(UTF-8 bytes, exactly as given; no normalization)
//   Uint8Array  -> SHA-256(bytes)
//   other JSON  -> SHA-256(JCS(NFC(coerceNumbers(value))))
// Lowercase hex. Python: adr_ledger.content_hash (same rule; cross-checked in sdks/testdata/cross-lang.json).

import { canonicalize, sha256Hex, toolManifestHash, utf8, type ToolManifest } from '@adr-ledger/core';
import { RecordInputError } from './errors.js';
import { coerceNumbers } from './numbers.js';

export function contentHash(value: unknown): string {
  if (typeof value === 'string') return sha256Hex(utf8(value));
  if (value instanceof Uint8Array) return sha256Hex(value);
  return sha256Hex(canonicalize(coerceNumbers(value)));
}

const HEX64 = /^[0-9a-f]{64}$/;
export function isHex64(s: unknown): s is string {
  return typeof s === 'string' && HEX64.test(s);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

/**
 * tool_manifest_hash for a raw `tool_manifest`: equals core `toolManifestHash`
 * (spec 05 §3) so the console's tool-manifest comparison matches —
 *   array of tools, or { tools: [...] }  -> SHA-256(JCS(NFC({ tools: <sorted by name, UTF-16 order> })))
 * Each tool must be an object with a string `name`; every field of a tool is hashed as given (register the
 * same objects — name, action_class, risk_tier — in the console for the report to match).
 * Anything else (string, bytes, other objects) keeps the generic contentHash rule; such a hash cannot match
 * a console registration.
 */
export function toolManifestContentHash(value: unknown): string {
  const tools = Array.isArray(value) ? value : isPlainObject(value) && Array.isArray(value.tools) ? value.tools : undefined;
  if (!tools) return contentHash(value);
  for (const t of tools) {
    if (!isPlainObject(t) || typeof t.name !== 'string') throw new RecordInputError('tool_manifest: every tool must be an object with a string name');
  }
  return toolManifestHash({ tools: coerceNumbers(tools) as ToolManifest['tools'] });
}
