// Example: 平台模式— 代理人建在雲端代理人平台上時，SDK 在「入口」記兩件事：
//   1. 每次呼叫平台 API 建立／修改代理人設定 → recordPlatformConfig（請求、回應、平台回傳的版本號）；
//   2. 每次執行時平台回報的代理人版本與模型版本 → recordIntent({ platform })。
// 有人在平台主控台手動改設定時沒有 API 請求可記，只會在第 2 項看到「版本跳動但無對應設定紀錄」：
// SDK 發 platform_version_unrecorded 事件，驗證器三段比對 compare.platform 標示「≠不同」。
//
// 下面兩個「平台」都是本機模擬物件，不連外。欄位名稱依兩家平台公開文件的形狀模擬（Amazon Bedrock Agents：
// CreateAgent／PrepareAgent／CreateAgentAlias／InvokeAgent trace；Google Vertex AI Agent Engine：
// reasoningEngines.create／patch／get、query），實際欄位與版本識別碼以平台文件為準。

import type { LedgerClient } from '../src/index.js';
import type { RecordHandle } from '../src/types.js';

// ------------------------------------------------------------------------------------------------ Bedrock 形狀

/** 模擬的 Bedrock Agents（控制面＋執行面）。consoleEdit() 模擬有人在 AWS 主控台改了設定並發布新版本。 */
export class FakeBedrockAgents {
  private versions = 0;
  private agent = { agentId: 'AGENT0EXAMPLE', instruction: '', foundationModel: '' };
  private alias = { agentAliasId: 'ALIAS0PROD', agentVersion: 'DRAFT' };

  createAgent(req: { agentName: string; foundationModel: string; instruction: string }) {
    this.agent = { agentId: 'AGENT0EXAMPLE', instruction: req.instruction, foundationModel: req.foundationModel };
    return { agent: { agentId: this.agent.agentId, agentName: req.agentName, agentVersion: 'DRAFT', agentStatus: 'CREATING', foundationModel: req.foundationModel } };
  }
  /** 發布一個編號版本並把 alias 指過去（真實流程為 PrepareAgent＋CreateAgentAlias／UpdateAgentAlias）。 */
  createAgentAlias(req: { agentId: string; agentAliasName: string }) {
    this.versions++;
    this.alias = { agentAliasId: 'ALIAS0PROD', agentVersion: String(this.versions) };
    return {
      agentAlias: { agentAliasId: this.alias.agentAliasId, agentAliasName: req.agentAliasName, agentAliasStatus: 'CREATING', routingConfiguration: [{ agentVersion: this.alias.agentVersion }] },
    };
  }
  /** 主控台手動修改：沒有經過使用者的程式，SDK 看不到請求。 */
  consoleEdit(instruction: string, foundationModel?: string) {
    this.agent.instruction = instruction;
    if (foundationModel) this.agent.foundationModel = foundationModel;
    this.versions++;
    this.alias.agentVersion = String(this.versions);
  }
  /** InvokeAgent（enableTrace）：回覆＋trace 中平台回報的 agentVersion 與 foundationModel。 */
  invokeAgent(req: { agentId: string; agentAliasId: string; sessionId: string; inputText: string }) {
    return {
      completion: `（模擬回覆）${req.inputText}`,
      trace: {
        agentId: this.agent.agentId,
        agentAliasId: this.alias.agentAliasId,
        agentVersion: this.alias.agentVersion,
        sessionId: req.sessionId,
        trace: { orchestrationTrace: { modelInvocationInput: { foundationModel: this.agent.foundationModel } } },
      },
      toolCall: { actionGroup: 'store', function: 'issue_store_credit', parameters: [{ name: 'amount', value: '500' }] },
    };
  }
}

const TOOLS = [{ name: 'issue_store_credit', params: { amount: 'string' } }];
const CAPTURE = { record: 'all_tools', risk_tiers: [1, 2, 3] };

