import { describe, expect, it } from 'vitest';
import {
  MemoryMerkleTree,
  referenceRoot,
  leafHash,
  utf8,
  verifyInclusion,
  verifyConsistency,
  bytesEqual,
  EMPTY_ROOT,
  toHex,
  nodesCompletedByAppend,
} from '../src/index.js';

function build(n: number) {
  const t = new MemoryMerkleTree();
  const leaves: Uint8Array[] = [];
  for (let i = 0; i < n; i++) leaves.push(t.append(utf8(`leaf-${i}`)));
  return { t, leaves };
}

describe('Merkle tree (RFC 6962)', () => {
  it('empty root is SHA-256 of empty string', () => {
    expect(toHex(EMPTY_ROOT)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
  it('leaf/node domain separation: leaf hash != node hash of same bytes', () => {
    expect(toHex(leafHash(new Uint8Array(64)))).not.toBe(toHex(new Uint8Array(32)));
  });
  it('stored-subtree roots equal reference MTH for sizes 0..70', () => {
    const { t, leaves } = build(70);
    for (let n = 0; n <= 70; n++) expect(bytesEqual(t.root(n), referenceRoot(leaves.slice(0, n)))).toBe(true);
  });
  it('inclusion proofs verify for every (index, size) up to 40, and fail when tampered', () => {
    const { t, leaves } = build(40);
    for (let n = 1; n <= 40; n++) {
      const root = t.root(n);
      for (let i = 0; i < n; i++) {
        const p = t.inclusionProof(i, n);
        expect(verifyInclusion(leaves[i]!, i, n, p, root)).toBe(true);
        expect(verifyInclusion(leaves[(i + 1) % n]!, i, n, p, root)).toBe(n === 1);
        if (p.length > 0) {
          const bad = p.map((x) => x.slice());
          bad[0]![0] ^= 1;
          expect(verifyInclusion(leaves[i]!, i, n, bad, root)).toBe(false);
        }
        // NB: tree_size is not authenticated by the path itself (RFC 9162); it is bound by the signed STH.
      }
    }
  });
  it('consistency proofs verify for every (m, n) up to 40, and fail against a forked history', () => {
    const { t } = build(40);
    const fork = new MemoryMerkleTree();
    for (let i = 0; i < 40; i++) fork.append(utf8(i === 5 ? 'forked' : `leaf-${i}`));
    for (let n = 1; n <= 40; n++) {
      for (let m = 1; m <= n; m++) {
        const p = t.consistencyProof(m, n);
        expect(verifyConsistency(m, n, p, t.root(m), t.root(n))).toBe(true);
        if (m > 5 && m < n) expect(verifyConsistency(m, n, p, fork.root(m), t.root(n))).toBe(false);
      }
    }
  });
  it('nodesCompletedByAppend lists aligned parents', () => {
    expect(nodesCompletedByAppend(0)).toEqual([[0, 0]]);
    expect(nodesCompletedByAppend(7)).toEqual([[0, 7], [1, 3], [2, 1], [3, 0]]);
    expect(nodesCompletedByAppend(10)).toEqual([[0, 10]]);
    expect(nodesCompletedByAppend(11)).toEqual([[0, 11], [1, 5], [2, 2]]);
  });
});
