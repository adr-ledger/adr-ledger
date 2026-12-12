// 原文加密託管 original escrow (adr-escrow/1, /2) — RETIRED in v0.1.12 (spec 06-escrow §7.13.1).
//
// The SDK background worker (seal to a pinned recipient key, upload to ADR Ledger and/or write a file for the deployer) was
// removed: an `escrow` option now refuses to start (client.ts). Originals are escrowed only together with the record
// (`custody`, adr-escrow/3). Envelopes stored before stay readable with core openEscrow / the verifier; the local store
// keeps its escrow_items table (store format unchanged).

import { escrowKeyId, fromB64url } from '@adr-ledger/core';

/** Convenience for tools: parse a recipient key and return its id (kept for reading old envelopes). */
export function escrowRecipientKeyId(publicKeyB64: string): string {
  return escrowKeyId(fromB64url(publicKeyB64));
}
