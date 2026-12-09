// 逐筆通過 docs/spec/test-vectors：驗證器所用之同一套函式，對每一筆向量重算並比對；
// record-hash／record-secret 向量另包成完整證明包，走驗證器全流程應得「一致」。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeToString,
  computeRecordHash,
  deriveSalt,
  fromB64url,
  fromHex,
  hexList,
  leafHash,
  MemoryMerkleTree,
  signObject,
  signingInput,
  SoftwareEd25519Signer,
  keyFingerprint,
  SPEC_ID,
  toB64url,
  toHex,
  utf8,
  verifyConsistencyHex,
  verifyInclusionHex,
  verifyObject,
  canonicalize,
  type LogEntry,
  type ReceiptPayload,
  type SthPayload,
} from '../src/core.js';
import { parseOriginal } from '../src/inputs.js';
import { verifyFiles } from '../src/verify.js';
import { assembleBundle } from '../src/assemble.js';

/** 測試用 ADR Ledger 日誌金鑰（向量專用）：以 --trust-key 明示信任 */
const TEST_LOG_SECRET = fromHex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb');
const TRUST = { trustedKeyFingerprints: [keyFingerprint(new SoftwareEd25519Signer('adrl-tw-test', TEST_LOG_SECRET).publicKey)] };

const dir = fileURLToPath(new URL('../../../docs/spec/test-vectors/', import.meta.url));
const load = (f: string) => JSON.parse(readFileSync(dir + f, 'utf8'));

describe('canonicalization.json', () => {
  const v = load('canonicalization.json');
  for (const t of v.ok) it(`ok: ${t.name}`, () => expect(canonicalizeToString(t.input)).toBe(t.canonical));
  for (const t of v.errors) it(`error: ${t.name}`, () => expect(() => canonicalizeToString(JSON.parse(t.input_json))).toThrow());
});

