// 示範情境（config → intent → result）之快樂路徑與故障注入。

import { beforeAll, describe, expect, it } from 'vitest';
import { canonicalize, leafHash, signObject, SoftwareEd25519Signer, toB64url, toHex } from '../src/core.js';
import { verifyFiles, type CaseReport, type CheckResult } from '../src/verify.js';
import { readFileSync } from 'node:fs';
import { pemToDerList } from '../../../packages/anchor-verify/src/index.js';
import { SNAPSHOT_NOTE, REGTEST_LABEL, UnverifiedAnchorVerifier, UnverifiedTimestampVerifier, type ExternalVerifiers } from '../src/l2l3.js';
import { verdictExplanation, verdictHeadline } from '../src/format.js';
import { buildDemoCase, clone, DEMO_L2L3_DIR, OTHER_SECRET, type DemoCase } from './fixtures.js';

let demo: DemoCase;
beforeAll(async () => {
  demo = await buildDemoCase();
});

type N = 'config' | 'intent' | 'result';
const NAMES: N[] = ['config', 'intent', 'result'];

function files(over: Partial<Record<`${N}.o` | `${N}.b`, unknown>> = {}) {
  const out = [];
  for (const n of NAMES) {
    out.push({ name: `${n}.original.json`, json: `${n}.o` in over ? over[`${n}.o`] : demo.original(n) });
    out.push({ name: `${n}.bundle.json`, json: `${n}.b` in over ? over[`${n}.b`] : demo.bundle(n) });
  }
  return out.filter((f) => f.json !== undefined);
}

const all = (r: CaseReport): CheckResult[] => [...r.items.flatMap((i) => i.checks), ...r.chain];
const find = (r: CaseReport, id: string, label?: string) =>
  (label ? r.items.find((i) => i.label.startsWith(label))!.checks : all(r)).filter((c) => c.id === id || c.id.startsWith(id + '['));
const flipHex = (h: string) => (h[0] === 'f' ? 'e' : 'f') + h.slice(1);
const failed = (r: CaseReport) => all(r).filter((c) => c.status === 'fail');
/** 示範情境之 ADR Ledger 金鑰為 demo 金鑰：須以 --trust-key 明示信任 */
const T = () => ({ trustedKeyFingerprints: [demo.logKeyFingerprint] });

