// 審查 重現與修正驗收：#1 自製 ADR Ledger 金鑰偽造包、#2 難度 1 假主網區塊頭、#3 ADR Ledger 分叉、#5 重複鍵、
// #11 明文單向比對、#13 區域 inclusion 索引、證明書保管鏈頭、託管輸入、公開鏡像。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalize,
  certificateContentHash,
  generateEscrowKeyPair,
  hexList,
  keyFingerprint,
  leafHash,
  MemoryMerkleTree,
  sealEscrow,
  signCertificate,
  signObject,
  SoftwareEd25519Signer,
  SPEC_ID,
  sha256,
  toB64url,
  toHex,
  utf8,
  fromB64url,
  type CertificatePayload,
  type Sth,
} from '../src/core.js';
import { verifyFiles, type CaseReport, type CheckResult } from '../src/verify.js';
import { verdictExplanation, verdictHeadline } from '../src/format.js';
import { findDuplicateKeys, parseJsonStrict } from '../src/strict-json.js';
import { openEscrowFile, parseEscrowKey } from '../src/escrow.js';
import { assembleBundle } from '../src/assemble.js';
import { chooseHeaders, defaultExternalVerifiers, MAINNET_SNAPSHOT_NOTE, type ExternalVerifiers } from '../src/l2l3.js';
import { readFileSync } from 'node:fs';
import {
  addOp,
  buildTimeStampReq,
  fromHex as avFromHex,
  newDetachedTimestamp,
  parseBlockHeader,
  parseTimeStampResp,
  parseTimeStampToken,
  serializeOts,
} from '../../../packages/anchor-verify/src/index.js';
import { createFakeTsa, type FakeTsa } from '../../../packages/anchor-verify/test/fake-tsa.js';
import { mineRegtestChain } from '../../../packages/anchor-verify/test/regtest.js';
import { GENESIS_HEADER } from '../../../packages/anchor-verify/test/mainnet-samples.js';
import { buildDemoCase, clone, LOG_ID, OTHER_SECRET, type DemoCase } from './fixtures.js';

let demo: DemoCase;
beforeAll(async () => {
  demo = await buildDemoCase();
});

type N = 'config' | 'intent' | 'result';
const NAMES: N[] = ['config', 'intent', 'result'];
const files = (over: Partial<Record<`${N}.o` | `${N}.b`, unknown>> = {}) =>
  NAMES.flatMap((n) => [
    { name: `${n}.original.json`, json: `${n}.o` in over ? over[`${n}.o`] : demo.original(n) },
    { name: `${n}.bundle.json`, json: `${n}.b` in over ? over[`${n}.b`] : demo.bundle(n) },
  ]).filter((f) => f.json !== undefined);
const all = (r: CaseReport): CheckResult[] => [...r.items.flatMap((i) => i.checks), ...r.chain, ...r.certificates.flatMap((c) => c.checks), ...r.crosscheck];
const find = (r: CaseReport, id: string) => all(r).filter((c) => c.id === id || c.id.startsWith(id + '['));
const T = () => ({ trustedKeyFingerprints: [demo.logKeyFingerprint] });

/** 以另一把 ADR Ledger 金鑰重簽證明包所有 ADR Ledger 簽章並換掉金鑰快照（自製 ADR Ledger 金鑰的包）。 */
async function forge(b: ReturnType<DemoCase['bundle']>, signer: SoftwareEd25519Signer) {
  const f = clone(b);
  f.receipt.signature = (await signObject(signer, 'receipt', f.receipt.payload)) as never;
  f.sth.signature = (await signObject(signer, 'sth', f.sth.payload)) as never;
  for (const c of f.consistency) c.sth.signature = (await signObject(signer, 'sth', c.sth.payload)) as never;
  f.keys.a_log_keys = [{ key_id: signer.keyId, alg: 'Ed25519', public_key: toB64url(signer.publicKey) }];
  return f;
}

