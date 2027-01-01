// v0.1.16：驗證器檢查保戶 AI 控制報告 —— ADR 簽章（網域 adr-ledger/0.1/control_report）與內容雜湊；金鑰以指紋釘選判定。
// 竄改數字 → 不一致；換簽章 → 不一致；別人用自己的金鑰重簽 → 金鑰不受信任；未指定 --trust-key → 無法驗證。另以 CLI 實跑。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTROL_REPORT_SIGNATURE_DOMAIN, SPEC_ID, SoftwareEd25519Signer, controlReportContentHash, keyFingerprint, signControlReport, toB64url, type ControlReport, type ControlReportPayload } from '../src/core.js';
import { formatControlReportText, inspectControlReport, isControlReport } from '../src/control-report.js';
import { verifyFiles } from '../src/verify.js';

const signer = SoftwareEd25519Signer.generate('adrl-tw-test-log');
const fp = keyFingerprint(signer.publicKey);

async function report(s = signer, content: Record<string, unknown> = { subject: { tenant_id: 'tn_aaaaaaaaaaaaaaaa', region: 'tw', agents: [{ agent_id: 'ag_aaaaaaaaaaaaaaaa' }] }, period: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' }, records: { total: 10 } }): Promise<ControlReport> {
  const payload: ControlReportPayload = {
    spec: SPEC_ID,
    type: 'control_report',
    template: 'control/0.1',
    report_id: 'cr_aaaaaaaaaaaaaaaa',
    content_hash: controlReportContentHash(content),
    content,
    issuance: { issued_at: '2027-01-01T00:00:00.000Z', signer: { key_id: s.keyId, alg: 'Ed25519', fingerprint: keyFingerprint(s.publicKey), public_key: toB64url(s.publicKey), signature_domain: CONTROL_REPORT_SIGNATURE_DOMAIN } },
  };
  return { payload, signature: await signControlReport(s, payload) };
}

describe('control report (spec 07)', () => {
  it('signed and pinned → pass; not pinned → not_checked; --trust-key of another key → fail', async () => {
    const r = await report();
    expect(isControlReport(r)).toBe(true);
    const ok = inspectControlReport({ name: 'r.json', json: r }, { trustedKeyFingerprints: [fp] });
    expect(ok).toMatchObject({ report_id: 'cr_aaaaaaaaaaaaaaaa', tenant_id: 'tn_aaaaaaaaaaaaaaaa', agents: 1, problems: [] });
    expect(ok.signature.status).toBe('pass');
    expect(inspectControlReport({ name: 'r.json', json: r }).signature.status).toBe('not_checked');
    expect(inspectControlReport({ name: 'r.json', json: r }, { trustedKeyFingerprints: ['00'.repeat(32)] }).signature.status).toBe('fail');
    expect(formatControlReportText([ok])).toMatch(/✓ ADR Ledger 日誌金鑰簽章與內容雜湊正確/);
  });

  it('tampered numbers / signature / re-signed by someone else are caught', async () => {
    const r = await report();
    const t1 = structuredClone(r);
    (t1.payload.content.records as Record<string, number>).total = 9;
    const a = inspectControlReport({ name: 't1.json', json: t1 }, { trustedKeyFingerprints: [fp] });
    expect(a.signature.status).toBe('fail');
    expect(a.signature.detail).toMatch(/content_hash 與 content 不符/);
    // recompute the hash too: the signature still fails
    t1.payload.content_hash = controlReportContentHash(t1.payload.content);
    expect(inspectControlReport({ name: 't1.json', json: t1 }, { trustedKeyFingerprints: [fp] }).signature.detail).toMatch(/ADR Ledger 簽章無效/);
    // a forger re-signs with their own key (self-consistent) → the key is not ADR Ledger's
    const forger = SoftwareEd25519Signer.generate('adrl-tw-test-log');
    const f = await report(forger, t1.payload.content);
    expect(inspectControlReport({ name: 'f.json', json: f }, { trustedKeyFingerprints: [fp] }).signature.status).toBe('fail');
    expect(inspectControlReport({ name: 'f.json', json: f }).signature.status).toBe('not_checked');
    // duplicate keys in the file are a problem
    expect(inspectControlReport({ name: 'd.json', json: r, duplicateKeys: ['payload.x'] }, { trustedKeyFingerprints: [fp] }).problems.length).toBe(1);
  });

  it('verifyFiles lists a control report as not part of the evidence chain', async () => {
    const r = await report();
    const rep = await verifyFiles({ files: [{ name: 'r.json', json: r }] });
    expect(rep.ignored_inputs[0]!.reason).toMatch(/AI 控制報告/);
  });

  it('CLI: exit 0 with --trust-key, 2 without, 1 when tampered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adrl-cr-'));
    try {
      const r = await report();
      const good = join(dir, 'good.json');
      writeFileSync(good, JSON.stringify(r));
      const bad = join(dir, 'bad.json');
      const t = structuredClone(r);
      (t.payload.content.records as Record<string, number>).total = 11;
      writeFileSync(bad, JSON.stringify(t));
      const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
      const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { encoding: 'utf8' });
      const a = run([good, '--trust-key', fp]);
      expect(a.status, a.stderr).toBe(0);
      expect(a.stdout).toMatch(/AI 控制報告/);
      expect(run([good]).status).toBe(2);
      const c = run([bad, '--trust-key', fp, '--json']);
      expect(c.status).toBe(1);
      expect(JSON.parse(c.stdout).control_reports[0].signature.status).toBe('fail');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
