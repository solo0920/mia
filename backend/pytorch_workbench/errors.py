"""Structured errors for backend PyTorch workbench jobs."""

from __future__ import annotations

from typing import Any


class WorkbenchError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code

    def to_dict(self) -> dict[str, Any]:
        return {"ok": False, "code": self.code, "message": self.message}
