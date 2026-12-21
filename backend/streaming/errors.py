"""Structured streaming errors shared by replay, session and API layers."""

from __future__ import annotations


class StreamError(Exception):
    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class SourceError(StreamError):
    pass


class ValidationError(StreamError):
    def __init__(self, message: str, *, code: str = "VALIDATION_ERROR") -> None:
        super().__init__(code, message, status_code=422)


class SpeedError(ValidationError):
    def __init__(self, message: str) -> None:
        super().__init__(message, code="INVALID_SPEED")


class SessionError(StreamError):
    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(code, message, status_code=status_code)


class ConflictError(StreamError):
    def __init__(self, message: str) -> None:
        super().__init__("BINDING_CONFLICT", message, status_code=409)


class NotFoundError(StreamError):
    def __init__(self, message: str = "工作階段不存在、已過期或伺服器已重新啟動") -> None:
        super().__init__("STALE_SESSION", message, status_code=404)


class RingBufferReleased(RuntimeError):
    pass
