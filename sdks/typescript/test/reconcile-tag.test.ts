// the MCP interceptor (additive): optional plaintext reconcile_tag in intent/result.
import { describe, expect, it } from 'vitest';
import { ZERO_HASH } from '@adr-ledger/core';
import { assembleFullRecord, buildSubmission, plaintextFields, RecordInputError } from '../src/index.js';

const base = (phase: string) => ({
  schema_version: '0.1',
  canonicalization: 'jcs-1/nfc',
  tenant_id: 'tn_aaaaaaaaaaaaaaaa',
  agent_id: 'ag_aaaaaaaaaaaaaaaa',
  phase,
  home_region: 'tw',
  client_time: '2026-12-08T00:00:00.000Z',
  prev_hash: ZERO_HASH,
  sdk_version: 'ts/0.1.0',
});
const TAG = 'c'.repeat(64);

describe('reconcile_tag in the TS SDK', () => {
  it('is a plaintext field of intent/result only', () => {
    expect(plaintextFields('intent').has('reconcile_tag')).toBe(true);
    expect(plaintextFields('result').has('reconcile_tag')).toBe(true);
    for (const p of ['heartbeat', 'config', 'incident_notice'] as const) expect(plaintextFields(p).has('reconcile_tag')).toBe(false);
  });
  it('goes into the submission when given; absent otherwise (v0.1 records unchanged)', () => {
    const intent = { ...base('intent'), action_class: 'payment', risk_tier: 2, human_in_loop: 'none', approval_kind: 'none', tool_manifest_hash: 'a'.repeat(64) };
    const full = assembleFullRecord('intent', { ...intent, reconcile_tag: TAG }, { tool_name: 'issue_coupon', trace_id: 't1' });
    expect(buildSubmission(full, 'b'.repeat(64), false).reconcile_tag).toBe(TAG);
    const plainOnly = assembleFullRecord('intent', intent, { tool_name: 'issue_coupon' });
    expect('reconcile_tag' in buildSubmission(plainOnly, 'b'.repeat(64), false)).toBe(false);
  });
  it('rejects a malformed tag, a tag on heartbeat, and a hashed field named reconcile_tag', () => {
    const intent = { ...base('intent'), action_class: 'payment', risk_tier: 2, human_in_loop: 'none', approval_kind: 'none', tool_manifest_hash: 'a'.repeat(64) };
    expect(() => assembleFullRecord('intent', { ...intent, reconcile_tag: 'XYZ' }, {})).toThrow(RecordInputError);
    const hb = { ...base('heartbeat'), records_since_last: 0, queue_depth: 0, agent_uptime: 1, reconcile_tag: TAG };
    expect(() => assembleFullRecord('heartbeat', hb, {})).toThrow(/not allowed/);
    expect(() => assembleFullRecord('intent', intent, { reconcile_tag: TAG })).toThrow(/collides/);
  });
});
