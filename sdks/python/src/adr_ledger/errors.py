"""Error classes (frozen interface, sdks/README.md §5)."""
from __future__ import annotations

from typing import TYPE_CHECKING, Optional

if TYPE_CHECKING:  # pragma: no cover
    from .client import RecordHandle


class LedgerError(Exception):
    pass


class StoreWriteError(LedgerError):
    """The local original store could not durably write the record (nothing was sent to ADR Ledger)."""


class RecordInputError(LedgerError):
    """Input violates spec v0.1. Nothing stored, nothing sent."""


class CanonicalizationError(RecordInputError):
    def __init__(self, message: str, path: str = "$"):
        super().__init__(f"{message} at {path or '$'}")
        self.path = path


class FailClosedError(LedgerError):
    """A unavailable / receipt invalid / rejected for a fail-closed intent: the action MUST NOT be executed."""

    def __init__(self, message: str, handle: "RecordHandle", reason: str, blocked_result: Optional["RecordHandle"]):
        super().__init__(message)
        self.handle = handle
        self.reason = reason
        self.blocked_result = blocked_result


class LedgerRejectedError(FailClosedError):
    """A answered 4xx (other than 409) for a fail-closed intent."""


class ReceiptInvalidError(LedgerError):
    def __init__(self, message: str, code: str):
        super().__init__(message)
        self.code = code


class ActionNotConfirmedError(LedgerError):
    """v0.1.8 per-action confirmation (require_confirmation): the user did not confirm — rejected, timeout, the
    callback raised (error), or the shown content did not match the executed parameters (mismatch). The action was
    NOT executed; the intent (with the confirmation outcome) and a result_status "not_executed" were recorded."""

    def __init__(self, message: str, outcome: str, intent: Optional["RecordHandle"], result: Optional["RecordHandle"],
                 detail: str, cause: Optional[BaseException] = None):
        super().__init__(message)
        self.outcome = outcome
        self.intent = intent
        self.result = result
        self.detail = detail
        self.cause = cause


class CustodyRequestError(LedgerError):
    """v0.1.9 (E1): ADR Ledger refused a custody request (e.g. 409 legal_hold: a dispute preservation notice covers the records)."""

    def __init__(self, message: str, error: str, details=None):
        super().__init__(message)
        self.error = error
        self.details = details
