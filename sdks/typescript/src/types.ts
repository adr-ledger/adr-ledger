import type { RedactionOptions } from './redaction.js';
// Public types of the TypeScript SDK (frozen interface, see sdks/README.md).

import type { Receipt, Region, Signer } from '@adr-ledger/core';

export type ActionClass =
  | 'payment'
  | 'order'
  | 'send_message'
  | 'delete'
  | 'modify_record'
  | 'external_api'
  | 'file_write'
  | 'read_personal_data'
  | 'other';
export type FailMode = 'closed' | 'open';
export type FailPolicy = Partial<Record<ActionClass, FailMode>>;
export type RecordStatus = 'submitted' | 'queued' | 'rejected';
export type HumanInLoop = 'none' | 'pre_approved_scope' | 'approved_this_action' | 'human_present';
export type ApprovalKind = 'none' | 'ui_confirmation' | 'authz_grant' | 'pre_approved_batch';
export type ErrorCorrection = 'none' | 'confirm_step' | 'cancel_window' | 'review_hold';
export type ExcludedReason = 'size_limit' | 'binary_content' | 'secret' | 'personal_data_policy' | 'capture_policy';

/** Result of every record* call. */
export interface RecordHandle {
  record_hash: string;
  phase: 'intent' | 'result' | 'heartbeat' | 'config' | 'incident_notice';
  action_class: ActionClass | null;
  local_id: number;
  /** submitted = A receipt verified; queued = in offline queue (will be sent with late_submission=true); rejected = A refused (4xx). */
  status: RecordStatus;
  /** Which signed variant ADR Ledger holds (only meaningful once submitted). */
  late_submission: boolean;
  receipt: Receipt | null;
  log_id: string | null;
  seq: number | null;
}

/** Shared options of plaintext fields that ADR Ledger may see (each gated by a tenant switch at ADR Ledger, default off). */
export interface OptionalPlaintext {
  data_categories?: string[];
  recipient_domain?: string;
  payload_complete?: boolean;
  payload_bytes?: number;
  excluded?: Array<{ field: string; reason: ExcludedReason }>;
  /**
   * the MCP interceptor (additive): HMAC tag pairing this record with the MCP interceptor's record of the same call
   * (core reconcileTag; intent/result only). A rejects it unless the tenant enabled allow_reconcile_tag.
   */
  reconcile_tag?: string;
}

/** Hashed-only extras common to every phase. Never sent to ADR Ledger. */
export interface HashedExtras {
  /** Additional hashed fields named per spec 01 §2.2 (e.g. guardrail_verdicts, agent_build_hash). */
  fields?: Record<string, unknown>;
  /** Customer-defined fields (spec 01 §2.2: custom fields go under `ext`). */
  ext?: Record<string, unknown>;
}

export interface ApprovalInfo {
  approver_id?: string;
  approval_method?: string;
  approval_time?: string;
  approval_token_hash?: string;
  grant_ref?: string;
  authz_server_id?: string;
  grant_scope_hash?: string;
}

export interface IntentInput extends OptionalPlaintext, HashedExtras {
  action_class: ActionClass;
  risk_tier: 1 | 2 | 3;
  human_in_loop: HumanInLoop;
  approval_kind: ApprovalKind;
  error_correction_offered?: ErrorCorrection;
  tool_name: string;
  parameters?: unknown;
  endpoint?: string;
  amount?: string | number;
  currency?: string;
  counterparty?: string;
  approval?: ApprovalInfo;
  /** Raw user input summary; hashed into input_summary_hash (raw is not stored in the record). */
  input_summary?: unknown;
  input_summary_hash?: string;
  trace_id?: string;
  session_id?: string;
  parent_action_seq?: number;
  pre_state_hash?: string;
  /**
   * v0.1.8（只新增）：上游模型或平台 API 回傳的請求編號（雜湊欄位，「脈絡」群組；ADR Ledger 看不到）。
   * 出事時可與上游自己的紀錄交叉比對；ADR Ledger 不向上游查證，只固定此編號不晚於何時已被記錄。
   * 取法見 providerRequestIds()：provider_request_id ＝ request-id／x-request-id 標頭、AWS requestId；
   * provider_response_id ＝ 回應本文的 id（msg_…、chatcmpl-…、resp_…）。
   */
  provider_request_id?: string;
  provider_response_id?: string;
  /**
   * 平台模式（只新增）：本次執行時雲端代理人平台回報的代理人版本／模型版本。進 intent 的雜湊欄位
   * platform_name / platform_agent_id / platform_agent_version（未給 name / id 時沿用最近一次 recordPlatformConfig）；
   * model_id / model_version 有給時取代設定中的值（記「實際跑的」）。
   */
  platform?: PlatformRuntimeInfo;
}

