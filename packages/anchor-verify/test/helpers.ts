import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const fx = (name: string): Uint8Array => new Uint8Array(readFileSync(join(FIX, name)));
export const fxText = (name: string): string => readFileSync(join(FIX, name), 'utf8').trim();
