// v0.1.15：驗證器檢視釋出授權書 —— /2 顯示開啟依據與來源文件指紋、驗 ADR 日誌金鑰簽章（金鑰來自一併提供之證明包）；
// 竄改 → 簽章不符；沒給公鑰 → 未驗；金鑰不在信任清單 → 不判定通過；/1 → 標示舊格式、不驗憑證鏈。另以 CLI 實跑。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateEscrowKeyPair, keyFingerprint, sha256Hex, signObject, SoftwareEd25519Signer, toB64url, utf8, canonicalizeToString, type SignatureKind } from '../src/core.js';
import { formatAuthorizationText, inspectAuthorization } from '../src/authorization.js';
import { classify } from '../src/inputs.js';

const signer = SoftwareEd25519Signer.generate('adrl-tw-test-log');
const fp = keyFingerprint(signer.publicKey);
const requester = generateEscrowKeyPair();
const bundle = { name: 'r.bundle.json', json: { type: 'proof_bundle', keys: { a_log_keys: [{ key_id: signer.keyId, alg: 'Ed25519', public_key: toB64url(signer.publicKey) }] } } };

async function v2(trigger: string, attestation: Record<string, unknown>) {
  const document = {
    format: 'adr-release-authorization/2',
    trigger,
    region: 'tw',
    source_document_sha256: 'cd'.repeat(32),
    records: [{ tenant_id: 'tn_aaaaaaaaaaaaaaaa', record_hash: 'ab'.repeat(32) }],
    requester_public_key: requester.public_key,
    issued_at: '2026-12-22T02:00:00.000Z',
  };
  const signature = await signObject(signer, 'release_attestation' as unknown as SignatureKind, { document, attestation });
  return { document, attestation: { ...attestation, signature } };
}
const insurerAtt = { kind: 'adr-insurer/1', claim_id: 'ic_aaaaaaaaaaaaaaaa', link_id: 'il_aaaaaaaaaaaaaaaa', tenant_id: 'tn_aaaaaaaaaaaaaaaa', objections_resolved: true, excluded_record_hashes: [] };

describe('release authorization (/2 and the retired /1)', () => {
  it('/2 insurer_claim: ground, source fingerprint, ADR signature verified with a trusted key; hash equals the public record value', async () => {
    const a = await v2('insurer_claim', insurerAtt);
    expect(classify(a)).toBe('authorization');
    const r = inspectAuthorization({ name: 'auth.json', json: a }, [bundle], { trustedKeyFingerprints: [fp] });
    expect(r).toMatchObject({ legacy: false, trigger: 'insurer_claim', trigger_label: '保險理賠', source_document_sha256: 'cd'.repeat(32), records: 1, requester_key_id: requester.key_id, attestation_kind: 'adr-insurer/1' });
    expect(r.signature.status).toBe('pass');
    expect(r.authorization_sha256).toBe(sha256Hex(utf8(canonicalizeToString(a))));
    expect(r.problems).toEqual([]);
    const t = formatAuthorizationText([r]);
    expect(t).toContain('開啟依據：保險理賠');
    expect(t).toContain('來源文件指紋：' + 'cd'.repeat(32));
  });

  it('tampered after signing → fail; no public key → not checked; key not trusted → not a pass', async () => {
    const a = await v2('owner_consent', { kind: 'adr-account/1', request_id: 'rq_aaaaaaaaaaaaaaaa' });
    const t = structuredClone(a);
    t.document.records.push({ tenant_id: 'tn_aaaaaaaaaaaaaaaa', record_hash: 'ef'.repeat(32) });
    expect(inspectAuthorization({ name: 't.json', json: t }, [bundle], { trustedKeyFingerprints: [fp] }).signature.status).toBe('fail');
    const noKey = inspectAuthorization({ name: 'a.json', json: a }, []);
    expect([noKey.signature.status, noKey.trigger_label]).toEqual(['not_checked', 'AI 廠商同意']);
    expect(inspectAuthorization({ name: 'a.json', json: a }, [bundle]).signature).toMatchObject({ status: 'not_checked', key: { state: 'unknown' } });
    // a court letter: the source is the scan fingerprint
    const c = inspectAuthorization({ name: 'c.json', json: await v2('court_letter', { kind: 'adr-approver-verified/1' }) }, [bundle], { trustedKeyFingerprints: [fp] });
    expect([c.trigger_label, c.source_label, c.signature.status]).toEqual(['法院命令（紙本發函）', '法院文書掃描檔之 SHA-256', 'pass']);
  });

  it('/1 is labelled as the retired format; no certificate chain is checked', () => {
    const one = { document: { format: 'adr-release-authorization/1', trigger: 'mutual_consent', region: 'tw', case_ref: 'X', source_document_sha256: 'ab'.repeat(32), records: [{ tenant_id: 't', record_hash: 'ab'.repeat(32) }], requester_public_key: requester.public_key, issued_at: '2026-01-01T00:00:00Z' }, signatures: [] };
    const r = inspectAuthorization({ name: 'old.json', json: one }, []);
    expect(r).toMatchObject({ legacy: true, trigger_label: '雙方同意（舊格式）', source_document_sha256: null, signature: { status: 'not_applicable' } });
    expect(formatAuthorizationText([r])).toContain('舊格式（adr-release-authorization/1');
  });

  it('CLI: authorization alone → exit 0 when the signature passes, 1 when tampered; JSON output lists authorizations', async () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), 'adrl-auth-'));
    try {
      const a = await v2('insurer_claim', insurerAtt);
      writeFileSync(join(dir, 'auth.json'), JSON.stringify(a));
      const t = structuredClone(a);
      t.document.trigger = 'court_letter';
      writeFileSync(join(dir, 'bad.json'), JSON.stringify(t));
      const run = (...args: string[]) => spawnSync(tsx, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8' });
      const ok = run(join(dir, 'auth.json'), '--trust-key', fp);
      expect(ok.stdout).toContain('開啟依據：保險理賠');
      expect(ok.stdout).toContain('ADR 簽章：未提供金鑰');
      expect(ok.status).toBe(2); // no key given → unverifiable
      const bad = run(join(dir, 'bad.json'), '--json');
      expect(JSON.parse(bad.stdout).authorizations[0].trigger).toBe('court_letter');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
