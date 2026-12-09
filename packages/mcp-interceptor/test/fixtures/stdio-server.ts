// Minimal stdio MCP server for the proxy CLI test: issue_coupon + send_email; counts executions in a file.
import { appendFileSync } from 'node:fs';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const log = process.env.EXEC_LOG!;
const server = new McpServer({ name: 'shop-tools-stdio', version: '1.0.0' });
server.registerTool('issue_coupon', { inputSchema: { customer_ref: z.string(), amount: z.string() } }, async (a) => {
  appendFileSync(log, `issue_coupon ${a.amount}\n`);
  return { content: [{ type: 'text', text: `coupon ${a.amount}` }] };
});
server.registerTool('send_email', { inputSchema: { to: z.string() } }, async (a) => {
  appendFileSync(log, `send_email ${a.to}\n`);
  return { content: [{ type: 'text', text: 'queued' }] };
});
await server.connect(new StdioServerTransport());