describe('#1 ADR Ledger 金鑰信任（F1 自製 ADR Ledger 金鑰偽造包）', () => {
  const forger = new SoftwareEd25519Signer('adrl-tw-prod', sha256(utf8('forger key')));
  const forgerFp = keyFingerprint(forger.publicKey);
  const forgedFiles = async () => {
    const out = [];
    for (const n of NAMES) out.push({ name: `${n}.original.json`, json: demo.original(n) }, { name: `${n}.bundle.json`, json: await forge(demo.bundle(n), forger) });
    return out;
  };

  it('預設：自製金鑰簽的包 → 0～2 組全過但 3.pin 必要未驗 → 無法驗證，不得「一致」', async () => {
    const r = await verifyFiles({ files: await forgedFiles() });
    expect(all(r).filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.verdict).toBe('unverifiable');
    const pin = find(r, '3.pin')[0]!;
    expect(pin).toMatchObject({ status: 'unverified', reason: 'not_pinned', required: true });
    expect(pin.detail).toContain('不在驗證器內建之 ADR Ledger 金鑰清單');
    expect(r.items.every((i) => i.groups.find((g) => g.group === 'signature')!.status === 'unverified')).toBe(true);
    expect(r.trust.keys).toEqual([expect.objectContaining({ fingerprint: forgerFp, state: 'unknown' })]);
    expect(verdictHeadline(r)).toBe('結論：無法驗證');
    expect(verdictExplanation(r).join('\n')).toContain(forgerFp);
  });

  it('給了偽造者的指紋 → 一致，但報告列出所釘選之指紋並提醒須與 ADR Ledger 公開者比對', async () => {
    const r = await verifyFiles({ files: await forgedFiles() }, { trustedKeyFingerprints: [forgerFp] });
    expect(r.verdict).toBe('consistent');
    expect(r.trust.demo).toBe(false);
    expect(r.trust.keys).toEqual([expect.objectContaining({ fingerprint: forgerFp, state: 'pinned', source: 'user' })]);
    expect(find(r, '3.pin')[0]!.detail).toContain('使用者指定（--trust-key）——請確認與 ADR Ledger 公開之指紋相同');
    const ex = verdictExplanation(r).join('\n');
    expect(ex).toContain(`adrl-tw-prod = ${forgerFp}`);
    expect(ex).toContain('以偽造者提供之指紋釘選');
  });

  it('釘選 demo（真）指紋時，偽造包 → 不一致', async () => {
    const r = await verifyFiles({ files: await forgedFiles() }, T());
    expect(r.verdict).toBe('inconsistent');
    expect(find(r, '3.pin')[0]!.status).toBe('fail');
  });

  it('證明包混入偽造金鑰（快照列兩把、簽章用偽造者）→ 未釘選者不得過', async () => {
    const b = await forge(demo.bundle('intent'), forger);
    b.keys.a_log_keys.push(clone(demo.bundle('intent').keys.a_log_keys[0]!));
    const r = await verifyFiles({ files: files({ 'intent.b': b }) }, T());
    expect(r.verdict).toBe('inconsistent');
  });
});

describe('#2 難度 1 假主網區塊頭', () => {
  // 模擬偽造者：其 .ots 對自挖之區塊頭成立 → 只要驗證器採用了區塊頭就回 pass
  const permissive: ExternalVerifiers = {
    timestamp: { id: 'fake', verify: async () => ({ status: 'pass', reason: '', gen_time: '2026-12-08T02:01:00Z' }) },
    anchor: {
      id: 'fake-mainnet',
      verify: async (i) =>
        i.block_headers ? { status: 'pass', reason: '', bitcoin_block_height: 870000, block_time: '2026-12-08T03:00:00Z' } : { status: 'unverified', reason: '缺區塊頭' },
    },
  };
  const g6 = Object.fromEntries([0, 1, 2, 3, 4, 5].map((k) => [870000 + k, GENESIS_HEADER]));

  it('樣本：創世區塊頭（難度 1）通過主網單塊工作量檢查——舊版即據此採用', () => {
    expect(parseBlockHeader(GENESIS_HEADER, 'mainnet').powValid).toBe(true);
  });

  it('自備難度 1 區塊頭冒充高度 870000 → 未採用（低於主網最低工作量下限），錨定不得 ✓', async () => {
    const r = await verifyFiles({ files: files() }, { ...T(), external: permissive, blockHeaders: { 870000: GENESIS_HEADER }, bitcoinNetwork: 'mainnet', strict: true });
    const o = find(r, '5.ots');
    expect(o.every((c) => c.status === 'unverified' && c.reason === 'needs_headers')).toBe(true);
    expect(o[0]!.detail).toContain('最低工作量下限');
    expect(r.verdict).toBe('unverifiable');
  });

  it('證明包快照為難度 1 區塊頭（主網）→ 不採用快照、須自備區塊頭，錨定不得 ✓', async () => {
    const intent = clone(demo.bundle('intent'));
    (intent.anchors[0] as Record<string, unknown>).bitcoin_headers = g6;
    const r = await verifyFiles({ files: files({ 'intent.b': intent }) }, { ...T(), external: permissive, bitcoinNetwork: 'mainnet', strict: true });
    const o = find(r, '5.ots').find((c) => c.detail.includes('快照'))!;
    expect(o.status).toBe('unverified');
    expect(o.reason).toBe('needs_headers');
    expect(find(r, '5.ots').some((c) => c.status === 'pass')).toBe(false);
    expect(r.verdict).toBe('unverifiable');
  });
});

