// Cross-language vectors for adr-escrow/3 (spec 06-escrow §7). Deterministic: fixed key IKMs, ck, nonce and HPKE
// ephemeral IKMs. `npx tsx packages/core/scripts/gen-escrow-custody-vectors.ts` writes sdks/testdata/escrow-custody.json;
// the core test and the Python test (sdks/python/tests/test_escrow_custody.py) both rebuild every envelope byte for byte.

import {
  computeRecordHash,
  deriveSalt,
  escrowContentHeaderOf,
  escrowSha256,
  fromHex,
  hpkeDeriveKeyPair,
  sealEscrowCustody,
  sealForRequester,
  toB64url,
  toHex,
  unwrapCustodianLayer,
  unwrapOperatorLayer,
  escrowKeyId,
  type EscrowCustodyKeys,
} from '../src/index.js';

const ikm = (b: number) => toHex(new Uint8Array(32).fill(b));

export async function buildEscrowCustodyVectors() {
  const keyIkm = { owner: ikm(0x11), operator: ikm(0x22), custodian: ikm(0x33), custodian_backup: ikm(0x44), deployer: ikm(0x55), requester: ikm(0x66) };
  const kp = Object.fromEntries(Object.entries(keyIkm).map(([k, v]) => [k, hpkeDeriveKeyPair(fromHex(v))])) as Record<keyof typeof keyIkm, { secretKey: Uint8Array; publicKey: Uint8Array }>;
  const keys = Object.fromEntries(
    Object.entries(kp).map(([k, v]) => [k, { public_key: toB64url(v.publicKey), secret_key: toB64url(v.secretKey), key_id: escrowKeyId(v.publicKey) }]),
  );
  const records = [
    { name: 'minimal (owner + release)', note: '小筆紀錄', withOptional: false },
    { name: 'all wraps (owner, release, release_backup, deployer), record > 4 KiB', note: 'x'.repeat(5000), withOptional: true },
  ];
  const vectors = [];
  let i = 0;
  for (const r of records) {
    i++;
    const record = {
      schema_version: '0.1',
      canonicalization: 'jcs-1/nfc',
      tenant_id: 'tn_aaaaaaaaaaaaaaaa',
      agent_id: 'ag_cccccccccccccccc',
      phase: 'intent',
      ext: { input_summary: '客戶：我要退款', note: r.note },
    };
    const m = fromHex(toHex(new Uint8Array(32).fill(0xa0 + i)));
    const record_hash = computeRecordHash(record, deriveSalt(m));
    const ck = new Uint8Array(32).fill(0xc0 + i);
    const nonce = new Uint8Array(12).fill(0xd0 + i);
    const eph = {
      owner: ikm(0x70 + i),
      release_inner: ikm(0x80 + i),
      release_outer: ikm(0x90 + i),
      release_backup_inner: ikm(0xa0 + i),
      release_backup_outer: ikm(0xb0 + i),
      deployer: ikm(0xe0 + i),
    };
    const k: EscrowCustodyKeys = {
      owner: kp.owner.publicKey,
      operator: kp.operator.publicKey,
      custodian: kp.custodian.publicKey,
      ...(r.withOptional ? { custodianBackup: kp.custodian_backup.publicKey, deployer: kp.deployer.publicKey } : {}),
    };
    const env = await sealEscrowCustody(k, { tenant_id: record.tenant_id, agent_id: record.agent_id, record_hash, record, record_secret: m }, {
      ck,
      nonce,
      ikm: Object.fromEntries(Object.entries(eph).map(([a, b]) => [a, fromHex(b)])),
    });
    const header = escrowContentHeaderOf(env);
    const inner = await unwrapOperatorLayer(kp.operator.secretKey, header, env.wraps[1]!);
    const ck2 = await unwrapCustodianLayer(kp.custodian.secretKey, header, env.wraps[1]!, inner);
    const releaseId = 'rl_aaaaaaaaaaaaaaaa';
    const requesterIkm = ikm(0xf0 + i);
    const rewrap = await sealForRequester(ck2, kp.requester.publicKey, header, releaseId, fromHex(requesterIkm));
    vectors.push({
      name: r.name,
      inputs: { record, record_secret_hex: toHex(m), ck_hex: toHex(ck), nonce_hex: toHex(nonce), ephemeral_ikm_hex: eph, with_optional: r.withOptional },
      envelope: env,
      escrow_sha256: escrowSha256(env),
      release: { release_id: releaseId, operator_inner_hex: toHex(inner), requester_ephemeral_ikm_hex: requesterIkm, requester_rewrap: rewrap },
    });
  }
  return {
    description:
      'adr-escrow/3 (spec 06-escrow §7, v0.1.9). Key pairs = RFC 9180 DeriveKeyPair(key_ikm_hex). Each vector: seal with the fixed ck / nonce / HPKE ephemeral IKMs must give the envelope byte for byte; owner opens; operator layer yields operator_inner_hex; custodian layer yields ck; sealForRequester(ck, requester, release_id) with requester_ephemeral_ikm_hex gives requester_rewrap.',
    key_ikm_hex: keyIkm,
    keys,
    vectors,
  };
}