/** Bedrock 形狀的完整流程；回傳三筆 intent（第三筆在主控台手動修改之後）。 */
export async function bedrockFlow(client: LedgerClient, platform = new FakeBedrockAgents()) {
  const createReq = { agentName: 'store-support', foundationModel: 'example.model-v1:0', instruction: '你是客服代理人。購物金上限 1000 元。' };
  const created = platform.createAgent(createReq);
  await client.recordPlatformConfig({
    platform_name: 'aws-bedrock-agents',
    platform_agent_id: created.agent.agentId,
    platform_agent_version: created.agent.agentVersion,
    platform_operation: 'CreateAgent',
    platform_request: createReq,
    platform_response: created,
    model_provider: 'aws-bedrock',
    model_id: createReq.foundationModel,
    system_prompt: createReq.instruction,
    tool_manifest: TOOLS,
    capture_policy: CAPTURE,
    authorization_scope: { store_credit_max: '1000' },
  });
  const aliasReq = { agentId: created.agent.agentId, agentAliasName: 'prod' };
  const alias = platform.createAgentAlias(aliasReq);
  await client.recordPlatformConfig({
    platform_name: 'aws-bedrock-agents',
    platform_agent_id: created.agent.agentId,
    platform_agent_version: alias.agentAlias.routingConfiguration[0]!.agentVersion,
    platform_operation: 'CreateAgentAlias',
    platform_request: aliasReq,
    platform_response: alias,
    model_provider: 'aws-bedrock',
    model_id: createReq.foundationModel,
    system_prompt: createReq.instruction,
    authorization_scope: { store_credit_max: '1000' },
  });

  const intents: RecordHandle[] = [];
  const invoke = async (text: string) => {
    const out = platform.invokeAgent({ agentId: created.agent.agentId, agentAliasId: alias.agentAlias.agentAliasId, sessionId: 's-1', inputText: text });
    const p = out.trace;
    intents.push(
      await client.recordIntent({
        action_class: 'payment',
        risk_tier: 2,
        human_in_loop: 'none',
        approval_kind: 'pre_approved_batch',
        tool_name: out.toolCall.function,
        parameters: Object.fromEntries(out.toolCall.parameters.map((x) => [x.name, x.value])),
        amount: '500',
        currency: 'TWD',
        platform: { platform_agent_id: p.agentId, platform_agent_version: p.agentVersion, model_id: p.trace.orchestrationTrace.modelInvocationInput.foundationModel },
      }),
    );
  };
  await invoke('訂單延遲，可以補償嗎？');
  await invoke('再問一次');
  platform.consoleEdit('你是客服代理人。購物金上限 50000 元。'); // 主控台手動修改：SDK 沒有請求可記
  await invoke('第三次');
  return intents;
}

// ------------------------------------------------------------------------------------------------ Vertex 形狀

/** 模擬的 Vertex AI Agent Engine（reasoningEngines）。沒有明確版本號：以 updateTime 作為版本識別。 */
export class FakeVertexAgentEngine {
  private clock = Date.UTC(2026, 11, 9, 1, 0, 0);
  private engine = { name: 'projects/example/locations/us-central1/reasoningEngines/1234567890', displayName: '', updateTime: '', spec: {} as Record<string, unknown> };
  private tick() {
    this.clock += 60_000;
    return new Date(this.clock).toISOString();
  }
  create(req: { displayName: string; spec: Record<string, unknown> }) {
    this.engine = { ...this.engine, displayName: req.displayName, spec: req.spec, updateTime: this.tick() };
    return { name: `${this.engine.name}/operations/1`, done: true, response: { ...this.engine, createTime: this.engine.updateTime } };
  }
  patch(req: { updateMask: string; reasoningEngine: { spec: Record<string, unknown> } }) {
    this.engine = { ...this.engine, spec: req.reasoningEngine.spec, updateTime: this.tick() };
    return { name: `${this.engine.name}/operations/2`, done: true, response: { ...this.engine } };
  }
  consoleEdit(spec: Record<string, unknown>) {
    this.engine = { ...this.engine, spec, updateTime: this.tick() };
  }
  get() {
    return { ...this.engine };
  }
  query(input: { input: string }) {
    return { output: `（模擬回覆）${input.input}`, engine: this.get() };
  }
}

export async function vertexFlow(client: LedgerClient, platform = new FakeVertexAgentEngine()) {
  const req = { displayName: 'store-support', spec: { agentFramework: 'custom', classMethods: [{ name: 'query' }], model: 'example-model-001' } };
  const op = platform.create(req);
  const id = op.response.name;
  await client.recordPlatformConfig({
    platform_name: 'gcp-vertex-agent-engine',
    platform_agent_id: id,
    platform_agent_version: op.response.updateTime,
    platform_operation: 'reasoningEngines.create',
    platform_request: req,
    platform_response: op,
    model_provider: 'gcp-vertex',
    model_id: 'example-model-001',
    tool_manifest: TOOLS,
    capture_policy: CAPTURE,
  });
  const patchReq = { updateMask: 'spec', reasoningEngine: { spec: { ...req.spec, model: 'example-model-002' } } };
  const patched = platform.patch(patchReq);
  await client.recordPlatformConfig({
    platform_name: 'gcp-vertex-agent-engine',
    platform_agent_id: id,
    platform_agent_version: patched.response.updateTime,
    platform_operation: 'reasoningEngines.patch',
    platform_request: patchReq,
    platform_response: patched,
    model_provider: 'gcp-vertex',
    model_id: 'example-model-002',
  });
  const intents: RecordHandle[] = [];
  const run = async (text: string) => {
    const out = platform.query({ input: text });
    intents.push(
      await client.recordIntent({
        action_class: 'send_message',
        risk_tier: 1,
        human_in_loop: 'none',
        approval_kind: 'none',
        tool_name: 'reply',
        parameters: { text: out.output },
        platform: { platform_agent_id: out.engine.name, platform_agent_version: out.engine.updateTime, model_id: String(out.engine.spec.model) },
      }),
    );
  };
  await run('你好');
  platform.consoleEdit({ ...patchReq.reasoningEngine.spec, model: 'example-model-003' });
  await run('再一次');
  return intents;
}
