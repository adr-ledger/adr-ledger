// Cross-language escrow interop helper (used by sdks/python/tests/test_escrow.py).
//   seal|seal2 <recipient_pk_b64>   (seal2 = adr-escrow/2 padded)   stdin: {tenant_id, agent_id, record_hash, record, record_secret(b64url)} → stdout: envelope
//   open <secret_key_b64>     stdin: envelope → stdout: {record_hash, record, record_secret(b64url), original} | {error, code}
import { fromB64url, openEscrow, sealEscrow, sealEscrowPadded, toB64url } from '../../../packages/core/src/index.ts';

const [cmd, key] = process.argv.slice(2);
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
try {
  if (cmd === 'seal' || cmd === 'seal2') {
    const env = await (cmd === 'seal2' ? sealEscrowPadded : sealEscrow)(fromB64url(key!), { ...input, record_secret: fromB64url(input.record_secret) });
    process.stdout.write(JSON.stringify(env));
  } else if (cmd === 'open') {
    const o = await openEscrow(fromB64url(key!), input);
    process.stdout.write(JSON.stringify({ record_hash: o.record_hash, record: o.record, record_secret: toB64url(o.record_secret), original: o.original }));
  } else throw new Error('usage: seal|open <key>');
} catch (e) {
  process.stdout.write(JSON.stringify({ error: (e as Error).message, code: (e as { code?: string }).code ?? null }));
  process.exitCode = 2;
}