/** 平台回報的執行時版本（例：Bedrock InvokeAgent trace 的 agentVersion、foundationModel）。 */
export interface PlatformRuntimeInfo {
  platform_name?: string;
  platform_agent_id?: string;
  /** 平台回報之代理人版本或 alias（字串；數字請先轉字串）。 */
  platform_agent_version: string;
  model_id?: string;
  model_version?: string;
}

/**
 * 平台模式：一次「建立／修改平台代理人設定」的 API 呼叫（請求與回應）記成一筆 config。
 * tool_manifest／capture_policy 未給（含 _hash）時沿用目前設定；第一次呼叫必須給。
 */
export interface PlatformConfigInput extends ConfigInput {
  /** 平台名稱，例 `aws-bedrock-agents`、`gcp-vertex-agent-engine`（自由字串，只進雜湊欄位）。 */
  platform_name: string;
  /** 平台上的代理人識別碼（平台配發）。 */
  platform_agent_id: string;
  /** 平台回應所載的代理人版本／alias／revision。 */
  platform_agent_version: string;
  /** API 名稱，例 `CreateAgent`、`UpdateAgent`、`CreateAgentAlias`、`reasoningEngines.patch`。 */
  platform_operation: string;
  /** 送給平台的請求本文（原樣；進 platform_request_hash，另存 ext.platform_request，除非 includeRawPlatformPayload=false）。 */
  platform_request: unknown;
  /** 平台回應本文（同上，ext.platform_response）。 */
  platform_response: unknown;
}

export interface ResultInput extends OptionalPlaintext, HashedExtras {
  /** e.g. "success" | "failure" | "partial" | "not_executed". */
  result_status: string;
  /** Raw result. Hashed into result_payload_hash; also kept in ext.result_payload unless includeRawResult=false. */
  result?: unknown;
  result_payload_hash?: string;
  post_state_hash?: string;
  pre_state_hash?: string;
  error?: string;
  /** Needed only when the intent is given as a bare hash that is not in the local store. */
  action_class?: ActionClass;
  trace_id?: string;
  session_id?: string;
  /** v0.1.8：動作本身呼叫之上游 API（例：金流、訂票平台）回傳之請求編號；同 IntentInput。 */
  provider_request_id?: string;
  provider_response_id?: string;
}

export interface ConfigInput extends HashedExtras {
  model_provider?: string;
  model_id?: string;
  model_version?: string;
  /** Raw system prompt (hashed into system_prompt_hash) or the hash itself. */
  system_prompt?: string;
  system_prompt_hash?: string;
  policy_doc?: string | Uint8Array;
  policy_doc_hash?: string;
  /** Tool manifest (list of tool definitions) or its hash. Required (directly or via hash). */
  tool_manifest?: unknown;
  tool_manifest_hash?: string;
  /** Capture policy (which tools / risk tiers / fields are recorded) or its hash. Required. */
  capture_policy?: unknown;
  capture_policy_hash?: string;
  /** Authorization scope granted to the agent (limits, allowed counterparties…). Stored in the record. */
  authorization_scope?: unknown;
}

export interface IncidentNoticeInput extends HashedExtras {
  discovered_at: string;
  notified_at?: string;
  notified_party?: string;
  notice_content?: string | Uint8Array;
  notice_content_hash?: string;
  related_record_hashes?: string[];
}

export interface LedgerEvent {
  type:
    | 'stored'
    | 'queued'
    | 'submitted'
    | 'late_submitted'
    | 'rejected'
    | 'receipt_invalid'
    | 'unavailable'
    | 'fail_closed'
    | 'recovered_receipt'
    | 'heartbeat_error'
    // 原文加密託管 escrow (added; never thrown into the main flow)
    | 'escrow_sealed'
    | 'escrow_uploaded'
    | 'escrow_written'
    | 'escrow_failed'
    // ADR Ledger answered 409 and holds a DIFFERENT envelope for this record (someone escrowed other bytes first)
    | 'escrow_conflict_mismatch'
    // ADR Ledger answered 422 escrow_key_revoked — the pinned recipient key was revoked (pin a new key; see sdks/README.md §10)
    | 'escrow_key_revoked'
    // 平台模式：執行時平台回報之代理人版本與最近一次經 SDK 記錄之設定不同（可能在平台主控台手動修改）
    | 'platform_version_unrecorded'
    // destroyOriginals(): the local originals were overwritten (v0.1.11: local copy only; the escrowed copy is not affected)
    | 'originals_destroyed'
    // v0.1.12: destroyOriginals() could not ask ADR Ledger about dispute holds and deleted anyway (destroyOriginalsHoldCheck 'fail_open')
    | 'hold_check_skipped'
    // v0.1.17 proof backfill (spec 04 §4; background, never thrown into the main flow): a proof bundle was stored / upgraded
    | 'proof_backfilled'
    // v0.1.17: a backfill pass or one record's fetch failed (logged only; recording is not affected)
    | 'proof_backfill_error';
  record_hash?: string;
  detail?: string;
  /** Set on events that need operator attention ('high' for escrow_conflict_mismatch). */
  severity?: 'high';
}

