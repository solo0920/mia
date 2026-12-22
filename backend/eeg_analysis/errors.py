"""Structured error type for EEG analysis."""

from __future__ import annotations

from typing import Any


class EegAnalysisError(Exception):
    """Error carrying a stable machine-readable code and safe message."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            result["details"] = self.details
        return result
