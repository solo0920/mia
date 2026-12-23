"""Structured errors for A1 Model Trust Gate and holdout governance."""

from __future__ import annotations

from typing import Any


class ModelTrustError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
        *,
        status_code: int = 400,
    ) -> None:
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.details = dict(details or {})
        self.status_code = int(status_code)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": False,
            "code": self.code,
            "message": self.message,
            **self.details,
        }
        return payload
