import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildArtifacts } from './spec-artifacts.js';

const specDir = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/spec');
const files = await buildArtifacts();
for (const [rel, content] of Object.entries(files)) {
  const p = join(specDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  console.log('wrote', rel);
}