describe('#2 主網檢查點：證明包快照鏈回內建檢查點方可採用', () => {
  const fx = (n: string) => readFileSync(new URL(`../../../packages/anchor-verify/test/fixtures/${n}`, import.meta.url));
  const helloOts = new Uint8Array(fx('hello-world.txt.ots'));
  const helloDigest = sha256(new Uint8Array(fx('hello-world.txt')));
  const hello: Record<number, string> = JSON.parse(fx('btc-headers-358391-358848.json').toString('utf8'));
  const recent: Record<number, string> = JSON.parse(fx('btc-headers-975744-975753.json').toString('utf8'));
  const range = (from: number, to: number) => Object.fromEntries(Object.entries(hello).filter(([k]) => +k >= from && +k <= to));
  // 偽造者視角：只要驗證器採用了區塊頭就回 pass
  const permissive: ExternalVerifiers = {
    timestamp: { id: 'fake', verify: async () => ({ status: 'pass', reason: '', gen_time: '2026-12-08T02:01:00Z' }) },
    anchor: {
      id: 'fake-mainnet',
      verify: async (i) => (i.block_headers ? { status: 'pass', reason: '', bitcoin_block_height: 358391, block_time: '2026-12-08T03:00:00Z' } : { status: 'unverified', reason: '缺區塊頭' }),
    },
  };
  const withSnapshot = (snap: unknown) => {
    const intent = clone(demo.bundle('intent'));
    const a = intent.anchors[0] as Record<string, unknown>;
    a.ots = toB64url(helloOts);
    a.bitcoin_headers = snap;
    return files({ 'intent.b': intent });
  };

  it('OTS 官方 hello-world：真實主網快照 358391–358848 鏈回檢查點 358848 → 採用，實際 OTS 驗證 pass', async () => {
    const c = chooseHeaders(helloOts, undefined, hello, 'mainnet');
    expect(c.needsHeaders).toBe(false);
    expect(c.note).toContain(MAINNET_SNAPSHOT_NOTE);
    expect(c.note).toMatch(/檢查點表 \d{4}\.\d{2}\.\d{2}/);
    const r = await defaultExternalVerifiers().anchor.verify({ kind: 'opentimestamps', ots: helloOts, digest: helloDigest, claimed_block_height: 358391, block_headers: c.headers! });
    expect(r.status).toBe('pass');
    expect(r.bitcoin_block_height).toBe(358391);
    expect(r.block_time).toBe('2015-05-28T16:12:03.000Z'); // 第 6 確認（358396）之區塊時間
  });

  it('經 verifyFiles：主網快照通過檢查點 → 採用並標示「區塊頭取自證明包，已對照內建檢查點」', async () => {
    const r = await verifyFiles({ files: withSnapshot(hello) }, { ...T(), external: permissive, bitcoinNetwork: 'mainnet' });
    const o = find(r, '5.ots').find((c) => c.detail.includes(MAINNET_SNAPSHOT_NOTE))!;
    expect(o).toBeDefined();
    // 示範紀錄為 2026 年，hello-world 區塊為 2015 年：區塊頭已採用，故以實際區塊時間判出「錨定早於紀錄」
    expect(o.status).toBe('fail');
    expect(o.detail).toContain('錨定時間早於被錨定紀錄');
    // 報告說明：同一項若通過（例如紀錄時間在區塊之前），附白話說明
    expect(verdictExplanation(r).join('\n')).not.toContain(`比特幣${MAINNET_SNAPSHOT_NOTE}`);
    o.status = 'pass';
    expect(verdictExplanation(r).join('\n')).toContain(`比特幣${MAINNET_SNAPSHOT_NOTE}：快照中的區塊一路連回`);
  });

  it('只有 358391–358396（接不到檢查點）→ 不採用、未驗須自備區塊頭，並提示應涵蓋之範圍', async () => {
    const c = chooseHeaders(helloOts, undefined, range(358391, 358396), 'mainnet');
    expect(c.headers).toBeUndefined();
    expect(c.needsHeaders).toBe(true);
    expect(c.note).toContain('358391–358848');
    const r = await verifyFiles({ files: withSnapshot(range(358391, 358396)) }, { ...T(), external: permissive, bitcoinNetwork: 'mainnet', strict: true });
    const o = find(r, '5.ots').find((x) => x.detail.includes('本快照未採用'))!;
    expect(o.status).toBe('unverified');
    expect(o.reason).toBe('needs_headers');
    expect(find(r, '5.ots').some((x) => x.status === 'pass')).toBe(false);
  });

  it('nBits 與所屬期不符（近年真實區塊頭改標為 2015 年高度）→ 不採用', () => {
    const relabeled = Object.fromEntries(Object.values(recent).map((v, i) => [358391 + i, v]));
    const c = chooseHeaders(helloOts, undefined, relabeled, 'mainnet');
    expect(c.headers).toBeUndefined();
    expect(c.needsHeaders).toBe(true);
    expect(c.note).toMatch(/differs from its period/);
  });

  it('難度 1 假區塊頭冒充 358391–358848 → 不採用（nBits 不符所屬期）', () => {
    const fake = Object.fromEntries(Object.keys(hello).map((k) => [k, GENESIS_HEADER]));
    const c = chooseHeaders(helloOts, undefined, fake, 'mainnet');
    expect(c.headers).toBeUndefined();
    expect(c.needsHeaders).toBe(true);
  });

  it('改一塊之 merkle root（工作量隨之不合格）或斷鏈 → 不採用', () => {
    const t = { ...hello };
    const raw = t[358600]!;
    t[358600] = raw.slice(0, 80) + (raw[80] === '0' ? '1' : '0') + raw.slice(81);
    expect(chooseHeaders(helloOts, undefined, t, 'mainnet').headers).toBeUndefined();
    const { 358600: _gap, ...gap } = hello;
    const c = chooseHeaders(helloOts, undefined, gap, 'mainnet');
    expect(c.headers).toBeUndefined();
    expect(c.note).toMatch(/do not connect to any checkpoint/);
  });

  it('使用者自備 358391–358396（自有節點，未鏈回檢查點）→ 採用（寬鬆：只擋與表矛盾者）', async () => {
    const six = range(358391, 358396);
    const c = chooseHeaders(helloOts, six, undefined, 'mainnet');
    expect(c.headers).toEqual(six);
    const r = await defaultExternalVerifiers().anchor.verify({ kind: 'opentimestamps', ots: helloOts, digest: helloDigest, claimed_block_height: 358391, block_headers: six });
    expect(r.status).toBe('pass');
  });

  it('使用者自備區塊頭與檢查點矛盾（nBits 不符）→ 不採用', () => {
    const relabeled = Object.fromEntries(Object.values(recent).slice(0, 6).map((v, i) => [358391 + i, v]));
    const c = chooseHeaders(helloOts, relabeled, undefined, 'mainnet');
    expect(c.headers).toBeUndefined();
    expect(c.note).toContain('使用者所給區塊頭未採用');
  });
});

