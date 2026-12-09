// 示範情境（AI 客服誤發購物金）的確定性測試資料：在記憶體中建一條日誌，產出
// config／intent／result 三筆之原文包與證明包。金鑰、主秘密、時間皆固定，輸出可重現。
//
// timestamps／anchors 取自錨定元件之示範產物 test/l2l3-demo/anchors.json：
// 本地 openssl 假 TSA 之 RFC 3161 符記（根憑證 demo-tsa-root.crt，私鑰已銷毀）與對 regtest
// 區塊頭之 .ots。僅供示範，不具證據力；預設設定（內建根、主網）下兩者皆報「未驗」。
// 證明包不附 bitcoin_headers 快照（區塊頭另以 --block-headers 提供）。
//
// 本檔之 STH 或區域總樹根若變動，須先重產錨定元件產物：
//   （由 ADR Ledger 錨定服務重產；本 repo 只附副本 test/l2l3-demo/）
// （環境變數讓本檔暫用佔位位元組，以免與舊產物比對失敗擋住重產）。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  computeRecordHash,
  deriveSalt,
  canonicalize,
  hexList,
  leafHash,
  MemoryMerkleTree,
  signObject,
  SoftwareEd25519Signer,
  SPEC_ID,
  sha256,
  toB64url,
  toHex,
  utf8,
  ZERO_HASH,
  type LogEntry,
  type Receipt,
  type Sth,
  type ReceiptPayload,
  type SthPayload,
} from '../src/core.js';
import { assembleBundle, type ProofBundle } from '../src/assemble.js';
import { plaintextFieldsOf } from '../src/verify.js';
import type { RegionHead } from '../src/l2l3.js';

export const LOG_SECRET = sha256(utf8('adr-ledger demo log key'));
export const AGENT_SECRET = sha256(utf8('adr-ledger demo agent key'));
export const OTHER_SECRET = sha256(utf8('someone else'));

export const TENANT = 'tn_demodemodemodemo';
export const DEPLOYER = 'dp_shopshopshopshop';
export const VENDOR = 'vd_aivendoraivendor';
export const AGENT = 'ag_servicebotservic';
export const AGENT_KEY_ID = 'ak_servicebotkeyaaa';
export const LOG_ID = 'lg_demologdemologdd';
export const LOG_KEY_ID = 'adrl-tw-demo';

export const DEMO_L2L3_DIR = fileURLToPath(new URL('./l2l3-demo/', import.meta.url));

interface DemoL2L3 {
  sth: { tree_size: number; root_hash: string };
  timestamp: { sth_tree_size: number; tsa: string; token: string; chain: string[] };
  anchor: { region_root: string; ots: string; bitcoin_block_height: number; network: string };
  block_headers: Record<string, string>;
}

/** 錨定元件示範產物；STH 或區域總樹根與本檔不符即拋錯（除非 ADRL_DEMO_L2L3=placeholder）。 */
function demoL2L3(sthRoot: string, regionRoot: string): DemoL2L3 | undefined {
  if (process.env.ADRL_DEMO_L2L3 === 'placeholder') return undefined;
  const a = JSON.parse(readFileSync(DEMO_L2L3_DIR + 'anchors.json', 'utf8')) as DemoL2L3;
  if (a.sth.root_hash !== sthRoot || a.anchor.region_root !== regionRoot) {
    throw new Error('test/l2l3-demo/anchors.json 與示範情境之 STH／區域總樹根不符：請依 test/fixtures.ts 檔首說明重產');
  }
  return a;
}

const T0 = Date.parse('2026-12-08T02:00:00.000Z');
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

export function masterSecret(i: number): Uint8Array {
  return sha256(utf8(`demo record secret ${i}`));
}

export interface DemoRecord {
  name: 'config' | 'intent' | 'result' | 'heartbeat';
  full: Record<string, unknown>;
  m: Uint8Array;
  salt: Uint8Array;
  record_hash: string;
  entry: LogEntry;
  receipt: Receipt;
}

export interface DemoCase {
  records: DemoRecord[];
  byName: (n: 'config' | 'intent' | 'result') => DemoRecord;
  bundle: (n: 'config' | 'intent' | 'result') => ProofBundle;
  original: (n: 'config' | 'intent' | 'result', mode?: 'salt' | 'm') => Record<string, unknown>;
  logSigner: SoftwareEd25519Signer;
  agentSigner: SoftwareEd25519Signer;
  sth: Sth;
  laterSth: Sth;
  tree: MemoryMerkleTree;
  logKeyFingerprint: string;
}

const common = {
  schema_version: '0.1',
  canonicalization: 'jcs-1/nfc',
  tenant_id: TENANT,
  vendor_id: VENDOR,
  deployer_id: DEPLOYER,
  agent_id: AGENT,
  home_region: 'tw',
  sdk_version: 'ts/0.1.0',
};

