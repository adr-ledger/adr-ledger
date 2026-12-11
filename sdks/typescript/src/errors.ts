// Error classes of the SDK (frozen interface, see sdks/README.md §5).

import type { RecordHandle } from './types.js';

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The local original store could not durably write the record (nothing was sent to ADR Ledger). */
export class StoreWriteError extends LedgerError {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
  }
}

/** Input violates spec v0.1 (e.g. non-finite number, reserved key, missing config). Nothing stored. */
export class RecordInputError extends LedgerError {}

/**
 * fail-closed: ADR Ledger was unavailable (or returned an invalid receipt) for an intent whose action class is
 * fail-closed. The caller MUST NOT perform the action. The intent stays in the local store and the
 * offline queue (it is late-submitted later), followed by an automatic result with
 * result_status "not_executed".
 */
export class FailClosedError extends LedgerError {
  constructor(
    message: string,
    readonly handle: RecordHandle,
    readonly reason: 'unavailable' | 'receipt_invalid' | 'rejected',
    readonly blockedResult: RecordHandle | null,
  ) {
    super(message);
  }
}

/** A answered 4xx (other than 409) for a fail-closed intent. Usually configuration (unknown/revoked key). */
export class LedgerRejectedError extends FailClosedError {}

/** A returned a receipt that does not verify (signature, record_hash, leaf_hash, unknown ADR Ledger key). */
export class ReceiptInvalidError extends LedgerError {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/**
 * v0.1.8 逐筆確認（requireConfirmation）：使用者未確認——拒絕（rejected）、逾時（timeout）、確認回呼丟例外（error）、
 * 確認內容與執行參數不符（mismatch）。動作**沒有執行**；intent（含確認結果）與 result_status "not_executed" 已照樣記錄。
 * `intent`／`result` 為兩筆紀錄（原文庫寫入失敗等少數情形為 null）；`cause` 為回呼丟出之例外（outcome = error）。
 */
export class ActionNotConfirmedError extends LedgerError {
  constructor(
    message: string,
    readonly outcome: 'rejected' | 'timeout' | 'error' | 'mismatch',
    readonly intent: RecordHandle | null,
    readonly result: RecordHandle | null,
    readonly detail: string,
    readonly cause?: unknown,
  ) {
    super(message);
  }
}

/** v0.1.9 (E1): ADR Ledger refused a custody request (e.g. 409 legal_hold: a dispute preservation notice covers the records). */
export class CustodyRequestError extends LedgerError {
  constructor(
    message: string,
    readonly error: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}