describe('快樂路徑', () => {
  it('預設（未給 --trust-key）：demo 金鑰不自動信任 → 3.pin 必要未驗、ADR Ledger 簽發組未驗、結論無法驗證', async () => {
    const r = await verifyFiles({ files: files() });
    expect(failed(r)).toEqual([]);
    expect(r.verdict).toBe('unverifiable');
    for (const it of r.items) {
      const pin = find(r, '3.pin', it.label)[0]!;
      expect(pin.status).toBe('unverified');
      expect(pin.reason).toBe('not_pinned');
      expect(pin.required).toBe(true);
      expect(pin.detail).toContain('示範（demo）金鑰');
      expect(it.groups.find((g) => g.group === 'signature')!.status).toBe('unverified');
    }
    expect(r.trust.keys).toEqual([expect.objectContaining({ key_id: 'adrl-tw-demo', state: 'demo_unconfirmed', demo: true })]);
    expect(r.trust.demo).toBe(false);
    expect(verdictHeadline(r)).toBe('結論：無法驗證');
    expect(verdictExplanation(r).join('\n')).toContain('未釘選 ADR Ledger 金鑰');
  });

  it('三段串接全部一致（--trust-key demo 指紋）；結論標示 demo 金鑰不具證據力；預設主網下時間點／錨定為未驗，不算通過', async () => {
    const r = await verifyFiles({ files: files() }, T());
    expect(failed(r)).toEqual([]);
    expect(r.verdict).toBe('consistent');
    expect(r.trust.demo).toBe(true);
    expect(verdictHeadline(r)).toBe('結論：一致（demo 金鑰，不具證據力）');
    expect(verdictExplanation(r)[0]).toContain('demo 金鑰，不具證據力');
    expect(r.items.map((i) => i.label)).toEqual(['config #1', 'intent #3', 'result #4']);
    for (const it of r.items) {
      const g = Object.fromEntries(it.groups.map((x) => [x.group, x.status]));
      expect(g).toEqual({ format: 'pass', record: 'pass', inclusion: 'pass', signature: 'pass', timestamp: 'unverified', anchor: 'unverified' });
      expect(find(r, '4.tsa', it.label)[0]!.reason).toBe('not_trusted');
      expect(find(r, '5.ots', it.label)[0]!.reason).toBe('needs_headers'); // 主網：須自備區塊頭
      expect(find(r, '5.region', it.label)[0]!.status).toBe('pass');
      expect(find(r, '2.consistency', it.label)[0]!.status).toBe('pass');
    }
    expect(r.not_covered).toEqual(['timestamp', 'anchor']);
    expect(r.chain.map((c) => [c.id, c.status])).toEqual([
      ['chain.intent[result#4]', 'pass'],
      ['chain.trace[result#4]', 'pass'],
      ['chain.config[intent#3]', 'pass'],
    ]);
  });

  it('--strict：時間點未驗 → 無法驗證', async () => {
    const r = await verifyFiles({ files: files() }, { strict: true, ...T() });
    expect(r.verdict).toBe('unverifiable');
  });

  it('主秘密 m 取代鹽亦可', async () => {
    const r = await verifyFiles({ files: files({ 'intent.o': demo.original('intent', 'm') }) }, T());
    expect(r.verdict).toBe('consistent');
    expect(r.items.find((i) => i.phase === 'intent')!.salt_source).toBe('m');
  });

  it('只有證明包（無原文）：ADR Ledger 端證據可驗，但結論為無法驗證', async () => {
    const r = await verifyFiles({ files: [{ name: 'b', json: demo.bundle('intent') }] });
    expect(failed(r)).toEqual([]);
    expect(find(r, '1.hash')[0]!.reason).toBe('not_provided');
    expect(find(r, '2.path')[0]!.status).toBe('pass');
    expect(r.verdict).toBe('unverifiable');
  });

  it('信任指紋釘選：正確 → 通過；錯誤 → 不一致', async () => {
    const ok = await verifyFiles({ files: files() }, { trustedKeyFingerprints: [demo.logKeyFingerprint.toUpperCase()] });
    expect(find(ok, '3.pin').every((c) => c.status === 'pass')).toBe(true);
    const bad = await verifyFiles({ files: files() }, { trustedKeyFingerprints: ['00'.repeat(32)] });
    expect(bad.verdict).toBe('inconsistent');
  });

  it('錨定元件實作注入後，時間點／錨定可為通過（介面可替換）', async () => {
    const seen: string[] = [];
    const ext: ExternalVerifiers = {
      timestamp: { id: 'fake', verify: async (i) => (seen.push(toHex(i.imprint)), { status: 'pass', reason: '', gen_time: '2026-12-08T02:00:44Z' }) },
      anchor: { id: 'fake', verify: async (i) => (seen.push(toHex(i.digest)), { status: 'pass', reason: '', bitcoin_block_height: 900000, block_time: '2026-12-08T03:00:00Z' }) },
    };
    const r = await verifyFiles({ files: files() }, { external: ext, strict: true, ...T() });
    expect(r.verdict).toBe('consistent');
    expect(r.not_covered).toEqual([]);
    expect(seen).toContain(demo.sth.payload.root_hash); // imprint = STH root
  });
});

