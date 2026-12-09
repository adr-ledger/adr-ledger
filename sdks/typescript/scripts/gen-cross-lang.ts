import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildCrossLang } from './cross-lang.js';

const out = fileURLToPath(new URL('../../testdata/cross-lang.json', import.meta.url));
writeFileSync(out, JSON.stringify(await buildCrossLang(), null, 2) + '\n');
console.log('wrote', out);
