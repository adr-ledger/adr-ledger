// Three placements of the same interceptor:
//   (a) interceptClient  — wraps Client.callTool in the agent process;
//   (b) interceptServer  — wraps the tools/call request handler of an MCP Server / McpServer;
//   (c) bridgeTransports — JSON-RPC relay between two transports (used by the stdio proxy CLI).
import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  McpError,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import { errorOutcome, TRACE_META_KEY, type McpOutcome } from './digest.js';
import type { McpLedgerInterceptor, Ticket } from './interceptor.js';

type CallToolParams = { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown>; [k: string]: unknown };

/** Feeds a tools/list result to the interceptor's start-up classification report (never throws). */
function reportTools(ic: McpLedgerInterceptor, result: unknown): void {
  try {
    const tools = (result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) return;
    const names = tools.map((t) => (t as { name?: unknown })?.name).filter((n): n is string => typeof n === 'string');
    if (names.length) ic.reportToolList(names);
  } catch {
    /* classification report is informational */
  }
}

// ----------------------------------------------------------------------------------------------- (a) client
export interface ClientInterceptOptions {
  /**
   * When the caller gave no trace id in params._meta, generate one and inject it into _meta so that a
   * server-side interceptor (if any) and the agent's own SDK record can use the same id (default true).
   */
  injectTraceMeta?: boolean;
}

/**
 * Wraps client.callTool in place (returns the same client). The JSON-RPC id is assigned inside the MCP SDK
 * and not visible here, so the trace id is _meta[TRACE_META_KEY] (recommended: the model's tool_use id) or
 * a generated "mcp-client:<uuid>".
 */
export function interceptClient<C extends Client>(client: C, ic: McpLedgerInterceptor, opts: ClientInterceptOptions = {}): C {
  const original = client.callTool.bind(client) as (p: CallToolParams, ...rest: unknown[]) => Promise<Record<string, unknown>>;
  const wrapped = async (params: CallToolParams, ...rest: unknown[]) => {
    let p = params;
    const given = p._meta?.[TRACE_META_KEY];
    let trace = typeof given === 'string' && given ? given : undefined;
    if (!trace) {
      trace = `mcp-client:${randomUUID()}`;
      if (opts.injectTraceMeta !== false) p = { ...p, _meta: { ...(p._meta ?? {}), [TRACE_META_KEY]: trace } };
    }
    const t = await ic.begin({
      tool_name: p.name,
      arguments: p.arguments,
      trace_id: trace,
      session_id: (client.transport as { sessionId?: string } | undefined)?.sessionId,
      meta: p._meta,
    });
    if (t.blocked) throw new McpError(t.error.code, t.error.message, t.error.data);
    let result: Record<string, unknown>;
    try {
      result = await original(p, ...rest);
    } catch (e) {
      await ic.end(t, errorOutcome(e));
      throw e;
    }
    await ic.end(t, { kind: 'result', result });
    return result;
  };
  (client as unknown as { callTool: typeof wrapped }).callTool = wrapped;
  const originalList = client.listTools.bind(client) as (...a: unknown[]) => Promise<unknown>;
  (client as unknown as { listTools: typeof originalList }).listTools = async (...a: unknown[]) => {
    const r = await originalList(...a);
    reportTools(ic, r);
    return r;
  };
  return client;
}

// ----------------------------------------------------------------------------------------------- (b) server
type RawHandler = (request: { method: string; params?: CallToolParams }, extra: { requestId: string | number; sessionId?: string }) => Promise<unknown>;

/**
 * Wraps the tools/call handler of a low-level Server or an McpServer, whether it is registered before or
 * after this call. Uses the SDK's request-handler map (MCP TS SDK 1.x); throws if the internals changed.
 */
