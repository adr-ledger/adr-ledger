// @adr-ledger/sdk — public surface (frozen: sdks/README.md).
export { LedgerClient, SDK_VERSION, DEFAULT_FAIL_POLICY, effectiveFailPolicy } from './client.js';
export { contentHash } from './hashing.js';
export { recordedAction, type RecordedActionOutcome } from './hooks.js';
// v0.1.8（只新增）：高風險動作逐筆確認、上游請求編號
export {
  requireConfirmation,
  DEFAULT_CONFIRM_ACTION_CLASSES,
  DEFAULT_CONFIRM_TIMEOUT_MS,
  type ConfirmCallback,
  type ConfirmationDecision,
  type ConfirmationRecord,
  type ConfirmationRequest,
  type ConfirmableIntentInput,
  type ConfirmedActionOutcome,
  type ConfirmedRun,
  type RequireConfirmationOptions,
} from './confirm.js';
export { providerRequestIds, withProviderIds, type ProviderIds } from './upstream.js';
export { coerceNumbers, esNumberString } from './numbers.js';
export { STORE_FORMAT } from './store.js';
export { escrowRecipientKeyId } from './escrow.js';
export {
  LedgerError,
  StoreWriteError,
  RecordInputError,
  FailClosedError,
  LedgerRejectedError,
  ReceiptInvalidError,
  ActionNotConfirmedError,
  CustodyRequestError,
} from './errors.js';
export { verifyReceiptAgainst } from './receipt.js';
export { assembleFullRecord, buildSubmission, plaintextFields } from './record.js';
export type * from './types.js';
// A7（v0.1.19，spec 01 §9）遮蔽選項
export { applyRedaction, redactionManifestHash, REDACTION_FORMAT, DEFAULT_REDACTION_REPLACEMENT, type RedactionOptions, type RedactionManifest } from './redaction.js';
