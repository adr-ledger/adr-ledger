// v0.1.10（E2）：驗證器解密 adr-escrow/3 —— 代理商自鑰／部署者鑰開信封、申請人一次性私鑰開釋出包；
// 重算 escrow_sha256 與證明包（日誌項目＋收據）／證明書之承諾比對；錯誤情境（錯鑰、竄改 ct、竄改 escrow_sha256、
// release_id 不符、填充錯誤、/2 誤標 /3）。另以 CLI 實跑（--escrow／--escrow-key／--escrow-export）。

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  escrowContentAad,
  escrowContentHeaderOf,
  escrowPad,
  escrowSha256,
  fromB64url,
  generateEscrowKeyPair,
  sealEscrowCustody,
  sealEscrowPadded,
  sealForRequester,
  toB64url,
  type EscrowCustodyEnvelope,
} from '../src/core.js';
import { escrowChecks, escrowInputKind, openEscrowInputs } from '../src/escrow.js';
import { classify, type NamedJson } from '../src/inputs.js';
import { verifyFiles } from '../src/verify.js';
import { buildDemoCase, clone, type DemoCase } from './fixtures.js';
import { bundleWithEscrow, releasePackage, RID } from './escrow-fixtures.js';

const kp = () => {
  const k = generateEscrowKeyPair();
  return { pk: fromB64url(k.public_key), sk: fromB64url(k.secret_key), file: { type: 'adr-escrow-secret-key', alg: 'X25519', ...k } };
};

let demo: DemoCase;
const owner = kp(), operator = kp(), custodian = kp(), deployer = kp(), requester = kp(), stranger = kp();
let env: EscrowCustodyEnvelope;
let sha: string;
let bundle: Awaited<ReturnType<typeof bundleWithEscrow>>;
let pkg: Record<string, any>;
const T = () => ({ trustedKeyFingerprints: [demo.logKeyFingerprint] });

beforeAll(async () => {
  demo = await buildDemoCase();
  const rec = demo.byName('intent');
  env = await sealEscrowCustody(
    { owner: owner.pk, operator: operator.pk, custodian: custodian.pk, deployer: deployer.pk },
    { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m },
  );
  sha = escrowSha256(env);
  bundle = await bundleWithEscrow(demo, sha);
  pkg = await releasePackage(env, { operator: operator.sk, custodian: custodian.sk, requester: requester.pk });
});

const F = (name: string, json: unknown): NamedJson => ({ name, json });
const statusOf = (checks: ReturnType<typeof escrowChecks>, id: string) => checks.find((c) => c.id === id)?.status;