describe('#3 跨證明包 STH 比對（ADR Ledger 分叉）', () => {
  /** 與示範同一批項目，但 ADR Ledger 把第 0 筆（heartbeat）的 received_at 改掉後重建樹：同大小、不同根，同一把 ADR Ledger 金鑰簽。 */
  async function forkedConfigBundle() {
    const recs = demo.records.map((r) => ({ ...r, entry: clone(r.entry) }));
    recs[0]!.entry.received_at = '2026-12-08T01:59:59.000Z';
    const tree = new MemoryMerkleTree();
    for (const r of recs) tree.append(canonicalize(r.entry));
    const size = demo.sth.payload.tree_size;
    const sp = { ...demo.sth.payload, root_hash: toHex(tree.root(size)) };
    const sth: Sth = { payload: sp, signature: (await signObject(demo.logSigner, 'sth', sp)) as Sth['signature'] };
    const cfg = recs.find((r) => r.name === 'config')!;
    return assembleBundle({
      created_at: '2026-12-08T03:00:00.000Z',
      region: 'tw',
      entry: cfg.entry,
      receipt: cfg.receipt,
      sth,
      audit_path: hexList(tree.inclusionProof(cfg.entry.seq, size)),
      a_log_keys: clone(demo.bundle('config').keys.a_log_keys),
      agent_key: clone(demo.bundle('config').keys.agent_key),
    });
  }

  it('同 log、同大小、不同根之兩份 ADR Ledger 簽 STH → ✗「ADR Ledger 分叉證據」、結論不一致', async () => {
    const forked = await forkedConfigBundle();
    expect(forked.sth.payload.root_hash).not.toBe(demo.sth.payload.root_hash);
    const r = await verifyFiles({ files: files({ 'config.b': forked }) }, T());
    const x = r.crosscheck.find((c) => c.id === `x.sth[${LOG_ID}]`)!;
    expect(x.status).toBe('fail');
    expect(x.detail).toContain('ADR Ledger 分叉證據（同一日誌出現兩個不同歷史）');
    expect(x.detail).toContain(`大小 ${demo.sth.payload.tree_size} 有 2 個不同樹根`);
    // 各證明包單獨看全部通過：只有跨包比對抓得到
    expect(r.items.flatMap((i) => i.checks).filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.verdict).toBe('inconsistent');
    expect(verdictExplanation(r).join('\n')).toContain('ADR Ledger 分叉證據');
  });

  it('不同大小之 STH 無一致性證明相連 → 必要項未驗、結論無法驗證', async () => {
    const strip = (b: ReturnType<DemoCase['bundle']>) => ({ ...clone(b), consistency: [], timestamps: [], anchors: [] });
    const intent = strip(demo.bundle('intent'));
    const result = strip(demo.bundle('result'));
    // result 改以較大的樹（laterSth）為 inclusion 對象
    result.sth = clone(demo.laterSth);
    result.inclusion = { seq: result.inclusion.seq, tree_size: demo.laterSth.payload.tree_size, audit_path: hexList(demo.tree.inclusionProof(result.inclusion.seq, demo.laterSth.payload.tree_size)) };
    const r = await verifyFiles({ files: [{ name: 'i.bundle.json', json: intent }, { name: 'r.bundle.json', json: result }] }, T());
    const x = r.crosscheck.find((c) => c.id === `x.sth[${LOG_ID}]`)!;
    expect(x).toMatchObject({ status: 'unverified', reason: 'not_linked', required: true });
    expect(x.detail).toContain('互不相連');
    expect(r.verdict).toBe('unverifiable');
  });

  it('示範三段：同一歷史 → 跨包比對通過', async () => {
    const r = await verifyFiles({ files: files() }, T());
    expect(r.crosscheck).toEqual([expect.objectContaining({ id: `x.sth[${LOG_ID}]`, status: 'pass' })]);
  });

  describe('公開鏡像（adrl-mirror/1）', () => {
    const anchor = new SoftwareEd25519Signer('adrl-tw-anchor', sha256(utf8('demo region anchor key')));
    const anchorFp = keyFingerprint(anchor.publicKey);
    const regionRoot = () => demo.bundle('intent').anchors[0]!.region_head.region_root;
    const sthDoc = async (size: number, root: string) => {
      const payload = { spec: SPEC_ID, type: 'region_sth', region: 'tw', tree_size: size, root_hash: root, timestamp: '2026-12-08T02:30:00.000Z' };
      return { format: 'adrl-mirror/1', region_sth: { payload, signature: await signObject(anchor, 'log_head', payload) }, consistency: null, timestamps: [], ots: null };
    };
    const keysDoc = () => ({ format: 'adrl-mirror/1', keys: [{ key_id: anchor.keyId, alg: 'Ed25519', public_key: toB64url(anchor.publicKey), purpose: 'region_sth' }] });
    const trustBoth = () => ({ trustedKeyFingerprints: [demo.logKeyFingerprint, anchorFp] });

    it('鏡像與證明包之區域總樹根相同 → 通過', async () => {
      const mirror = [{ name: 'keys.json', json: keysDoc() }, { name: 'sth/000000000003.json', json: await sthDoc(3, regionRoot()) }];
      const r = await verifyFiles({ files: files() }, { ...trustBoth(), mirror });
      expect(r.crosscheck.find((c) => c.id === 'x.mirror[tw]')).toMatchObject({ status: 'pass' });
      expect(r.verdict).toBe('consistent');
      expect(r.trust.keys).toEqual(expect.arrayContaining([expect.objectContaining({ purpose: 'region_sth', fingerprint: anchorFp, state: 'pinned' })]));
    });

    it('鏡像同大小之區域總樹根與證明包不同 → ✗', async () => {
      const mirror = [{ name: 'keys.json', json: keysDoc() }, { name: 'latest.json', json: await sthDoc(3, 'ab'.repeat(32)) }];
      const r = await verifyFiles({ files: files() }, { ...trustBoth(), mirror });
      const x = r.crosscheck.find((c) => c.id === 'x.mirror[tw]')!;
      expect(x.status).toBe('fail');
      expect(x.detail).toContain('與公開鏡像');
      expect(r.verdict).toBe('inconsistent');
    });

    it('兩份 ADR Ledger 簽區域 STH 同大小不同根 → ✗「ADR Ledger 分叉證據（區域總樹）」', async () => {
      const mirror = [
        { name: 'keys.json', json: keysDoc() },
        { name: 'a/000000000003.json', json: await sthDoc(3, regionRoot()) },
        { name: 'b/000000000003.json', json: await sthDoc(3, 'cd'.repeat(32)) },
      ];
      const r = await verifyFiles({ files: files() }, { ...trustBoth(), mirror });
      expect(r.crosscheck.find((c) => c.id === 'x.mirror[tw]')!.detail).toContain('ADR Ledger 分叉證據（區域總樹）');
      expect(r.verdict).toBe('inconsistent');
    });

    it('鏡像金鑰未釘選 → 鏡像不參與比對（未驗、非必要）；鏡像檔混入主輸入亦自動辨識', async () => {
      const r = await verifyFiles({ files: [...files(), { name: 'keys.json', json: keysDoc() }, { name: 'x.json', json: await sthDoc(3, 'ab'.repeat(32)) }] }, T());
      const x = r.crosscheck.find((c) => c.id === 'x.mirror[tw]')!;
      expect(x).toMatchObject({ status: 'unverified', reason: 'not_pinned', required: false });
      expect(r.verdict).toBe('consistent');
      expect(r.not_covered).toContain('crosscheck');
    });

    // spec 05 §4 v0.1.2：keys.json 另列日誌金鑰（purpose "log"）與 fingerprint 欄
    it('keys.json 含日誌金鑰：以 log 用途判定信任、不用來驗區域 STH；所載指紋與公鑰不符 → 鏡像檔問題', async () => {
      const keys = {
        format: 'adrl-mirror/1',
        keys: [
          { key_id: anchor.keyId, alg: 'Ed25519', public_key: toB64url(anchor.publicKey), fingerprint: anchorFp, purpose: 'region_sth' },
          { key_id: 'adrl-tw-demo', alg: 'Ed25519', public_key: toB64url(demo.logSigner.publicKey), fingerprint: demo.logKeyFingerprint, purpose: 'log' },
        ],
      };
      const mirror = [{ name: 'keys.json', json: keys }, { name: 'sth/000000000003.json', json: await sthDoc(3, regionRoot()) }];
      const r = await verifyFiles({ files: files() }, { ...trustBoth(), mirror });
      expect(r.crosscheck.find((c) => c.id === 'x.mirror[tw]')).toMatchObject({ status: 'pass' });
      expect(r.trust.keys.filter((k) => k.fingerprint === demo.logKeyFingerprint).map((k) => k.purpose)).toEqual(['log']);
      // 區域 STH 若以日誌金鑰簽（key_id 相同但用途是 log）→ 不採用
      const logOnly = { format: 'adrl-mirror/1', keys: [{ ...keys.keys[0]!, purpose: 'log' }] };
      const r2 = await verifyFiles({ files: files() }, { ...trustBoth(), mirror: [{ name: 'keys.json', json: logOnly }, { name: 's.json', json: await sthDoc(3, regionRoot()) }] });
      expect(r2.crosscheck.find((c) => c.id === 'x.mirror[tw]')).toMatchObject({ status: 'unverified' });
      const bad = { format: 'adrl-mirror/1', keys: [{ ...keys.keys[0]!, fingerprint: 'ab'.repeat(32) }] };
      const r3 = await verifyFiles({ files: files() }, { ...trustBoth(), mirror: [{ name: 'keys.json', json: bad }, { name: 's.json', json: await sthDoc(3, regionRoot()) }] });
      expect(r3.crosscheck.find((c) => c.id === 'x.mirror.input')!.detail).toContain('所載指紋與公鑰不符');
    });

    it('鏡像簽章被改 → ✗', async () => {
      const doc = await sthDoc(3, regionRoot());
      doc.region_sth.payload.timestamp = '2026-12-08T09:00:00.000Z';
      const r = await verifyFiles({ files: files() }, { ...trustBoth(), mirror: [{ name: 'keys.json', json: keysDoc() }, { name: 's.json', json: doc }] });
      expect(r.crosscheck.find((c) => c.id === 'x.mirror[tw]')!.detail).toContain('ADR Ledger 簽章無效');
    });
  });
});