describe('故障注入', () => {
  const expectInconsistent = (r: CaseReport, id: string) => {
    expect(r.verdict).toBe('inconsistent');
    expect(failed(r).some((c) => c.id === id || c.id.startsWith(id + '['))).toBe(true);
  };

  it('F1 原文改一字 → 1.hash 失敗', async () => {
    const o = clone(demo.original('intent')) as { record: { amount: string; parameters: { amount: string } } };
    o.record.amount = '5001';
    const r = await verifyFiles({ files: files({ 'intent.o': o }) });
    expectInconsistent(r, '1.hash');
    expect(find(r, '1.hash', 'intent')[0]!.detail).toContain('原文被改過');
  });

  it('F1b 原文改一個中文字 → 1.hash 失敗', async () => {
    const o = clone(demo.original('config')) as { record: { authorization_scope: { currency: string } } };
    o.record.authorization_scope.currency = 'TWE';
    expectInconsistent(await verifyFiles({ files: files({ 'config.o': o }) }), '1.hash');
  });

  it('F2 主秘密 m 錯 → 1.hash 失敗', async () => {
    const o = clone(demo.original('intent', 'm')) as { record_secret: string };
    o.record_secret = toB64url(new Uint8Array(32).fill(7));
    expectInconsistent(await verifyFiles({ files: files({ 'intent.o': o }) }), '1.hash');
  });

  it('F2b 鹽錯 → 1.hash 失敗', async () => {
    const o = clone(demo.original('result')) as { salt: string };
    o.salt = toB64url(new Uint8Array(32).fill(9));
    expectInconsistent(await verifyFiles({ files: files({ 'result.o': o }) }), '1.hash');
  });

  it('F3 證明路徑竄改 → 2.path 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.inclusion.audit_path[1] = flipHex(b.inclusion.audit_path[1]!);
    const r = await verifyFiles({ files: files({ 'intent.b': b }) });
    expectInconsistent(r, '2.path');
    expect(find(r, '2.path', 'intent')[0]!.detail).toContain('竄改');
  });

  it('F3b 證明路徑少一個節點 → 2.path 失敗', async () => {
    const b = clone(demo.bundle('config'));
    b.inclusion.audit_path.pop();
    expectInconsistent(await verifyFiles({ files: files({ 'config.b': b }) }), '2.path');
  });

  it('F4 STH 簽章錯 → 3.sth 失敗', async () => {
    const b = clone(demo.bundle('result'));
    const v = b.sth.signature.value;
    b.sth.signature.value = (v[0] === 'A' ? 'B' : 'A') + v.slice(1);
    expectInconsistent(await verifyFiles({ files: files({ 'result.b': b }) }), '3.sth');
  });

  it('F4b STH 換成他人金鑰簽的（重簽假根）→ 3.sth 失敗', async () => {
    const b = clone(demo.bundle('result'));
    const evil = new SoftwareEd25519Signer('adrl-tw-demo', OTHER_SECRET);
    b.sth.payload.root_hash = '00'.repeat(32);
    b.sth.signature = (await signObject(evil, 'sth', b.sth.payload)) as never;
    const r = await verifyFiles({ files: files({ 'result.b': b }) });
    expectInconsistent(r, '3.sth');
    expect(failed(r).map((c) => c.id)).toContain('2.path');
  });

  it('F4c 收據簽章錯 → 3.receipt 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.receipt.payload.received_at = '2026-12-08T09:00:00.000Z';
    expectInconsistent(await verifyFiles({ files: files({ 'intent.b': b }) }), '3.receipt');
  });

  it('F4d 日誌項目被改（ADR Ledger 端改 received_at）→ 2.leaf 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.entry.leaf_input.received_at = '2026-12-08T01:00:00.000Z';
    expectInconsistent(await verifyFiles({ files: files({ 'intent.b': b }) }), '2.leaf');
  });

  it('F4e 代理人簽章錯 → 1.agent_sig 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.keys.agent_key.public_key = toB64url(new SoftwareEd25519Signer('x', OTHER_SECRET).publicKey);
    expectInconsistent(await verifyFiles({ files: files({ 'intent.b': b }) }), '1.agent_sig');
  });

  it('F4f 一致性證明竄改 → 2.consistency 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.consistency[0]!.proof[0] = flipHex(b.consistency[0]!.proof[0]!);
    expectInconsistent(await verifyFiles({ files: files({ 'intent.b': b }) }), '2.consistency');
  });

  it('F4g 區域總樹包含竄改 → 5.region 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.anchors[0]!.region_head.region_root = '11'.repeat(32);
    expectInconsistent(await verifyFiles({ files: files({ 'intent.b': b }) }), '5.region');
  });

  it('F4h 時戳指向證明包外的 STH → 4.tsa 失敗', async () => {
    const b = clone(demo.bundle('intent'));
    b.timestamps[0]!.sth_tree_size = 999;
    expectInconsistent(await verifyFiles({ files: files({ 'intent.b': b }) }), '4.tsa');
  });

  for (const [path, del] of [
    ['inclusion', (b: Record<string, unknown>) => delete b.inclusion],
    ['sth.signature', (b: Record<string, any>) => delete b.sth.signature],
    ['keys.agent_key', (b: Record<string, any>) => delete b.keys.agent_key],
    ['entry.leaf_hash', (b: Record<string, any>) => delete b.entry.leaf_hash],
    ['entry.leaf_input.record.record_hash', (b: Record<string, any>) => delete b.entry.leaf_input.record.record_hash],
  ] as const) {
    it(`F5 證明包欄位缺漏（${path}）→ 無法驗證，指名缺漏欄位`, async () => {
      const b = clone(demo.bundle('intent')) as unknown as Record<string, unknown>;
      del(b as never);
      const r = await verifyFiles({ files: files({ 'intent.b': b }) });
      expect(r.verdict).toBe('unverifiable');
      const c = find(r, '0.bundle', 'intent')[0] ?? find(r, '0.bundle').find((x) => x.status !== 'pass')!;
      expect(c.reason).toBe('malformed');
      expect(c.detail).toContain(path);
    });
  }

  it('F5b 原文包缺鹽 → 無法驗證', async () => {
    const o = clone(demo.original('intent')) as Record<string, unknown>;
    delete o.salt;
    const r = await verifyFiles({ files: files({ 'intent.o': o }) });
    expect(r.verdict).toBe('unverifiable');
    expect(all(r).find((c) => c.id === '0.original' && c.status !== 'pass')!.detail).toContain('未提供該筆的鹽');
  });

  it('F6 證明包版本不符 → 無法驗證（unsupported）', async () => {
    const b = clone(demo.bundle('intent')) as unknown as Record<string, unknown>;
    b.spec = 'adr-ledger/0.2';
    const r = await verifyFiles({ files: files({ 'intent.b': b }) });
    expect(r.verdict).toBe('unverifiable');
    expect(all(r).find((c) => c.id === '0.bundle' && c.status !== 'pass')!.reason).toBe('unsupported');
  });

  it('F6b 原文包版本不符 → 無法驗證', async () => {
    const o = clone(demo.original('intent')) as Record<string, unknown>;
    o.spec = 'adr-ledger/9.9';
    const r = await verifyFiles({ files: files({ 'intent.o': o }) });
    expect(r.verdict).toBe('unverifiable');
    expect(all(r).find((c) => c.id === '0.original' && c.status !== 'pass')!.reason).toBe('unsupported');
  });

  it('F6c 原文的 schema_version 與送件不符 → 不一致', async () => {
    const o = clone(demo.original('intent')) as { record: Record<string, unknown> };
    o.record.schema_version = '0.2';
    const r = await verifyFiles({ files: files({ 'intent.o': o }) });
    expectInconsistent(r, '1.fields');
  });

  it('F7 config 原文被改（system_prompt_hash）→ 檢查 1 失敗、串接標前置未過', async () => {
    const fake = clone(demo.original('config')) as { record: Record<string, unknown> };
    // config 原文改了一字 → 該筆檢查 1 失敗；串接因原文不可信而標前置未過
    fake.record.system_prompt_hash = '99'.repeat(32);
    const r = await verifyFiles({ files: files({ 'config.o': fake }) });
    expect(r.verdict).toBe('inconsistent');
    expect(r.chain.find((c) => c.id.startsWith('chain.config'))!.status).toBe('unverified');
  });

  it('F7b intent 原文自身引用的 config_hash 不對（重算後雜湊自洽的偽造 intent）', async () => {
    const r = await verifyFiles({ files: await forgedIntent((rec) => (rec.config_hash = 'ab'.repeat(32))) });
    expect(r.chain.find((c) => c.id.startsWith('chain.config'))!.status).toBe('fail');
    expect(r.verdict).toBe('inconsistent');
  });

  it('F7c intent 的 policy_doc_hash 與 config 不同（雜湊自洽） → 串接失敗', async () => {
    const r = await verifyFiles({ files: await forgedIntent((rec) => (rec.policy_doc_hash = 'cd'.repeat(32))) });
    const c = r.chain.find((x) => x.id.startsWith('chain.config'))!;
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('policy_doc_hash');
  });

  it('F8 trace 不一致（result 原文的 trace_id 不同，雜湊自洽）→ 串接失敗', async () => {
    const r = await verifyFiles({ files: await forgedResult((rec) => (rec.trace_id = 'trace-other')) });
    const c = r.chain.find((x) => x.id.startsWith('chain.trace'))!;
    expect(c.status).toBe('fail');
    // 單筆檢查全過：只有串接抓得到
    expect(r.items.flatMap((i) => i.checks).filter((x) => x.status === 'fail')).toEqual([]);
    expect(r.verdict).toBe('inconsistent');
  });

  it('F9 intent_hash 指向錯誤 → 串接失敗', async () => {
    const r = await verifyFiles({ files: await forgedResult((rec) => (rec.intent_hash = '12'.repeat(32))) });
    expect(r.chain.find((x) => x.id.startsWith('chain.intent'))!.status).toBe('fail');
  });
});

