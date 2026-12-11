// v0.1.9（spec 06-escrow §7）：adr-escrow/3 雙層包裝。只新增；/1、/2 行為不變。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildReleaseWrap,
  checkEscrowCustodyContentShape,
  checkEscrowCustodyEnvelopeShape,
  computeRecordHash,
  deriveSalt,
  ESCROW_PAD_BLOCK,
  escrowContentHeaderOf,
  escrowSha256,
  fromB64url,
  fromHex,
  generateEscrowKeyPair,
  newRecordSecret,
  openEscrowCustodyContent,
  openEscrowCustodyContentOnly,
  openEscrowCustodyWithKey,
  openForRequester,
  sealEscrowCustody,
  sealForRequester,
  toB64url,
  unwrapCustodianLayer,
  unwrapOperatorLayer,
  type EscrowCustodyEnvelope,
} from '../src/index.js';
import { buildEscrowCustodyVectors } from '../scripts/escrow-custody-vectors.js';

const kp = () => {
  const k = generateEscrowKeyPair();
  return { pk: fromB64url(k.public_key), sk: fromB64url(k.secret_key), id: k.key_id };
};
function sample(note = 'x') {
  const record = { schema_version: '0.1', canonicalization: 'jcs-1/nfc', tenant_id: 'tn_aaaaaaaaaaaaaaaa', agent_id: 'ag_bbbbbbbbbbbbbbbb', phase: 'heartbeat', note };
  const m = newRecordSecret();
  return { tenant_id: record.tenant_id, agent_id: record.agent_id, record_hash: computeRecordHash(record, deriveSalt(m)), record, record_secret: m };
}