export interface PinnedLedgerKey {
  key_id: string;
  /** base64url raw Ed25519 public key (32 bytes). */
  public_key: string;
}

export interface LedgerClientOptions {
  baseUrl: string;
  apiToken: string;
  tenantId: string;
  agentId: string;
  homeRegion: Region;
  vendorId?: string;
  deployerId?: string;
  /** Agent signing key: a core Signer (HSM/KMS) or a raw 32-byte Ed25519 secret with its ADR Ledger-issued key id. */
  signer: Signer | { keyId: string; secretKey: Uint8Array };
  /** Local original store (SQLite file). One store per agent process. */
  storePath: string;
  /** Per-action-class override. Default: payment, delete = closed; everything else open. */
  failPolicy?: FailPolicy;
  /** Pinned ADR Ledger log keys. If omitted: trust-on-first-use of GET /v1/keys, persisted in the store. */
  ledgerKeys?: PinnedLedgerKey[];
  /** Per-request timeout (default 5000 ms). */
  timeoutMs?: number;
  /** Extra attempts for the synchronous send on network error / 5xx (default 1). */
  syncRetries?: number;
  /** Heartbeat interval (default 60000 ms; 0 disables the timer). */
  heartbeatIntervalMs?: number;
  /** Background flush interval while the queue is non-empty (default 5000 ms; 0 disables). */
  flushIntervalMs?: number;
  /**
   * Circuit breaker after ADR Ledger unavailability: fail-open records skip the sync attempt for this window
   * (default 2000 ms, doubling per consecutive failure up to breakerMaxMs = 30000). 0 disables.
   * Fail-closed intents always attempt.
   */
  breakerBaseMs?: number;
  breakerMaxMs?: number;
  /** Keep the raw result under ext.result_payload in result records (default true). */
  includeRawResult?: boolean;
  /**
   * v0.1.9 (E1): keep the raw user input (intent `input_summary`) under ext.input_summary of the full record (default true).
   * It is hashed like every hashed field and — with `custody` — goes into the encrypted original; it never reaches ADR Ledger in clear.
   */
  includeRawInput?: boolean;
  /**
   * v0.1.9 (E1 原文強制加密託管, spec 06-escrow §7): seal every record as adr-escrow/3 and send it in the SAME request as the
   * fingerprint (ADR Ledger stores both in one transaction; the receipt carries escrow_sha256). Required by tenants whose escrow
   * mode is `required` (else 422 escrow_required).
   */
  custody?: CustodyOptions;
  /** 平台模式：config 紀錄保留平台請求／回應原文於 ext.platform_request／platform_response（預設 true；只在本地原文庫）。 */
  includeRawPlatformPayload?: boolean;
  /**
   * A7（v0.1.19，spec 01 §9）遮蔽選項（建議用於只存指紋之免費開發者層）：intent／result／incident_notice 之雜湊欄位中，
   * 符合規則之值在算指紋前換成固定字串；遮蔽清單寫入雜湊欄位 redaction_manifest（＋redaction_manifest_hash），驗證器照列。
   * 被遮蔽之原值不進本地原文庫、不進託管，之後無法還原。預設不遮蔽。
   */
  redaction?: RedactionOptions;
  onEvent?: (e: LedgerEvent) => void;
  /**
   * RETIRED in v0.1.12 (spec 06-escrow §7.13.1): 原文加密託管 original escrow (adr-escrow/1, /2 — background upload to a
   * recipient key, or a file for direct delivery). Setting it refuses to start (RecordInputError). Kept in the type only
   * so that old configurations fail loudly instead of being silently ignored.
   * @deprecated retired; remove the option.
   */
  escrow?: EscrowOptions;
  /**
   * v0.1.12 (spec 06-escrow §7.13.4): destroyOriginals() first asks ADR Ledger whether a dispute preservation notice covers
   * the records (GET /v1/dispute-holds) and refuses to delete held ones. When ADR Ledger cannot answer:
   * 'fail_closed' (default) refuses to delete; 'fail_open' deletes anyway and emits a 'hold_check_skipped' event.
   */
  destroyOriginalsHoldCheck?: 'fail_closed' | 'fail_open';
  /**
   * v0.1.17 (spec 04 §4, added 2027-01-01): background proof backfill — fetch the complete proof bundle (inclusion proof,
   * STH, RFC 3161 timestamps, OpenTimestamps with region_head) of every submitted record that has none locally yet, verify
   * it locally and keep it in the local store, so the fingerprint layer stays verifiable offline even if ADR Ledger is gone.
   * Read-only; runs outside the recording lock, never touches the send / fail-closed path, never throws (failures are
   * logged as 'proof_backfill_error' events). Default: on (daily); `false` turns it off. Stores without proof support
   * (e.g. a custom store backend) disable it silently.
   */
  proofBackfill?: boolean | ProofBackfillOptions;
  /** Injectable fetch (tests, proxies). */
  fetch?: typeof fetch;
  /** Injectable clock (tests). */
  now?: () => Date;
  /** @internal test hooks; not part of the frozen interface. */
  _testHooks?: TestHooks;
}

