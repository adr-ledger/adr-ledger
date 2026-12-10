// 規格 v0.1.6：schema $id 改 https://adrledger.com/spec/0.1.6/…；凍結版（adr-ledger.dev）不改且仍接受。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  LEGACY_SCHEMA_ID_BASES,
  PHASES,
  SCHEMA_FILES,
  SCHEMA_ID_BASE,
  currentEnvelopeSchema,
  currentPhaseSchema,
  envelopeSchema,
  isAcceptedSchemaId,
  parseSchemaId,
  phaseSchema,
  schemaId,
  withSchemaIdBase,
} from '../src/index.js';

const specDir = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/spec');
const read = (rel: string) => JSON.parse(readFileSync(join(specDir, rel), 'utf8'));

describe('schema $id（v0.1.6）', () => {
  it('現行前綴為 adrledger.com/spec/0.1.6；凍結前綴為 adr-ledger.dev/spec/0.1', () => {
    expect(SCHEMA_ID_BASE).toBe('https://adrledger.com/spec/0.1.6/');
    expect(LEGACY_SCHEMA_ID_BASES).toEqual(['https://adr-ledger.dev/spec/0.1/']);
    expect(SCHEMA_FILES).toHaveLength(6);
  });
  it('凍結版匯出不改語意：phaseSchema／envelopeSchema 仍是 adr-ledger.dev', () => {
    for (const p of PHASES) expect(phaseSchema(p).$id).toBe(`https://adr-ledger.dev/spec/0.1/record.${p}.schema.json`);
    expect(envelopeSchema.$id).toBe('https://adr-ledger.dev/spec/0.1/envelope.schema.json');
  });
  it('現行版只換 $id，其餘內容與凍結版相同', () => {
    for (const p of PHASES) {
      const cur = currentPhaseSchema(p);
      expect(cur.$id).toBe(`https://adrledger.com/spec/0.1.6/record.${p}.schema.json`);
      expect({ ...cur, $id: null }).toEqual({ ...phaseSchema(p), $id: null });
    }
    expect(currentEnvelopeSchema.$id).toBe(schemaId('envelope.schema.json'));
    expect({ ...currentEnvelopeSchema, $id: null }).toEqual({ ...envelopeSchema, $id: null });
  });
  it('新舊兩種 $id 都接受，並對應到同一檔名', () => {
    for (const f of SCHEMA_FILES) {
      expect(parseSchemaId(schemaId(f))).toEqual({ file: f, base: SCHEMA_ID_BASE, legacy: false });
      expect(parseSchemaId(`https://adr-ledger.dev/spec/0.1/${f}`)).toEqual({ file: f, base: 'https://adr-ledger.dev/spec/0.1/', legacy: true });
    }
  });
  it('故障注入：相似但不是 ADR Ledger 的 $id 一律不接受', () => {
    for (const bad of [
      'https://adrledger.com/spec/0.1.6/record.unknown.schema.json',
      'https://adrledger.com/spec/0.1.7/record.intent.schema.json',
      'http://adrledger.com/spec/0.1.6/record.intent.schema.json',
      'https://adrledger.com.evil.example/spec/0.1.6/record.intent.schema.json',
      'https://adr-ledger.dev/spec/0.1.6/record.intent.schema.json',
      'https://adrledger.com/spec/0.1.6/../0.1.6/record.intent.schema.json',
      'https://adrledger.com/spec/0.1.6/record.intent.schema.json?x=1',
      '',
      42,
      null,
    ]) expect(isAcceptedSchemaId(bad), String(bad)).toBe(false);
    expect(() => schemaId('nope.schema.json')).toThrow();
    expect(() => withSchemaIdBase({ $id: 'https://example.com/x.json' })).toThrow();
  });
  it('docs/spec/schemas/0.1.6 的 $id 與檔名一致，且凍結檔仍為舊 $id', () => {
    for (const f of SCHEMA_FILES) {
      const cur = read(`schemas/0.1.6/${f}`);
      const old = read(`schemas/${f}`);
      expect(cur.$id).toBe(SCHEMA_ID_BASE + f);
      expect(old.$id).toBe(LEGACY_SCHEMA_ID_BASES[0] + f);
      expect({ ...cur, $id: null }).toEqual({ ...old, $id: null });
    }
  });
});
