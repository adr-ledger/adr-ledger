#!/usr/bin/env node
// adrl-mcp-proxy — stdio MCP proxy that records every tools/call with the interceptor's own ledger identity.
//
//   adrl-mcp-proxy --config proxy.json -- <server command> [args...]
//
// proxy.json: { "ledger": { baseUrl, apiToken, tenantId, agentId, homeRegion, keyId, secretKeyFile, storePath,
//               ledgerKeys?, failPolicy?, includeRawInput?, custody? }, "reconcileKeyFile"?: path,
//               "tools"?: { name: action_class | policy },
//               "unclassifiedPolicy"?: "closed" (default) | "open" }
// On the first tools/list the proxy prints how every tool is classified (and which are fail-closed) to stderr;
// confirm it and pin tools in "tools" — unclassified tools are fail-closed unless unclassifiedPolicy is "open".
// custody (E2, adr-escrow/3; same fields as the SDK's `custody` option): { ownerPublicKey, operatorPublicKey,
// custodianPublicKey, custodianBackupPublicKey?, operatorKeyId?, custodianKeyId? } (deployerPublicKey refused since v0.1.11) — required when
// the service runs ADRL_ESCROW_CUSTODY=required for this tenant; a malformed key or key-id mismatch refuses to start.
// Key files hold base64url raw bytes (agent Ed25519 secret: 32 bytes; reconcile key: ≥32 bytes) and must be 0600.
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LedgerClient } from '@adr-ledger/sdk';
import { bridgeTransports } from './adapters.js';
import { McpLedgerInterceptor } from './interceptor.js';
import { ledgerOptionsFromConfig, readKeyFile as readKey } from './proxy-config.js';

async function main(argv: string[]) {
  const sep = argv.indexOf('--');
  const ci = argv.indexOf('--config');
  if (sep < 0 || ci < 0 || sep === argv.length - 1) {
    process.stderr.write('usage: adrl-mcp-proxy --config proxy.json -- <server command> [args...]\n');
    process.exit(2);
  }
  const cfg = JSON.parse(readFileSync(argv[ci + 1]!, 'utf8'));
  const l = cfg.ledger;
  const ledger = await LedgerClient.open(ledgerOptionsFromConfig(l));
  const ic = await McpLedgerInterceptor.create({
    ledger,
    position: 'proxy',
    reconcileKey: cfg.reconcileKeyFile ? readKey(cfg.reconcileKeyFile) : undefined,
    tools: cfg.tools,
    failPolicy: l.failPolicy,
    unclassifiedPolicy: cfg.unclassifiedPolicy,
    onEvent: (e) =>
      process.stderr.write(
        e.type === 'tool_classification'
          ? `[adrl-mcp-proxy] tool classification — confirm, then pin in "tools":\n${e.detail}\n`
          : `[adrl-mcp-proxy] ${JSON.stringify(e)}\n`,
      ),
  });
  const [command, ...args] = argv.slice(sep + 1);
  // Transparent wrapper: the real server gets the environment the MCP client launched the proxy with.
  const toServer = new StdioClientTransport({ command: command!, args, stderr: 'inherit', env: process.env as Record<string, string> });
  const toClient = new StdioServerTransport();
  const bridge = bridgeTransports(toClient, toServer, ic);
  let done = false;
  const shutdown = async () => {
    if (done) return;
    done = true;
    await bridge.close();
    await ledger.close();
    process.exit(0);
  };
  toClient.onclose = () => void shutdown();
  toServer.onclose = () => void shutdown();
  await toServer.start();
  await toClient.start();
  process.stdin.on('end', () => void shutdown());
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`[adrl-mcp-proxy] fatal: ${(e as Error)?.stack ?? e}\n`);
  process.exit(1);
});
