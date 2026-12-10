// 規格 v0.1.6：schema $id 由 adr-ledger.dev 改為 adrledger.com。驗證器兩種都辨識；$id 不在任何簽章範圍內，
// 舊證明包／證明書（v0.1.6 之前出具）照舊驗證，結論不因同時放入 schema 檔而改變。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { verifyFiles, SCHEMA_FILE_NOTE } from '../src/verify.js';
import { buildDemoCase, type DemoCase } from './fixtures.js';

const spec = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/spec/schemas');
const schemaFile = (rel: string) => ({ name: rel.split('/').pop()!, json: JSON.parse(readFileSync(join(spec, rel), 'utf8')) });

let demo: DemoCase;
beforeAll(async () => {
  demo = await buildDemoCase();
});
const evidence = () =>
  (['config', 'intent', 'result'] as const).flatMap((n) => [
    { name: `${n}.original.json`, json: demo.original(n) },
    { name: `${n}.bundle.json`, json: demo.bundle(n) },
  ]);
const T = () => ({ trustedKeyFingerprints: [demo.logKeyFingerprint] });

describe('schema $id 新舊兩種（v0.1.6）', () => {
  it('舊證明包照舊驗證：一致', async () => {
    const r = await verifyFiles({ files: evidence() }, T());
    expect(r.verdict).toBe('consistent');
  });
  it('同時放入新舊 schema 檔：兩種 $id 都辨識為規格檔、略過，結論不變', async () => {
    const files = [...evidence(), schemaFile('record.intent.schema.json'), schemaFile('0.1.6/record.intent.schema.json')];
    files[files.length - 1]!.name = 'record.intent.0.1.6.schema.json';
    const r = await verifyFiles({ files }, T());
    expect(r.verdict).toBe('consistent');
    expect(r.ignored_inputs).toEqual([
      { name: 'record.intent.schema.json', reason: SCHEMA_FILE_NOTE(true) },
      { name: 'record.intent.0.1.6.schema.json', reason: SCHEMA_FILE_NOTE(false) },
    ]);
  });
  it('故障注入：$id 網域被改（仿冒）→ 不當成規格檔，列為無法辨識', async () => {
    const fake = schemaFile('0.1.6/envelope.schema.json');
    fake.json.$id = 'https://adrledger.com.example.net/spec/0.1.6/envelope.schema.json';
    const r = await verifyFiles({ files: [...evidence(), fake] }, T());
    expect(r.verdict).toBe('consistent');
    expect(r.ignored_inputs[0]!.reason).toMatch(/^無法辨識/);
  });
});
