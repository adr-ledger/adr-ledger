// CLI 端到端（以 tsx 執行原始碼）＋ examples/ 與產生腳本一致。

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pemToDerList } from '../../../packages/anchor-verify/src/index.js';
import { exampleFiles } from '../scripts/gen-examples.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
const run = (...args: string[]) => spawnSync(tsx, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8' });
const demoFiles = ['config', 'intent', 'result'].flatMap((n) => [`examples/demo/${n}.original.json`, `examples/demo/${n}.bundle.json`]);
const DEMO_FP = readFileSync(root + 'examples/demo/trusted-keys.txt', 'utf8').split(' ')[1]!.trim();
/** 示範三段＋ demo 金鑰指紋（示範指令一律帶 --trust-key） */
const demo = [...demoFiles, '--trust-key', DEMO_FP];

describe('adr-verify CLI', () => {
  it('示範三段未給 --trust-key → 無法驗證（未釘選 ADR Ledger 金鑰），exit 2', () => {
    const r = run(...demoFiles);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('結論：無法驗證');
    expect(r.stdout).toContain('未驗（未釘選 ADR Ledger 金鑰） ADR Ledger 金鑰與公開指紋相符');
    expect(r.stdout).toContain('[3. ADR Ledger 簽發] 未驗');
    expect(r.stdout).not.toContain('結論：一致');
  });
  it('示範三段＋--trust-key demo 指紋 → 一致（demo 金鑰，不具證據力），exit 0', () => {
    const r = run(...demo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('結論：一致（demo 金鑰，不具證據力）');
    expect(r.stdout.split('\n')[1]).toContain('demo 金鑰——demo 金鑰，不具證據力');
    // 不加 L2／L3 選項：示範 TSA 根不受信、主網須自備區塊頭 → 時戳與錨定皆「未驗」
    expect(r.stdout).toContain('未驗（TSA 根憑證不在信任清單） RFC 3161 時戳');
    expect(r.stdout).toContain('未驗（主網須自備區塊頭） 比特幣錨定');
    expect(r.stdout).not.toContain('regtest 示範');
  });
  it('--apportionment：歸因報告（文字、--json、--apportionment-out 三檔、--lang en）；結束碼同驗證結論', () => {
    const t = run(...demo, '--apportionment');
    expect(t.status).toBe(0);
    expect(t.stdout).toContain('歸因報告（adr-apportionment/1）');
    expect(t.stdout).toContain('四格：保戶設錯=無法判定、廠商未載入新設定=無法判定、AI 偏離=是、人為核可=否');
    expect(t.stdout).toContain('結論：（留白）分攤由保險人依保單規則決定。');
    const j = run(...demo, '--apportionment', '--json');
    const rep = JSON.parse(j.stdout);
    expect(rep.type).toBe('apportionment_report');
    expect(rep.content.conclusion).toBeNull();
    expect(rep.content.rows[0].cells.map((c: { state: string }) => c.state)).toEqual(['undeterminable', 'undeterminable', 'shown', 'not_shown']);
    const dir = mkdtempSync(join(tmpdir(), 'adrv-ap-'));
    try {
      const o = run(...demo, '--apportionment-out', dir, '--lang', 'en');
      expect(o.status).toBe(0);
      expect(o.stdout).toContain('Apportionment Report (adr-apportionment/1)');
      expect(JSON.parse(readFileSync(join(dir, 'apportionment.json'), 'utf8')).content_hash).toBe(rep.content_hash);
      expect(readFileSync(join(dir, 'apportionment.zh.html'), 'utf8')).toContain('分攤由保險人依保單規則決定');
      expect(readFileSync(join(dir, 'apportionment.en.html'), 'utf8')).toContain('decided by the insurer under the policy rules');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const tampered = run(...demo.map((f) => (f.endsWith('intent.original.json') ? 'examples/tampered/intent.original.json' : f)), '--apportionment');
    expect(tampered.status).toBe(1);
    expect(tampered.stdout).toContain('驗證結論：不一致');
    expect(run(...demo, '--apportionment', '--lang', 'fr').status).toBe(64);
  });
  it('原文改一字 → 不一致，exit 1', () => {
    const r = run(...demo.map((f) => (f.endsWith('intent.original.json') ? 'examples/tampered/intent.original.json' : f)));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('結論：不一致');
  });
  it('plan 介面：bundle --record --salt；--json 機器可讀', () => {
    const orig = JSON.parse(readFileSync(root + 'examples/demo/intent.original.json', 'utf8'));
    const r = run('examples/demo/intent.bundle.json', '--record', 'examples/demo/intent.original.json', '--salt', orig.salt, '--trust-key', DEMO_FP, '--json');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).verdict).toBe('consistent');
  });
  it('--salt 錯 → exit 1；--strict → exit 2；用法錯誤 → 64', () => {
    expect(run('examples/demo/intent.bundle.json', '-r', 'examples/demo/intent.original.json', '--salt', 'A'.repeat(43), '--trust-key', DEMO_FP).status).toBe(1);
    expect(run(...demo, '--strict').status).toBe(2);
    expect(run().status).toBe(64);
    expect(run('nope.json').status).toBe(64);
  });
  it('--trust-key 正確 → exit 0；錯誤 → exit 1', () => {
    const r = run(...demo, '--json');
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.items[0].checks.find((c: { id: string }) => c.id === '3.pin').status).toBe('pass');
    expect(j.trust.demo).toBe(true);
    expect(run(...demoFiles, '--trust-key', '00'.repeat(32)).status).toBe(1);
  });
});

