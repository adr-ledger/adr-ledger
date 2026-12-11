// 網頁 e2e 用之臨時輸入：託管信封＋收件人私鑰、公開鏡像快照、含重複鍵之原文。
// 用法：tsx test/web-e2e-fixtures.ts <輸出目錄>；輸出 fixtures.json（各檔路徑與指紋）。

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { escrowSha256, fromB64url, generateEscrowKeyPair, keyFingerprint, sealEscrow, sealEscrowCustody, sha256, signObject, SoftwareEd25519Signer, SPEC_ID, toB64url, utf8 } from '../src/core.js';
import { bundleWithEscrow, releasePackage } from './escrow-fixtures.js';
import { buildDemoCase } from './fixtures.js';

const out = process.argv[2];
if (!out) throw new Error('usage: web-e2e-fixtures.ts <dir>');
mkdirSync(join(out, 'mirror'), { recursive: true });
const d = await buildDemoCase();

// 託管：intent 之完整紀錄＋m 封給部署者金鑰
const kp = generateEscrowKeyPair();
const rec = d.byName('intent');
const env = await sealEscrow(fromB64url(kp.public_key), { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m });
writeFileSync(join(out, 'intent.escrow.json'), JSON.stringify(env, null, 2));
writeFileSync(join(out, 'deployer-escrow-key.json'), JSON.stringify({ type: 'adr-escrow-secret-key', alg: 'X25519', ...kp }, null, 2));

// v0.1.10：adr-escrow/3 釋出包＋申請人一次性私鑰＋帶 escrow_sha256 之證明包
const own = generateEscrowKeyPair(), op = generateEscrowKeyPair(), cu = generateEscrowKeyPair(), rq = generateEscrowKeyPair();
const env3 = await sealEscrowCustody(
  { owner: fromB64url(own.public_key), operator: fromB64url(op.public_key), custodian: fromB64url(cu.public_key) },
  { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m },
);
const pkg = await releasePackage(env3, { operator: fromB64url(op.secret_key), custodian: fromB64url(cu.secret_key), requester: fromB64url(rq.public_key) });
writeFileSync(join(out, 'release-package.json'), JSON.stringify(pkg, null, 2));
writeFileSync(join(out, 'requester-key.json'), JSON.stringify({ type: 'adr-escrow-secret-key', alg: 'X25519', ...rq }, null, 2));
writeFileSync(join(out, 'intent.escrow3.bundle.json'), JSON.stringify(await bundleWithEscrow(d, escrowSha256(env3)), null, 2));

// 公開鏡像：區域總樹 STH（大小 3、根同示範證明包）
const anchor = new SoftwareEd25519Signer('adrl-tw-anchor', sha256(utf8('web e2e mirror key')));
const payload = { spec: SPEC_ID, type: 'region_sth', region: 'tw', tree_size: 3, root_hash: d.bundle('intent').anchors[0]!.region_head.region_root, timestamp: '2026-12-08T02:30:00.000Z' };
writeFileSync(join(out, 'mirror', 'keys.json'), JSON.stringify({ format: 'adrl-mirror/1', keys: [{ key_id: anchor.keyId, alg: 'Ed25519', public_key: toB64url(anchor.publicKey), purpose: 'region_sth' }] }));
writeFileSync(
  join(out, 'mirror', '000000000003.json'),
  JSON.stringify({ format: 'adrl-mirror/1', region_sth: { payload, signature: await signObject(anchor, 'log_head', payload) }, consistency: null, timestamps: [], ots: null }),
);

// 含重複鍵之原文（record.amount 兩次）
const raw = JSON.stringify(d.original('intent'));
const at = raw.lastIndexOf('"amount":"5000"');
writeFileSync(join(out, 'intent.original.json'), `${raw.slice(0, at)}"amount":"200",${raw.slice(at)}`);

writeFileSync(
  join(out, 'fixtures.json'),
  JSON.stringify({
    escrow: join(out, 'intent.escrow.json'),
    escrowKey: join(out, 'deployer-escrow-key.json'),
    mirror: [join(out, 'mirror', 'keys.json'), join(out, 'mirror', '000000000003.json')],
    mirrorKeyFingerprint: keyFingerprint(anchor.publicKey),
    dupOriginal: join(out, 'intent.original.json'),
    releasePackage: join(out, 'release-package.json'),
    requesterKey: join(out, 'requester-key.json'),
    escrow3Bundle: join(out, 'intent.escrow3.bundle.json'),
  }),
);