/** @internal */
export interface TestHooks {
  newSecret?: () => Uint8Array;
  beforeCommit?: () => void;
  afterStore?: (recordHash: string) => void | Promise<void>;
  afterSend?: (recordHash: string) => void | Promise<void>;
  /** v0.1.9: deterministic custody sealing (cross-language vectors only). */
  custodyRng?: () => import('@adr-ledger/core').EscrowCustodyTestRng;
}

/** v0.1.17 proof backfill settings (spec 04 §4). All optional. */
export interface ProofBackfillOptions {
  /** Run every this many ms (default 86_400_000 = once a day; 0 = no timer, call backfillProofs() yourself). */
  intervalMs?: number;
  /** First run this long after open (default 60_000; 0 = no first run). */
  initialDelayMs?: number;
  /** Also poll the tenant's latest STH this often and run when it grew (default 0 = off; e.g. 600_000). */
  sthPollMs?: number;
  /** Records read from the local store per page (default 100); a pass pages through every candidate. */
  batchSize?: number;
  /** At most this many records per pass (default 5000); the rest wait for the next pass. */
  maxPerPass?: number;
  /** Keep re-fetching a stored bundle whose OpenTimestamps anchor is not yet confirmed, for this many days after submission (default 14). */
  upgradeWindowDays?: number;
}

/** v0.1.17: result of one proof backfill pass. */
export interface ProofBackfillReport {
  /** Records looked at in this pass. */
  checked: number;
  /** Bundles stored for the first time. */
  stored: number;
  /** Stored bundles replaced by a more complete one (timestamp / anchor added or anchor confirmed). */
  upgraded: number;
  /** Not yet covered by an STH (within the MMD) — retried in a later pass. */
  not_yet_covered: number;
  /** Fetch or local verification failed (details in 'proof_backfill_error' events and proofBackfillStatus()). */
  failed: number;
  /** Why the pass did not run (or stopped early); null when it ran to the end. */
  skipped_reason: null | 'disabled' | 'store_unsupported' | 'closed' | 'ledger_unavailable' | 'unauthorized';
}

/** v0.1.17: local backfill state of one record (proofBackfillStatus). */
export interface ProofBackfillStatus {
  record_hash: string;
  /** bundle = GET …/proof/bundle (complete); inclusion = older service, inclusion proof + STH only; null = nothing stored yet. */
  source: 'bundle' | 'inclusion' | null;
  sth_tree_size: number | null;
  timestamped: boolean;
  anchor_status: null | 'pending' | 'bitcoin_unconfirmed' | 'confirmed';
  fetched_at: string | null;
  checked_at: string;
  attempts: number;
  last_error: string | null;
}

export interface OriginalBundle {
  spec: 'adr-ledger/0.1';
  type: 'original';
  record: Record<string, unknown>;
  /** base64url deriveSalt(m). m itself is never exported. */
  salt: string;
}

