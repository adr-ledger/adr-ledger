// Guards against drift: committed docs/spec files must equal what the code generates,
// and the published vectors must verify with the library.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildArtifacts } from '../scripts/spec-artifacts.js';
import {
  canonicalizeToString,
  computeRecordHash,
  fromB64url,
  fromHex,
  verifyObject,
  verifyInclusion,
  verifyConsistency,
  utf8,
  leafHash,
  toHex,
  deriveSalt,
  deriveFieldKey,
  reconcileTag,
} from '../src/index.js';

const specDir = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/spec');
const read = (rel: string) => readFileSync(join(specDir, rel), 'utf8');

describe('docs/spec generated artifacts', () => {
  it('match the code (run `npm run spec:gen` after changing schemas)', async () => {
    const files = await buildArtifacts();
    for (const [rel, content] of Object.entries(files)) expect(read(rel), rel).toBe(content);
  });
  it('reconcile-tag vectors hold (Python SDK replays the same file)', () => {
    const v = JSON.parse(read('test-vectors/reconcile-tag.json'));
    for (const c of v.vectors) expect(reconcileTag(fromHex(v.key_hex), c.trace_id, c.content_digest), c.name).toBe(c.reconcile_tag);
    expect(v.vectors[1].reconcile_tag).toBe(v.vectors[2].reconcile_tag);
  });
  it('canonicalization vectors hold', () => {
    const v = JSON.parse(read('test-vectors/canonicalization.json'));
    for (const c of v.ok) expect(canonicalizeToString(c.input)).toBe(c.canonical);
    for (const e of v.errors) expect(() => canonicalizeToString(JSON.parse(e.input_json))).toThrow();
  });
  it('record-hash vectors hold', () => {
    const v = JSON.parse(read('test-vectors/record-hash.json'));
    for (const c of v.vectors) {
      expect(computeRecordHash(c.record, fromB64url(c.salt_b64url))).toBe(c.record_hash);
      if (c.equals_record_hash_of) expect(computeRecordHash(c.equals_record_hash_of, fromB64url(c.salt_b64url))).toBe(c.record_hash);
    }
  });
  it('record-secret vectors hold', () => {
    const v = JSON.parse(read('test-vectors/record-secret.json'));
    for (const c of v.vectors) {
      const m = fromHex(c.record_secret_hex);
      expect(toHex(deriveSalt(m))).toBe(c.salt_hex);
      for (const [n, k] of Object.entries(c.field_keys_hex)) expect(toHex(deriveFieldKey(m, n))).toBe(k);
      expect(computeRecordHash(c.record, deriveSalt(m))).toBe(c.record_hash);
    }
  });
  it('merkle vectors hold', () => {
    const v = JSON.parse(read('test-vectors/merkle.json'));
    const leaves = v.leaf_inputs_utf8.map((s: string) => leafHash(utf8(s)));
    expect(leaves.map(toHex)).toEqual(v.leaf_hashes);
    const root = (n: number) => fromHex(v.roots[n].root_hash);
    for (const c of v.inclusion) expect(verifyInclusion(leaves[c.index], c.index, c.tree_size, c.audit_path.map(fromHex), root(c.tree_size))).toBe(true);
    for (const c of v.consistency) expect(verifyConsistency(c.first, c.second, c.proof.map(fromHex), root(c.first), root(c.second))).toBe(true);
  });
  it('signature vectors hold', () => {
    const v = JSON.parse(read('test-vectors/signatures.json'));
    for (const c of v.vectors) expect(verifyObject(fromB64url(c.public_key_b64url), c.kind, c.object, c.signature)).toBe(true);
  });
});
