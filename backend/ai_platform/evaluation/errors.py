"""Structured errors for the MIA Evaluation Center runtime."""

from __future__ import annotations

from typing import Any


class EvaluationError(ValueError):
    """Evaluation runtime error carrying a stable machine-readable code.

    Messages must never contain secrets, raw PHI, or unbounded user input.
    """

    def __init__(self, code: str, message: str, *, details: dict[str, Any] | None = None) -> None:
        self.code = code
        self.message = message
        self.details = details or {}
        super().__init__(f"{code}: {message}")

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.details:
            payload["details"] = self.details
        return payload
