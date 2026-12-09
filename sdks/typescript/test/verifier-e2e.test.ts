// End-to-end with the verifier's verifier (read-only import of tools/verifier): SDK -> (fake) A ->
// fetchProofBundle + exportOriginal -> adr-verify verdict. Proves SDK output is what the verifier expects.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keyFingerprint } from '@adr-ledger/core';
import { verifyFiles, type CaseReport } from '../../../tools/verifier/src/verify.js';
import { configured, payIntent, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.cleanup();
});

const failed = (r: CaseReport) => [...r.items.flatMap((i) => i.checks), ...r.chain].filter((c) => c.status === 'fail');

async function demoFiles(late: boolean) {
  const c = await configured(env);
  const cfgHash = env.ledger.state().entries[0]!.record.record_hash as string;
  if (late) await env.ledger.down();
  let intent;
  try {
    intent = await c.recordIntent({ ...payIntent, action_class: 'payment' });
  } catch (e: any) {
    intent = e.handle;
  }
  if (late) {
    await env.ledger.up();
    await c.flush();
  }
  const result = await c.recordResult(intent, { result_status: 'success', result: { credit_id: 'SC-1', amount: '500' }, trace_id: payIntent.trace_id });
  const files = [];
  for (const [n, h] of [['config', cfgHash], ['intent', intent.record_hash], ['result', result.record_hash]] as const) {
    files.push({ name: `${n}.original.json`, json: c.exportOriginal(h) });
    files.push({ name: `${n}.bundle.json`, json: await c.fetchProofBundle(h) });
  }
  return { files, trusted: [keyFingerprint(env.ledger.aSigner.publicKey)] };
}

describe('SDK output verified by tools/verifier ', () => {
  it('config -> intent -> result: verdict consistent, chain checks (intent_hash, trace, config_hash) pass', async () => {
    const { files, trusted } = await demoFiles(false);
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: trusted });
    expect(failed(r)).toEqual([]);
    expect(r.verdict).toBe('consistent');
    const chain = r.chain.filter((x) => x.status === 'pass').map((x) => x.title);
    expect(chain.some((t) => t.includes('intent_hash'))).toBe(true);
    expect(chain.some((t) => t.includes('config'))).toBe(true);
    expect(chain.some((t) => t.includes('trace'))).toBe(true);
  });

  it('fail-closed intent late-submitted after an outage still verifies', async () => {
    const { files, trusted } = await demoFiles(true);
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: trusted });
    expect(failed(r)).toEqual([]);
    expect(r.verdict).toBe('consistent');
  });

  it('one character changed in the exported original -> inconsistent', async () => {
    const { files, trusted } = await demoFiles(false);
    const f = files.find((x) => x.name === 'intent.original.json')!;
    (f.json as any).record.amount = '5000';
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: trusted });
    expect(r.verdict).toBe('inconsistent');
  });
});