export function interceptServer(server: Server | McpServer, ic: McpLedgerInterceptor): void {
  const low = ('server' in server && (server as McpServer).server ? (server as McpServer).server : server) as unknown as {
    _requestHandlers?: Map<string, RawHandler>;
  };
  const handlers = low._requestHandlers;
  if (!(handlers instanceof Map)) throw new Error('interceptServer: unsupported @modelcontextprotocol/sdk version (no request handler map)');
  if ((handlers as unknown as { __adrl?: boolean }).__adrl) return;
  const wrap =
    (h: RawHandler): RawHandler =>
    async (request, extra) => {
      const params = (request.params ?? {}) as CallToolParams;
      const t = await ic.begin({
        tool_name: String(params.name),
        arguments: params.arguments,
        request_id: extra.requestId,
        session_id: extra.sessionId,
        meta: params._meta,
      });
      if (t.blocked) throw new McpError(t.error.code, t.error.message, t.error.data);
      let result: unknown;
      try {
        result = await h(request, extra);
      } catch (e) {
        await ic.end(t, errorOutcome(e));
        throw e;
      }
      await ic.end(t, { kind: 'result', result: result as Record<string, unknown> });
      return result;
    };
  const wrapList =
    (h: RawHandler): RawHandler =>
    async (request, extra) => {
      const r = await h(request, extra);
      reportTools(ic, r);
      return r;
    };
  const wrapAny = (method: string, h: RawHandler) => (method === 'tools/call' ? wrap(h) : method === 'tools/list' ? wrapList(h) : h);
  const set = handlers.set.bind(handlers);
  handlers.set = (method: string, h: RawHandler) => set(method, wrapAny(method, h));
  for (const m of ['tools/call', 'tools/list']) {
    const existing = handlers.get(m);
    if (existing) set(m, wrapAny(m, existing));
  }
  (handlers as unknown as { __adrl?: boolean }).__adrl = true;
}

// ----------------------------------------------------------------------------------------------- (c) bridge
export interface BridgeHandle {
  /** tools/call requests forwarded and not yet answered. */
  inFlight(): number;
  close(): Promise<void>;
}

/**
 * Relays JSON-RPC between `toClient` (the MCP client's side) and `toServer` (the real server). tools/call
 * requests are recorded before forwarding (blocked ones are answered with a JSON-RPC error and never reach
 * the server); their responses are recorded before being relayed back. Everything else passes through in
 * order. Both transports must be started by the caller (or call start() on them).
 */
export function bridgeTransports(toClient: Transport, toServer: Transport, ic: McpLedgerInterceptor): BridgeHandle {
  const pending = new Map<string, Promise<Ticket | null>>();
  const listRequests = new Set<string>();
  const key = (id: string | number) => `${typeof id}:${String(id)}`;
  let closed = false;
  const report = (e: unknown) => toClient.onerror?.(e as Error);

  toClient.onmessage = (msg: JSONRPCMessage) => {
    if (isJSONRPCRequest(msg) && msg.method === 'tools/call' && !pending.has(key(msg.id))) {
      const params = (msg.params ?? {}) as CallToolParams;
      const begun = ic.begin({
        tool_name: String(params.name),
        arguments: params.arguments,
        request_id: msg.id,
        session_id: toClient.sessionId,
        meta: params._meta,
      });
      const ticket = begun.then(async (t) => {
        if (t.blocked) {
          await toClient.send({ jsonrpc: '2.0', id: msg.id, error: t.error });
          return null;
        }
        await toServer.send(msg);
        return t;
      });
      pending.set(key(msg.id), ticket);
      ticket.then((t) => t === null && pending.delete(key(msg.id))).catch(report);
      return;
    }
    if (isJSONRPCRequest(msg) && msg.method === 'tools/list') listRequests.add(key(msg.id));
    toServer.send(msg).catch(report);
  };

  toServer.onmessage = (msg: JSONRPCMessage) => {
    const isResp = isJSONRPCResultResponse(msg) || isJSONRPCErrorResponse(msg);
    const id = isResp ? (msg as { id: string | number }).id : undefined;
    if (id !== undefined && listRequests.delete(key(id)) && isJSONRPCResultResponse(msg)) reportTools(ic, (msg as { result: unknown }).result);
    const p = id !== undefined ? pending.get(key(id)) : undefined;
    if (!p) {
      toClient.send(msg).catch(report);
      return;
    }
    pending.delete(key(id!)); // a duplicated response for the same id is relayed but not recorded twice
    void (async () => {
      const t = await p;
      if (t) {
        const outcome: McpOutcome = isJSONRPCErrorResponse(msg)
          ? { kind: 'error', error: msg.error as { code: number; message: string; data?: unknown } }
          : { kind: 'result', result: (msg as { result: Record<string, unknown> }).result };
        await ic.end(t, outcome);
      }
      await toClient.send(msg);
    })().catch(report);
  };

  const closeBoth = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([toClient.close(), toServer.close()]);
  };
  toClient.onclose = () => void closeBoth();
  toServer.onclose = () => void closeBoth();
  return { inFlight: () => pending.size, close: closeBoth };
}
