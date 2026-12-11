// Submission record schemas (spec 01 §2.1). Single source of truth: FIELD_DEFS + PHASE_FIELDS.
// docs/spec/schemas/*.json are generated from this file (npm run spec:gen) and checked by tests.

import { idPattern, A_TIME_PATTERN } from './ids.js';

export const SCHEMA_VERSION = '0.1' as const;
export const PHASES = ['intent', 'result', 'heartbeat', 'config', 'incident_notice'] as const;
export type Phase = (typeof PHASES)[number];
export const REGIONS = ['tw', 'us', 'eu'] as const;
export type Region = (typeof REGIONS)[number];
export const ACTION_CLASSES = [
  'payment',
  'order',
  'send_message',
  'delete',
  'modify_record',
  'external_api',
  'file_write',
  'read_personal_data',
  'other',
] as const;
export const HUMAN_IN_LOOP = ['none', 'pre_approved_scope', 'approved_this_action', 'human_present'] as const;
export const APPROVAL_KINDS = ['none', 'ui_confirmation', 'authz_grant', 'pre_approved_batch'] as const;
export const ERROR_CORRECTION = ['none', 'confirm_step', 'cancel_window', 'review_hold'] as const;
export const EXCLUDED_REASONS = [
  'size_limit',
  'binary_content',
  'secret',
  'personal_data_policy',
  'capture_policy',
] as const;
export const DATA_CATEGORIES = [
  'name',
  'phone',
  'email',
  'address',
  'national_id',
  'birthdate',
  'payment_card',
  'bank_account',
  'health',
  'other_personal',
  'none',
] as const;

const hex64 = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const nonNegInt = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
// RFC 3339 date-time (client clock, recorded only). Bounded length; no free text.
const rfc3339 = {
  type: 'string',
  maxLength: 40,
  pattern: '^\\d{4}-\\d{2}-\\d{2}[Tt]\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?([Zz]|[+-]\\d{2}:\\d{2})$',
};
const hostname = '^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$';

export const FIELD_DEFS: Record<string, object> = {
  schema_version: { const: SCHEMA_VERSION },
  canonicalization: { const: 'jcs-1/nfc' },
  tenant_id: { type: 'string', pattern: idPattern('tn') },
  vendor_id: { type: 'string', pattern: idPattern('vd') },
  deployer_id: { type: 'string', pattern: idPattern('dp') },
  agent_id: { type: 'string', pattern: idPattern('ag') },
  phase: { enum: [...PHASES] },
  home_region: { enum: [...REGIONS] },
  client_time: rfc3339,
  prev_hash: hex64,
  record_hash: hex64,
  sdk_version: { type: 'string', maxLength: 64, pattern: '^[a-z0-9-]+/\\d+\\.\\d+\\.\\d+([-+][0-9A-Za-z.-]+)?$' },
  late_submission: { type: 'boolean' },
  payload_complete: { type: 'boolean' },
  payload_bytes: nonNegInt,
  excluded: {
    type: 'array',
    maxItems: 64,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['field', 'reason'],
      properties: {
        field: { type: 'string', pattern: '^[a-z0-9_.\\[\\]]{1,128}$' },
        reason: { enum: [...EXCLUDED_REASONS] },
      },
    },
  },
  tool_manifest_hash: hex64,
  capture_policy_hash: hex64,
  action_class: { enum: [...ACTION_CLASSES] },
  risk_tier: { type: 'integer', minimum: 1, maximum: 3 },
  human_in_loop: { enum: [...HUMAN_IN_LOOP] },
  approval_kind: { enum: [...APPROVAL_KINDS] },
  error_correction_offered: { enum: [...ERROR_CORRECTION] },
  intent_hash: hex64,
  config_hash: hex64,
  intent_seq: nonNegInt,
  records_since_last: nonNegInt,
  queue_depth: nonNegInt,
  agent_uptime: nonNegInt,
  data_categories: { type: 'array', uniqueItems: true, maxItems: DATA_CATEGORIES.length, items: { enum: [...DATA_CATEGORIES] } },
  recipient_domain: { type: 'string', maxLength: 253, anyOf: [{ pattern: hostname }, { pattern: idPattern('cp') }] },
};

