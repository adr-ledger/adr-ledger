// A7（v0.1.19，規格 01 §9）遮蔽清單照列：清單雜湊相符／不符、未通過檢查 1 之原文不列、CLI 文字呈現。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { redactionLine, redactionListings } from '../src/redaction.js';

const V = JSON.parse(readFileSync(new URL('../../../sdks/testdata/redaction.json', import.meta.url), 'utf8')) as { cases: Array<{ expected: Record<string, unknown> }> };
const entry = { seq: 4, received_at: '2027-01-01T00:00:00.000Z' } as never;
const sub = { phase: 'intent', record_hash: 'ab'.repeat(32) };

describe('redaction listing', () => {
  it('lists the manifest of a verified original; hash mismatch is stated; unverified originals are not listed', () => {
    const full = V.cases[0]!.expected;
    const [x] = redactionListings([{ recordVerified: true, full, sub, entry }]);
    expect(x).toMatchObject({ record: 'intent#4', format: 'adr-redaction/1', redacted: ['counterparty', 'parameters.address.line1', 'parameters.email'], manifest_hash_matches: true });
    expect(redactionLine(x!)).toContain('遮蔽 counterparty、parameters.address.line1、parameters.email');
    const bad = redactionListings([{ recordVerified: true, full: { ...full, redaction_manifest_hash: '00'.repeat(32) }, sub, entry }]);
    expect(bad[0]!.manifest_hash_matches).toBe(false);
    expect(redactionLine(bad[0]!)).toContain('清單雜湊不符');
    expect(redactionListings([{ recordVerified: false, full, sub, entry }])).toEqual([]);
    expect(redactionListings([{ recordVerified: true, full: { tool_name: 'x' }, sub, entry }])).toEqual([]);
  });
});
