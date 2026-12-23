"""Structured errors for D deployment and runtime utilities."""

from __future__ import annotations

from typing import Any


class DeploymentError(Exception):
    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.details = dict(details or {})
        self.status_code = int(status_code)

    def to_dict(self) -> dict[str, Any]:
        return {"ok": False, "code": self.code, "message": self.message, **self.details}
