// 證明包組裝（純函式）：由日誌項目、收據、STH、包含證明等零件組成 04-proof-bundle.md 格式。
// 服務端可直接呼叫；驗證器測試與範例也用它。

import { entryLeafHashHex, SPEC_ID, type LogEntry, type Receipt, type Sth } from './core.js';
import type { RegionHead } from './l2l3.js';

export interface ALogKey {
  key_id: string;
  alg: 'Ed25519';
  public_key: string;
  not_before?: string;
  not_after?: string;
}

export interface BundleParts {
  created_at: string;
  region: string;
  entry: LogEntry;
  receipt: Receipt;
  sth: Sth;
  audit_path: string[];
  consistency?: Array<{ first: number; second: number; proof: string[]; sth: Sth }>;
  timestamps?: Array<{ sth_tree_size: number; tsa: string; token: string; chain: string[] }>;
  anchors?: Array<{
    kind: 'opentimestamps';
    region_head: RegionHead;
    ots: string;
    bitcoin_block_height: number;
    /** 區塊頭快照（05-anchoring §3，選用）：高度 → 80 bytes hex */
    bitcoin_headers?: Record<string, string>;
    status?: 'pending' | 'bitcoin_unconfirmed' | 'confirmed';
  }>;
  a_log_keys: ALogKey[];
  agent_key: { key_id: string; alg: 'Ed25519'; public_key: string };
}

export function assembleBundle(p: BundleParts) {
  return {
    spec: SPEC_ID,
    type: 'proof_bundle' as const,
    created_at: p.created_at,
    region: p.region,
    entry: { leaf_input: p.entry, leaf_hash: entryLeafHashHex(p.entry) },
    receipt: p.receipt,
    inclusion: { seq: p.entry.seq, tree_size: p.sth.payload.tree_size, audit_path: p.audit_path },
    sth: p.sth,
    consistency: p.consistency ?? [],
    timestamps: p.timestamps ?? [],
    anchors: p.anchors ?? [],
    keys: { a_log_keys: p.a_log_keys, agent_key: p.agent_key },
  };
}

export type ProofBundle = ReturnType<typeof assembleBundle>;
