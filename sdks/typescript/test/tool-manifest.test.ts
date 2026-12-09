// tool_manifest_hash computed by the SDK equals core toolManifestHash (spec 05 §3), so the
// console's continuity report can match it. Vectors: sdks/testdata/tool-manifest.json (generated from core).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toolManifestHash } from '@adr-ledger/core';
import { contentHash, RecordInputError } from '../src/index.js';
import { toolManifestContentHash } from '../src/hashing.js';
import { setup, type Env } from './helpers.js';

const V = JSON.parse(readFileSync(fileURLToPath(new URL('../../testdata/tool-manifest.json', import.meta.url)), 'utf8')) as {
  cases: Array<{ name: string; input: unknown; hash: string }>;
};

describe('tool_manifest_hash = core toolManifestHash', () => {
  it('cross-language vectors (expected values from packages/core)', () => {
    expect(V.cases.length).toBeGreaterThanOrEqual(6);
    for (const c of V.cases) expect(toolManifestContentHash(c.input), c.name).toBe(c.hash);
  });
  it('list and {tools} forms hash the same; differs from the old generic contentHash', () => {
    const tools = [{ name: 'b', action_class: 'other', risk_tier: 1 }, { name: 'a', action_class: 'payment', risk_tier: 3 }];
    expect(toolManifestContentHash(tools)).toBe(toolManifestHash({ tools }));
    expect(toolManifestContentHash({ tools })).toBe(toolManifestHash({ tools }));
    expect(toolManifestContentHash(tools)).not.toBe(contentHash(tools));
  });
  it('non-list manifests keep the generic rule; malformed tools are rejected', () => {
    expect(toolManifestContentHash('free text manifest')).toBe(contentHash('free text manifest'));
    expect(() => toolManifestContentHash([{ action_class: 'other' }])).toThrow(RecordInputError);
    expect(() => toolManifestContentHash(['send_email'])).toThrow(RecordInputError);
  });
});

describe('recordConfig sends the core hash', () => {
  let env: Env;
  beforeEach(async () => {
    env = await setup();
  });
  afterEach(async () => {
    await env.cleanup();
  });
  it('config.tool_manifest_hash (plaintext, seen by ADR Ledger) = toolManifestHash of the registered manifest', async () => {
    const manifest = [
      { name: 'send_email', action_class: 'send_message', risk_tier: 1 },
      { name: 'issue_store_credit', action_class: 'payment', risk_tier: 3 },
    ];
    const c = await env.open();
    await c.recordConfig({ tool_manifest: manifest, capture_policy: { record: 'all' } });
    const cfg = env.ledger.state().entries[0]!.record;
    expect(cfg.tool_manifest_hash).toBe(toolManifestHash({ tools: manifest }));
  });
});
