"""Structured errors for the shared EEG preprocessing contract."""

from __future__ import annotations

from typing import Any


class PreprocessingContractError(Exception):
    """Structured error with stable code, message and optional details."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.details = dict(details or {})

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        payload.update(self.details)
        return payload
