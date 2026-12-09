// Regtest-difficulty Bitcoin headers for local tests and the offline demo (never evidence).

import { sha256 } from '@noble/hashes/sha2.js';
import { parseBlockHeader, toHex, fromHex } from '../src/index.js';

/**
 * Mine a linked header chain [from, from+count) whose merkle roots come from `roots` (others:
 * deterministic filler). Deterministic: same input -> same headers.
 */
export function mineRegtestChain(roots: Map<number, Uint8Array>, from: number, count: number, baseTime = 1_765_000_000): Record<number, string> {
  const out: Record<number, string> = {};
  let prevHash: string | undefined;
  for (let height = from; height < from + count; height++) {
    const h = new Uint8Array(80);
    const dv = new DataView(h.buffer);
    dv.setUint32(0, 0x20000000, true);
    if (prevHash) h.set(fromHex(prevHash).reverse(), 4);
    h.set(roots.get(height) ?? sha256(new TextEncoder().encode(`filler ${height}`)), 36);
    dv.setUint32(68, baseTime + (height - from) * 600, true);
    dv.setUint32(72, 0x207fffff, true);
    for (let nonce = 0; ; nonce++) {
      dv.setUint32(76, nonce, true);
      const p = parseBlockHeader(h, 'regtest');
      if (p.powValid) {
        out[height] = toHex(h);
        prevHash = p.hash;
        break;
      }
    }
  }
  return out;
}