describe('adr-escrow/3：代理商自鑰／部署者鑰', () => {
  it('代理商自鑰開信封 → 原文包與帶 escrow_sha256 之證明包驗證一致；承諾比對通過（日誌項目＋收據）', async () => {
    const r = await openEscrowInputs(owner.sk, [F('env.json', env)]);
    expect(r.failures).toEqual([]);
    const o = r.opened[0]!;
    expect(o).toMatchObject({ via: 'owner', format: 'adr-escrow/3', record_hash: env.record_hash, escrow_sha256: { value: sha, recomputed: true } });
    expect(o.original.json).toEqual(demo.original('intent'));
    const files = [o.original, F('intent.bundle.json', bundle)];
    const v = await verifyFiles({ files }, T());
    expect(v.items[0]!.checks.find((c) => c.id === '1.hash')!.status).toBe('pass');
    expect(v.items[0]!.checks.find((c) => c.id === '2.leaf')!.status).toBe('pass');
    expect(v.verdict).toBe('consistent');
    const cs = escrowChecks(o, files);
    expect(statusOf(cs, 'escrow.decrypt')).toBe('pass');
    expect(statusOf(cs, 'escrow.commitment')).toBe('pass');
    expect(cs[1]!.detail).toContain('日誌項目');
    expect(cs[1]!.detail).toContain('收據');
  });

  it('證明書 original_custody.escrow_sha256 亦為承諾來源（相同 ✓、不同 ✗）', async () => {
    const r = await openEscrowInputs(owner.sk, [F('env.json', env)]);
    const cert = (v: string) => F('cert.json', { payload: { type: 'certificate', content: { subject: { records: [{ seq: 0, record_hash: env.record_hash, original_custody: { state: 'escrowed', escrow_sha256: v } }] } } }, signature: {} });
    const ok = escrowChecks(r.opened[0]!, [cert(sha)]);
    expect(statusOf(ok, 'escrow.commitment')).toBe('pass');
    expect(ok[1]!.detail).toContain('cert.json（證明書）');
    expect(statusOf(escrowChecks(r.opened[0]!, [cert('ab'.repeat(32))]), 'escrow.commitment')).toBe('fail');
  });

  it('部署者鑰同樣可開；未提供證明包 → 承諾「未驗」', async () => {
    const r = await openEscrowInputs(deployer.sk, [F('env.json', env)]);
    expect(r.opened[0]!.via).toBe('deployer');
    expect(statusOf(escrowChecks(r.opened[0]!, []), 'escrow.commitment')).toBe('unverified');
  });

  it('託管取回回應（GET /v1/escrow/sealed/{record_hash}）可直接放入；回應宣稱之 escrow_sha256 不同 → ✗', async () => {
    const dl = { envelope: env, escrow_sha256: sha, seq: 3, destruction: null };
    expect(classify(dl)).toBe('escrow');
    expect(escrowInputKind(dl)).toBe('sealed_download');
    const r = await openEscrowInputs(owner.sk, [F('sealed.json', dl)]);
    expect(statusOf(escrowChecks(r.opened[0]!, [F('b', bundle)]), 'escrow.commitment')).toBe('pass');
    const r2 = await openEscrowInputs(owner.sk, [F('sealed.json', { ...dl, escrow_sha256: 'cd'.repeat(32) })]);
    expect(statusOf(escrowChecks(r2.opened[0]!, [F('b', bundle)]), 'escrow.commitment')).toBe('fail');
  });

  it('移交保管方後之取回回應：現行包裝已更新 → 只用信封重算 ✗；附 received_wraps（v0.1.10）→ 以收件時包裝重算 ✓', async () => {
    const rel = env.wraps.find((w: { holder: string }) => w.holder === 'release')!;
    const ct = fromB64url(rel.ct);
    ct[0]! ^= 1; // stands for the version-2 release wrap sealed to the new custodian
    const current = env.wraps.map((w: { holder: string }) => (w.holder === 'release' ? { ...rel, ct: toB64url(ct) } : w));
    const dl = { envelope: { ...env, wraps: current }, escrow_sha256: sha, seq: 3, destruction: null };
    const r = await openEscrowInputs(owner.sk, [F('sealed.json', dl)]);
    expect(statusOf(escrowChecks(r.opened[0]!, [F('b', bundle)]), 'escrow.commitment')).toBe('fail');
    const r2 = await openEscrowInputs(owner.sk, [F('sealed.json', { ...dl, received_wraps: env.wraps })]);
    expect(statusOf(escrowChecks(r2.opened[0]!, [F('b', bundle)]), 'escrow.commitment')).toBe('pass');
  });

  it('錯鑰：非 owner／deployer 之私鑰、保管方層私鑰 → 解不開並指引釋出包', async () => {
    for (const k of [stranger.sk, custodian.sk, operator.sk]) {
      const r = await openEscrowInputs(k, [F('env.json', env)]);
      expect(r.opened).toEqual([]);
      expect(r.failures[0]!.error).toMatch(/不是本信封代理商自鑰（owner）或部署者鑰（deployer）/);
    }
  });

  it('竄改 ct → 內容解密失敗；竄改標頭（agent_id）→ 包裝即解不開', async () => {
    const ct = fromB64url(env.ct);
    ct[10]! ^= 1;
    const r = await openEscrowInputs(owner.sk, [F('env.json', { ...env, ct: toB64url(ct) })]);
    expect(r.failures[0]!.error).toMatch(/內容解密失敗/);
    const r2 = await openEscrowInputs(owner.sk, [F('env.json', { ...env, agent_id: 'ag_cccccccccccccccc' })]);
    expect(r2.failures[0]!.error).toMatch(/解不開|解密失敗/);
  });

  it('竄改 escrow_sha256：證明包承諾值被改 → 承諾 ✗、主流程葉雜湊 ✗；證明包未承諾託管（舊示範證明包）→ ✗', async () => {
    const forged = clone(bundle) as any;
    forged.entry.leaf_input.escrow_sha256 = 'ef'.repeat(32);
    const r = await openEscrowInputs(owner.sk, [F('env.json', env)]);
    const files = [r.opened[0]!.original, F('forged.bundle.json', forged)];
    expect(statusOf(escrowChecks(r.opened[0]!, files), 'escrow.commitment')).toBe('fail');
    const v = await verifyFiles({ files }, T());
    expect(v.verdict).toBe('inconsistent');
    const old = escrowChecks(r.opened[0]!, [F('intent.bundle.json', demo.bundle('intent'))]);
    expect(statusOf(old, 'escrow.commitment')).toBe('fail');
    expect(old[1]!.detail).toContain('未承諾任何託管密文');
  });

  it('/2 信封誤標 /3 → 格式不符；/2 照舊以收件人私鑰開（承諾「未驗」）', async () => {
    const k = kp();
    const rec = demo.byName('intent');
    const e2 = await sealEscrowPadded(k.pk, { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m });
    const ok = await openEscrowInputs(k.sk, [F('e2.json', e2)]);
    expect(ok.opened[0]!.via).toBe('recipient');
    expect(statusOf(escrowChecks(ok.opened[0]!, [F('b', bundle)]), 'escrow.commitment')).toBe('unverified');
    const bad = await openEscrowInputs(k.sk, [F('e2.json', { ...e2, escrow_format: 'adr-escrow/3' })]);
    expect(bad.opened).toEqual([]);
    expect(bad.failures[0]!.error).toMatch(/不是本信封|adr-escrow\/3/);
  });

  it('信封含重複鍵 → 拒絕', async () => {
    const r = await openEscrowInputs(owner.sk, [{ name: 'e', json: env, duplicateKeys: ['ct'] }]);
    expect(r.failures[0]!.error).toMatch(/重複鍵/);
  });
});

