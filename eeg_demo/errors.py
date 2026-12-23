"""Structured errors for the standalone MIA EEG Research Demo."""

from __future__ import annotations


class PipelineError(Exception):
    """Expected, user-readable pipeline error mapped to an API response."""

    def __init__(self, code: str, message: str, *, status_code: int = 422, details: dict | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}

    def to_dict(self) -> dict:
        payload = {"code": self.code, "message": self.message}
        if self.details:
            payload["details"] = self.details
        return payload
