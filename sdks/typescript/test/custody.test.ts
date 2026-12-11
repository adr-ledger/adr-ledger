// v0.1.9 (E1 原文強制加密託管): the SDK seals every record as adr-escrow/3 and sends it in the SAME request as the
// fingerprint; the receipt must commit to it (escrow_sha256). Fault injection: ADR Ledger requires escrow and the client has none
// → rejected (payment fail-closed); ADR Ledger down → fail-closed still blocks payment, the queued envelope is resent byte for
// byte; a receipt that does not commit to the escrow → receipt_invalid; pinned key-id mismatch → refuse to start.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { escrowSha256, fromB64url, generateEscrowKeyPair, openEscrowCustodyWithKey } from '@adr-ledger/core';
import { FailClosedError, LedgerRejectedError, RecordInputError } from '../src/index.js';
import { configured, mailIntent, payIntent, setup, type Env } from './helpers.js';

let env: Env;
const owner = generateEscrowKeyPair();
const operator = generateEscrowKeyPair();
const custodian = generateEscrowKeyPair();
const custody = { ownerPublicKey: owner.public_key, operatorPublicKey: operator.public_key, custodianPublicKey: custodian.public_key };
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => env.cleanup());

describe('custody (adr-escrow/3 with the record)', () => {
  it('sends escrow + escrow_sha256 with every record; receipt and leaf commit to it; owner opens its own envelope', async () => {
    env.ledger.escrowRequired = true;
    const c = await configured(env, { custody });
    const h = await c.recordIntent(payIntent);
    expect(h.status).toBe('submitted');
    const ev = c.exportEvidence(h.record_hash);
    expect(ev.escrow).toBeDefined();
    expect((h.receipt!.payload as { escrow_sha256?: string }).escrow_sha256).toBe(escrowSha256(ev.escrow));
    const o = await openEscrowCustodyWithKey('owner', fromB64url(owner.secret_key), ev.escrow);
    expect(o.record).toEqual(c.exportOriginal(h.record_hash).record);
    // includeRawInput (default true): the raw user input is in the full record (hashed + escrowed), never in the submission
    expect((o.record.ext as Record<string, unknown>).input_summary).toBe(payIntent.input_summary);
    expect(JSON.stringify(ev.envelope.record)).not.toContain('補償');
    const bundle = await c.fetchProofBundle(h.record_hash);
    expect((bundle.entry as { leaf_input: { escrow_sha256?: string } }).leaf_input.escrow_sha256).toBe(escrowSha256(ev.escrow));
  });

  it('includeRawInput: false keeps only the hash', async () => {
    const c = await configured(env, { includeRawInput: false });
    const h = await c.recordIntent(payIntent);
    expect(c.exportOriginal(h.record_hash).record.ext).toBeUndefined();
  });

  it('A requires escrow, client has none → payment rejected (fail-closed, not executed); fail-open record marked rejected', async () => {
    const c = await configured(env, { custody }); // config goes through with custody
    const bare = await env.open({ storePath: env.storePath + '.bare' });
    env.ledger.escrowRequired = true;
    await expect(bare.recordConfig({ tool_manifest_hash: 'ab'.repeat(32), capture_policy_hash: 'cd'.repeat(32) })).resolves.toMatchObject({ status: 'rejected' });
    await expect(bare.recordIntent(payIntent)).rejects.toBeInstanceOf(LedgerRejectedError);
    expect((await c.recordIntent(mailIntent)).status).toBe('submitted');
  });

  it('A down: payment still fail-closed; the queued record is resent later with the SAME escrow bytes', async () => {
    env.ledger.escrowRequired = true;
    const c = await configured(env, { custody });
    env.ledger.inject('http_503', 10);
    let err: unknown;
    try {
      await c.recordIntent(payIntent);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FailClosedError);
    const h = (err as FailClosedError).handle;
    const before = c.custodyEnvelope(h.record_hash);
    env.ledger.clearFaults();
    env.ledger.escrowRequired = true;
    expect((await c.flush()).stopped_reason).toBeNull();
    const after = c.getRecord(h.record_hash)!;
    expect(after.status).toBe('submitted');
    expect((after.receipt!.payload as { escrow_sha256?: string }).escrow_sha256).toBe(escrowSha256(before));
  });

  it('a receipt that does not commit to the escrow is refused (receipt_invalid escrow_not_committed)', async () => {
    const c = await configured(env, { custody });
    env.ledger.inject('drop_escrow_commit', 1);
    const h = await c.recordIntent(mailIntent);
    expect(h.status).toBe('queued');
    expect(env.events.some((e) => e.type === 'receipt_invalid' && /escrow_sha256/.test(e.detail ?? ''))).toBe(true);
  });

  it('pinned key id mismatch or a malformed key refuses to start', async () => {
    await expect(env.open({ custody: { ...custody, operatorKeyId: custodian.key_id } })).rejects.toBeInstanceOf(RecordInputError);
    await expect(env.open({ storePath: env.storePath + '.2', custody: { ...custody, custodianPublicKey: 'AAAA' } })).rejects.toBeInstanceOf(RecordInputError);
  });

  it('v0.1.11: custody.deployerPublicKey (retired deployer wrap) refuses to start', async () => {
    const d = generateEscrowKeyPair();
    await expect(env.open({ storePath: env.storePath + '.3', custody: { ...custody, deployerPublicKey: d.public_key } })).rejects.toThrow(/not supported since v0\.1\.11/);
  });

  it('v0.1.11: destroyOriginals deletes the local copy only — no request to ADR Ledger; queued records are refused', async () => {
    const c = await configured(env, { custody });
    const h = await c.recordIntent(mailIntent);
    const out = await c.destroyOriginals([h.record_hash], 'data_subject_request');
    expect(out).toEqual({ destroyed: [h.record_hash], scope: 'local', adr_escrow: 'kept' });
    expect(() => c.exportOriginal(h.record_hash)).toThrow(/destroyed/);
    expect(c.custodyEnvelope(h.record_hash)).toBeNull();
    expect(c.getRecord(h.record_hash)!.receipt).not.toBeNull();
    env.ledger.inject('http_503', 10);
    const q = await c.recordIntent(mailIntent);
    expect(q.status).toBe('queued');
    await expect(c.destroyOriginals([q.record_hash])).rejects.toThrow(/no receipt/);
    expect(c.exportOriginal(q.record_hash).record).toBeTruthy();
  });
});