describe('釋出包（escrow_release_package）＋申請人一次性私鑰', () => {
  it('解出原文 → 與證明包驗證一致；釋出包所載 escrow_sha256 與承諾相同 → ✓（註明無法由內容重算）', async () => {
    expect(classify(pkg)).toBe('escrow');
    const r = await openEscrowInputs(requester.sk, [F('pkg.json', pkg)]);
    expect(r.failures).toEqual([]);
    const o = r.opened[0]!;
    expect(o).toMatchObject({ via: 'requester', release_id: RID, source: 'pkg.json#1', escrow_sha256: { value: sha, recomputed: false } });
    expect(o.original.json).toEqual(demo.original('intent'));
    const files = [o.original, F('intent.bundle.json', bundle)];
    const cs = escrowChecks(o, files);
    expect(statusOf(cs, 'escrow.commitment')).toBe('pass');
    expect(cs[1]!.detail).toContain('無法由內容重算');
    expect((await verifyFiles({ files }, T())).items[0]!.checks.find((c) => c.id === '1.hash')!.status).toBe('pass');
  });

  it('release_id 不符（改包內 release_id）→ 解不開；他人私鑰 → 解不開', async () => {
    const r = await openEscrowInputs(requester.sk, [F('pkg.json', { ...pkg, release_id: 'rl_bbbbbbbbbbbbbbbb' })]);
    expect(r.failures[0]!.error).toMatch(/rl_bbbbbbbbbbbbbbbb.*申請人/);
    const r2 = await openEscrowInputs(owner.sk, [F('pkg.json', pkg)]);
    expect(r2.failures[0]!.error).toMatch(/解不開/);
  });

  it('竄改釋出包之 escrow_sha256 → 承諾 ✗；竄改 content.ct → 內容解密失敗；項目 record_hash 與標頭不同 → 拒絕', async () => {
    const p1 = clone(pkg);
    p1.items[0].escrow_sha256 = '01'.repeat(32);
    const r1 = await openEscrowInputs(requester.sk, [F('pkg.json', p1)]);
    expect(statusOf(escrowChecks(r1.opened[0]!, [F('b', bundle)]), 'escrow.commitment')).toBe('fail');
    const p2 = clone(pkg);
    const ct = fromB64url(p2.items[0].content.ct);
    ct[0]! ^= 0x80;
    p2.items[0].content.ct = toB64url(ct);
    expect((await openEscrowInputs(requester.sk, [F('pkg.json', p2)])).failures[0]!.error).toMatch(/內容解密失敗/);
    const p3 = clone(pkg);
    p3.items[0].record_hash = '00'.repeat(32);
    expect((await openEscrowInputs(requester.sk, [F('pkg.json', p3)])).failures[0]!.error).toMatch(/與內容標頭/);
  });

  it('填充錯誤：內容金鑰正確但明文填充不合規則 → 拒絕（不交出原文）', async () => {
    const h = escrowContentHeaderOf(env);
    const ck = crypto.getRandomValues(new Uint8Array(32));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const good = escrowPad(new TextEncoder().encode('{"x":1}'));
    const bad = good.slice();
    bad.fill(0, 7); // 去掉 0x80 標記
    const key = await crypto.subtle.importKey('raw', ck, { name: 'AES-GCM' }, false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: escrowContentAad(h) as Uint8Array<ArrayBuffer>, tagLength: 128 }, key, bad as Uint8Array<ArrayBuffer>));
    const rewrap = await sealForRequester(ck, requester.pk, h, RID);
    const p = { ...pkg, items: [{ record_hash: h.record_hash, escrow_sha256: sha, content: { ...h, nonce: toB64url(nonce), ct: toB64url(ct) }, rewrap }] };
    const r = await openEscrowInputs(requester.sk, [F('pkg.json', p)]);
    expect(r.opened).toEqual([]);
    expect(r.failures[0]!.error).toMatch(/pad|填充/i);
  });

  it('多筆釋出包：一筆壞、一筆好 → 好的照開，壞的列出', async () => {
    const p = clone(pkg);
    const badItem = clone(p.items[0]);
    badItem.rewrap.ct = toB64url(new Uint8Array(48));
    p.items = [badItem, p.items[0]];
    const r = await openEscrowInputs(requester.sk, [F('pkg.json', p)]);
    expect(r.opened.map((o) => o.source)).toEqual(['pkg.json#2']);
    expect(r.failures.map((f) => f.source)).toEqual(['pkg.json#1']);
  });
});

