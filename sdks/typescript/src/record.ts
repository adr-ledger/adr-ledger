// Full record / submission record construction (spec 01 §1–§2). Pure functions, shared by the client
// and the cross-language fixture generator.

import {
  COMMON_OPTIONAL,
  COMMON_REQUIRED,
  FIELD_DEFS,
  PHASE_FIELDS,
  RECONCILE_TAG_FIELD,
  RECONCILE_TAG_PATTERN,
  RECONCILE_TAG_PHASES,
  type Phase,
} from '@adr-ledger/core';
import { RecordInputError } from './errors.js';

/** Plaintext (submission) field names allowed for a phase, derived from core's schema source. */
export function plaintextFields(phase: Phase): Set<string> {
  const pf = PHASE_FIELDS[phase];
  const names = new Set<string>([...COMMON_REQUIRED, ...COMMON_OPTIONAL, ...pf.required, ...pf.optional]);
  // the MCP interceptor (additive): optional reconcile_tag, accepted by ADR Ledger only when the tenant enabled it.
  if ((RECONCILE_TAG_PHASES as readonly string[]).includes(phase)) names.add(RECONCILE_TAG_FIELD);
  return names;
}

/** Definitions of plaintext fields added after v0.1 froze FIELD_DEFS . */
const EXTRA_DEFS: Record<string, Record<string, unknown>> = {
  [RECONCILE_TAG_FIELD]: { type: 'string', pattern: RECONCILE_TAG_PATTERN },
};

/** Every plaintext name of any phase: hashed fields may not reuse these names. */
export const ALL_PLAINTEXT_NAMES: ReadonlySet<string> = new Set([...Object.keys(FIELD_DEFS), RECONCILE_TAG_FIELD]);
// v0.1.8：user_confirm_hash 為 v2 使用者端收據保留之名稱（spec 01 §7.4；未啟用），本版不得出現於完整紀錄
const RESERVED_HASHED = new Set(['$c', 'user_confirm_hash']);

/** Validates a value against one FIELD_DEFS entry (subset of JSON Schema used by spec v0.1). */
function checkDef(def: Record<string, unknown>, v: unknown, path: string): string | null {
  if ('const' in def) return v === def.const ? null : `${path} must be ${JSON.stringify(def.const)}`;
  if ('enum' in def) return (def.enum as unknown[]).includes(v) ? null : `${path} must be one of ${(def.enum as unknown[]).join('/')}`;
  if ('anyOf' in def) {
    const base = { ...def };
    delete base.anyOf;
    const e = checkDef(base, v, path);
    if (e) return e;
    const alts = def.anyOf as Record<string, unknown>[];
    return alts.some((a) => checkDef({ type: def.type, ...a }, v, path) === null) ? null : `${path} does not match any allowed format`;
  }
  switch (def.type) {
    case 'string':
      if (typeof v !== 'string') return `${path} must be a string`;
      if (typeof def.maxLength === 'number' && v.length > def.maxLength) return `${path} too long`;
      if (typeof def.pattern === 'string' && !new RegExp(def.pattern).test(v)) return `${path} has invalid format`;
      return null;
    case 'integer':
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) return `${path} must be an integer`;
      if (typeof def.minimum === 'number' && v < def.minimum) return `${path} below minimum`;
      if (typeof def.maximum === 'number' && v > def.maximum) return `${path} above maximum`;
      return null;
    case 'boolean':
      return typeof v === 'boolean' ? null : `${path} must be a boolean`;
    case 'array': {
      if (!Array.isArray(v)) return `${path} must be an array`;
      if (typeof def.maxItems === 'number' && v.length > def.maxItems) return `${path} has too many items`;
      if (def.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) return `${path} items must be unique`;
      for (let i = 0; i < v.length; i++) {
        const e = checkDef(def.items as Record<string, unknown>, v[i], `${path}[${i}]`);
        if (e) return e;
      }
      return null;
    }
    case 'object': {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return `${path} must be an object`;
      const props = (def.properties ?? {}) as Record<string, Record<string, unknown>>;
      for (const r of (def.required as string[]) ?? []) if (!(r in (v as object))) return `${path}.${r} is required`;
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        const pd = props[k];
        if (!pd) return `${path}.${k} is not allowed`;
        const e = checkDef(pd, x, `${path}.${k}`);
        if (e) return e;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Client-side check of the plaintext part before anything is stored (ADR Ledger re-validates authoritatively). */
export function validatePlaintext(phase: Phase, plain: Record<string, unknown>): void {
  const allowed = plaintextFields(phase);
  const required = [...COMMON_REQUIRED, ...PHASE_FIELDS[phase].required].filter((f) => f !== 'record_hash');
  for (const r of required) if (plain[r] === undefined) throw new RecordInputError(`missing required field ${r} for phase ${phase}`);
  for (const [k, v] of Object.entries(plain)) {
    if (!allowed.has(k)) throw new RecordInputError(`field ${k} is not allowed in phase ${phase}`);
    const e = checkDef((FIELD_DEFS[k] ?? EXTRA_DEFS[k]) as Record<string, unknown>, v, k);
    if (e) throw new RecordInputError(e);
  }
}

/**
 * Assembles the full record = plaintext fields + hashed fields. Hashed field names may not shadow any
 * plaintext name (of any phase), and may not be record_hash / late_submission / $c.
 */
export function assembleFullRecord(
  phase: Phase,
  plain: Record<string, unknown>,
  hashed: Record<string, unknown>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(plain)) if (v !== undefined) clean[k] = v;
  validatePlaintext(phase, clean);
  const full: Record<string, unknown> = { ...clean };
  for (const [k, v] of Object.entries(hashed)) {
    if (v === undefined) continue;
    if (ALL_PLAINTEXT_NAMES.has(k) || RESERVED_HASHED.has(k)) {
      throw new RecordInputError(`hashed field name ${k} collides with a plaintext/reserved field name`);
    }
    full[k] = v;
  }
  return full;
}

/** Submission record (what ADR Ledger receives): the phase's plaintext fields of the full record + record_hash (+ late_submission). */
export function buildSubmission(
  full: Record<string, unknown>,
  recordHash: string,
  late: boolean,
): Record<string, unknown> {
  const phase = full.phase as Phase;
  const allowed = plaintextFields(phase);
  const sub: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(full)) if (allowed.has(k)) sub[k] = v;
  sub.record_hash = recordHash;
  if (late) sub.late_submission = true;
  return sub;
}
