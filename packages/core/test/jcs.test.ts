import { describe, expect, it } from 'vitest';
import { canonicalizeToString, jcsRaw, CanonicalizationError } from '../src/index.js';

describe('RFC 8785 conformance (raw JCS)', () => {
  it('§3.2.2 example: literals, numbers, strings', () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    );
    expect(jcsRaw(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });
  it('§3.2.3 member sorting by UTF-16 code units', () => {
    const input = JSON.parse(
      '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}',
    );
    const out = jcsRaw(input);
    expect(out.startsWith('{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":')).toBe(true);
    expect(out.indexOf("\u20ac")).toBeLessThan(out.indexOf("\ud83d\ude00"));
    expect(out.indexOf("\ud83d\ude00")).toBeLessThan(out.indexOf("\ufb33"));
  });
});

describe('profile jcs-1/nfc', () => {
  it('NFC-normalizes values and member names', () => {
    expect(canonicalizeToString({ 'é': 'Café' })).toBe('{"é":"Café"}');
  });
  it('composed and decomposed inputs canonicalize identically', () => {
    expect(canonicalizeToString({ a: 'Café' })).toBe(canonicalizeToString({ a: 'Café' }));
  });
  it.each([
    ['float', { t: 0.7 }],
    ['unsafe integer', { n: 2 ** 53 }],
    ['NaN', { n: NaN }],
    ['Infinity', { n: Infinity }],
    ['duplicate after NFC', JSON.parse('{"\\u00e9":1,"e\\u0301":2}')],
    ['reserved $c', { $c: 'x' }],
    ['lone surrogate', { s: '\ud800' }],
    ['undefined', { u: undefined }],
    ['non-plain object', { d: new Date(0) }],
  ])('rejects %s', (_n, v) => {
    expect(() => canonicalizeToString(v)).toThrow(CanonicalizationError);
  });
  it('folds -0 to 0', () => {
    expect(canonicalizeToString({ z: -0 })).toBe('{"z":0}');
  });
  it('does not mutate input', () => {
    const v = { b: 'é', a: [1] };
    canonicalizeToString(v);
    expect(v).toEqual({ b: 'é', a: [1] });
  });
});
