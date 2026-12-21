"""Structured runtime errors for the MIA AI Platform execution control plane.

Messages never contain secrets, raw PHI or unbounded user input.
"""

from __future__ import annotations

from typing import Any


class PlatformError(ValueError):
    """Runtime error carrying a stable machine-readable code."""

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


def as_platform_error(exc: BaseException, default_code: str = "PLATFORM_ERROR") -> PlatformError:
    if isinstance(exc, PlatformError):
        return exc
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None)
    if code:
        return PlatformError(str(code), str(message or exc))
    return PlatformError(default_code, str(exc))


__all__ = ["PlatformError", "as_platform_error"]
