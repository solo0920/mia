"""Error types for the EEG -> DICOM conversion pipeline."""

from __future__ import annotations

from typing import Any


class EegDicomError(Exception):
    """Structured conversion error.

    Error messages must never include raw EDF header values or annotation text
    because those fields may contain PHI.
    """

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.details:
            payload["details"] = self.details
        return payload
