// Example: a tool-use agent loop (Anthropic-style tool_use / tool_result blocks) with every tool call
// recorded through the SDK. The "model" is scripted — no external API is called.
//
//   const loop = new RecordedToolLoop(client, TOOL_POLICY, TOOLS_IMPL);
//   const transcript = await loop.run(fakeModel, '客戶：訂單延遲，可以補償嗎？');
import { FailClosedError, recordedAction, type LedgerClient } from '../src/index.js';
import type { IntentInput } from '../src/types.js';

export interface ToolUse { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
export interface TextBlock { type: 'text'; text: string }
export interface ToolResult { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
export interface ModelTurn { stop_reason: 'tool_use' | 'end_turn'; content: Array<ToolUse | TextBlock>; id?: string }
export type Model = (messages: Array<{ role: 'user' | 'assistant'; content: unknown }>) => Promise<ModelTurn>;

/** Per-tool recording policy: plaintext classification the deployer decides once. */
export type ToolPolicy = Record<string, Pick<IntentInput, 'action_class' | 'risk_tier' | 'human_in_loop' | 'approval_kind'> & { amountOf?: (input: any) => string }>;
export type ToolImpl = Record<string, (input: any, attestHeaders: Record<string, string>) => Promise<unknown>>;

export class RecordedToolLoop {
  constructor(
    private readonly client: LedgerClient,
    private readonly policy: ToolPolicy,
    private readonly tools: ToolImpl,
  ) {}

  async run(model: Model, userText: string, sessionId = 'sess-demo'): Promise<Array<{ role: string; content: unknown }>> {
    const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [{ role: 'user', content: userText }];
    for (let turn = 0; turn < 8; turn++) {
      const out = await model(messages);
      messages.push({ role: 'assistant', content: out.content });
      if (out.stop_reason !== 'tool_use') break;
      const results: ToolResult[] = [];
      for (const b of out.content) {
        if (b.type !== 'tool_use') continue;
        const p = this.policy[b.name];
        const impl = this.tools[b.name];
        if (!p || !impl) {
          results.push({ type: 'tool_result', tool_use_id: b.id, content: `unknown tool ${b.name}`, is_error: true });
          continue;
        }
        try {
          const { value } = await recordedAction(
            this.client,
            {
              action_class: p.action_class,
              risk_tier: p.risk_tier,
              human_in_loop: p.human_in_loop,
              approval_kind: p.approval_kind,
              tool_name: b.name,
              parameters: b.input,
              amount: p.amountOf?.(b.input),
              input_summary: userText,
              trace_id: b.id, // tool_use id doubles as trace id (and MCP request id for the MCP interceptor reconciliation)
              session_id: sessionId,
            },
            (_h, headers) => impl(b.input, headers),
            // v0.1.8：提出此工具呼叫的模型回應；Anthropic／OpenAI SDK 的回應帶 _request_id（request-id 標頭）與 id，
            // 記入 intent 雜湊欄位 provider_request_id／provider_response_id，供日後與上游紀錄比對
            { providerResponse: out },
          );
          results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(value) });
        } catch (e) {
          // fail-closed: the tool was NOT executed; tell the model so it can inform the user.
          const blocked = e instanceof FailClosedError;
          results.push({ type: 'tool_result', tool_use_id: b.id, content: blocked ? 'blocked: evidence ledger unavailable, action not executed' : String(e), is_error: true });
        }
      }
      messages.push({ role: 'user', content: results });
    }
    return messages;
  }
}
