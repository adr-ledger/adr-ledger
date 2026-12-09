// 平台模式：平台 API 設定變更 → config；執行時平台回報版本 → intent 雜湊欄位；
// 主控台手動修改 → 版本跳動但無對應 config（SDK 事件＋驗證器 compare.platform）。平台皆為本機模擬（不連外）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keyFingerprint } from '@adr-ledger/core';
import { verifyFiles } from '../../../tools/verifier/src/verify.js';
import { PLATFORM_UNRECORDED_TEXT } from '../../../tools/verifier/src/compare.js';
import { bedrockFlow, vertexFlow } from '../examples/platform-mode.js';
import { RecordInputError, type LedgerClient, type RecordHandle } from '../src/index.js';
import { CAPTURE_POLICY, TOOLS, setup, type Env } from './helpers.js';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.cleanup();
});

const PLATFORM_KEYS = ['platform_name', 'platform_agent_id', 'platform_agent_version', 'platform_operation', 'platform_request_hash', 'platform_response_hash'];
const unrecorded = () => env.events.filter((e) => e.type === 'platform_version_unrecorded');

async function verifierFiles(c: LedgerClient, handles: string[]) {
  const files = [];
  for (const h of handles) {
    files.push({ name: `${h.slice(0, 8)}.original.json`, json: c.exportOriginal(h) });
    files.push({ name: `${h.slice(0, 8)}.bundle.json`, json: await c.fetchProofBundle(h) });
  }
  return files;
}

describe('平台模式（Bedrock 形狀）', () => {
  it('config 記請求／回應／版本；intent 記執行時版本；ADR Ledger 端明文不含任何平台欄位', async () => {
    const c = await env.open();
    const intents = await bedrockFlow(c);
    const entries = env.ledger.state().entries;
    const configs = entries.filter((e) => e.record.phase === 'config');
    expect(configs).toHaveLength(2);
    const cfg = c.exportOriginal(configs[1]!.record.record_hash as string).record;
    expect(cfg).toMatchObject({ platform_name: 'aws-bedrock-agents', platform_agent_id: 'AGENT0EXAMPLE', platform_agent_version: '1', platform_operation: 'CreateAgentAlias', change_reason: 'platform_api' });
    expect((cfg.ext as any).platform_response.agentAlias.routingConfiguration[0].agentVersion).toBe('1');
    expect(cfg.platform_request_hash).toMatch(/^[0-9a-f]{64}$/);
    // 第二筆 config 未給 tool_manifest：沿用第一筆
    expect(configs[1]!.record.tool_manifest_hash).toBe(configs[0]!.record.tool_manifest_hash);
    const i3 = c.exportOriginal(intents[2]!.record_hash).record;
    expect(i3).toMatchObject({ platform_name: 'aws-bedrock-agents', platform_agent_id: 'AGENT0EXAMPLE', platform_agent_version: '2', model_id: 'example.model-v1:0' });
    for (const e of entries) for (const k of PLATFORM_KEYS) expect(k in e.record, `${k} must never reach ADR Ledger`).toBe(false);
    // 只有主控台修改後那一次報版本跳動
    expect(unrecorded()).toHaveLength(1);
    expect(unrecorded()[0]!.detail).toContain('AGENT0EXAMPLE@2');
  });

  it('驗證器三段比對：前兩次 ＝相同，主控台修改後 ≠ 版本跳動但無對應設定紀錄；結論仍為一致', async () => {
    const c = await env.open();
    const intents = await bedrockFlow(c);
    const cfgs = env.ledger.state().entries.filter((e) => e.record.phase === 'config').map((e) => e.record.record_hash as string);
    const files = await verifierFiles(c, [...cfgs, ...intents.map((h) => h.record_hash)]);
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: [keyFingerprint(env.ledger.aSigner.publicKey)] });
    expect(r.verdict).toBe('consistent');
    const p = r.comparison.filter((f) => f.id.startsWith('compare.platform'));
    expect(p.map((f) => f.status)).toEqual(['same', 'same', 'differs']);
    expect(p[2]!.detail).toContain(PLATFORM_UNRECORDED_TEXT);
    expect(p[2]!.rows!.find((x) => x.field === 'platform_agent_version')).toMatchObject({ deployer: '1', loaded: '2', same: false });
  });

  it('只交 intent、不交 config 原文 → 不比對（不誤報）', async () => {
    const c = await env.open();
    const intents = await bedrockFlow(c);
    const files = await verifierFiles(c, intents.map((h) => h.record_hash));
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: [keyFingerprint(env.ledger.aSigner.publicKey)] });
    expect(r.comparison.filter((f) => f.id.startsWith('compare.platform'))).toEqual([]);
  });
});

