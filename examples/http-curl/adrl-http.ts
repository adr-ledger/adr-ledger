// 純 HTTP 範例的小工具：只做「本地」那一半（組紀錄、算加鹽雜湊、代理人簽章、組證明包），送件與取證明一律由 curl 打 REST API。
// 讓沒有官方 SDK 的語言照著實作：每一步對應規格 01（紀錄與 record_hash）、02（信封與簽章）、04（原文包與證明包）。
//
//   npx tsx examples/http-curl/adrl-http.ts field  <adrl-dev.json> <鍵>              # 印出 baseUrl／apiToken／logId…
//   npx tsx examples/http-curl/adrl-http.ts sign   <adrl-dev.json> <資料夾> config|intent|result
//        → <資料夾>/<n>-<phase>.envelope.json（POST 本文）、<n>-<phase>.original.json（原文包：完整紀錄＋鹽）
//   npx tsx examples/http-curl/adrl-http.ts bundle <adrl-dev.json> <資料夾> <n>-<phase>
//        讀 curl 取回的 .entry.json、.proof.json 與 keys.json → <n>-<phase>.bundle.json（證明包）
//
// 鏈頭（prev_hash）、最新設定與 intent 存在 <資料夾>/state.json。真實環境請像 SDK 一樣把完整紀錄與每筆主秘密 m
// 在送件「前」原子寫入你自己的資料庫（m 遺失＝該筆無法驗證）；本範例為求精簡只寫檔案。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CANONICALIZATION,
  SoftwareEd25519Signer,
  SPEC_ID,
  ZERO_HASH,
  computeRecordHash,
  deriveSalt,
  fromB64url,
  newRecordSecret,
  sha256Hex,
  signObject,
  toB64url,
  toolManifestHash,
  utf8,
  canonicalize,
} from '@adr-ledger/core';
import { assembleBundle } from '../../tools/verifier/src/assemble.js';
import type { DevConfig } from '../dev-ledger/dev-ledger.js';

const SDK_VERSION = 'http-example/0.1.0';
const TOOLS = [{ name: 'send_email', description: '寄送通知信' }];
const CAPTURE_POLICY = { record: 'all_tools' };

interface State {
  n: number;
  prev_hash: string;
  config_hash?: string;
  intent?: { record_hash: string; name: string; trace_id: string };
}

const [cmd, cfgPath, a3, a4] = process.argv.slice(2);
if (!cmd || !cfgPath) {
  console.error('用法見檔頭註解');
  process.exit(64);
}
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as DevConfig;
const agent = cfg.httpAgent;
const signer = new SoftwareEd25519Signer(agent.keyId, fromB64url(agent.secretKey));
/** 雜湊欄位的值：字串取 UTF-8、其他取 JCS(NFC) 後 SHA-256（同 SDK contentHash）。 */
const contentHash = (v: unknown) => sha256Hex(typeof v === 'string' ? utf8(v) : canonicalize(v));

