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
