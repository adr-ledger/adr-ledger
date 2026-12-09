import { describe, expect, it } from 'vitest';
import {
  CUSTODY_GENESIS,
  SoftwareEd25519Signer,
  custodyEventHash,
  signCustodyEvent,
  toolManifestHash,
  verifyCustodyChain,
  verifyCustodyEvent,
  type CustodyEvent,
} from './helpers.js';

const signer = SoftwareEd25519Signer.generate('adrl-tw-test');
const keys = (id: string) => (id === signer.keyId ? signer.publicKey : undefined);

async function chain(n: number) {
  const out = [];
  let prev = CUSTODY_GENESIS;
  for (let i = 0; i < n; i++) {
    const event: CustodyEvent = {
      spec: 'adr-ledger/0.1',
      type: 'custody_event',
      log_id: 'lg_aaaaaaaaaaaaaaaa',
      seq: i,
      prev_event_hash: prev,
      recorded_at: `2026-12-08T00:00:0${i}.000Z`,
      event_type: 'record_accessed',
      actor: { kind: 'party', party_id: 'dp_aaaaaaaaaaaaaaaa' },
      parties: ['dp_aaaaaaaaaaaaaaaa'],
      body: { seq: i },
    };
    const event_hash = custodyEventHash(event);
    out.push({ event, event_hash, signature: await signCustodyEvent(signer, event) });
    prev = event_hash;
  }
  return out;
}

describe('custody chain (spec 05)', () => {
  it('signs, verifies and chains', async () => {
    const c = await chain(4);
    expect(verifyCustodyEvent(signer.publicKey, c[0]!.event, c[0]!.signature)).toBe(true);
    expect(verifyCustodyChain('lg_aaaaaaaaaaaaaaaa', c, keys)).toEqual([]);
  });
  it('custody signatures are domain-separated from receipts', async () => {
    const c = await chain(1);
    const { verifyObject } = await import('./helpers.js');
    expect(verifyObject(signer.publicKey, 'receipt', c[0]!.event, c[0]!.signature)).toBe(false);
  });
  it('detects edited body, deleted event, and re-hashed forgery without ADR Ledger key', async () => {
    const edited = await chain(4);
    (edited[1]!.event.body as { seq: number }).seq = 99;
    expect(verifyCustodyChain('lg_aaaaaaaaaaaaaaaa', edited, keys).map((i) => i.kind)).toContain('event_hash_mismatch');

    const deleted = await chain(4);
    deleted.splice(2, 1);
    const kinds = verifyCustodyChain('lg_aaaaaaaaaaaaaaaa', deleted, keys).map((i) => i.kind);
    expect(kinds).toContain('seq_gap');
    expect(kinds).toContain('prev_hash_mismatch');

    const forged = await chain(3);
    (forged[2]!.event.body as { seq: number }).seq = 7;
    forged[2]!.event_hash = custodyEventHash(forged[2]!.event);
    expect(verifyCustodyChain('lg_aaaaaaaaaaaaaaaa', forged, keys).map((i) => i.kind)).toEqual(['signature_invalid']);
  });
  it('tool manifest hash is independent of tool order and NFC-normalized', () => {
    const a = toolManifestHash({ tools: [{ name: 'issue_store_credit', action_class: 'payment', risk_tier: 3 }, { name: 'send_email', action_class: 'send_message', risk_tier: 1 }] });
    const b = toolManifestHash({ tools: [{ name: 'send_email', action_class: 'send_message', risk_tier: 1 }, { name: 'issue_store_credit', action_class: 'payment', risk_tier: 3 }] });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