if (cmd === 'field') {
  const v = a3 === 'agentId' ? agent.agentId : (cfg as unknown as Record<string, unknown>)[a3!];
  if (v === undefined) throw new Error(`未知欄位 ${a3}`);
  process.stdout.write(String(v));
} else if (cmd === 'sign') {
  const dir = a3!;
  const phase = a4 as 'config' | 'intent' | 'result';
  const statePath = join(dir, 'state.json');
  const st: State = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { n: 0, prev_hash: ZERO_HASH };
  // 1. 明文欄位（ADR Ledger 看得到；只有列舉值、代碼、雜湊）——規格 01 §2.1
  const common = {
    schema_version: '0.1',
    canonicalization: CANONICALIZATION,
    tenant_id: cfg.tenantId,
    agent_id: agent.agentId,
    phase,
    home_region: cfg.homeRegion,
    client_time: new Date().toISOString(),
    prev_hash: st.prev_hash,
    sdk_version: SDK_VERSION,
  };
  const manifestHash = toolManifestHash({ tools: TOOLS } as unknown as Parameters<typeof toolManifestHash>[0]); // 工具依 name 排序 → JCS(NFC) → SHA-256（規格 05 §3），可與後台登錄的工具清單比對
  const captureHash = contentHash(CAPTURE_POLICY);
  let full: Record<string, unknown>;
  if (phase === 'config') {
    full = { ...common, tool_manifest_hash: manifestHash, capture_policy_hash: captureHash, model_provider: 'example', model_id: 'scripted-model', system_prompt_hash: contentHash('你是網路商店的 AI 客服。') };
  } else if (phase === 'intent') {
    if (!st.config_hash) throw new Error('先送 config');
    full = {
      ...common,
      action_class: 'send_message',
      risk_tier: 1,
      human_in_loop: 'none',
      approval_kind: 'none',
      tool_manifest_hash: manifestHash,
      capture_policy_hash: captureHash,
      config_hash: st.config_hash,
      // 2. 雜湊欄位（只在完整紀錄；ADR Ledger 拿不到）——規格 01 §2.2
      tool_name: 'send_email',
      parameters: { to: 'customer-123', template: 'shipping_delay_apology' },
      trace_id: 'curl-trace-001',
      system_prompt_hash: contentHash('你是網路商店的 AI 客服。'),
    };
  } else if (phase === 'result') {
    if (!st.intent) throw new Error('先送 intent');
    const receipt = JSON.parse(readFileSync(join(dir, `${st.intent.name}.receipt.json`), 'utf8'));
    full = {
      ...common,
      action_class: 'send_message',
      intent_hash: st.intent.record_hash,
      intent_seq: receipt.receipt.payload.seq, // intent 的收據 seq（已知時帶）
      config_hash: st.config_hash,
      result_status: 'success',
      result_payload_hash: contentHash({ message_id: 'msg-001' }),
      trace_id: st.intent.trace_id,
    };
  } else throw new Error(`phase 須為 config|intent|result：${phase}`);
  // 3. 每筆主秘密 m（32 bytes）→ 鹽 → record_hash = SHA-256(JCS(NFC(完整紀錄)) ‖ 鹽)
  const m = newRecordSecret();
  const salt = deriveSalt(m);
  const recordHash = computeRecordHash(full, salt);
  // 4. 送件紀錄＝完整紀錄中的明文欄位＋record_hash；代理人簽章（網域分隔 "adr-ledger/0.1/submission\n"）
  const PLAIN = new Set(Object.keys(common).concat(['action_class', 'risk_tier', 'human_in_loop', 'approval_kind', 'tool_manifest_hash', 'capture_policy_hash', 'config_hash', 'intent_hash', 'intent_seq']));
  const record = Object.fromEntries(Object.entries(full).filter(([k]) => PLAIN.has(k)));
  record.record_hash = recordHash;
  const signature = await signObject(signer, 'submission', record);
  const name = `${++st.n}-${phase}`;
  writeFileSync(join(dir, `${name}.envelope.json`), JSON.stringify({ record, signature }, null, 2) + '\n');
  writeFileSync(join(dir, `${name}.original.json`), JSON.stringify({ spec: SPEC_ID, type: 'original', record: full, salt: toB64url(salt) }, null, 2) + '\n', { mode: 0o600 });
  st.prev_hash = recordHash;
  if (phase === 'config') st.config_hash = recordHash;
  if (phase === 'intent') st.intent = { record_hash: recordHash, name, trace_id: full.trace_id as string };
  writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n');
  process.stdout.write(name);
} else if (cmd === 'bundle') {
  const dir = a3!;
  const name = a4!;
  const entry = JSON.parse(readFileSync(join(dir, `${name}.entry.json`), 'utf8'));
  const proof = JSON.parse(readFileSync(join(dir, `${name}.proof.json`), 'utf8'));
  const keys = JSON.parse(readFileSync(join(dir, 'keys.json'), 'utf8'));
  const bundle = assembleBundle({
    created_at: new Date().toISOString(),
    region: cfg.homeRegion,
    entry: entry.leaf_input,
    receipt: entry.receipt,
    sth: proof.sth,
    audit_path: proof.audit_path,
    a_log_keys: keys.keys.map((k: { key_id: string; public_key: string }) => ({ key_id: k.key_id, alg: 'Ed25519', public_key: k.public_key })),
    agent_key: { key_id: agent.keyId, alg: 'Ed25519', public_key: toB64url(signer.publicKey) },
  });
  writeFileSync(join(dir, `${name}.bundle.json`), JSON.stringify(bundle, null, 2) + '\n');
  process.stdout.write(`${name}.bundle.json`);
} else {
  console.error(`未知指令 ${cmd}`);
  process.exit(64);
}
