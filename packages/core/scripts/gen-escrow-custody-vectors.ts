import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildEscrowCustodyVectors } from './escrow-custody-vectors.js';

const out = fileURLToPath(new URL('../../../sdks/testdata/escrow-custody.json', import.meta.url));
writeFileSync(out, JSON.stringify(await buildEscrowCustodyVectors(), null, 2) + '\n');
console.log('wrote', out);