describe('CLI（--escrow／--escrow-key／--escrow-export）', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'adrv-e2-'));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(tsx, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8' });

  it('釋出包＋申請人私鑰 → 0、另存原文包；他人私鑰 → 64；承諾不符 → 1', () => {
    const w = (n: string, j: unknown) => {
      writeFileSync(join(tmp, n), JSON.stringify(j));
      return join(tmp, n);
    };
    const b = w('bundle.json', bundle);
    const p = w('pkg.json', pkg);
    const rk = w('req.json', requester.file);
    const ok = run(b, '--escrow', p, '--escrow-key', rk, '--escrow-export', join(tmp, 'out'), '--trust-key', demo.logKeyFingerprint, '--no-legend');
    expect(ok.stdout).toContain('託管解密（本機解密，未上傳）');
    expect(ok.stdout).toMatch(/✓ 託管密文承諾/);
    expect(ok.status).toBe(0);
    const outs = readdirSync(join(tmp, 'out'));
    expect(outs).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(tmp, 'out', outs[0]!), 'utf8'))).toEqual(demo.original('intent'));
    const json = JSON.parse(run(b, '--escrow', p, '--escrow-key', rk, '--trust-key', demo.logKeyFingerprint, '--json').stdout);
    expect(json.escrow[0]).toMatchObject({ via: 'requester', release_id: RID });
    expect(run(b, '--escrow', p, '--escrow-key', w('o.json', owner.file)).status).toBe(64);
    const p1 = clone(pkg);
    p1.items[0].escrow_sha256 = '01'.repeat(32);
    expect(run(b, '--escrow', w('p1.json', p1), '--escrow-key', rk, '--trust-key', demo.logKeyFingerprint).status).toBe(1);
    // /3 信封＋代理商自鑰
    const e = run(b, '--escrow', w('env.json', env), '--escrow-key', w('own.json', owner.file), '--trust-key', demo.logKeyFingerprint);
    expect(e.stdout).toContain('env.json（託管解密）');
    expect(e.status).toBe(0);
  });
});