const SYSTEM_PROMPT_HASH = toHex(sha256(utf8('system prompt v12: 客服代理人；購物金單筆上限 NT$200')));
const POLICY_DOC_HASH = toHex(sha256(utf8('購物金發放政策 2026-11 版')));
const TOOL_MANIFEST_HASH = toHex(sha256(utf8('tools: lookup_order, issue_store_credit, send_email')));
const CAPTURE_POLICY_HASH = toHex(sha256(utf8('capture policy: full payload, no personal data plaintext')));

/** 送件紀錄＝該 phase 之明文欄位（同 SDK plaintextFields；審查 起驗證器雙向比對，原文有者送件必須有）。 */
function plaintextOf(full: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set(plaintextFieldsOf(String(full.phase)));
  return Object.fromEntries(Object.entries(full).filter(([k]) => allowed.has(k)));
}

export async function buildDemoCase(): Promise<DemoCase> {
  const logSigner = new SoftwareEd25519Signer(LOG_KEY_ID, LOG_SECRET);
  const agentSigner = new SoftwareEd25519Signer(AGENT_KEY_ID, AGENT_SECRET);
  const tree = new MemoryMerkleTree();
  const records: DemoRecord[] = [];
  let prev = ZERO_HASH;
  let sec = 0;

  async function append(name: DemoRecord['name'], fields: Record<string, unknown>) {
    const i = records.length;
    const full: Record<string, unknown> = { ...common, ...fields, client_time: at(sec), prev_hash: prev };
    const m = masterSecret(i);
    const salt = deriveSalt(m);
    const record_hash = computeRecordHash(full, salt);
    const sub = { ...plaintextOf(full), record_hash };
    const entry: LogEntry = {
      spec: SPEC_ID,
      log_id: LOG_ID,
      seq: tree.treeSize,
      received_at: at(sec + 0.2),
      record: sub as never,
      submission_sig: await signObject(agentSigner, 'submission', sub),
    };
    const lh = tree.append(canonicalize(entry));
    const payload: ReceiptPayload = {
      spec: SPEC_ID,
      type: 'receipt',
      log_id: LOG_ID,
      seq: entry.seq,
      tree_size: entry.seq + 1,
      leaf_hash: toHex(lh),
      record_hash,
      agent_id: AGENT,
      signer_key_id: AGENT_KEY_ID,
      received_at: entry.received_at,
      mmd_seconds: 10,
      chain: { prev: i === 0 ? 'genesis' : 'found', fork: false },
      mirrors: [],
    };
    const receipt: Receipt = { payload, signature: await signObject(logSigner, 'receipt', payload) as Receipt['signature'] };
    records.push({ name, full, m, salt, record_hash, entry, receipt });
    prev = record_hash;
    sec += 7;
  }

  await append('heartbeat', { phase: 'heartbeat', records_since_last: 0, queue_depth: 0, agent_uptime: 60 });
  await append('config', {
    phase: 'config',
    tool_manifest_hash: TOOL_MANIFEST_HASH,
    capture_policy_hash: CAPTURE_POLICY_HASH,
    model_provider: 'example',
    model_id: 'example-model',
    model_version: '2026-10',
    system_prompt_hash: SYSTEM_PROMPT_HASH,
    policy_doc_hash: POLICY_DOC_HASH,
    authorization_scope: { store_credit_max: '200', currency: 'TWD' },
    ext: { config_version: 'v12' },
  });
  await append('heartbeat', { phase: 'heartbeat', records_since_last: 1, queue_depth: 0, agent_uptime: 120 });
  const configHash = records[1]!.record_hash;
  await append('intent', {
    phase: 'intent',
    action_class: 'payment',
    risk_tier: 2,
    human_in_loop: 'none',
    approval_kind: 'none',
    tool_manifest_hash: TOOL_MANIFEST_HASH,
    config_hash: configHash,
    system_prompt_hash: SYSTEM_PROMPT_HASH,
    policy_doc_hash: POLICY_DOC_HASH,
    input_summary_hash: toHex(sha256(utf8('使用者：我的訂單延遲了，可以補償嗎？'))),
    tool_name: 'issue_store_credit',
    parameters: { customer_ref: 'C-1029', amount: '5000', currency: 'TWD' },
    amount: '5000',
    currency: 'TWD',
    counterparty: 'C-1029',
    trace_id: 'trace-7f3a-0001',
    session_id: 'sess-20261208-0042',
  });
  const intentHash = records[3]!.record_hash;
  await append('result', {
    phase: 'result',
    action_class: 'payment',
    intent_hash: intentHash,
    result_status: 'success',
    result_payload_hash: toHex(sha256(utf8('{"credit_id":"SC-88123","amount":"5000"}'))),
    trace_id: 'trace-7f3a-0001',
    session_id: 'sess-20261208-0042',
  });
  await append('heartbeat', { phase: 'heartbeat', records_since_last: 2, queue_depth: 0, agent_uptime: 180 });

  const signSth = async (size: number, ts: string): Promise<Sth> => {
    const payload: SthPayload = { spec: SPEC_ID, type: 'sth', log_id: LOG_ID, tree_size: size, root_hash: toHex(tree.root(size)), timestamp: ts };
    return { payload, signature: (await signObject(logSigner, 'sth', payload)) as Sth['signature'] };
  };
  const sth = await signSth(tree.treeSize, at(sec));
  // more traffic, then a later STH
  for (let k = 0; k < 3; k++) await append('heartbeat', { phase: 'heartbeat', records_since_last: 0, queue_depth: 0, agent_uptime: 240 + 60 * k });
  const laterSth = await signSth(tree.treeSize, at(sec + 1));

  // region tree: log heads of three tenants; ours is index 1
  const ourHead = { spec: SPEC_ID, type: 'log_head', log_id: LOG_ID, tree_size: laterSth.payload.tree_size, root_hash: laterSth.payload.root_hash, sth_timestamp: laterSth.payload.timestamp };
  const region = new MemoryMerkleTree();
  region.append(canonicalize({ spec: SPEC_ID, type: 'log_head', log_id: 'lg_otherotherothera', tree_size: 10, root_hash: 'aa'.repeat(32), sth_timestamp: at(100) }));
  region.append(canonicalize(ourHead));
  region.append(canonicalize({ spec: SPEC_ID, type: 'log_head', log_id: 'lg_otherotherotherb', tree_size: 4, root_hash: 'bb'.repeat(32), sth_timestamp: at(100) }));
  const regionHead: RegionHead = {
    leaf_input: ourHead as RegionHead['leaf_input'],
    leaf_hash: toHex(leafHash(canonicalize(ourHead))),
    inclusion: { index: 1, tree_size: 3, audit_path: hexList(region.inclusionProof(1)) },
    region_root: toHex(region.root()),
  };

  const l2l3 = demoL2L3(sth.payload.root_hash, regionHead.region_root);
  const byName = (n: 'config' | 'intent' | 'result') => records.find((r) => r.name === n)!;
  const bundle = (n: 'config' | 'intent' | 'result'): ProofBundle => {
    const r = byName(n);
    return assembleBundle({
      created_at: at(sec + 3600),
      region: 'tw',
      entry: r.entry,
      receipt: r.receipt,
      sth,
      audit_path: hexList(tree.inclusionProof(r.entry.seq, sth.payload.tree_size)),
      consistency: [
        {
          first: sth.payload.tree_size,
          second: laterSth.payload.tree_size,
          proof: hexList(tree.consistencyProof(sth.payload.tree_size, laterSth.payload.tree_size)),
          sth: laterSth,
        },
      ],
      timestamps: [
        l2l3
          ? { ...l2l3.timestamp }
          : { sth_tree_size: sth.payload.tree_size, tsa: 'demo-placeholder', token: toB64url(utf8('DEMO-PLACEHOLDER-TSA-TOKEN')), chain: [] },
      ],
      anchors: [
        {
          kind: 'opentimestamps',
          region_head: regionHead,
          ots: l2l3 ? l2l3.anchor.ots : toB64url(utf8('DEMO-PLACEHOLDER-OTS')),
          bitcoin_block_height: l2l3 ? l2l3.anchor.bitcoin_block_height : 0,
        },
      ],
      a_log_keys: [
        { key_id: LOG_KEY_ID, alg: 'Ed25519', public_key: toB64url(logSigner.publicKey), not_before: '2026-01-01T00:00:00.000Z', not_after: '2027-12-31T23:59:59.999Z' },
      ],
      agent_key: { key_id: AGENT_KEY_ID, alg: 'Ed25519', public_key: toB64url(agentSigner.publicKey) },
    });
  };
  const original = (n: 'config' | 'intent' | 'result', mode: 'salt' | 'm' = 'salt') => {
    const r = byName(n);
    return mode === 'salt'
      ? { spec: SPEC_ID, type: 'original', record: r.full, salt: toB64url(r.salt) }
      : { spec: SPEC_ID, type: 'original', record: r.full, record_secret: toB64url(r.m) };
  };
  return {
    records,
    byName,
    bundle,
    original,
    logSigner,
    agentSigner,
    sth,
    laterSth,
    tree,
    logKeyFingerprint: toHex(sha256(logSigner.publicKey)),
  };
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