describe('adr-verify CLI：L2／L3 選項', () => {
  const L2L3 = ['--tsa-root', 'examples/l2l3-demo/demo-tsa-root.crt', '--block-headers', 'examples/l2l3-demo/block-headers.regtest.json', '--bitcoin-network', 'regtest'];
  const swap = (to: string) => demo.map((f) => (f.endsWith('intent.bundle.json') ? to : f));
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'adrv-cli-'));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('三選項＋--strict → 一致，exit 0；時間點、錨定通過；結論旁標示 regtest 示範', () => {
    const r = run(...demo, ...L2L3, '--strict');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('結論：一致（demo 金鑰，不具證據力；regtest 示範，不具證據力）');
    expect(r.stdout).toMatch(/✓ RFC 3161 時戳 #1/);
    expect(r.stdout).toMatch(/✓ 比特幣錨定 #1/);
    const j = JSON.parse(run(...demo, ...L2L3, '--strict', '--json').stdout);
    expect(j.verdict).toBe('consistent');
    expect(j.verifier.bitcoin_network).toBe('regtest');
  });
  it('時戳遭竄改（examples/tampered）→ exit 1', () => {
    const r = run(...swap('examples/tampered/intent.bundle.timestamp-tampered.json'), ...L2L3, '--strict');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/✗ RFC 3161 時戳 #1/);
  });
  it('.ots 遭竄改 → exit 1', () => {
    const b = JSON.parse(readFileSync(root + 'examples/demo/intent.bundle.json', 'utf8'));
    const o = b.anchors[0].ots as string;
    b.anchors[0].ots = o.slice(0, 80) + (o[80] === 'A' ? 'B' : 'A') + o.slice(81);
    const p = join(tmp, 'intent.bundle.json');
    writeFileSync(p, JSON.stringify(b));
    const r = run(...swap(p), ...L2L3, '--strict');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/✗ 比特幣錨定 #1/);
  });
  it('--bitcoin-network regtest → 報告開頭、結論旁皆標示不具證據力', () => {
    const r = run(...demo, '--bitcoin-network', 'regtest');
    expect(r.stdout.split('\n').slice(1, 3).join('\n')).toContain('regtest 示範，不具證據力');
    expect(r.stdout).toContain('結論：一致（demo 金鑰，不具證據力；regtest 示範，不具證據力）');
  });
  it('只給 --tsa-root（主網）＋--strict → 錨定未驗 → exit 2', () => {
    expect(run(...demo, '--tsa-root', 'examples/l2l3-demo/demo-tsa-root.crt', '--strict').status).toBe(2);
  });
  it('--tsa-root 亦收 DER', () => {
    const der = pemToDerList(readFileSync(root + 'examples/l2l3-demo/demo-tsa-root.crt', 'utf8'))[0]!;
    const p = join(tmp, 'root.der');
    writeFileSync(p, der);
    const j = JSON.parse(run(...demo, '--tsa-root', p, '--json').stdout);
    expect(j.items[0].checks.find((c: { id: string }) => c.id.startsWith('4.tsa')).status).toBe('pass');
  });
  it('選項錯誤 → 64', () => {
    expect(run(...demo, '--bitcoin-network', 'testnet').status).toBe(64);
    expect(run(...demo, '--tsa-root', 'nope.crt').status).toBe(64);
    expect(run(...demo, '--tsa-root', 'examples/demo/intent.bundle.json').status).toBe(64); // 檔內沒有憑證
    const p = join(tmp, 'bad-headers.json');
    writeFileSync(p, JSON.stringify({ 900000: 'zz' }));
    expect(run(...demo, '--block-headers', p).status).toBe(64);
  });
});