export interface EvidencePackage {
  original: OriginalBundle;
  /** v0.1.9 (E1): the adr-escrow/3 envelope sent with the record (when custody is configured). */
  escrow?: Record<string, unknown>;
  /** The exact envelope ADR Ledger accepted (or the one that will be sent). */
  envelope: { record: Record<string, unknown>; signature: { key_id: string; alg: 'Ed25519'; value: string } };
  receipt: Receipt | null;
  agent_key: { key_id: string; alg: 'Ed25519'; public_key: string };
  /** v0.1.17: the proof bundle kept by the backfill (spec 04 §4), when one is stored. */
  proof_bundle?: Record<string, unknown>;
}

export interface FlushReport {
  sent: number;
  rejected: number;
  remaining: number;
  stopped_reason: null | 'unavailable' | 'receipt_invalid';
}

/** v0.1.9 (E1): the keys of the adr-escrow/3 wraps — all X25519 public keys, base64url, pinned locally (never taken from ADR Ledger). */
export interface CustodyOptions {
  /** The agent operator's OWN key: it can always read its records back (GET /v1/escrow/sealed/{record_hash}). */
  ownerPublicKey: string;
  /** ADR Ledger's operator-layer key (compare with GET /v1/public/escrow-layer-keys; fingerprint published by ADR Ledger). */
  operatorPublicKey: string;
  /** Custodian-layer key (obtained outside ADR Ledger; compare its fingerprint with the custodian's publication). */
  custodianPublicKey: string;
  /** Optional backup custodian (reserved; double layer with the same operator key). */
  custodianBackupPublicKey?: string;
  /** NOT SUPPORTED since v0.1.11 (the deployer wrap was retired; originals are held by the third-party custodian only): setting it refuses to start. */
  deployerPublicKey?: string;
  /** Optional cross-checks: expected key ids (SHA-256 fingerprints) given out of band; a mismatch refuses to start. */
  operatorKeyId?: string;
  custodianKeyId?: string;
}

/** 原文加密託管: original escrow options. */
export interface EscrowOptions {
  /** Recipient (deployer, or the customer in D-only) X25519 public key, base64url — pinned locally, never fetched from ADR Ledger. */
  recipientPublicKey: string;
  /** Optional cross-check: the expected key id (SHA-256 fingerprint) given out of band by the key holder. */
  recipientKeyId?: string;
  /** upload = send to ADR Ledger (default); file = write <record_hash>.escrow.json into outDir (direct to deployer); both. */
  mode?: 'upload' | 'file' | 'both';
  outDir?: string;
  /** Background retry interval (default 10000 ms; 0 disables the timer — call flushEscrow()). */
  retryIntervalMs?: number;
}

export interface EscrowPendingItem {
  record_hash: string;
  local_id: number;
  phase: string;
  /** seal = not yet encrypted; record_submission = waiting for the hash to reach ADR Ledger first; upload / file = delivery pending. */
  waiting_for: 'seal' | 'record_submission' | 'upload' | 'file';
  recipient_key_id: string | null;
  attempts: number;
  last_error: string | null;
  /** Anomaly that stops automatic upload of this record ; null when none. */
  anomaly: EscrowAnomaly | null;
  /** sealed to (or, unsealed, waiting for) a recipient key known to be revoked — pin the deployer's new key. */
  recipient_key_revoked?: boolean;
}

/**
 * A answered 409 escrow_conflict and the envelope it holds is NOT the one this SDK sealed: the escrow slot for
 * this record was taken by other bytes (e.g. a token holder uploaded a placeholder first). A is append-only,
 * so this record's real ciphertext can only reach the deployer by direct hand-over (exportEscrow / file mode).
 * Persisted in the store (meta key "escrow_anomaly:<record_hash>", same format in the Python SDK).
 */
export interface EscrowAnomaly {
  kind: 'escrow_conflict_mismatch';
  severity: 'high';
  record_hash: string;
  recipient_key_id: string;
  /** SHA-256 of the local envelope's JCS text. */
  local_envelope_sha256: string;
  /** SHA-256 of the JCS text ADR Ledger holds. */
  ledger_envelope_sha256: string;
  /** Where the ledger hash came from: the 409 body (details.envelope_sha256) or a download of ADR Ledger's envelope. */
  source: '409_details' | 'download';
  detected_at: string;
}

export interface EscrowFlushReport {
  sealed: number;
  uploaded: number;
  written: number;
  failed: number;
  remaining: number;
  /** recipient_key_revoked = the pinned recipient key is revoked; escrow is paused until a new key is pinned. */
  stopped_reason: null | 'unavailable' | 'recipient_key_revoked';
  /** envelopes re-sealed this pass from a revoked key to the pinned key. */
  resealed?: number;
}
