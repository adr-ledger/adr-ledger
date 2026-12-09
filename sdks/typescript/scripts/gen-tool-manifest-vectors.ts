// Cross-language vectors for tool_manifest_hash. Expected hashes come from packages/core
// `toolManifestHash` (spec 05 §3) — NOT from the SDK — so both SDKs are checked against the console's definition.
//   npx tsx sdks/typescript/scripts/gen-tool-manifest-vectors.ts   -> sdks/testdata/tool-manifest.json
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toolManifestHash, type ToolManifest } from '@adr-ledger/core';

const registered = [
  { name: 'send_email', action_class: 'send_message', risk_tier: 1 },
  { name: 'issue_store_credit', action_class: 'payment', risk_tier: 3 },
  { name: 'lookup_order', action_class: 'read_personal_data', risk_tier: 2 },
  { name: 'refund_order', action_class: 'payment', risk_tier: 3 },
];
const cases: Array<{ name: string; input: unknown; tools: unknown[] }> = [
  { name: 'registered manifest, unsorted list (console registration shape)', input: registered, tools: registered },
  { name: 'same manifest wrapped as {tools: [...]}', input: { tools: registered }, tools: registered },
  { name: 'already sorted', input: [...registered].sort((a, b) => (a.name < b.name ? -1 : 1)), tools: registered },
  { name: 'empty list', input: [], tools: [] },
  {
    name: 'extra fields are hashed as given',
    input: [
      { name: 'send_email', params: { to: 'string', body: 'string' } },
      { name: 'issue_store_credit', params: { amount: 'string' } },
    ],
    tools: [
      { name: 'send_email', params: { to: 'string', body: 'string' } },
      { name: 'issue_store_credit', params: { amount: 'string' } },
    ],
  },
  {
    name: 'sort is by UTF-16 code units (astral before U+FF5A), values NFC-normalized after sorting',
    input: [
      { name: 'ｚ_fullwidth_z', action_class: 'other', risk_tier: 1 },
      { name: '\u{1F600}_emoji', action_class: 'other', risk_tier: 1 },
      { name: 'café', action_class: 'other', risk_tier: 2 },
      { name: 'café', action_class: 'other', risk_tier: 3 },
    ],
    tools: [
      { name: 'ｚ_fullwidth_z', action_class: 'other', risk_tier: 1 },
      { name: '\u{1F600}_emoji', action_class: 'other', risk_tier: 1 },
      { name: 'café', action_class: 'other', risk_tier: 2 },
      { name: 'café', action_class: 'other', risk_tier: 3 },
    ],
  },
];
const out = {
  description: 'tool_manifest_hash = packages/core toolManifestHash({tools}) — tools sorted by name (UTF-16), JCS(NFC), SHA-256 (spec 05 §3). Generated; do not edit.',
  cases: cases.map((c) => ({ name: c.name, input: c.input, hash: toolManifestHash({ tools: c.tools } as ToolManifest) })),
};
const path = fileURLToPath(new URL('../../testdata/tool-manifest.json', import.meta.url));
writeFileSync(path, JSON.stringify(out, null, 2) + '\n');
console.log('wrote', path);
