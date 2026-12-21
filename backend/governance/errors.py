"""Shared error type for dataset governance."""

from __future__ import annotations

import json
from typing import Any


class GovernanceError(Exception):
    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details

    def details_json(self) -> str | None:
        if self.details is None:
            return None
        return json.dumps(self.details, ensure_ascii=False)

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.details is not None:
            result["details"] = self.details
        return result
