// A7（v0.1.19，spec 01 §9）遮蔽選項：跨語言向量（sdks/testdata/redaction.json，Python 同檔）＋LedgerClient 整合。
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { computeRecordHash, fromB64url } from '@adr-ledger/core';
import { applyRedaction, redactionManifestHash, RecordInputError, LedgerClient } from '../src/index.js';
import { configured, payIntent, setup, type Env } from './helpers.js';

const V = JSON.parse(readFileSync(new URL('../../testdata/redaction.json', import.meta.url), 'utf8')) as {
  cases: Array<{ name: string; rules: string[]; replacement?: string; hashed: Record<string, unknown>; expected: Record<string, any> }>;
};

describe('redaction vectors (shared with Python)', () => {
  for (const c of V.cases) {
    it(c.name, () => {
      const out = applyRedaction(c.hashed, { rules: c.rules, replacement: c.replacement });
      expect(out).toEqual(c.expected);
      expect(redactionManifestHash(out.redaction_manifest as never)).toBe(c.expected.redaction_manifest_hash);
      // the input is not mutated
      expect(JSON.stringify(c.hashed)).not.toContain('[REDACTED]');
    });
  }
});

describe('LedgerClient redaction option', () => {
  let env: Env | undefined;
  afterEach(async () => env?.cleanup());

  it('replaces matched values before hashing; the local original holds no redacted value; the manifest is in the record', async () => {
    env = await setup();
    const c = await configured(env, { redaction: { rules: ['parameters.customer_ref', 'ext.input_summary'] } });
    const h = await c.recordIntent({ ...payIntent, input_summary: '我是王小明 0912345678' });
    const res = await c.recordResult(h, { result_status: 'success', result: { credit_id: 'SC-1', phone: '0912345678' } });
    const o = c.exportOriginal(h.record_hash) as { record: Record<string, any>; salt: string };
    expect(JSON.stringify(o)).not.toContain('0912345678');
    expect(o.record.parameters.customer_ref).toBe('[REDACTED]');
    expect(o.record.ext.input_summary).toBe('[REDACTED]');
    expect(o.record.redaction_manifest).toMatchObject({ format: 'adr-redaction/1', redacted: [['ext', 'input_summary'], ['parameters', 'customer_ref']] });
    expect(o.record.redaction_manifest_hash).toBe(redactionManifestHash(o.record.redaction_manifest));
    // the fingerprint is over the redacted record
    expect(computeRecordHash(o.record, fromB64url(o.salt))).toBe(h.record_hash);
    // result: no rule matched → manifest still states the rules applied; nothing replaced
    const r = c.exportOriginal(res.record_hash) as { record: Record<string, any> };
    expect(r.record.redaction_manifest.redacted).toEqual([]);
    expect(r.record.ext.result_payload.phone).toBe('0912345678');
    await c.close();
  });

  it('bad rules are refused at open; default (no option) leaves records unchanged', async () => {
    env = await setup();
    await expect(LedgerClient.open(env.options({ redaction: { rules: [] } }))).rejects.toThrow(RecordInputError);
    await expect(LedgerClient.open(env.options({ redaction: { rules: ['a..b'] } }))).rejects.toThrow(RecordInputError);
    const c = await configured(env);
    const h = await c.recordIntent(payIntent);
    expect((c.exportOriginal(h.record_hash) as { record: Record<string, unknown> }).record).not.toHaveProperty('redaction_manifest');
    await c.close();
  });
});
