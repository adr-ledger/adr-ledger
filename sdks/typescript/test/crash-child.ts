// Child process for crash tests: records one intent and dies (exit 137, no cleanup) at a hook point.
import { fromB64url } from '@adr-ledger/core';
import { LedgerClient } from '../src/index.js';
import { mailIntent, payIntent } from './helpers.js';

const cfg = JSON.parse(process.env.ADRL_CHILD!);
const die = () => process.exit(137);
const c = await LedgerClient.open({
  ...cfg.options,
  signer: { keyId: cfg.options.signer.keyId, secretKey: fromB64url(cfg.secret) },
  _testHooks: cfg.crashAt === 'after_store' ? { afterStore: die } : { afterSend: die },
});
await c.recordIntent(cfg.kind === 'payment' ? payIntent : mailIntent);
console.log('NOT CRASHED');