describe('#5 重複鍵', () => {
  it('findDuplicateKeys：巢狀、陣列內、跳脫後相同之鍵', () => {
    expect(findDuplicateKeys('{"a":1,"b":{"c":1,"c":2},"d":[{"e":1,"e":2}]}')).toEqual(['b.c', 'd[0].e']);
    expect(findDuplicateKeys('{"a":1,"\\u0061":2}')).toEqual(['a']);
    expect(findDuplicateKeys('{"a":"x,}\\"]","b":[1,2,{"a":3}],"a2":null}')).toEqual([]);
    expect(findDuplicateKeys(' [ {} , [] , "s" , 1.5e3 , true ] ')).toEqual([]);
  });

  it('原文 record 同時有 amount "200" 與 "5000"（審查重現）→ 該檔 malformed、結論無法驗證、指出鍵名', async () => {
    const raw = JSON.stringify(demo.original('intent'));
    const at = raw.lastIndexOf('"amount":"5000"'); // record.amount（record.parameters.amount 在前）
    const text = `${raw.slice(0, at)}"amount":"200",${raw.slice(at)}`;
    expect((JSON.parse(text) as { record: { amount: string } }).record.amount).toBe('5000'); // JSON.parse 靜默取後者
    const parsed = parseJsonStrict(text);
    expect(parsed.duplicateKeys).toContain('record.amount');
    const fs = files().map((f) => (f.name === 'intent.original.json' ? { name: f.name, json: parsed.json, duplicateKeys: parsed.duplicateKeys } : f));
    const r = await verifyFiles({ files: fs }, T());
    expect(r.verdict).toBe('unverifiable');
    const c = r.items.find((i) => i.phase === 'intent')!.checks.find((x) => x.id === '0.original')!;
    expect(c.reason).toBe('malformed');
    expect(c.detail).toContain('JSON 含重複鍵：record.amount');
  });

  it('證明包含重複鍵 → 0.bundle malformed', async () => {
    const b = { name: 'intent.bundle.json', json: demo.bundle('intent'), duplicateKeys: ['entry.leaf_input.seq'] };
    const r = await verifyFiles({ files: [...files().filter((f) => f.name !== 'intent.bundle.json'), b] }, T());
    expect(r.verdict).toBe('unverifiable');
    expect(all(r).find((c) => c.id === '0.bundle' && c.status !== 'pass')!.detail).toContain('entry.leaf_input.seq');
  });
});

