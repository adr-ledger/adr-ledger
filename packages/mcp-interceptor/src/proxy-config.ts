// adrl-mcp-proxy configuration → LedgerClient options (E2: custody / includeRawInput, same names as the SDK).
// Kept separate from proxy-cli.ts so the validation is testable without spawning a process.
import { readFileSync, statSync } from 'node:fs';
import { fromB64url } from '@adr-ledger/core';
import type { CustodyOptions, LedgerClientOptions } from '@adr-ledger/sdk';

export class ProxyConfigError extends Error {}

/** Allowed fields of `ledger.custody` — identical to the SDK's CustodyOptions (sdks/README.md §12). */
export const CUSTODY_CONFIG_FIELDS = [
  'ownerPublicKey',
  'operatorPublicKey',
  'custodianPublicKey',
  'custodianBackupPublicKey',
  'deployerPublicKey',
  'operatorKeyId',
  'custodianKeyId',
] as const;
const CUSTODY_REQUIRED = ['ownerPublicKey', 'operatorPublicKey', 'custodianPublicKey'] as const;

export interface ProxyLedgerConfig {
  baseUrl: string;
  apiToken: string;
  tenantId: string;
  agentId: string;
  homeRegion: string;
  vendorId?: string;
  deployerId?: string;
  keyId: string;
  secretKeyFile: string;
  storePath: string;
  ledgerKeys?: LedgerClientOptions['ledgerKeys'];
  failPolicy?: LedgerClientOptions['failPolicy'];
  /** E2: same as LedgerClientOptions.includeRawInput (default true). */
  includeRawInput?: boolean;
  /** E2: same as LedgerClientOptions.custody (adr-escrow/3). Required when the tenant's escrow mode is `required`. */
  custody?: CustodyOptions;
}

/** Reads a base64url key file that must not be readable by group/others. */
export function readKeyFile(path: string): Uint8Array {
  const mode = statSync(path).mode & 0o077;
  if (mode) throw new ProxyConfigError(`${path}: key file must not be readable by group/others (chmod 600)`);
  return fromB64url(readFileSync(path, 'utf8').trim());
}

function checkCustody(c: unknown): CustodyOptions {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) throw new ProxyConfigError('ledger.custody must be an object');
  const o = c as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !(CUSTODY_CONFIG_FIELDS as readonly string[]).includes(k));
  if (extra.length) throw new ProxyConfigError(`ledger.custody: unknown field(s) ${extra.join(', ')} (allowed: ${CUSTODY_CONFIG_FIELDS.join(', ')})`);
  for (const k of CUSTODY_REQUIRED) if (typeof o[k] !== 'string' || !o[k]) throw new ProxyConfigError(`ledger.custody.${k} is required (base64url X25519 public key)`);
  for (const k of CUSTODY_CONFIG_FIELDS) if (o[k] !== undefined && typeof o[k] !== 'string') throw new ProxyConfigError(`ledger.custody.${k} must be a string`);
  // Key length / low-order / key-id cross-checks are done by LedgerClient.open (same code path as the SDK): a bad key refuses to start.
  return o as unknown as CustodyOptions;
}

/** Validates the `ledger` section of proxy.json and returns LedgerClient options. */
export function ledgerOptionsFromConfig(l: unknown, readKey: (p: string) => Uint8Array = readKeyFile): LedgerClientOptions {
  if (l === null || typeof l !== 'object') throw new ProxyConfigError('config.ledger must be an object');
  const c = l as ProxyLedgerConfig;
  if (c.includeRawInput !== undefined && typeof c.includeRawInput !== 'boolean') throw new ProxyConfigError('ledger.includeRawInput must be true or false');
  return {
    baseUrl: c.baseUrl,
    apiToken: c.apiToken,
    tenantId: c.tenantId,
    agentId: c.agentId,
    homeRegion: c.homeRegion as LedgerClientOptions['homeRegion'],
    vendorId: c.vendorId,
    deployerId: c.deployerId,
    signer: { keyId: c.keyId, secretKey: readKey(c.secretKeyFile) },
    storePath: c.storePath,
    ledgerKeys: c.ledgerKeys,
    failPolicy: c.failPolicy,
    ...(c.includeRawInput !== undefined ? { includeRawInput: c.includeRawInput } : {}),
    ...(c.custody !== undefined ? { custody: checkCustody(c.custody) } : {}),
  };
}
