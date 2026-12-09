import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { coerceNumbers, contentHash, esNumberString, RecordInputError } from '../src/index.js';
import { buildCrossLang } from '../scripts/cross-lang.js';

describe('numbers', () => {
  it('ECMAScript Number::toString formatting', () => {
    expect(esNumberString(0.7)).toBe('0.7');
    expect(esNumberString(1e21)).toBe('1e+21');
    expect(esNumberString(1e-7)).toBe('1e-7');
    expect(esNumberString(-0)).toBe('0');
    expect(() => esNumberString(Number.NaN)).toThrow(RecordInputError);
    expect(() => esNumberString(Infinity)).toThrow(RecordInputError);
  });
  it('coerceNumbers keeps safe integers, stringifies the rest, drops undefined members', () => {
    expect(coerceNumbers({ a: 1, b: 0.5, c: -0, d: 2 ** 53, e: 10n, f: undefined, g: [1.25, 'x', null, true] })).toEqual({
      a: 1,
      b: '0.5',
      c: 0,
      d: '9007199254740992',
      e: '10',
      g: ['1.25', 'x', null, true],
    });
    expect(() => coerceNumbers({ d: new Date() })).toThrow(RecordInputError);
    expect(() => coerceNumbers([undefined])).toThrow(RecordInputError);
  });
  it('contentHash: string = raw UTF-8 (no NFC), bytes raw, objects JCS', () => {
    expect(contentHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(contentHash(new TextEncoder().encode('abc'))).toBe(contentHash('abc'));
    expect(contentHash('Café')).not.toBe(contentHash('Café'));
    expect(contentHash({ b: 1, a: 0.5 })).toBe(contentHash({ a: '0.5', b: 1 }));
  });
});

describe('cross-language fixture', () => {
  it('sdks/testdata/cross-lang.json is up to date with the TS SDK (npm run gen-cross-lang)', async () => {
    const committed = JSON.parse(readFileSync(fileURLToPath(new URL('../../testdata/cross-lang.json', import.meta.url)), 'utf8'));
    expect(JSON.parse(JSON.stringify(await buildCrossLang()))).toEqual(committed);
  });
});