describe('adr-escrow/3', () => {
  const owner = kp(), operator = kp(), custodian = kp(), requester = kp(), backup = kp(), deployer = kp();

  it('seals with owner + double-layer release wraps; owner opens alone; shape passes the strict whitelist', async () => {
    const s = sample();
    const env = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, s);
    expect(checkEscrowCustodyEnvelopeShape(env)).toEqual([]);
    expect(env.wraps.map((w) => w.holder)).toEqual(['owner', 'release']);
    expect((fromB64url(env.ct).length - 16) % ESCROW_PAD_BLOCK).toBe(0);
    const o = await openEscrowCustodyWithKey('owner', owner.sk, env);
    expect(o.record).toEqual(s.record);
    expect(o.original.salt).toBe(toB64url(deriveSalt(s.record_secret)));
    expect(escrowSha256(env)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('release needs BOTH layers: operator alone yields only custodian ciphertext; custodian alone cannot open the outer layer', async () => {
    const s = sample();
    const env = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, s);
    const h = escrowContentHeaderOf(env);
    const rel = env.wraps[1]!;
    const inner = await unwrapOperatorLayer(operator.sk, h, rel);
    expect(inner.length).toBe(80);
    // the inner bytes are not ck: trying them as content key fails
    await expect(openEscrowCustodyContent(inner.subarray(0, 32), env)).rejects.toThrow(/content decryption failed/);
    // custodian cannot unwrap the operator layer, operator cannot unwrap the custodian layer
    await expect(unwrapOperatorLayer(custodian.sk, h, rel)).rejects.toThrow(/operator key/);
    await expect(unwrapCustodianLayer(operator.sk, h, rel, inner)).rejects.toThrow(/custodian key/);
    const ck = await unwrapCustodianLayer(custodian.sk, h, rel, inner);
    const rw = await sealForRequester(ck, requester.pk, h, 'rl_aaaaaaaaaaaaaaaa');
    const ck2 = await openForRequester(requester.sk, rw, h, 'rl_aaaaaaaaaaaaaaaa');
    expect((await openEscrowCustodyContent(ck2, env)).record).toEqual(s.record);
    // the re-seal is bound to the release id
    await expect(openForRequester(requester.sk, rw, h, 'rl_bbbbbbbbbbbbbbbb')).rejects.toThrow(/decryption failed/);
  });

  it('wraps are bound to the record: moving a release wrap to another record fails at the operator layer', async () => {
    const a = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, sample('a'));
    const b = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, sample('b'));
    await expect(unwrapOperatorLayer(operator.sk, escrowContentHeaderOf(b), a.wraps[1]!)).rejects.toThrow(/decryption failed/);
  });

  it('optional release_backup and deployer wraps; header tampering breaks the content layer', async () => {
    const s = sample();
    const env = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk, custodianBackup: backup.pk, deployer: deployer.pk }, s);
    expect(env.wraps.map((w) => w.holder)).toEqual(['owner', 'release', 'release_backup', 'deployer']);
    expect((await openEscrowCustodyWithKey('deployer', deployer.sk, env)).record).toEqual(s.record);
    const { ck } = await openEscrowCustodyWithKey('owner', owner.sk, env);
    await expect(openEscrowCustodyContent(ck, { ...env, agent_id: 'ag_cccccccccccccccc' })).rejects.toThrow(/content decryption failed/);
  });

  it('handover: a new release wrap for a new custodian opens the same ciphertext (content untouched)', async () => {
    const s = sample();
    const env = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, s);
    const h = escrowContentHeaderOf(env);
    const ck = await unwrapCustodianLayer(custodian.sk, h, env.wraps[1]!, await unwrapOperatorLayer(operator.sk, h, env.wraps[1]!));
    const next = kp();
    const w = await buildReleaseWrap(ck, h, 'release', operator.pk, next.pk);
    const env2: EscrowCustodyEnvelope = { ...env, wraps: [env.wraps[0]!, w] };
    expect(checkEscrowCustodyEnvelopeShape(env2)).toEqual([]);
    const ck2 = await unwrapCustodianLayer(next.sk, h, w, await unwrapOperatorLayer(operator.sk, h, w));
    expect((await openEscrowCustodyContent(ck2, env2)).record).toEqual(s.record);
    await expect(unwrapCustodianLayer(custodian.sk, h, w, await unwrapOperatorLayer(operator.sk, h, w))).rejects.toThrow(/custodian key/);
  });

  it('refuses to seal a wrong preimage; shape check is a strict whitelist', async () => {
    const s = sample();
    await expect(sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, { ...s, record_hash: 'ab'.repeat(32) })).rejects.toThrow(/preimage|reproduce/);
    const env = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, s);
    expect(checkEscrowCustodyEnvelopeShape({ ...env, extra: 1 })).toContain('unknown field extra');
    expect(checkEscrowCustodyEnvelopeShape({ ...env, wraps: [env.wraps[1]] })).toContain('wraps.owner_missing');
    expect(checkEscrowCustodyEnvelopeShape({ ...env, wraps: [env.wraps[0]] })).toContain('wraps.release_missing');
    expect(checkEscrowCustodyEnvelopeShape({ ...env, wraps: [env.wraps[1], env.wraps[0]] })).toContain('wraps.order');
    expect(checkEscrowCustodyEnvelopeShape({ ...env, ct: toB64url(fromB64url(env.ct).subarray(1)) })).toContain('ct_padding');
  });

  it('v0.1.10: content part only (release package item) opens with ck; strict whitelist without wraps', async () => {
    const s = sample();
    const env = await sealEscrowCustody({ owner: owner.pk, operator: operator.pk, custodian: custodian.pk }, s);
    const { ck } = await openEscrowCustodyWithKey('owner', owner.sk, env);
    const { wraps: _w, ...content } = env;
    expect(checkEscrowCustodyContentShape(content)).toEqual([]);
    expect(checkEscrowCustodyContentShape(env)).toContain('unknown field wraps');
    expect(checkEscrowCustodyContentShape({ ...content, ct: toB64url(fromB64url(env.ct).subarray(1)) })).toContain('ct_padding');
    expect((await openEscrowCustodyContentOnly(ck, content)).record).toEqual(s.record);
    await expect(openEscrowCustodyContentOnly(ck, env)).rejects.toThrow(/content part/);
    await expect(openEscrowCustodyContentOnly(ck, { ...content, tenant_id: 'tn_cccccccccccccccc' })).rejects.toThrow(/content decryption failed/);
  });

  it('matches the committed cross-language vector file (sdks/testdata/escrow-custody.json)', async () => {
    const file = JSON.parse(readFileSync(new URL('../../../sdks/testdata/escrow-custody.json', import.meta.url), 'utf8'));
    const built = await buildEscrowCustodyVectors();
    expect(JSON.stringify(built)).toBe(JSON.stringify(file));
    for (const v of file.vectors) {
      const ck = fromHex(v.inputs.ck_hex);
      const o = await openEscrowCustodyContent(ck, v.envelope);
      expect(o.record_hash).toBe(v.envelope.record_hash);
      expect(escrowSha256(v.envelope)).toBe(v.escrow_sha256);
    }
  });
});
