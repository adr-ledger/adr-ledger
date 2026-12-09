// docs/spec/test-vectors/*.json — every vector, through the functions the SDK uses.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  canonicalizeToString,
  computeRecordHash,
  deriveFieldKey,
  deriveSalt,
  fromB64url,
  fromHex,
  leafHash,
  nodeHash,
  rootHash,
  signingInput,
  signObject,
  SoftwareEd25519Signer,
  toB64url,
  toHex,
  utf8,
  verifyConsistency,
  verifyInclusion,
  verifyObject,
} from '@adr-ledger/core';

const dir = fileURLToPath(new URL('../../../docs/spec/test-vectors/', import.meta.url));
const load = (f: string) => JSON.parse(readFileSync(dir + f, 'utf8'));
export const counts: Record<string, number> = {};
const count = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);

describe('spec test vectors (TS SDK)', () => {
  afterAll(() => console.log('TEST-VECTOR COUNTS (ts)', JSON.stringify(counts)));
  it('canonicalization.json', () => {
    const v = load('canonicalization.json');
    for (const c of v.ok) {
      expect(canonicalizeToString(c.input), c.name).toBe(c.canonical);
      count('canonicalization');
    }
    for (const e of v.errors) {
      expect(() => canonicalizeToString(JSON.parse(e.input_json)), e.name).toThrow();
      count('canonicalization');
    }
    expect(counts.canonicalization).toBe(v.ok.length + v.errors.length);
  });

  it('record-hash.json', () => {
    const v = load('record-hash.json');
    for (const c of v.vectors) {
      if (c.canonical) expect(canonicalizeToString(c.record), c.name).toBe(c.canonical);
      expect(computeRecordHash(c.record, fromB64url(c.salt_b64url)), c.name).toBe(c.record_hash);
      if (c.equals_record_hash_of) expect(computeRecordHash(c.equals_record_hash_of, fromB64url(c.salt_b64url))).toBe(c.record_hash);
      count('record-hash');
    }
  });

  it('record-secret.json', () => {
    const v = load('record-secret.json');
    for (const c of v.vectors) {
      const m = fromHex(c.record_secret_hex);
      expect(toHex(deriveSalt(m))).toBe(c.salt_hex);
      expect(toB64url(deriveSalt(m))).toBe(c.salt_b64url);
      for (const [name, k] of Object.entries(c.field_keys_hex)) expect(toHex(deriveFieldKey(m, name))).toBe(k);
      expect(computeRecordHash(c.record, deriveSalt(m))).toBe(c.record_hash);
      count('record-secret');
    }
  });

  it('signatures.json (deterministic Ed25519: re-sign reproduces the signature)', async () => {
    const v = load('signatures.json');
    for (const c of v.vectors) {
      const s = new SoftwareEd25519Signer(c.key_id, fromHex(c.secret_key_hex));
      expect(toB64url(s.publicKey)).toBe(c.public_key_b64url);
      expect(toHex(signingInput(c.kind, c.object))).toBe(c.signing_input_hex);
      const sig = await signObject(s, c.kind, c.object);
      expect(sig).toEqual(c.signature);
      expect(verifyObject(s.publicKey, c.kind, c.object, sig)).toBe(true);
      count('signatures');
    }
  });

  it('merkle.json (leaf hashes, inclusion, consistency as used for receipts/proof bundles)', () => {
    const v = load('merkle.json');
    const leaves = v.leaf_inputs_utf8.map((s: string) => leafHash(utf8(s)));
    leaves.forEach((l: Uint8Array, i: number) => {
      expect(toHex(l)).toBe(v.leaf_hashes[i]);
      count('merkle');
    });
    const root = (n: number) => fromHex(v.roots.find((r: any) => r.tree_size === n).root_hash);
    const get = (level: number, index: number): Uint8Array =>
      level === 0 ? leaves[index] : nodeHash(get(level - 1, index * 2), get(level - 1, index * 2 + 1));
    for (const r of v.roots) {
      expect(toHex(rootHash(get, r.tree_size))).toBe(r.root_hash);
      count('merkle');
    }
    for (const c of v.inclusion) {
      expect(verifyInclusion(leaves[c.index], c.index, c.tree_size, c.audit_path.map(fromHex), root(c.tree_size))).toBe(true);
      count('merkle');
    }
    for (const c of v.consistency) {
      expect(verifyConsistency(c.first, c.second, c.proof.map(fromHex), root(c.first), root(c.second))).toBe(true);
      count('merkle');
    }
  });
});
