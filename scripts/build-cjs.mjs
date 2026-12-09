#!/usr/bin/env node
// CommonJS build for the publishable npm packages: runs after `tsc` has written dist/*.js + dist/*.d.ts.
//   node ../../scripts/build-cjs.mjs            (cwd = package dir; called from each package's "build" script)
// Output:
//   dist/cjs/index.cjs     esbuild bundle of the package's own src/index.ts, format cjs; every dependency stays external
//                          (require('@adr-ledger/core') resolves to core's own CJS build; ESM-only deps such as
//                          @noble/hashes v2 load through Node's require(esm), available without flags on Node >= 22.12)
//   dist/cjs/*.d.cts       copies of dist/*.d.ts with relative specifiers rewritten ./x.js -> ./x.cjs, so TypeScript
//                          under "module": "nodenext" sees a CommonJS-typed entry (no "masquerading as ESM")
//   dist/cjs/package.json  {"type":"commonjs"}
import { build } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const pkgDir = process.cwd();
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const dist = join(pkgDir, 'dist');
const out = join(dist, 'cjs');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(pkgDir, 'src/index.ts')],
  outfile: join(out, 'index.cjs'),
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: true,
  legalComments: 'inline',
  logLevel: 'warning',
});
writeFileSync(join(out, 'package.json'), '{\n  "type": "commonjs"\n}\n');

// .d.ts -> .d.cts (walk dist/, skip dist/cjs itself)
let n = 0;
const walk = (dir) => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (p === out) continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.d.ts')) {
      const rel = relative(dist, p).replace(/\.d\.ts$/, '.d.cts');
      const target = join(out, rel);
      mkdirSync(join(target, '..'), { recursive: true });
      const src = readFileSync(p, 'utf8')
        .replace(/(from\s+['"])(\.{1,2}\/[^'"]+?)\.js(['"])/g, '$1$2.cjs$3')
        .replace(/(import\(\s*['"])(\.{1,2}\/[^'"]+?)\.js(['"]\s*\))/g, '$1$2.cjs$3')
        .replace(/\n\/\/# sourceMappingURL=.*$/m, '');
      writeFileSync(target, src);
      n++;
    }
  }
};
walk(dist);
console.log(`build-cjs ${pkg.name}: dist/cjs/index.cjs + ${n} .d.cts`);
