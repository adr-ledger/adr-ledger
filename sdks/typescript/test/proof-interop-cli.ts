// v0.1.17 cross-language proof backfill helper (used by sdks/python/tests/test_proof_backfill.py).
//   stdin: {"cmd": "backfill" | "read" | "verify", ...}
//   backfill / read: {options: {baseUrl, apiToken, tenantId, agentId, keyId, secretKey (b64url), storePath, ledgerKey}, record_hashes: []}
//     → {report?, items: [{record_hash, bundle, status}]}  (the TS SDK opens the SAME store file the Python SDK wrote)
//   verify: {original, bundle, trusted_fingerprint} → {verdict, failed: [titles]}
import { fromB64url } from '@adr-ledger/core';
import { verifyFiles } from '../../../tools/verifier/src/verify.js';
import { LedgerClient } from '../src/index.js';

const input = JSON.parse(await new Promise<string>((res) => {
  let s = '';
  process.stdin.on('data', (d) => (s += d));
  process.stdin.on('end', () => res(s));
}));

if (input.cmd === 'verify') {
  const r = await verifyFiles(
    { files: [{ name: 'o.original.json', json: input.original }, { name: 'o.bundle.json', json: input.bundle }] },
    { trustedKeyFingerprints: [input.trusted_fingerprint] },
  );
  const failed = [...r.items.flatMap((i) => i.checks), ...r.chain].filter((c) => c.status === 'fail').map((c) => c.title);
  process.stdout.write(JSON.stringify({ verdict: r.verdict, failed }));
} else {
  const o = input.options;
  const c = await LedgerClient.open({
    baseUrl: o.baseUrl,
    apiToken: o.apiToken,
    tenantId: o.tenantId,
    agentId: o.agentId,
    homeRegion: 'tw',
    signer: { keyId: o.keyId, secretKey: fromB64url(o.secretKey) },
    storePath: o.storePath,
    ledgerKeys: [o.ledgerKey],
    heartbeatIntervalMs: 0,
    flushIntervalMs: 0,
    proofBackfill: { intervalMs: 0, initialDelayMs: 0 },
  });
  const report = input.cmd === 'backfill' ? await c.backfillProofs() : undefined;
  const items = (input.record_hashes as string[]).map((h) => ({ record_hash: h, bundle: c.storedProofBundle(h), status: c.proofBackfillStatus(h) }));
  await c.close();
  process.stdout.write(JSON.stringify({ report, items }));
}
