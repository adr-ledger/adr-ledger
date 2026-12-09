// RFC 6962 §2.1 Merkle Hash Tree with storage of perfect (aligned, power-of-two) subtrees only.
//
// A "node" (level, index) is the root of the perfect subtree covering leaves
// [index * 2^level, (index + 1) * 2^level). Every root and proof for any tree size
// is assembled from such nodes, so the store only ever appends .

import { sha256 } from './hash.js';
import { bytesEqual, concatBytes, fromHex, toHex } from './encoding.js';

const LEAF_PREFIX = new Uint8Array([0x00]);
const NODE_PREFIX = new Uint8Array([0x01]);

export function leafHash(leafInput: Uint8Array): Uint8Array {
  return sha256(concatBytes(LEAF_PREFIX, leafInput));
}

export function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(concatBytes(NODE_PREFIX, left, right));
}

export const EMPTY_ROOT = sha256(new Uint8Array(0));

/** Largest power of two strictly less than n (n >= 2). */
export function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

export type NodeGetter = (level: number, index: number) => Uint8Array;

/** Hash of leaves [start, end). Uses stored perfect nodes; recursion follows RFC 6962 splits. */
export function rangeHash(get: NodeGetter, start: number, end: number): Uint8Array {
  const n = end - start;
  if (n <= 0) throw new Error('empty range');
  // perfect aligned subtree?
  if ((n & (n - 1)) === 0 && start % n === 0) {
    return get(Math.log2(n), start / n);
  }
  const k = splitPoint(n);
  return nodeHash(rangeHash(get, start, start + k), rangeHash(get, start + k, end));
}

export function rootHash(get: NodeGetter, treeSize: number): Uint8Array {
  if (treeSize === 0) return EMPTY_ROOT;
  return rangeHash(get, 0, treeSize);
}

/** RFC 6962 §2.1.1 PATH(m, D[start:end]) — audit path, leaf-to-root order. */
function path(get: NodeGetter, m: number, start: number, end: number): Uint8Array[] {
  const n = end - start;
  if (n === 1) return [];
  const k = splitPoint(n);
  if (m < k) return [...path(get, m, start, start + k), rangeHash(get, start + k, end)];
  return [...path(get, m - k, start + k, end), rangeHash(get, start, start + k)];
}

export function inclusionProof(get: NodeGetter, index: number, treeSize: number): Uint8Array[] {
  if (!(index >= 0 && index < treeSize)) throw new Error('index out of range');
  return path(get, index, 0, treeSize);
}

/** RFC 6962 §2.1.2 SUBPROOF(m, D[start:end], b). */
function subproof(get: NodeGetter, m: number, start: number, end: number, b: boolean): Uint8Array[] {
  const n = end - start;
  if (m === n) return b ? [] : [rangeHash(get, start, end)];
  const k = splitPoint(n);
  if (m <= k) return [...subproof(get, m, start, start + k, b), rangeHash(get, start + k, end)];
  return [...subproof(get, m - k, start + k, end, false), rangeHash(get, start, start + k)];
}

export function consistencyProof(get: NodeGetter, first: number, second: number): Uint8Array[] {
  if (!(first >= 0 && first <= second)) throw new Error('invalid sizes');
  if (first === 0 || first === second) return [];
  return subproof(get, first, 0, second, true);
}

/** Collects which perfect nodes a computation needs, so callers can batch-fetch them first. */
export function requiredNodes(compute: (get: NodeGetter) => unknown): Array<[number, number]> {
  const seen = new Map<string, [number, number]>();
  const zero = new Uint8Array(32);
  compute((level, index) => {
    seen.set(`${level}:${index}`, [level, index]);
    return zero;
  });
  return [...seen.values()];
}

/** Nodes that become complete when leaf `index` is appended: (0,index), then parents while aligned. */
export function nodesCompletedByAppend(index: number): Array<[number, number]> {
  const out: Array<[number, number]> = [[0, index]];
  let level = 0;
  let i = index;
  while (i % 2 === 1) {
    i = (i - 1) / 2;
    level += 1;
    out.push([level, i]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Verification (RFC 9162 §2.1.3.2 and §2.1.4.2). Pure functions; usable by the verifier offline.

export function verifyInclusion(
  leaf: Uint8Array,
  index: number,
  treeSize: number,
  proof: Uint8Array[],
  root: Uint8Array,
): boolean {
  if (!(index >= 0 && index < treeSize)) return false;
  let fn = index;
  let sn = treeSize - 1;
  let r = leaf;
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = nodeHash(p, r);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      r = nodeHash(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && bytesEqual(r, root);
}

export function verifyConsistency(
  first: number,
  second: number,
  proof: Uint8Array[],
  firstRoot: Uint8Array,
  secondRoot: Uint8Array,
): boolean {
  if (first < 0 || first > second) return false;
  if (first === second) return proof.length === 0 && bytesEqual(firstRoot, secondRoot);
  if (first === 0) return proof.length === 0; // empty tree is consistent with anything
  let path = proof;
  // If first is an exact power of two, prepend first_hash.
  if ((first & (first - 1)) === 0) path = [firstRoot, ...proof];
  if (path.length === 0) return false;
  let fn = first - 1;
  let sn = second - 1;
  while (fn % 2 === 1) {
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  let fr = path[0]!;
  let sr = path[0]!;
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      fr = nodeHash(c, fr);
      sr = nodeHash(c, sr);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      sr = nodeHash(sr, c);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && bytesEqual(fr, firstRoot) && bytesEqual(sr, secondRoot);
}

// ---------------------------------------------------------------------------------------------
// In-memory tree (tests, verifier, reference for the DB implementation).

export class MemoryMerkleTree {
  private nodes = new Map<string, Uint8Array>();
  private size = 0;

  get treeSize(): number {
    return this.size;
  }

  append(leafInput: Uint8Array): Uint8Array {
    const lh = leafHash(leafInput);
    this.appendLeafHash(lh);
    return lh;
  }

  appendLeafHash(lh: Uint8Array): void {
    const index = this.size;
    for (const [level, idx] of nodesCompletedByAppend(index)) {
      if (level === 0) this.nodes.set(`0:${idx}`, lh);
      else this.nodes.set(`${level}:${idx}`, nodeHash(this.get(level - 1, idx * 2), this.get(level - 1, idx * 2 + 1)));
    }
    this.size += 1;
  }

  get = (level: number, index: number): Uint8Array => {
    const v = this.nodes.get(`${level}:${index}`);
    if (!v) throw new Error(`missing node ${level}:${index}`);
    return v;
  };

  root(treeSize = this.size): Uint8Array {
    return rootHash(this.get, treeSize);
  }

  inclusionProof(index: number, treeSize = this.size): Uint8Array[] {
    return inclusionProof(this.get, index, treeSize);
  }

  consistencyProof(first: number, second = this.size): Uint8Array[] {
    return consistencyProof(this.get, first, second);
  }
}

/** Reference RFC 6962 MTH directly over leaf hashes (no stored nodes). Used to cross-check. */
export function referenceRoot(leafHashes: Uint8Array[]): Uint8Array {
  if (leafHashes.length === 0) return EMPTY_ROOT;
  if (leafHashes.length === 1) return leafHashes[0]!;
  const k = splitPoint(leafHashes.length);
  return nodeHash(referenceRoot(leafHashes.slice(0, k)), referenceRoot(leafHashes.slice(k)));
}

export const hexList = (xs: Uint8Array[]): string[] => xs.map(toHex);
export const unhexList = (xs: string[]): Uint8Array[] => xs.map(fromHex);