describe('adr-verify CLI：審查 新輸入', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'adrv-cli-r1-'));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('原文 JSON 含重複鍵 → 無法驗證（exit 2），指出鍵名', () => {
    const raw = readFileSync(root + 'examples/demo/intent.original.json', 'utf8');
    const p = join(tmp, 'intent.original.json');
    writeFileSync(p, raw.replace('\n    "amount": "5000",', '\n    "amount": "200",\n    "amount": "5000",')); // record.amount（4 格縮排；parameters.amount 為 6 格）
    const r = run('examples/demo/intent.bundle.json', '-r', p, '--trust-key', DEMO_FP);
    expect(r.stdout).toContain('JSON 含重複鍵：record.amount');
    expect(r.status).toBe(2);
  });

  it('--escrow／--escrow-key：解密託管信封取得原文包 → 一致；缺 --escrow-key → 64；錯誤私鑰 → 64', async () => {
    const { generateEscrowKeyPair, sealEscrow, fromB64url } = await import('../src/core.js');
    const { buildDemoCase } = await import('./fixtures.js');
    const d = await buildDemoCase();
    const rec = d.byName('intent');
    const kp = generateEscrowKeyPair();
    const env = await sealEscrow(fromB64url(kp.public_key), { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m });
    const envP = join(tmp, 'env.json');
    const keyP = join(tmp, 'key.json');
    const otherP = join(tmp, 'other.json');
    writeFileSync(envP, JSON.stringify(env));
    writeFileSync(keyP, JSON.stringify({ type: 'adr-escrow-secret-key', alg: 'X25519', ...kp }));
    writeFileSync(otherP, JSON.stringify({ type: 'adr-escrow-secret-key', alg: 'X25519', ...generateEscrowKeyPair() }));
    const ok = run('examples/demo/intent.bundle.json', '--escrow', envP, '--escrow-key', keyP, '--trust-key', DEMO_FP);
    expect(ok.stdout).toContain('env.json（託管解密）');
    expect(ok.status).toBe(0);
    expect(run('examples/demo/intent.bundle.json', '--escrow', envP).status).toBe(64);
    const bad = run('examples/demo/intent.bundle.json', '--escrow', envP, '--escrow-key', otherP);
    expect(bad.status).toBe(64);
    expect(bad.stderr).toContain('無法解密託管信封');
  });

  it('--mirror <目錄>：鏡像金鑰以 --trust-key 釘選 → 跨鏡像比對通過；根不同 → exit 1', async () => {
    const { signObject, SoftwareEd25519Signer, sha256, utf8, toB64url, keyFingerprint, SPEC_ID } = await import('../src/core.js');
    const anchor = new SoftwareEd25519Signer('adrl-tw-anchor', sha256(utf8('cli mirror key')));
    const b = JSON.parse(readFileSync(root + 'examples/demo/intent.bundle.json', 'utf8'));
    const writeMirror = async (dir: string, root_hash: string) => {
      mkdirSync(join(dir, 'regions/tw/sth'), { recursive: true });
      writeFileSync(join(dir, 'keys.json'), JSON.stringify({ format: 'adrl-mirror/1', keys: [{ key_id: anchor.keyId, alg: 'Ed25519', public_key: toB64url(anchor.publicKey), purpose: 'region_sth' }] }));
      const payload = { spec: SPEC_ID, type: 'region_sth', region: 'tw', tree_size: 3, root_hash, timestamp: '2026-12-08T02:30:00.000Z' };
      const doc = { format: 'adrl-mirror/1', region_sth: { payload, signature: await signObject(anchor, 'log_head', payload) }, consistency: null, timestamps: [], ots: null };
      writeFileSync(join(dir, 'regions/tw/sth/000000000003.json'), JSON.stringify(doc));
      writeFileSync(join(dir, 'regions/tw/latest.json'), JSON.stringify(doc));
      writeFileSync(join(dir, 'index.json'), JSON.stringify({ format: 'adrl-mirror/1', region: 'tw', latest_tree_size: 3 }));
    };
    const good = join(tmp, 'mirror-good');
    const bad = join(tmp, 'mirror-bad');
    await writeMirror(good, b.anchors[0].region_head.region_root);
    await writeMirror(bad, 'ab'.repeat(32));
    const fp = keyFingerprint(anchor.publicKey);
    const ok = JSON.parse(run(...demo, '--trust-key', fp, '--mirror', good, '--json').stdout);
    expect(ok.verdict).toBe('consistent');
    expect(ok.crosscheck.find((c: { id: string }) => c.id === 'x.mirror[tw]').status).toBe('pass');
    const r = run(...demo, '--trust-key', fp, '--mirror', bad);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('與公開鏡像');
  });
});

describe('examples/', () => {
  it('與 scripts/gen-examples.ts 輸出一致（不得手改）', async () => {
    for (const [p, v] of Object.entries(await exampleFiles())) {
      const want = typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n';
      expect(readFileSync(root + 'examples/' + p, 'utf8'), p).toBe(want);
    }
  });
});
