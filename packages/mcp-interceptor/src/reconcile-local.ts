// Customer / auditor-side reconciliation: whoever holds BOTH original stores (the agent's SDK store and the
// interceptor's store, format adr-ledger-store/1) can pair records by the real trace_id and compare the
// actual content — no reconcile_tag or ADR Ledger involvement needed. With the reconcile key it also re-derives each
// record's reconcile_tag, so a tag that does not match the record's own content is caught.
import { DatabaseSync } from 'node:sqlite';
import { reconcileTag } from '@adr-ledger/core';
import { contentHash } from '@adr-ledger/sdk';
import { mcpCallDigest } from './digest.js';

export type LocalStatus = 'paired' | 'content_mismatch' | 'sdk_only' | 'interceptor_only';

export interface LocalSide {
  record_hash: string;
  agent_id: string;
  /** Local queue status: submitted (ADR Ledger holds it) / pending (still queued) / rejected. */
  status: string;
  tool_name: string | null;
  result_status: string | null;
  content_digest: string;
  reconcile_tag: string | null;
  /** null = no key given or no tag; false = tag does not match trace + content (tampered or bug). */
  tag_valid: boolean | null;
}

export interface LocalItem {
  trace_id: string;
  phase: 'intent' | 'result';
  status: LocalStatus;
  duplicate: boolean;
  sdk: LocalSide[];
  interceptor: LocalSide[];
}

export interface LocalReport {
  generated_at: string;
  summary: Record<LocalStatus, number> & { items: number; untraced_sdk_records: number; invalid_tags: number };
  items: LocalItem[];
}

interface Rec {
  rh: string;
  agent: string;
  status: string;
  full: Record<string, unknown>;
}

function readStore(path: string): Rec[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT record_hash, agent_id, status, full_record FROM records WHERE phase IN ('intent','result') ORDER BY local_id`)
      .all() as Array<{ record_hash: string; agent_id: string; status: string; full_record: string }>;
    return rows.map((r) => ({ rh: r.record_hash, agent: r.agent_id, status: r.status, full: JSON.parse(r.full_record) }));
  } finally {
    db.close();
  }
}

/** Content digest of a stored record, comparable across writers. */
function digestOf(full: Record<string, unknown>): string {
  const ext = (full.ext ?? {}) as { adr_reconcile?: { content_digest?: string } };
  if (ext.adr_reconcile?.content_digest) return ext.adr_reconcile.content_digest;
  if (full.phase === 'intent') return mcpCallDigest(String(full.tool_name ?? ''), full.parameters);
  return typeof full.result_payload_hash === 'string' ? full.result_payload_hash : contentHash({ result_status: full.result_status ?? null });
}

export function reconcileStores(opts: { sdkStores: string[]; interceptorStores: string[]; reconcileKey?: Uint8Array; now?: () => Date }): LocalReport {
  const summary = { paired: 0, content_mismatch: 0, sdk_only: 0, interceptor_only: 0, items: 0, untraced_sdk_records: 0, invalid_tags: 0 };
  const groups = new Map<string, LocalItem>();
  const add = (side: 'sdk' | 'interceptor', r: Rec) => {
    const trace = r.full.trace_id;
    if (typeof trace !== 'string' || !trace) {
      if (side === 'sdk') summary.untraced_sdk_records++;
      return;
    }
    const phase = r.full.phase as 'intent' | 'result';
    const d = digestOf(r.full);
    const tag = typeof r.full.reconcile_tag === 'string' ? r.full.reconcile_tag : null;
    const tagValid = opts.reconcileKey && tag ? reconcileTag(opts.reconcileKey, trace, d) === tag : null;
    if (tagValid === false) summary.invalid_tags++;
    const k = `${phase}\u0000${trace}`;
    const g = groups.get(k) ?? { trace_id: trace, phase, status: 'paired' as LocalStatus, duplicate: false, sdk: [], interceptor: [] };
    g[side].push({
      record_hash: r.rh,
      agent_id: r.agent,
      status: r.status,
      tool_name: typeof r.full.tool_name === 'string' ? r.full.tool_name : null,
      result_status: typeof r.full.result_status === 'string' ? r.full.result_status : null,
      content_digest: d,
      reconcile_tag: tag,
      tag_valid: tagValid,
    });
    groups.set(k, g);
  };
  for (const p of opts.sdkStores) for (const r of readStore(p)) add('sdk', r);
  for (const p of opts.interceptorStores) for (const r of readStore(p)) add('interceptor', r);
  for (const g of groups.values()) {
    if (g.sdk.length && g.interceptor.length) {
      g.status = new Set([...g.sdk, ...g.interceptor].map((s) => s.content_digest)).size === 1 ? 'paired' : 'content_mismatch';
    } else g.status = g.sdk.length ? 'sdk_only' : 'interceptor_only';
    g.duplicate = g.sdk.length > 1 || g.interceptor.length > 1;
    summary[g.status]++;
    summary.items++;
  }
  return { generated_at: (opts.now?.() ?? new Date()).toISOString(), summary, items: [...groups.values()] };
}
