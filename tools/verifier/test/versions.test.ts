// 證明書版本鏈（spec 06-certificate §9）：cert.supersedes 與 certificate_versions。
import { beforeAll, describe, expect, it } from 'vitest';
import { certificateContentHash, signCertificate, SPEC_ID, type CertificatePayload } from '../src/core.js';
import { verifyFiles, type CaseReport } from '../src/verify.js';
import { formatText } from '../src/format.js';
import { buildDemoCase, clone, LOG_ID, type DemoCase } from './fixtures.js';

let demo: DemoCase;
beforeAll(async () => {
  demo = await buildDemoCase();
});

async function cert(id: string, issuedAt: string, asOf: string, supersedes?: Record<string, unknown>) {
  const seq = demo.byName('intent').entry.seq;
  const content = {
    as_of: asOf,
    subject: { tenant_id: 'tn_demodemodemodemo', log_id: LOG_ID, records: [{ seq }] },
    bundles: [{ seq, file: `seq-${seq}.bundle.json`, bundle: demo.bundle('intent') }],
  };
  const payload: CertificatePayload = {
    spec: SPEC_ID,
    type: 'certificate',
    template: 'tw/0.1',
    certificate_id: id,
    content_hash: certificateContentHash(content),
    content,
    issuance: { issued_at: issuedAt, signer: { key_id: demo.logSigner.keyId, alg: 'Ed25519', fingerprint: demo.logKeyFingerprint }, ...(supersedes ? { supersedes } : {}) },
    custody: { events: [], head_after_issuance: { size: 1, head_hash: '00'.repeat(32) }, anchored_head: null },
  };
  return { payload, signature: await signCertificate(demo.logSigner, payload) };
}
const link = (c: Awaited<ReturnType<typeof cert>>) => ({ certificate_id: c.payload.certificate_id, content_hash: c.payload.content_hash, issued_at: c.payload.issuance.issued_at });
const run = (files: Array<{ name: string; json: unknown }>) => verifyFiles({ files }, { trustedKeyFingerprints: [demo.logKeyFingerprint] });
const sup = (r: CaseReport, file: string) => r.certificates.find((c) => c.file === file)!.checks.filter((c) => c.id === 'cert.supersedes');

describe('certificate version chain', () => {
  it('old + new provided: link passes, old is 已被取代, new is current; CLI text shows the chain', async () => {
    const v1 = await cert('ct_aaaaaaaaaaaaaaaa', '2026-12-09T01:00:00.000Z', '2026-12-09T00:50:00.000Z');
    const v2 = await cert('ct_bbbbbbbbbbbbbbbb', '2026-12-09T05:00:00.000Z', '2026-12-09T04:50:00.000Z', link(v1));
    const r = await run([{ name: 'v2.json', json: v2 }, { name: 'v1.json', json: v1 }]);
    expect(sup(r, 'v2.json').map((c) => c.status)).toEqual(['pass']);
    expect(sup(r, 'v1.json')).toEqual([]);
    expect(r.certificate_versions.map((v) => [v.certificate_id, v.status, v.superseded_by])).toEqual([
      ['ct_aaaaaaaaaaaaaaaa', 'superseded', 'ct_bbbbbbbbbbbbbbbb'],
      ['ct_bbbbbbbbbbbbbbbb', 'current', null],
    ]);
    expect(r.verdict).not.toBe('inconsistent');
    const t = formatText(r, { legend: false });
    expect(t).toContain('■ 證明書版本（舊 → 新）');
    expect(t).toMatch(/ct_aaaaaaaaaaaaaaaa.*已被取代；新版 ct_bbbbbbbbbbbbbbbb/);
  });

  it('tampered link (predecessor content_hash differs) → ✗ and verdict inconsistent', async () => {
    const v1 = await cert('ct_aaaaaaaaaaaaaaaa', '2026-12-09T01:00:00.000Z', '2026-12-09T00:50:00.000Z');
    const v2 = await cert('ct_bbbbbbbbbbbbbbbb', '2026-12-09T05:00:00.000Z', '2026-12-09T04:50:00.000Z', { ...link(v1), content_hash: 'ee'.repeat(32) });
    const r = await run([{ name: 'v1.json', json: v1 }, { name: 'v2.json', json: v2 }]);
    const c = sup(r, 'v2.json')[0]!;
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('內容雜湊');
    expect(r.verdict).toBe('inconsistent');
  });

  it('predecessor not provided → 未驗 but not required (no effect on the verdict, not listed as uncovered)', async () => {
    const v1 = await cert('ct_aaaaaaaaaaaaaaaa', '2026-12-09T01:00:00.000Z', '2026-12-09T00:50:00.000Z');
    const v2 = await cert('ct_bbbbbbbbbbbbbbbb', '2026-12-09T05:00:00.000Z', '2026-12-09T04:50:00.000Z', link(v1));
    const r = await run([{ name: 'v2.json', json: v2 }]);
    const c = sup(r, 'v2.json')[0]!;
    expect([c.status, c.reason, c.required]).toEqual(['unverified', 'not_provided', false]);
    expect(r.certificate_versions[0]).toMatchObject({ status: 'current', supersedes: 'ct_aaaaaaaaaaaaaaaa', predecessor_provided: false });
    expect(r.not_covered).not.toContain('certificate');
    const base = await run([{ name: 'v1.json', json: v1 }]);
    expect(r.verdict).toBe(base.verdict);
  });

  it('two certificates claiming the same predecessor (branch) → ✗ on both; different records → ✗', async () => {
    const v1 = await cert('ct_aaaaaaaaaaaaaaaa', '2026-12-09T01:00:00.000Z', '2026-12-09T00:50:00.000Z');
    const b1 = await cert('ct_bbbbbbbbbbbbbbbb', '2026-12-09T05:00:00.000Z', '2026-12-09T04:50:00.000Z', link(v1));
    const b2 = await cert('ct_cccccccccccccccc', '2026-12-09T06:00:00.000Z', '2026-12-09T05:50:00.000Z', link(v1));
    const r = await run([{ name: 'v1.json', json: v1 }, { name: 'b1.json', json: b1 }, { name: 'b2.json', json: b2 }]);
    expect(sup(r, 'b1.json')[0]!.status).toBe('fail');
    expect(sup(r, 'b2.json')[0]!.detail).toContain('單線');

    const other = clone(v1);
    (other.payload.content.subject as { records: Array<{ seq: number }> }).records = [{ seq: 999 }];
    other.payload.content_hash = certificateContentHash(other.payload.content);
    other.signature = await signCertificate(demo.logSigner, other.payload);
    const v3 = await cert('ct_dddddddddddddddd', '2026-12-09T07:00:00.000Z', '2026-12-09T06:50:00.000Z', link(other));
    const r2 = await run([{ name: 'o.json', json: other }, { name: 'v3.json', json: v3 }]);
    expect(sup(r2, 'v3.json')[0]!.detail).toContain('所列紀錄');
  });

  it('only certificates without links → no version section', async () => {
    const v1 = await cert('ct_aaaaaaaaaaaaaaaa', '2026-12-09T01:00:00.000Z', '2026-12-09T00:50:00.000Z');
    const r = await run([{ name: 'v1.json', json: v1 }]);
    expect(formatText(r, { legend: false })).not.toContain('證明書版本');
  });
});
