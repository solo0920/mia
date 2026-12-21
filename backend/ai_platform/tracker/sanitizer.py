"""Runtime TelemetrySanitizer adapter over Foundation whitelist contracts."""

from __future__ import annotations

from typing import Any, Mapping

from .. import domain
from ..schema_validator import ContractError
from .interface import TrackerError


def _safe_contract_error(exc: ContractError) -> TrackerError:
    # Foundation sanitizer messages contain event_type/key names and finding
    # codes only, never raw values. Keep the structured code and message.
    return TrackerError(exc.code, exc.message)


class TelemetrySanitizer:
    """Whitelist-first telemetry gate used before any event or tag write."""

    def sanitize(self, event_type: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        try:
            return domain.sanitize_telemetry(event_type, payload)
        except ContractError as exc:
            raise _safe_contract_error(exc) from exc

    @staticmethod
    def sanitize_event(event: Mapping[str, Any]) -> dict[str, Any]:
        event_type = event.get("event_type") if isinstance(event, Mapping) else None
        payload = event.get("payload") if isinstance(event, Mapping) else None
        if not isinstance(event_type, str) or not isinstance(payload, Mapping):
            raise TrackerError("PHI_GATE_REJECTED", "event 缺少有效的 event_type 或 payload")
        sanitized_payload = TelemetrySanitizer().sanitize(event_type, payload)
        result = dict(event)
        result["payload"] = sanitized_payload
        return result

    def sanitize_tags(self, tags: Mapping[str, Any]) -> dict[str, Any]:
        return self.sanitize("tags_logged", tags)


def sanitize_telemetry(event_type: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """Convenience wrapper around :class:`TelemetrySanitizer`."""

    return TelemetrySanitizer().sanitize(event_type, payload)