describe('#11 明文欄位雙向比對', () => {
  it('原文有、送件缺之明文欄位 → 1.fields ✗', async () => {
    // 送件紀錄刪掉 config_hash（ADR Ledger 端不知道有此欄）：重簽代理人與 ADR Ledger 簽章使單筆其餘檢查全過
    const b = clone(demo.bundle('intent'));
    const sub = b.entry.leaf_input.record as unknown as Record<string, unknown>;
    delete sub.config_hash;
    b.entry.leaf_input.submission_sig = (await signObject(demo.agentSigner, 'submission', sub)) as never;
    const r = await verifyFiles({ files: files({ 'intent.b': b }) }, T());
    const c = r.items.find((i) => i.phase === 'intent')!.checks.find((x) => x.id === '1.fields')!;
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('config_hash（原文有');
    expect(c.detail).toContain('送件缺');
  });
});

describe('#13 區域總樹 inclusion 索引須為非負整數', () => {
  for (const [label, v] of [['小數', 1.5], ['負數', -1], ['字串', '1']] as const) {
    it(`index ${label} → 5.region malformed（不當成通過）`, async () => {
      const b = clone(demo.bundle('intent'));
      (b.anchors[0]!.region_head.inclusion as Record<string, unknown>).index = v;
      const r = await verifyFiles({ files: files({ 'intent.b': b }) }, T());
      const c = find(r, '5.region').find((x) => x.status !== 'pass')!;
      expect(c.reason).toBe('malformed');
    });
  }
});

