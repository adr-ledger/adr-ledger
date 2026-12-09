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