async function bundleAround(record: Record<string, unknown>, record_hash: string) {
  const log = new SoftwareEd25519Signer('adrl-tw-test', fromHex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb'));
  const agent = new SoftwareEd25519Signer('ak_dddddddddddddddd', fromHex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'));
  const plainKeys = ['schema_version', 'canonicalization', 'tenant_id', 'deployer_id', 'agent_id', 'phase', 'home_region', 'client_time', 'prev_hash', 'sdk_version', 'action_class', 'risk_tier', 'human_in_loop', 'approval_kind', 'tool_manifest_hash'];
  const sub = { ...Object.fromEntries(plainKeys.filter((k) => k in record).map((k) => [k, record[k]])), record_hash };
  const entry: LogEntry = {
    spec: SPEC_ID,
    log_id: 'lg_eeeeeeeeeeeeeeee',
    seq: 2,
    received_at: '2026-12-08T02:00:00.123Z',
    record: sub as never,
    submission_sig: await signObject(agent, 'submission', sub),
  };
  const tree = new MemoryMerkleTree();
  tree.append(utf8('leaf-0'));
  tree.append(utf8('leaf-1'));
  const lh = tree.append(canonicalize(entry));
  tree.append(utf8('leaf-3'));
  const rp: ReceiptPayload = {
    spec: SPEC_ID, type: 'receipt', log_id: entry.log_id, seq: 2, tree_size: 3, leaf_hash: toHex(lh), record_hash,
    agent_id: String(record.agent_id), signer_key_id: agent.keyId, received_at: entry.received_at, mmd_seconds: 10,
    chain: { prev: 'genesis', fork: false }, mirrors: [],
  };
  const sp: SthPayload = { spec: SPEC_ID, type: 'sth', log_id: entry.log_id, tree_size: 4, root_hash: toHex(tree.root()), timestamp: '2026-12-08T02:00:01.000Z' };
  return assembleBundle({
    created_at: '2026-12-08T03:00:00.000Z',
    region: 'tw',
    entry,
    receipt: { payload: rp, signature: (await signObject(log, 'receipt', rp)) as never },
    sth: { payload: sp, signature: (await signObject(log, 'sth', sp)) as never },
    audit_path: hexList(tree.inclusionProof(2)),
    a_log_keys: [{ key_id: log.keyId, alg: 'Ed25519', public_key: toB64url(log.publicKey) }],
    agent_key: { key_id: agent.keyId, alg: 'Ed25519', public_key: toB64url(agent.publicKey) },
  });
}

describe('record-hash.json', () => {
  const v = load('record-hash.json');
  for (const t of v.vectors) {
    it(`${t.name}: canonical + record_hash`, () => {
      expect(canonicalizeToString(t.record)).toBe(t.canonical);
      const o = parseOriginal('v', { spec: SPEC_ID, type: 'original', record: t.record, salt: t.salt_b64url });
      expect(o.problems).toEqual([]);
      expect(computeRecordHash(o.record!, o.salt!)).toBe(t.record_hash);
      if (t.equals_record_hash_of) expect(computeRecordHash(t.equals_record_hash_of, o.salt!)).toBe(t.record_hash);
    });
    it(`${t.name}: full verifier run → 一致`, async () => {
      const bundle = await bundleAround(t.record, t.record_hash);
      const r = await verifyFiles({ files: [{ name: 'o', json: { spec: SPEC_ID, type: 'original', record: t.record, salt: t.salt_b64url } }, { name: 'b', json: bundle }] }, TRUST);
      expect(r.verdict).toBe('consistent');
    });
  }
});

describe('record-secret.json', () => {
  const v = load('record-secret.json');
  for (const [i, t] of v.vectors.entries()) {
    it(`vector ${i}: m → salt → record_hash (via 原文包 record_secret 與 --m)`, async () => {
      const m = fromHex(t.record_secret_hex);
      expect(toHex(deriveSalt(m))).toBe(t.salt_hex);
      expect(toB64url(deriveSalt(m))).toBe(t.salt_b64url);
      const viaPkg = parseOriginal('v', { spec: SPEC_ID, type: 'original', record: t.record, record_secret: toB64url(m) });
      expect(viaPkg.saltSource).toBe('m');
      expect(computeRecordHash(viaPkg.record!, viaPkg.salt!)).toBe(t.record_hash);
      const viaHex = parseOriginal('v', t.record, { m: t.record_secret_hex });
      expect(computeRecordHash(viaHex.record!, viaHex.salt!)).toBe(t.record_hash);
      const bundle = await bundleAround(t.record, t.record_hash);
      const r = await verifyFiles({ files: [{ name: 'r', json: t.record }, { name: 'b', json: bundle }], secret: { m: t.record_secret_hex } }, TRUST);
      expect(r.verdict).toBe('consistent');
      expect(r.items[0]!.salt_source).toBe('m');
    });
  }
});

describe('merkle.json', () => {
  const v = load('merkle.json');
  const leaves = v.leaf_inputs_utf8.map((s: string) => leafHash(utf8(s)));
  it('leaf hashes', () => expect(leaves.map(toHex)).toEqual(v.leaf_hashes));
  for (const t of v.inclusion) {
    it(`inclusion ${t.index}/${t.tree_size}`, () => {
      const root = v.roots.find((r: { tree_size: number }) => r.tree_size === t.tree_size).root_hash;
      expect(verifyInclusionHex(v.leaf_hashes[t.index], t.index, t.tree_size, t.audit_path, root)).toBe(true);
      if (t.audit_path.length) {
        const bad = [...t.audit_path];
        bad[0] = 'ff' + bad[0].slice(2);
        expect(verifyInclusionHex(v.leaf_hashes[t.index], t.index, t.tree_size, bad, root)).toBe(false);
      }
    });
  }
  for (const t of v.consistency) {
    it(`consistency ${t.first}→${t.second}`, () => {
      const r1 = v.roots.find((r: { tree_size: number }) => r.tree_size === t.first).root_hash;
      const r2 = v.roots.find((r: { tree_size: number }) => r.tree_size === t.second).root_hash;
      expect(verifyConsistencyHex(t.first, t.second, t.proof, r1, r2)).toBe(true);
      expect(verifyConsistencyHex(t.first, t.second, t.proof, r2, r1)).toBe(false);
    });
  }
});

describe('signatures.json', () => {
  const v = load('signatures.json');
  for (const t of v.vectors) {
    it(`${t.kind} ${t.key_id}`, () => {
      expect(toHex(signingInput(t.kind, t.object))).toBe(t.signing_input_hex);
      const pk = fromB64url(t.public_key_b64url);
      const sig = t.signature ?? { key_id: t.key_id, alg: 'Ed25519', value: t.signature_b64url };
      expect(verifyObject(pk, t.kind, t.object, sig)).toBe(true);
      const tampered = JSON.parse(JSON.stringify(t.object));
      const k = Object.keys(tampered).find((x) => typeof tampered[x] === 'string')!;
      tampered[k] = tampered[k] + 'x';
      expect(verifyObject(pk, t.kind, tampered, sig)).toBe(false);
    });
  }
});