// 以 demo 的金鑰重新簽出「內部自洽」但串接錯誤的一筆（模擬客戶端送件前就寫錯／造假），
// 確認串接檢查能抓到——單筆檢查 1–3 全過，只有串接不一致。
async function reissue(name: 'intent' | 'result', mutate: (rec: Record<string, unknown>) => void) {
  const { assembleBundle } = await import('../src/assemble.js');
  const { computeRecordHash, hexList, MemoryMerkleTree, SPEC_ID } = await import('../src/core.js');
  const d = demo;
  const recs = d.records.map((r) => ({ ...r, full: clone(r.full) }));
  const idx = recs.findIndex((r) => r.name === name);
  mutate(recs[idx]!.full);
  if (name === 'result' && 'intent_hash' in recs[idx]!.full === false) throw new Error();
  const tree = new MemoryMerkleTree();
  const entries = [];
  for (const [i, r] of recs.entries()) {
    const record_hash = computeRecordHash(r.full, r.salt);
    const sub = { ...(r.entry.record as unknown as Record<string, unknown>) };
    for (const k of Object.keys(sub)) if (k in r.full) sub[k] = r.full[k];
    sub.record_hash = record_hash;
    const entry = { ...r.entry, record: sub as never, submission_sig: await signObject(d.agentSigner, 'submission', sub) };
    tree.append(canonicalize(entry));
    const rp = { ...r.receipt.payload, record_hash, leaf_hash: toHex(leafHash(canonicalize(entry))) };
    entries.push({ i, r, entry, receipt: { payload: rp, signature: (await signObject(d.logSigner, 'receipt', rp)) as never } });
  }
  const size = d.sth.payload.tree_size;
  const sp = { ...d.sth.payload, root_hash: toHex(tree.root(size)) };
  const sth = { payload: sp, signature: (await signObject(d.logSigner, 'sth', sp)) as never };
  const out = [];
  for (const n of NAMES) {
    const e = entries.find((x) => x.r.name === n)!;
    out.push({ name: `${n}.original.json`, json: { spec: SPEC_ID, type: 'original', record: e.r.full, salt: toB64url(e.r.salt) } });
    out.push({
      name: `${n}.bundle.json`,
      json: assembleBundle({
        created_at: '2026-12-08T03:00:00.000Z',
        region: 'tw',
        entry: e.entry,
        receipt: e.receipt,
        sth,
        audit_path: hexList(tree.inclusionProof(e.entry.seq, size)),
        a_log_keys: [{ key_id: d.logSigner.keyId, alg: 'Ed25519', public_key: toB64url(d.logSigner.publicKey) }],
        agent_key: { key_id: d.agentSigner.keyId, alg: 'Ed25519', public_key: toB64url(d.agentSigner.publicKey) },
      }),
    });
  }
  return out;
}
const forgedIntent = (m: (rec: Record<string, unknown>) => void) => reissue('intent', m);
const forgedResult = (m: (rec: Record<string, unknown>) => void) => reissue('result', m);