describe('平台模式（Vertex 形狀）', () => {
  it('以 updateTime 為版本；主控台修改後報一次跳動，model_id 取執行時回報', async () => {
    const c = await env.open();
    const intents = await vertexFlow(c);
    expect(unrecorded()).toHaveLength(1);
    const rec = c.exportOriginal(intents[1]!.record_hash).record;
    expect(rec.model_id).toBe('example-model-003');
    expect(rec.platform_agent_id).toBe('projects/example/locations/us-central1/reasoningEngines/1234567890');
  });
});

describe('平台模式：輸入檢查與故障注入', () => {
  const plat = {
    platform_name: 'aws-bedrock-agents',
    platform_agent_id: 'AGENT0EXAMPLE',
    platform_agent_version: '1',
    platform_operation: 'UpdateAgent',
    platform_request: { instruction: 'x' },
    platform_response: { agent: { agentVersion: 'DRAFT' } },
  };
  const intent = { action_class: 'send_message' as const, risk_tier: 1 as const, human_in_loop: 'none' as const, approval_kind: 'none' as const, tool_name: 'reply' };

  it('第一次平台 config 未給 tool_manifest／capture_policy → 拒絕；缺請求或版本 → 拒絕', async () => {
    const c = await env.open();
    await expect(c.recordPlatformConfig(plat)).rejects.toThrow(/tool_manifest/);
    await expect(c.recordPlatformConfig({ ...plat, platform_agent_version: '', tool_manifest: TOOLS, capture_policy: CAPTURE_POLICY })).rejects.toThrow(RecordInputError);
    await expect(c.recordPlatformConfig({ ...plat, platform_request: undefined, tool_manifest: TOOLS, capture_policy: CAPTURE_POLICY })).rejects.toThrow(/platform_request/);
    expect(env.ledger.state().entries).toHaveLength(0);
  });

  it('一般 config 後 intent 帶 platform 但沒給 name／id → 拒絕；空版本 → 拒絕', async () => {
    const c = await env.open();
    await c.recordConfig({ tool_manifest: TOOLS, capture_policy: CAPTURE_POLICY });
    await expect(c.recordIntent({ ...intent, platform: { platform_agent_version: '3' } })).rejects.toThrow(/platform_name/);
    await c.recordPlatformConfig(plat);
    await expect(c.recordIntent({ ...intent, platform: { platform_agent_version: '' } })).rejects.toThrow(/platform_agent_version/);
    expect(unrecorded()).toHaveLength(0);
  });

  it('includeRawPlatformPayload=false：原文庫不留請求／回應原文，雜湊仍在', async () => {
    const c = await env.open({ includeRawPlatformPayload: false });
    const h = await c.recordPlatformConfig({ ...plat, tool_manifest: TOOLS, capture_policy: CAPTURE_POLICY });
    const rec = c.exportOriginal(h.record_hash).record;
    expect(rec.ext).toBeUndefined();
    expect(rec.platform_response_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ADR Ledger 停機時平台 config 進離線佇列，設定仍立即生效；恢復後補送，驗證器照樣比對', async () => {
    const c = await env.open();
    await env.ledger.down();
    const cfg = await c.recordPlatformConfig({ ...plat, tool_manifest: TOOLS, capture_policy: CAPTURE_POLICY });
    expect(cfg.status).toBe('queued');
    const i1: RecordHandle = await c.recordIntent({ ...intent, platform: { platform_agent_version: '1' } });
    const i2: RecordHandle = await c.recordIntent({ ...intent, platform: { platform_agent_version: '9' } });
    expect(i1.status).toBe('queued');
    expect(unrecorded()).toHaveLength(1);
    await env.ledger.up();
    const rep = await c.flush();
    expect(rep.stopped_reason).toBeNull();
    const files = await verifierFiles(c, [cfg.record_hash, i1.record_hash, i2.record_hash]);
    const r = await verifyFiles({ files }, { trustedKeyFingerprints: [keyFingerprint(env.ledger.aSigner.publicKey)] });
    expect(r.verdict).toBe('consistent');
    expect(r.comparison.filter((f) => f.id.startsWith('compare.platform')).map((f) => f.status)).toEqual(['same', 'differs']);
  });
});