export const COMMON_REQUIRED = [
  'schema_version',
  'canonicalization',
  'tenant_id',
  'agent_id',
  'phase',
  'home_region',
  'client_time',
  'prev_hash',
  'record_hash',
  'sdk_version',
] as const;
export const COMMON_OPTIONAL = [
  'vendor_id',
  'deployer_id',
  'late_submission',
  'payload_complete',
  'payload_bytes',
  'excluded',
] as const;

export const PHASE_FIELDS: Record<Phase, { required: string[]; optional: string[] }> = {
  intent: {
    required: ['action_class', 'risk_tier', 'human_in_loop', 'approval_kind', 'tool_manifest_hash'],
    optional: ['error_correction_offered', 'capture_policy_hash', 'data_categories', 'recipient_domain', 'config_hash'],
  },
  result: {
    required: ['action_class', 'intent_hash'],
    optional: ['intent_seq', 'capture_policy_hash', 'data_categories', 'recipient_domain', 'config_hash'],
  },
  heartbeat: { required: ['records_since_last', 'queue_depth', 'agent_uptime'], optional: [] },
  config: { required: ['tool_manifest_hash', 'capture_policy_hash'], optional: [] },
  incident_notice: { required: [], optional: [] },
};

/** Optional plaintext fields that the tenant must explicitly enable at ADR Ledger (default off). */
export const TENANT_GATED_FIELDS = ['data_categories', 'recipient_domain'] as const;
/** Names reserved by the spec and always rejected in v0.1. */
export const RESERVED_FIELDS = ['reconcile_tag'] as const;

export function phaseSchema(phase: Phase): Record<string, unknown> {
  const pf = PHASE_FIELDS[phase];
  const names = [...COMMON_REQUIRED, ...COMMON_OPTIONAL, ...pf.required, ...pf.optional];
  const properties: Record<string, object> = {};
  for (const n of names) {
    const def = FIELD_DEFS[n];
    if (!def) throw new Error(`no field def for ${n}`);
    properties[n] = n === 'phase' ? { const: phase } : def;
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `https://adr-ledger.dev/spec/0.1/record.${phase}.schema.json`,
    title: `ADR Ledger submission record (phase=${phase}), spec v0.1`,
    type: 'object',
    additionalProperties: false,
    required: [...COMMON_REQUIRED, ...pf.required],
    properties,
  };
}

export const signatureSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['key_id', 'alg', 'value'],
  properties: {
    key_id: { type: 'string', pattern: idPattern('ak') },
    alg: { const: 'Ed25519' },
    value: { type: 'string', pattern: '^[A-Za-z0-9_-]{86}$' },
  },
};

export const envelopeSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://adr-ledger.dev/spec/0.1/envelope.schema.json',
  title: 'ADR Ledger submission envelope, spec v0.1 (record validated per phase)',
  type: 'object',
  additionalProperties: false,
  required: ['record', 'signature'],
  properties: {
    record: { type: 'object' },
    signature: signatureSchema,
  },
};

export const A_TIME = { type: 'string', pattern: A_TIME_PATTERN };

export interface SubmissionRecord {
  schema_version: '0.1';
  canonicalization: 'jcs-1/nfc';
  tenant_id: string;
  agent_id: string;
  phase: Phase;
  home_region: Region;
  client_time: string;
  prev_hash: string;
  record_hash: string;
  sdk_version: string;
  [k: string]: unknown;
}

// ───────────── 規格 v0.1.6：schema $id 改用營運網域（docs/spec/README.md 變更紀錄） ─────────────
// v0.1～v0.1.5 的 $id 為 https://adr-ledger.dev/spec/0.1/…（該網域非 ADR Ledger 所有）。凍結版不改：phaseSchema()／envelopeSchema
// 與 docs/spec/schemas/*.json 維持原值；v0.1.6 起另立 docs/spec/schemas/0.1.6/*.json，$id 為 https://adrledger.com/spec/0.1.6/…，
// 官網同一網址提供下載。兩組 schema 除 $id 外內容相同；$id 只是識別字串，不進入任何簽章、雜湊或證明包，
// 舊紀錄、收據、證明包、證明書照舊驗證。下列函式供 SDK、驗證器、服務辨識兩種 $id。

