import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

describe('browser compatibility', () => {
  it('src imports only relative modules and @noble/* (no Node built-ins, no Buffer)', () => {
    for (const f of readdirSync(SRC)) {
      const text = readFileSync(join(SRC, f), 'utf8');
      for (const m of text.matchAll(/from '([^']+)'/g)) {
        expect(m[1]!.startsWith('./') || m[1]!.startsWith('@noble/'), `${f}: ${m[1]}`).toBe(true);
      }
      expect(/\bBuffer\b|process\.|require\(/.test(text), f).toBe(false);
    }
  });
});
