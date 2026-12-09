// adr-escrow — deployer-side tool for 原文加密託管 original escrow (no ADR Ledger key involved; ADR Ledger only stores ciphertext).
//
//   npx tsx tools/escrow/cli.mts keygen <secret-key.json>
//       New X25519 key pair; writes the secret file (0600) and prints {key_id, public_key} to give to the
//       operator (admin: POST /v1/admin/tenants/{tenant_id}/escrow-keys) and to the vendor (SDK pin).
//   npx tsx tools/escrow/cli.mts download <base_url> <api_token> <record_hash> <out-envelope.json>
//       GET /v1/escrow/{record_hash}; saves the first envelope (ciphertext only).
//   npx tsx tools/escrow/cli.mts open <secret-key.json> <envelope.json> <out-original.json> [--secret-out <m.json>]
//       Decrypts, checks record + m reproduce record_hash, writes the spec 04 §1 original package
//       (record + salt) — feed it to tools/verifier together with the proof bundle. m is only written
//       with --secret-out (it derives field keys; keep it private).
// Exit codes: 0 ok, 2 decrypt / check failed, 64 usage.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { EscrowError, generateEscrowKeyPair, openEscrow, fromB64url, toB64url } from '../../packages/core/src/index.ts';

const [cmd, ...args] = process.argv.slice(2);
const writeNew = (p: string, s: string, mode = 0o600) => {
  if (existsSync(p)) throw new Error(`${p} exists; refusing to overwrite`);
  writeFileSync(p, s, { mode, flag: 'wx' });
};

async function main(): Promise<number> {
  if (cmd === 'keygen' && args[0]) {
    const kp = generateEscrowKeyPair();
    writeNew(args[0], JSON.stringify({ type: 'adr-escrow-secret-key', alg: 'X25519', ...kp }, null, 2) + '\n');
    console.log(JSON.stringify({ key_id: kp.key_id, public_key: kp.public_key }));
    return 0;
  }
  if (cmd === 'download' && args.length >= 4) {
    const [baseUrl, token, recordHash, out] = args as [string, string, string, string];
    const r = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/escrow/${recordHash}`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await r.json()) as { items?: Array<{ envelope: unknown }> };
    if (r.status !== 200 || !body.items?.length) {
      console.error(`download failed: HTTP ${r.status} ${JSON.stringify(body)}`);
      return 2;
    }
    writeNew(out, JSON.stringify(body.items[0]!.envelope, null, 2) + '\n', 0o644);
    console.log(JSON.stringify({ saved: out, envelopes: body.items.length }));
    return 0;
  }
  if (cmd === 'open' && args.length >= 3) {
    const [keyFile, envFile, out] = args as [string, string, string];
    const key = JSON.parse(readFileSync(keyFile, 'utf8'));
    let env = JSON.parse(readFileSync(envFile, 'utf8'));
    if (env?.items?.[0]?.envelope) env = env.items[0].envelope; // accept the raw download response too
    try {
      const o = await openEscrow(fromB64url(key.secret_key), env);
      writeNew(out, JSON.stringify(o.original, null, 2) + '\n');
      const si = args.indexOf('--secret-out');
      if (si !== -1 && args[si + 1]) writeNew(args[si + 1]!, JSON.stringify({ record_hash: o.record_hash, record_secret: toB64url(o.record_secret) }) + '\n');
      console.log(JSON.stringify({ ok: true, record_hash: o.record_hash, original: out }));
      return 0;
    } catch (e) {
      if (e instanceof EscrowError) {
        console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
        return 2;
      }
      throw e;
    }
  }
  console.error('usage: keygen <out> | download <base_url> <token> <record_hash> <out> | open <key.json> <envelope.json> <out-original.json> [--secret-out <file>]');
  return 64;
}

void main().then((code) => {
  process.exitCode = code;
});
