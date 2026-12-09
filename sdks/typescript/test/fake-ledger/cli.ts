// Standalone fake ADR Ledger ledger for the Python SDK tests:  npx tsx test/fake-ledger/cli.ts [--region tw]
// Prints one JSON line {api_url, control_url, admin_token, region, ledger_key} and runs until stdin closes.
import { toB64url } from '@adr-ledger/core';
import { FakeLedger } from './server.js';

const i = process.argv.indexOf('--region');
const region = (i > 0 ? process.argv[i + 1] : 'tw') as 'tw' | 'us' | 'eu';
const f = new FakeLedger(region);
const { apiUrl, controlUrl } = await f.start();
process.stdout.write(
  JSON.stringify({
    api_url: apiUrl,
    control_url: controlUrl,
    admin_token: f.adminToken,
    region,
    ledger_key: { key_id: f.aSigner.keyId, public_key: toB64url(f.aSigner.publicKey) },
  }) + '\n',
);
const shutdown = () => void f.stop().finally(() => process.exit(0));
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.stdin.resume();
process.on('SIGTERM', shutdown);