describe('配對', () => {
  it('原文被改一字時仍能依明文欄位配上對應證明包（報不一致而非缺證明包）', async () => {
    const o = clone(demo.original('intent')) as { record: { trace_id: string } };
    o.record.trace_id = 'trace-7f3a-0002';
    const fs = files({ 'intent.o': o }).reverse();
    const r = await verifyFiles({ files: fs });
    expect(r.items).toHaveLength(3);
    expect(r.items.every((i) => i.original_file && i.bundle_file)).toBe(true);
  });

  it('無法辨識之檔案列入 ignored_inputs', async () => {
    const r = await verifyFiles({ files: [...files(), { name: 'x.json', json: { hello: 1 } }] }, T());
    expect(r.ignored_inputs).toEqual([{ name: 'x.json', reason: expect.any(String) }]);
    expect(r.verdict).toBe('consistent');
  });
});

describe('L2／L3（錨定元件驗證函式，12-08 接上）', () => {
  const demoRoot = () => pemToDerList(readFileSync(DEMO_L2L3_DIR + 'demo-tsa-root.crt', 'utf8'));
  const headers = (): Record<number, string> => JSON.parse(readFileSync(DEMO_L2L3_DIR + 'block-headers.regtest.json', 'utf8'));
  const demoOpts = () => ({ strict: true, extraTsaRoots: demoRoot(), blockHeaders: headers(), bitcoinNetwork: 'regtest' as const, ...T() });
  const withIntent = (mut: (b: ReturnType<DemoCase['bundle']>) => void) => {
    const b = clone(demo.bundle('intent'));
    mut(b);
    return files({ 'intent.b': b });
  };

  it('預設外部驗證器為錨定元件實作（內建根、主網），報告記錄網路', async () => {
    const r = await verifyFiles({ files: files() }, T());
    expect(r.verifier.external).toEqual({ timestamp: 'adrl-rfc3161/0.1', anchor: 'adrl-ots/0.1' });
    expect(r.verifier.bitcoin_network).toBe('mainnet');
    expect(r.verifier.extra_tsa_roots).toEqual([]);
    expect(verdictHeadline(r)).toBe('結論：一致（demo 金鑰，不具證據力）');
  });

  it('stub 仍可注入：理由為「驗證函式未接上」', async () => {
    const r = await verifyFiles({ files: files() }, { external: { timestamp: new UnverifiedTimestampVerifier(), anchor: new UnverifiedAnchorVerifier() } });
    expect(find(r, '4.tsa')[0]!.reason).toBe('stub');
    expect(find(r, '5.ots')[0]!.reason).toBe('stub');
  });

  it('示範根＋regtest 區塊頭＋strict → 一致；時間點、錨定全通過；結論標示不具證據力', async () => {
    const r = await verifyFiles({ files: files() }, demoOpts());
    expect(failed(r)).toEqual([]);
    expect(r.verdict).toBe('consistent');
    expect(r.not_covered).toEqual([]);
    expect(find(r, '4.tsa').every((c) => c.status === 'pass')).toBe(true);
    expect(find(r, '5.ots').every((c) => c.status === 'pass')).toBe(true);
    expect(r.verifier.bitcoin_network).toBe('regtest');
    expect(r.verifier.extra_tsa_roots).toHaveLength(1);
    expect(verdictHeadline(r)).toBe(`結論：一致（demo 金鑰，不具證據力；${REGTEST_LABEL}）`);
    expect(verdictExplanation(r).join('\n')).toContain(REGTEST_LABEL);
  });

  it('只給示範根（主網）→ 時間點通過、錨定未驗；strict → 無法驗證', async () => {
    const r = await verifyFiles({ files: files() }, { strict: true, extraTsaRoots: demoRoot(), ...T() });
    expect(find(r, '4.tsa').every((c) => c.status === 'pass')).toBe(true);
    expect(find(r, '5.ots').every((c) => c.status === 'unverified' && c.reason === 'needs_headers')).toBe(true);
    expect(r.verdict).toBe('unverifiable');
  });

  it('主網下給 regtest 區塊頭：不採用、報未驗（不誤判為竄改）', async () => {
    const r = await verifyFiles({ files: files() }, { blockHeaders: headers(), ...T() });
    const o = find(r, '5.ots')[0]!;
    expect(o.status).toBe('unverified');
    expect(o.detail).toContain('使用者所給區塊頭未採用');
    expect(r.verdict).toBe('consistent'); // 非 strict：錨定不計入
  });

  it('時戳倒填（genTime 改早）→ 4.tsa 失敗', async () => {
    const tb = JSON.parse(readFileSync(new URL('../examples/tampered/intent.bundle.timestamp-tampered.json', import.meta.url), 'utf8'));
    const r = await verifyFiles({ files: files({ 'intent.b': tb }) }, demoOpts());
    expect(r.verdict).toBe('inconsistent');
    expect(find(r, '4.tsa', 'intent')[0]!.status).toBe('fail');
    expect(find(r, '4.tsa', 'intent')[0]!.detail).toContain('疑遭竄改');
  });

  it('.ots 竄改 → 5.ots 失敗', async () => {
    const f = withIntent((b) => {
      const o = b.anchors[0]!.ots;
      b.anchors[0]!.ots = o.slice(0, 80) + (o[80] === 'A' ? 'B' : 'A') + o.slice(81);
    });
    const r = await verifyFiles({ files: f }, demoOpts());
    expect(r.verdict).toBe('inconsistent');
    expect(find(r, '5.ots', 'intent')[0]!.status).toBe('fail');
  });

  it('證明包附區塊頭快照（regtest）：未給 --block-headers 時採用，標示「取自證明包」', async () => {
    const f = withIntent((b) => {
      (b.anchors[0] as Record<string, unknown>).bitcoin_headers = headers();
    });
    const { blockHeaders: _omit, ...opts } = demoOpts();
    const r = await verifyFiles({ files: f }, opts);
    const o = find(r, '5.ots', 'intent')[0]!;
    expect(o.status).toBe('pass');
    expect(o.detail).toContain(SNAPSHOT_NOTE);
    expect(verdictExplanation(r).join('\n')).toContain(SNAPSHOT_NOTE);
    // config／result 證明包無快照 → 未驗；strict → 無法驗證
    expect(find(r, '5.ots', 'config')[0]!.status).toBe('unverified');
  });

  it('主網：證明包快照（regtest 區塊頭）連不回內建檢查點 → 未驗「須自備區塊頭」', async () => {
    const f = withIntent((b) => {
      (b.anchors[0] as Record<string, unknown>).bitcoin_headers = headers();
    });
    const r = await verifyFiles({ files: f }, { extraTsaRoots: demoRoot(), ...T() });
    const o = find(r, '5.ots', 'intent')[0]!;
    expect(o.status).toBe('unverified');
    expect(o.reason).toBe('needs_headers');
    expect(o.detail).toContain('主網之證明包區塊頭快照須一路連回驗證器內建之難度期檢查點');
    expect(verdictExplanation(r).join('\n')).toContain('主網錨定須自備比特幣區塊頭');
  });

  it('快照不足 6 確認 → 不採用、未驗', async () => {
    const f = withIntent((b) => {
      const h = headers();
      delete h[900005];
      (b.anchors[0] as Record<string, unknown>).bitcoin_headers = h;
    });
    const { blockHeaders: _omit, ...opts } = demoOpts();
    const o = find(await verifyFiles({ files: f }, opts), '5.ots', 'intent')[0]!;
    expect(o.status).toBe('unverified');
    expect(o.detail).toContain('6 個相連區塊頭');
  });

  it('使用者所給區塊頭優先於快照', async () => {
    const f = withIntent((b) => {
      (b.anchors[0] as Record<string, unknown>).bitcoin_headers = { 900000: '00'.repeat(80) };
    });
    const o = find(await verifyFiles({ files: f }, demoOpts()), '5.ots', 'intent')[0]!;
    expect(o.status).toBe('pass');
    expect(o.detail).not.toContain(SNAPSHOT_NOTE);
  });
});