describe('證明書：ADR Ledger 簽章與保管鏈頭錨定', () => {
  let tsa: FakeTsa;
  beforeAll(() => {
    tsa = createFakeTsa();
  }, 60_000); // openssl RSA keygen + CA issuance: same budget as the other fake-TSA hooks
  afterAll(() => tsa?.cleanup());

  /** 建一份證明書：附 config／intent 證明包；保管鏈頭併入一棵區域總樹（區域根有假 TSA 時戳、regtest OTS）。 */
  async function makeCert(opts: { anchored?: boolean } = {}) {
    const recordedAt = '2026-12-08T02:10:00.000Z';
    const headHash = toHex(sha256(utf8('custody event 3')));
    const leaf = { spec: SPEC_ID, type: 'custody_head', log_id: LOG_ID, size: 4, head_hash: headHash, recorded_at: recordedAt };
    const region = new MemoryMerkleTree();
    region.append(canonicalize({ spec: SPEC_ID, type: 'log_head', log_id: 'lg_otherotherothera', tree_size: 10, root_hash: 'aa'.repeat(32), sth_timestamp: recordedAt }));
    region.append(canonicalize(leaf));
    const root = toHex(region.root());
    const tsr = tsa.reply(buildTimeStampReq(avFromHex(root), { nonce: Uint8Array.of(1, 2, 3, 4) }));
    const token = parseTimeStampResp(tsr).token!;
    const { file, submitNode } = newDetachedTimestamp(avFromHex(root), new Uint8Array(16).fill(0x33));
    const cal = addOp(addOp(submitNode, { kind: 'append', arg: utf8('cal') }), { kind: 'sha256' });
    cal.attestations.push({ kind: 'bitcoin', height: 910000 });
    const headers = mineRegtestChain(new Map([[910000, cal.msg]]), 910000, 6, Date.parse('2026-12-08T03:00:00Z') / 1000);
    const anchored = {
      leaf_input: leaf,
      leaf_hash: toHex(leafHash(canonicalize(leaf))),
      inclusion: { index: 1, tree_size: 2, audit_path: hexList(region.inclusionProof(1)) },
      region_root: root,
      timestamps: [{ tsa: 'demo', gen_time: recordedAt, token: toB64url(token), chain: parseTimeStampToken(token).certificates.map((c) => toB64url(c.der)) }],
      ots: { status: 'confirmed', ots: toB64url(serializeOts(file)), bitcoin_block_height: 910000, bitcoin_headers: headers },
    };
    const content = {
      subject: { tenant_id: 'tn_demodemodemodemo', log_id: LOG_ID, records: [] },
      bundles: (['config', 'intent'] as const).map((n) => ({ seq: demo.byName(n).entry.seq, file: `seq-${demo.byName(n).entry.seq}.bundle.json`, bundle: demo.bundle(n) })),
    };
    const payload: CertificatePayload = {
      spec: SPEC_ID,
      type: 'certificate',
      template: 'tw/0.1',
      certificate_id: 'ct_aaaaaaaaaaaaaaaa',
      content_hash: certificateContentHash(content),
      content,
      issuance: { issued_at: recordedAt, signer: { key_id: demo.logSigner.keyId, alg: 'Ed25519', fingerprint: demo.logKeyFingerprint } },
      custody: {
        events: [{ seq: 3, event_type: 'certificate_issued', event_hash: headHash }],
        head_after_issuance: { size: 4, head_hash: headHash },
        anchored_head: opts.anchored === false ? null : anchored,
      },
    };
    return { payload, signature: await signCertificate(demo.logSigner, payload) };
  }
  const certOpts = () => ({ ...T(), strict: true, extraTsaRoots: [tsa.caDer], bitcoinNetwork: 'regtest' as const });
  const withOriginals = (cert: unknown) => [
    { name: 'cert.json', json: cert },
    { name: 'config.original.json', json: demo.original('config') },
    { name: 'intent.original.json', json: demo.original('intent') },
  ];

  it('證明書＋原文（regtest、示範 TSA 根）→ 證明書簽章、保管鏈頭、區域根時戳、錨定全通過', async () => {
    const r = await verifyFiles({ files: withOriginals(await makeCert()) }, { ...certOpts(), blockHeaders: undefined });
    const c = r.certificates[0]!;
    expect(c.certificate_id).toBe('ct_aaaaaaaaaaaaaaaa');
    expect(c.checks.map((x) => [x.id, x.status])).toEqual([
      ['cert.format', 'pass'],
      ['cert.sig', 'pass'],
      ['cert.pin', 'pass'],
      ['custody.head', 'pass'],
      ['custody.tsa[0]', 'pass'],
      ['custody.ots', 'pass'],
    ]);
    expect(r.items.map((i) => i.label)).toEqual(['config #1', 'intent #3']);
    expect(r.items.every((i) => i.bundle_file?.startsWith('cert.json:seq-'))).toBe(true);
    // 附件證明包本身之錨定（示範 L3）用 regtest 區塊頭：未給 --block-headers 且證明包無快照 → 未驗；strict → 無法驗證
    expect(find(r, '5.ots').every((x) => x.status === 'unverified')).toBe(true);
    expect(r.verdict).toBe('unverifiable');
  });

  it('證明書內容被改 → cert.sig ✗', async () => {
    const cert = await makeCert();
    (cert.payload.content as Record<string, unknown>).subject = { log_id: LOG_ID, tenant_id: 'tn_other' };
    const r = await verifyFiles({ files: withOriginals(cert) }, certOpts());
    expect(r.certificates[0]!.checks.find((x) => x.id === 'cert.sig')!.detail).toContain('content_hash');
    expect(r.verdict).toBe('inconsistent');
  });

  it('保管鏈頭雜湊與調閱歷程不同 → custody.head ✗', async () => {
    const cert = await makeCert();
    const custody = cert.payload.custody as { events: Array<{ event_hash: string }> };
    custody.events[0]!.event_hash = '00'.repeat(32);
    (cert.payload.custody as Record<string, unknown>).head_after_issuance = { size: 5, head_hash: '11'.repeat(32) };
    cert.signature = await signCertificate(demo.logSigner, cert.payload);
    const r = await verifyFiles({ files: withOriginals(cert) }, certOpts());
    const h = r.certificates[0]!.checks.find((x) => x.id === 'custody.head')!;
    expect(h.status).toBe('fail');
    expect(h.detail).toContain('調閱歷程中第 3 筆事件之雜湊與已錨定之鏈頭不同');
  });

  it('保管鏈頭尚未錨定（null）→ 未驗；strict 時為必要', async () => {
    const r = await verifyFiles({ files: withOriginals(await makeCert({ anchored: false })) }, certOpts());
    expect(r.certificates[0]!.checks.find((x) => x.id === 'custody.head')).toMatchObject({ status: 'unverified', reason: 'not_provided', required: true });
  });

  it('證明書以偽造金鑰簽（附包同金鑰）→ cert.pin 未釘選、無法驗證', async () => {
    const cert = await makeCert();
    const forger = new SoftwareEd25519Signer(demo.logSigner.keyId, OTHER_SECRET);
    const content = cert.payload.content as { bundles: Array<{ bundle: ReturnType<DemoCase['bundle']> }> };
    for (const b of content.bundles) b.bundle = await forge(b.bundle, forger);
    cert.payload.content_hash = certificateContentHash(cert.payload.content);
    (cert.payload.issuance as { signer: { fingerprint: string } }).signer.fingerprint = keyFingerprint(forger.publicKey);
    cert.signature = await signCertificate(forger, cert.payload);
    const r = await verifyFiles({ files: withOriginals(cert) }, { ...certOpts(), trustedKeyFingerprints: [] });
    expect(r.certificates[0]!.checks.find((x) => x.id === 'cert.pin')).toMatchObject({ status: 'unverified', reason: 'not_pinned' });
    expect(r.verdict).toBe('unverifiable');
  });
});