/** 現行（v0.1.6 起）schema $id 前綴。 */
export const SCHEMA_ID_BASE = 'https://adrledger.com/spec/0.1.6/' as const;
/** 凍結版（v0.1～v0.1.5）schema $id 前綴；仍接受。 */
export const LEGACY_SCHEMA_ID_BASES = ['https://adr-ledger.dev/spec/0.1/'] as const;
/** 規格發布的 schema 檔名（envelope＋五種 phase）。 */
export const SCHEMA_FILES: readonly string[] = [...PHASES.map((p) => `record.${p}.schema.json`), 'envelope.schema.json'];

/** 以指定前綴（預設現行）組成 schema $id。 */
export function schemaId(file: string, base: string = SCHEMA_ID_BASE): string {
  if (!SCHEMA_FILES.includes(file)) throw new Error(`unknown schema file ${file}`);
  return base + file;
}

export interface ParsedSchemaId {
  file: string;
  base: string;
  /** true＝凍結版 $id（adr-ledger.dev） */
  legacy: boolean;
}

/** 辨識 ADR Ledger schema $id（現行或凍結版皆可）；不是則回傳 null。 */
export function parseSchemaId(id: unknown): ParsedSchemaId | null {
  if (typeof id !== 'string') return null;
  for (const base of [SCHEMA_ID_BASE, ...LEGACY_SCHEMA_ID_BASES]) {
    if (!id.startsWith(base)) continue;
    const file = id.slice(base.length);
    if (SCHEMA_FILES.includes(file)) return { file, base, legacy: base !== SCHEMA_ID_BASE };
  }
  return null;
}

export const isAcceptedSchemaId = (id: unknown): boolean => parseSchemaId(id) !== null;

/** 回傳 schema 的複本，$id 換成指定前綴（預設現行）；其餘內容不變。 */
export function withSchemaIdBase<T extends Record<string, unknown>>(schema: T, base: string = SCHEMA_ID_BASE): T {
  const p = parseSchemaId(schema.$id);
  if (!p) throw new Error(`not an ADR Ledger schema: ${String(schema.$id)}`);
  return { ...schema, $id: base + p.file };
}

/** v0.1.6 現行 $id 版本的 phase schema（內容同 phaseSchema）。 */
export const currentPhaseSchema = (phase: Phase): Record<string, unknown> => withSchemaIdBase(phaseSchema(phase));
/** v0.1.6 現行 $id 版本的信封 schema（內容同 envelopeSchema）。 */
export const currentEnvelopeSchema: Record<string, unknown> = withSchemaIdBase(envelopeSchema as Record<string, unknown>);

/**
 * v0.1.9（E1 原文強制加密託管，spec 02 §3 第 8b 項、06-escrow §7）：送件信封另可帶 `escrow`（adr-escrow/3 信封）與
 * `escrow_sha256`（＝SHA-256(JCS(escrow))），兩者同進同出。紀錄 schema 不變（仍為 schemas/0.1.6/），只另立本信封 schema
 * （docs/spec/schemas/0.1.9/envelope.schema.json）。既有 envelopeSchema／currentEnvelopeSchema 不變。
 */
export const CUSTODY_ENVELOPE_SCHEMA_ID = 'https://adrledger.com/spec/0.1.9/envelope.schema.json' as const;
export const custodyEnvelopeSchema: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: CUSTODY_ENVELOPE_SCHEMA_ID,
  title: 'ADR Ledger submission envelope, spec v0.1.9 (record validated per phase; optional escrow pair)',
  type: 'object',
  additionalProperties: false,
  required: ['record', 'signature'],
  properties: {
    record: { type: 'object' },
    signature: signatureSchema,
    escrow: { type: 'object', description: 'adr-escrow/3 envelope (spec 06-escrow §7.2); checked by the intake with a strict whitelist' },
    escrow_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'SHA-256(JCS(escrow)), lowercase hex' },
  },
  dependentRequired: { escrow: ['escrow_sha256'], escrow_sha256: ['escrow'] },
};
