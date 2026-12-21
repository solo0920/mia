"""Replaceable Tracker interface and structured tracker errors."""

from __future__ import annotations

from typing import Any, Mapping, Protocol, runtime_checkable

from .. import domain
from ..schema_validator import ContractError


class TrackerError(Exception):
    """Structured runtime error with a stable, non-PHI error code.

    ``message`` may contain event/key names or finding codes but must never
    contain raw telemetry values or raw artifact content.
    """

    def __init__(self, code: str, message: str | None = None, *, detail: str | None = None) -> None:
        self.code = code
        self.message = message or code
        self.detail = detail or self.message
        super().__init__(f"{self.code}: {self.message}")

    def to_dict(self) -> dict[str, Any]:
        return {"ok": False, "code": self.code, "message": self.message}


@runtime_checkable
class Tracker(Protocol):
    """Minimal tracking interface implemented by LocalTracker (or future adapters)."""

    def start_run(
        self,
        run_id: str,
        *,
        attempt: int = 1,
        execution_manifest_id: str | None = None,
        timestamp: str | None = None,
    ) -> dict[str, Any]: ...

    def log_params(
        self,
        run_id: str,
        params: Mapping[str, Any],
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]: ...

    def log_metrics(
        self,
        run_id: str,
        metrics: Mapping[str, Any],
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]: ...

    def set_tags(
        self,
        run_id: str,
        tags: Mapping[str, Any],
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]: ...

    def log_artifact(
        self,
        run_id: str,
        artifact_id: str | Mapping[str, Any],
        artifact_type: str | None = None,
        size_bytes: int | None = None,
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]: ...

    def end_run(
        self,
        run_id: str,
        status: str = "completed",
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]: ...


def validate_tracking_status_transition(current: str, next_status: str) -> str:
    """Validate a tracking_status transition and return ``next_status``.

    Delegates to the Foundation contract so the state machine has one source of
    truth. Illegal transitions raise :class:`TrackerError` with code
    ``TRACKING_STATUS_TRANSITION_INVALID`` (or ``TRACKING_STATUS_INVALID``).
    """

    try:
        domain.validate_tracking_status_transition(current, next_status)
    except ContractError as exc:
        raise TrackerError(exc.code, exc.message) from exc
    return next_status


def next_tracking_status(current: str, next_status: str) -> str:
    """Alias for :func:`validate_tracking_status_transition`."""

    return validate_tracking_status_transition(current, next_status)