describe('託管輸入', () => {
  it('收件人私鑰解密信封 → 原文包 → 與證明包驗證一致', async () => {
    const kp = generateEscrowKeyPair();
    const rec = demo.byName('intent');
    const env = await sealEscrow(fromB64url(kp.public_key), { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m });
    const key = parseEscrowKey(JSON.stringify({ type: 'adr-escrow-secret-key', alg: 'X25519', ...kp }));
    const orig = await openEscrowFile(key, { name: 'env.json', json: env });
    expect(orig.name).toBe('env.json（託管解密）');
    const r = await verifyFiles({ files: [orig, { name: 'intent.bundle.json', json: demo.bundle('intent') }] }, T());
    expect(r.verdict).toBe('consistent');
    expect(r.items[0]!.checks.find((c) => c.id === '1.hash')!.status).toBe('pass');
  });

  it('填充格式 adr-escrow/2 之信封同樣解密 → 驗證一致', async () => {
    const { sealEscrowPadded } = await import('../src/core.js');
    const kp = generateEscrowKeyPair();
    const rec = demo.byName('intent');
    const env = await sealEscrowPadded(fromB64url(kp.public_key), { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m });
    expect(env.escrow_format).toBe('adr-escrow/2');
    const orig = await openEscrowFile(fromB64url(kp.secret_key), { name: 'env2.json', json: env });
    const r = await verifyFiles({ files: [orig, { name: 'intent.bundle.json', json: demo.bundle('intent') }] }, T());
    expect(r.verdict).toBe('consistent');
  });

  it('他人私鑰 → 拋錯；信封含重複鍵 → 拋錯', async () => {
    const kp = generateEscrowKeyPair();
    const other = generateEscrowKeyPair();
    const rec = demo.byName('intent');
    const env = await sealEscrow(fromB64url(kp.public_key), { tenant_id: 'tn_demodemodemodemo', agent_id: 'ag_servicebotservic', record_hash: rec.record_hash, record: rec.full, record_secret: rec.m });
    await expect(openEscrowFile(fromB64url(other.secret_key), { name: 'e', json: env })).rejects.toThrow(/not to this key/);
    await expect(openEscrowFile(fromB64url(kp.secret_key), { name: 'e', json: env, duplicateKeys: ['ct'] })).rejects.toThrow(/重複鍵/);
    expect(() => parseEscrowKey('{"secret_key":"AA"}')).toThrow(/32 bytes/);
  });
});
