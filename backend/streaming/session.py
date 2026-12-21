"""In-memory EEG streaming sessions, state machine, tickets and registry."""

from __future__ import annotations

import copy
import hashlib
import os
import secrets
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from . import (
    DEFAULT_COMMAND_TIMEOUT_MS,
    DEFAULT_DISCONNECT_GRACE_MS,
    DEFAULT_PAUSED_IDLE_TIMEOUT_MS,
    DEFAULT_READY_TIMEOUT_MS,
    DEFAULT_RING_CAPACITY,
    DEFAULT_SEND_TIMEOUT_MS,
    DEFAULT_SPEED,
    DEFAULT_TICKET_TTL_MS,
    DEFAULT_TOMBSTONE_TTL_MS,
    FIXTURE_DATASET_ID,
    FIXTURE_DATASET_VERSION,
    MAX_COMMAND_CACHE_ENTRIES,
    COMMAND_CACHE_TTL_MS,
)
from .errors import (
    ConflictError,
    NotFoundError,
    SessionError,
    SourceError,
    SpeedError,
    StreamError,
    ValidationError,
)
from .replay import FixtureSource, build_chunk, format_utc_microseconds, validate_speed
from .ring import BoundedChunkRing

ACTIVE_STATES = ("READY", "RUNNING", "PAUSED")
TERMINAL_STATES = ("STOPPED", "FAILED")
ALL_STATES = ("CREATED", "READY", "RUNNING", "PAUSED", "STOPPED", "FAILED")
ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "CREATED": {"READY", "FAILED"},
    "READY": {"RUNNING", "STOPPED", "FAILED"},
    "RUNNING": {"PAUSED", "STOPPED", "FAILED"},
    "PAUSED": {"RUNNING", "STOPPED", "FAILED"},
    "STOPPED": set(),
    "FAILED": set(),
}

ALLOWED_ACTIONS = ("start", "pause", "resume", "stop", "set_speed")
CREATE_FIELDS = {
    "request_id",
    "source_kind",
    "dataset_id",
    "dataset_version",
    "destination",
}

DEFAULT_FIXTURE_ENV = "MIA_STREAM_FIXTURE_PATH"


def _default_now_ms() -> int:
    return int(time.time() * 1000)


def _iso_from_ms(ms: int) -> str:
    return format_utc_microseconds(datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc))


@dataclass
class SessionConfig:
    ring_capacity: int = DEFAULT_RING_CAPACITY
    fixture_path: str | None = None
    ticket_ttl_ms: int = DEFAULT_TICKET_TTL_MS
    ready_timeout_ms: int = DEFAULT_READY_TIMEOUT_MS
    disconnect_grace_ms: int = DEFAULT_DISCONNECT_GRACE_MS
    paused_idle_timeout_ms: int = DEFAULT_PAUSED_IDLE_TIMEOUT_MS
    tombstone_ttl_ms: int = DEFAULT_TOMBSTONE_TTL_MS
    command_timeout_ms: int = DEFAULT_COMMAND_TIMEOUT_MS
    send_timeout_ms: int = DEFAULT_SEND_TIMEOUT_MS
    command_cache_max: int = MAX_COMMAND_CACHE_ENTRIES
    command_cache_ttl_ms: int = COMMAND_CACHE_TTL_MS


def validate_create_request(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise ValidationError("建立工作階段請求必須是 JSON 物件")
    unknown = sorted(set(raw.keys()) - CREATE_FIELDS)
    if unknown:
        raise ValidationError(f"建立工作階段請求包含未知欄位：{', '.join(unknown)}")
    missing = sorted(CREATE_FIELDS - set(raw.keys()))
    if missing:
        raise ValidationError(f"建立工作階段請求缺少欄位：{', '.join(missing)}")
    for key in CREATE_FIELDS:
        if not isinstance(raw[key], str) or raw[key].strip() == "":
            raise ValidationError(f"欄位 {key} 必須是非空字串")
    request_id = raw["request_id"].strip()
    try:
        parsed = uuid.UUID(request_id)
    except (ValueError, AttributeError, TypeError) as exc:
        raise ValidationError("request_id 必須是 UUID 格式", code="INVALID_REQUEST_ID") from exc
    if str(parsed) != request_id.lower():
        request_id = str(parsed)
    if raw["source_kind"].strip() != "fixture":
        raise ValidationError("source_kind 只接受內建 fixture", code="UNSUPPORTED_SOURCE")
    if raw["dataset_id"].strip() != FIXTURE_DATASET_ID:
        raise ValidationError(
            f"dataset_id 只接受內建 {FIXTURE_DATASET_ID}", code="UNSUPPORTED_DATASET"
        )
    if raw["dataset_version"].strip() != FIXTURE_DATASET_VERSION:
        raise ValidationError(
            f"dataset_version 只接受 {FIXTURE_DATASET_VERSION}", code="UNSUPPORTED_VERSION"
        )
    destination = raw["destination"].strip()
    if destination != "local":
        raise ValidationError(
            "destination 只接受本機 local；拒絕遠端／x570／外部 URL destination",
            code="UNSUPPORTED_DESTINATION",
        )
    return {
        "request_id": request_id,
        "source_kind": "fixture",
        "dataset_id": FIXTURE_DATASET_ID,
        "dataset_version": FIXTURE_DATASET_VERSION,
        "destination": "local",
    }


@dataclass
class TicketRecord:
    digest: str
    session_id: str
    server_instance_id: str
    purpose: str
    issued_at_ms: int
    expires_at_ms: int


class TicketStore:
    """In-memory single-use tickets; only SHA-256 digests are retained."""

    def __init__(self, now_ms: Callable[[], int] | None = None) -> None:
        self._now_ms = now_ms or _default_now_ms
        self._records: dict[str, TicketRecord] = {}

    def issue(
        self,
        session_id: str,
        server_instance_id: str,
        *,
        ttl_ms: int = DEFAULT_TICKET_TTL_MS,
        purpose: str = "ws",
    ) -> tuple[str, dict[str, Any]]:
        self._purge_expired()
        now = self._now_ms()
        ticket = secrets.token_urlsafe(32)
        digest = hashlib.sha256(ticket.encode("utf-8")).hexdigest()
        record = TicketRecord(
            digest=digest,
            session_id=session_id,
            server_instance_id=server_instance_id,
            purpose=purpose,
            issued_at_ms=now,
            expires_at_ms=now + ttl_ms,
        )
        self._records[digest] = record
        return ticket, {
            "expires_in_ms": ttl_ms,
            "expires_at_ms": record.expires_at_ms,
            "purpose": purpose,
        }

    def consume(
        self,
        ticket: str,
        session_id: str,
        server_instance_id: str,
        *,
        purpose: str = "ws",
    ) -> TicketRecord | None:
        if not isinstance(ticket, str) or ticket == "":
            return None
        digest = hashlib.sha256(ticket.encode("utf-8")).hexdigest()
        record = self._records.get(digest)
        if record is None:
            return None
        if record.expires_at_ms <= self._now_ms():
            self._records.pop(digest, None)
            return None
        if record.session_id != session_id:
            return None
        if record.server_instance_id != server_instance_id:
            return None
        if record.purpose != purpose:
            return None
        # Atomic single-use consume: removal happens synchronously before
        # any awaiting code runs.
        self._records.pop(digest, None)
        return record

    def invalidate_session(self, session_id: str) -> int:
        keys = [k for k, v in self._records.items() if v.session_id == session_id]
        for key in keys:
            self._records.pop(key, None)
        return len(keys)

    def invalidate_all(self) -> None:
        self._records.clear()

    def count(self) -> int:
        self._purge_expired()
        return len(self._records)

    def _purge_expired(self) -> None:
        now = self._now_ms()
        expired = [k for k, v in self._records.items() if v.expires_at_ms <= now]
        for key in expired:
            self._records.pop(key, None)


class StreamSession:
    """One in-memory replay streaming session."""

    def __init__(
        self,
        *,
        registry: "SessionRegistry",
        source: FixtureSource,
        request_binding: dict[str, str],
        session_id: str,
        stream_id: str,
        now_ms: int,
    ) -> None:
        self.registry = registry
        self.config = registry.config
        self.source = source
        self.request_binding = dict(request_binding)
        self.session_id = session_id
        self.stream_id = stream_id
        self.request_id = request_binding["request_id"]
        self.created_at_ms = now_ms
        self.state = "CREATED"
        self.reason: str | None = None
        self.history: list[str] = ["CREATED"]
        self.speed = DEFAULT_SPEED
        self.error_message: str | None = None

        self.ring = BoundedChunkRing(
            self.config.ring_capacity,
            chunk_size=source.chunk_size,
            channel_count=source.channel_count,
        )
        self.next_produce_sequence = 0
        self.last_emitted_sequence: int | None = None
        self.in_flight_chunk: dict[str, Any] | None = None
        self.in_flight_sequence: int | None = None
        self.pause_requested = False
        self.pending_pause_command: dict[str, Any] | None = None
        self.pending_pause_deferred_at_ms: int | None = None

        self.connected = False
        self.websocket: Any | None = None
        self.connection_id = 0

        self.ready_deadline_ms: int | None = None
        self.disconnect_deadline_ms: int | None = None
        self.paused_idle_deadline_ms: int | None = None
        self.tombstone_deadline_ms: int | None = None
        self.terminated_at_ms: int | None = None
        self.cleaned = False
        self._command_cache: "OrderedDict[str, tuple[int, dict[str, Any]]]" = OrderedDict()
        self._listeners: list[Callable[[StreamSession], None]] = []

        self._transition("READY", None, now_ms)

    # ------------------------------------------------------------------
    # Notifications / metadata
    # ------------------------------------------------------------------
    @property
    def total_chunks(self) -> int:
        return self.source.total_chunks

    @property
    def total_samples(self) -> int:
        return self.source.sample_count

    @property
    def is_terminal(self) -> bool:
        return self.state in TERMINAL_STATES

    def add_listener(self, listener: Callable[["StreamSession"], None]) -> None:
        self._listeners.append(listener)

    def remove_listener(self, listener: Callable[["StreamSession"], None]) -> None:
        try:
            self._listeners.remove(listener)
        except ValueError:
            pass

    def _notify(self) -> None:
        for listener in list(self._listeners):
            try:
                listener(self)
            except Exception:
                pass

    def next_sequence(self) -> int:
        if self.in_flight_sequence is not None:
            return self.in_flight_sequence
        if not self.ring.released:
            front = self.ring.peek_front_sequence()
            if front is not None:
                return front
        if self.last_emitted_sequence is not None:
            return self.last_emitted_sequence + 1
        return 0

    def describe(self) -> dict[str, Any]:
        meta = self.source.metadata()
        return {
            "session_id": self.session_id,
            "stream_id": self.stream_id,
            "server_instance_id": self.registry.server_instance_id,
            "request_id": self.request_id,
            "source_kind": self.request_binding["source_kind"],
            "dataset_id": self.request_binding["dataset_id"],
            "dataset_version": self.request_binding["dataset_version"],
            "destination": self.request_binding["destination"],
            "state": self.state,
            "reason": self.reason,
            "speed": self.speed,
            "total_chunks": self.total_chunks,
            "total_samples": self.total_samples,
            "last_emitted_sequence": self.last_emitted_sequence,
            "next_sequence": self.next_sequence(),
            "source": meta,
            **{k: v for k, v in meta.items() if k not in ("source_kind", "dataset_id", "dataset_version")},
        }

    def summary(self) -> dict[str, Any]:
        stats = self.ring.stats()
        return {
            "session_id": self.session_id,
            "stream_id": self.stream_id,
            "server_instance_id": self.registry.server_instance_id,
            "request_id": self.request_id,
            "source_kind": self.request_binding["source_kind"],
            "dataset_id": self.request_binding["dataset_id"],
            "dataset_version": self.request_binding["dataset_version"],
            "destination": self.request_binding["destination"],
            "source_sha256": self.source.sha256,
            "state": self.state,
            "reason": self.reason,
            "speed": self.speed,
            "total_chunks": self.total_chunks,
            "total_samples": self.total_samples,
            "sampling_rate": self.source.sampling_rate,
            "channels": list(self.source.channels),
            "unit": self.source.unit,
            "last_emitted_sequence": self.last_emitted_sequence,
            "next_sequence": self.next_sequence(),
            "buffered_chunks": self.ring.count,
            "in_flight_sequence": self.in_flight_sequence,
            "dropped_chunks": stats["dropped_chunks"],
            "dropped_samples": stats["dropped_samples"],
            "dropped_first_sequence": stats["last_dropped_first_sequence"],
            "dropped_last_sequence": stats["last_dropped_last_sequence"],
            "connected": self.connected,
            "error_message": self.error_message,
        }

    def status_frame(self) -> dict[str, Any]:
        stats = self.ring.stats()
        return {
            "type": "status",
            "session_id": self.session_id,
            "stream_id": self.stream_id,
            "request_id": self.request_id,
            "server_instance_id": self.registry.server_instance_id,
            "state": self.state,
            "reason": self.reason,
            "speed": self.speed,
            "total_chunks": self.total_chunks,
            "total_samples": self.total_samples,
            "last_emitted_sequence": self.last_emitted_sequence,
            "next_sequence": self.next_sequence(),
            "dropped_chunks": stats["dropped_chunks"],
            "dropped_samples": stats["dropped_samples"],
            "last_dropped_first_sequence": stats["last_dropped_first_sequence"],
            "last_dropped_last_sequence": stats["last_dropped_last_sequence"],
            "buffered_chunks": self.ring.count,
            "in_flight_sequence": self.in_flight_sequence,
            "connected": self.connected,
            "error_code": None if self.state != "FAILED" else self.reason,
            "error_message": self.error_message,
        }

    def terminal_status_frame(self) -> dict[str, Any]:
        return self.status_frame()

    # ------------------------------------------------------------------
    # State transitions / cleanup
    # ------------------------------------------------------------------
    def _transition(self, next_state: str, reason: str | None, now_ms: int) -> None:
        if next_state not in ALLOWED_TRANSITIONS.get(self.state, set()):
            raise SessionError(
                "INVALID_STATE_TRANSITION",
                f"不允許的狀態轉移：{self.state} → {next_state}",
            )
        self.state = next_state
        self.reason = reason
        self.history.append(next_state)
        if next_state == "READY":
            self.ready_deadline_ms = now_ms + self.config.ready_timeout_ms
        elif next_state == "RUNNING":
            self.ready_deadline_ms = None
            self.disconnect_deadline_ms = None
            self.paused_idle_deadline_ms = None
        elif next_state == "PAUSED":
            self.ready_deadline_ms = None
            if reason == "user":
                self.paused_idle_deadline_ms = now_ms + self.config.paused_idle_timeout_ms
        elif next_state in TERMINAL_STATES:
            self.terminated_at_ms = now_ms
            self.tombstone_deadline_ms = now_ms + self.config.tombstone_ttl_ms
            self.cleanup()
        self._notify()

    def cleanup(self) -> None:
        """Idempotent cleanup: release ring, tickets, ws refs and timers."""
        if self.cleaned:
            # Still ensure buffer is released if someone holds a stale ref.
            if not self.ring.released:
                self.ring.release()
            return
        self.cleaned = True
        self.ring.release()
        self.registry.tickets.invalidate_session(self.session_id)
        self.in_flight_chunk = None
        self.in_flight_sequence = None
        self.pause_requested = False
        self.pending_pause_command = None
        self.pending_pause_deferred_at_ms = None
        self.connected = False
        self.websocket = None
        self.ready_deadline_ms = None
        self.disconnect_deadline_ms = None
        self.paused_idle_deadline_ms = None
        self._notify()

    def fail(self, reason: str, *, message: str | None = None, now_ms: int | None = None) -> dict[str, Any]:
        now = self.registry.now_ms() if now_ms is None else now_ms
        if self.is_terminal:
            return self.terminal_status_frame()
        self.error_message = message
        try:
            self._transition("FAILED", reason, now)
        except SessionError:
            pass
        return self.terminal_status_frame()

    # ------------------------------------------------------------------
    # Buffer production / sending
    # ------------------------------------------------------------------
    def produce_next(self, now_ms: int | None = None) -> dict[str, Any] | None:
        if self.state != "RUNNING" or self.pause_requested:
            return None
        if self.next_produce_sequence >= self.total_chunks:
            return None
        now = self.registry.now_ms() if now_ms is None else now_ms
        sequence = self.next_produce_sequence
        binding = {
            "session_id": self.session_id,
            "stream_id": self.stream_id,
            "request_id": self.request_id,
        }
        chunk = build_chunk(
            self.source,
            sequence,
            received_timestamp=_iso_from_ms(now),
            binding=binding,
        )
        self.ring.push(chunk)
        self.next_produce_sequence += 1
        return chunk

    def take_next_chunk(self) -> dict[str, Any] | None:
        if self.state != "RUNNING" or self.pause_requested:
            return None
        if self.in_flight_chunk is not None:
            return None
        chunk = self.ring.pop_front()
        if chunk is None:
            return None
        self.in_flight_chunk = chunk
        self.in_flight_sequence = int(chunk["sequence"])
        return chunk

    def complete_in_flight_send(self, now_ms: int | None = None) -> list[dict[str, Any]]:
        if self.in_flight_chunk is None or self.in_flight_sequence is None:
            return []
        now = self.registry.now_ms() if now_ms is None else now_ms
        sequence = self.in_flight_sequence
        self.last_emitted_sequence = sequence
        self.in_flight_chunk = None
        self.in_flight_sequence = None
        frames: list[dict[str, Any]] = []
        if self.state != "RUNNING":
            return frames

        if self.pause_requested:
            pending = self.pending_pause_command or {
                "command_id": f"pause-{self.session_id}",
                "action": "pause",
            }
            self.pause_requested = False
            self.pending_pause_command = None
            self.pending_pause_deferred_at_ms = None
            self.disconnect_deadline_ms = None
            if self.state == "RUNNING":
                self._transition("PAUSED", "user", now)
            ack = self._build_ack(pending, now)
            self._cache_command(str(pending.get("command_id", "")), ack, now)
            frames.append(ack)
            return frames

        if sequence == self.total_chunks - 1:
            self._transition("STOPPED", "end_of_file", now)
            frames.append(self.terminal_status_frame())
        return frames

    # ------------------------------------------------------------------
    # Connections / disconnect / timeouts
    # ------------------------------------------------------------------
    def attach_connection(self, connection_id: int, now_ms: int | None = None) -> None:
        if self.is_terminal:
            raise SessionError("SESSION_TERMINATED", "工作階段已終止，無法連線", status_code=409)
        if self.connected or self.websocket is not None:
            raise SessionError("SECOND_CONSUMER", "此工作階段已有作用中的消費者連線", status_code=409)
        now = self.registry.now_ms() if now_ms is None else now_ms
        self.connected = True
        self.connection_id = connection_id
        self.disconnect_deadline_ms = None
        if self.state == "READY":
            self.ready_deadline_ms = None
        if self.state == "PAUSED" and self.paused_idle_deadline_ms is None:
            self.paused_idle_deadline_ms = now + self.config.paused_idle_timeout_ms
        self._notify()

    def bind_websocket(self, websocket: Any, connection_id: int) -> None:
        if connection_id == self.connection_id:
            self.websocket = websocket

    def disconnect(self, connection_id: int, now_ms: int | None = None) -> list[dict[str, Any]]:
        """Handle unexpected transport disconnect for the owning connection."""
        if connection_id != self.connection_id:
            return []
        now = self.registry.now_ms() if now_ms is None else now_ms
        self.websocket = None
        if self.is_terminal:
            self.connected = False
            return []
        if not self.connected:
            return []
        self.connected = False
        # In-flight chunk has been handed to transport: at-most-once, treat as
        # emitted and never resend it.
        if self.in_flight_sequence is not None:
            if (
                self.last_emitted_sequence is None
                or self.in_flight_sequence > self.last_emitted_sequence
            ):
                self.last_emitted_sequence = self.in_flight_sequence
            self.in_flight_chunk = None
            self.in_flight_sequence = None
        if self.state == "RUNNING":
            self.pause_requested = False
            self.pending_pause_command = None
            self.pending_pause_deferred_at_ms = None
            self._transition("PAUSED", "disconnected", now)
        elif self.state == "PAUSED":
            pass
        elif self.state == "READY":
            self.ready_deadline_ms = now + self.config.ready_timeout_ms
        self.disconnect_deadline_ms = now + self.config.disconnect_grace_ms
        self._notify()
        return []

    def _check_timeouts(self, now_ms: int) -> list[dict[str, Any]]:
        if self.is_terminal:
            return []
        if self.state == "READY" and not self.connected:
            if self.ready_deadline_ms is not None and now_ms >= self.ready_deadline_ms:
                self._transition("STOPPED", "ready_timeout", now_ms)
                return [self.terminal_status_frame()]
        if self.state == "PAUSED":
            if self.connected and self.paused_idle_deadline_ms is not None and now_ms >= self.paused_idle_deadline_ms:
                self._transition("STOPPED", "paused_timeout", now_ms)
                return [self.terminal_status_frame()]
            if (
                not self.connected
                and self.disconnect_deadline_ms is not None
                and now_ms >= self.disconnect_deadline_ms
            ):
                self._transition("STOPPED", "disconnect_timeout", now_ms)
                return [self.terminal_status_frame()]
        return []

    # ------------------------------------------------------------------
    # Commands
    # ------------------------------------------------------------------
    def handle_command(self, command: Any, now_ms: int | None = None) -> dict[str, Any] | None:
        """Apply a control command. Returns a frame, or None if ack is deferred
        until the current in-flight chunk completes."""
        now = self.registry.now_ms() if now_ms is None else now_ms
        if not isinstance(command, dict):
            return self._command_error(None, "INVALID_COMMAND", "命令必須是 JSON 物件", now)
        allowed = {"type", "command_id", "session_id", "action", "speed"}
        unknown = sorted(set(command.keys()) - allowed)
        command_id = command.get("command_id")
        action = command.get("action")
        if not isinstance(command_id, str) or command_id.strip() == "" or len(command_id) > 128:
            return self._command_error(
                command_id if isinstance(command_id, str) else None,
                "INVALID_COMMAND",
                "command_id 必須是 1–128 字元的非空字串",
                now,
            )
        if unknown:
            frame = self._command_error(
                command_id, "INVALID_COMMAND", f"命令包含未知欄位：{', '.join(unknown)}", now
            )
            self._cache_command(command_id, frame, now)
            return frame
        if "session_id" in command and command["session_id"] != self.session_id:
            frame = self._command_error(
                command_id, "SESSION_MISMATCH", "命令的 session_id 與目前連線工作階段不符", now
            )
            self._cache_command(command_id, frame, now)
            return frame
        if not isinstance(action, str) or action not in ALLOWED_ACTIONS:
            frame = self._command_error(
                command_id, "COMMAND_REJECTED", f"未知或不允許的命令動作：{action!r}", now
            )
            self._cache_command(command_id, frame, now)
            return frame
        if action == "set_speed":
            if "speed" not in command:
                frame = self._command_error(
                    command_id, "INVALID_SPEED", "set_speed 命令必須提供 speed", now
                )
                self._cache_command(command_id, frame, now)
                return frame
        elif "speed" in command:
            frame = self._command_error(
                command_id, "INVALID_COMMAND", "只有 set_speed 命令可提供 speed", now
            )
            self._cache_command(command_id, frame, now)
            return frame

        # Cached idempotent response (prune expired first).
        self._prune_command_cache(now)
        cached = self._command_cache.get(command_id)
        if cached is not None:
            return copy.deepcopy(cached[1])

        if (
            action == "pause"
            and self.pending_pause_command is not None
            and self.pending_pause_command.get("command_id") == command_id
        ):
            return None

        if action == "set_speed":
            try:
                speed = validate_speed(command.get("speed"))
            except SpeedError as exc:
                frame = self._command_error(command_id, exc.code, exc.message, now)
                self._cache_command(command_id, frame, now)
                return frame
            if self.state not in ("RUNNING", "PAUSED"):
                frame = self._command_error(
                    command_id,
                    "COMMAND_REJECTED",
                    f"目前狀態 {self.state} 不可設定速度",
                    now,
                )
                self._cache_command(command_id, frame, now)
                return frame
            self.speed = speed
            frame = self._build_ack(
                {"command_id": command_id, "action": action, "speed": speed}, now
            )
            self._cache_command(command_id, frame, now)
            self._notify()
            return frame

        if action == "start":
            if self.state == "READY":
                self._transition("RUNNING", None, now)
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            if self.state == "RUNNING":
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            frame = self._command_error(
                command_id, "COMMAND_REJECTED", f"目前狀態 {self.state} 不可開始", now
            )
            self._cache_command(command_id, frame, now)
            return frame

        if action == "pause":
            if self.state == "RUNNING":
                if self.in_flight_chunk is not None:
                    self.pause_requested = True
                    self.pending_pause_command = {
                        "command_id": command_id,
                        "action": "pause",
                    }
                    self.pending_pause_deferred_at_ms = now
                    return None
                self._transition("PAUSED", "user", now)
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            if self.state == "PAUSED":
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            frame = self._command_error(
                command_id, "COMMAND_REJECTED", f"目前狀態 {self.state} 不可暫停", now
            )
            self._cache_command(command_id, frame, now)
            return frame

        if action == "resume":
            if self.state == "PAUSED":
                self._transition("RUNNING", None, now)
                frame = self._build_ack(command, now)
                if (
                    self.next_produce_sequence >= self.total_chunks
                    and self.ring.is_empty
                    and self.in_flight_chunk is None
                    and self.last_emitted_sequence == self.total_chunks - 1
                ):
                    self._transition("STOPPED", "end_of_file", now)
                    frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            if self.state == "RUNNING":
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            frame = self._command_error(
                command_id, "COMMAND_REJECTED", f"目前狀態 {self.state} 不可繼續", now
            )
            self._cache_command(command_id, frame, now)
            return frame

        if action == "stop":
            if self.state in ("READY", "RUNNING", "PAUSED"):
                self.pause_requested = False
                self.pending_pause_command = None
                self.in_flight_chunk = None
                self.in_flight_sequence = None
                self._transition("STOPPED", "user", now)
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            if self.state in TERMINAL_STATES:
                # Idempotent terminal stop.
                frame = self._build_ack(command, now)
                self._cache_command(command_id, frame, now)
                return frame
            frame = self._command_error(
                command_id, "COMMAND_REJECTED", f"目前狀態 {self.state} 不可停止", now
            )
            self._cache_command(command_id, frame, now)
            return frame

        return self._command_error(command_id, "COMMAND_REJECTED", "未知命令", now)

    def _build_ack(self, command: dict[str, Any], now_ms: int) -> dict[str, Any]:
        stats = self.ring.stats()
        return {
            "type": "ack",
            "command_id": str(command.get("command_id", "")),
            "action": str(command.get("action", "")),
            "accepted": True,
            "state": self.state,
            "reason": self.reason,
            "speed": self.speed,
            "last_emitted_sequence": self.last_emitted_sequence,
            "next_sequence": self.next_sequence(),
            "total_chunks": self.total_chunks,
            "total_samples": self.total_samples,
            "dropped_chunks": stats["dropped_chunks"],
            "dropped_samples": stats["dropped_samples"],
        }

    def _command_error(
        self, command_id: str | None, code: str, message: str, now_ms: int
    ) -> dict[str, Any]:
        stats = self.ring.stats()
        return {
            "type": "error",
            "code": code,
            "message": message,
            "command_id": command_id,
            "state": self.state,
            "reason": self.reason,
            "speed": self.speed,
            "last_emitted_sequence": self.last_emitted_sequence,
            "next_sequence": self.next_sequence(),
            "total_chunks": self.total_chunks,
            "total_samples": self.total_samples,
            "dropped_chunks": stats["dropped_chunks"],
            "dropped_samples": stats["dropped_samples"],
        }

    def _cache_command(self, command_id: str, frame: dict[str, Any], now_ms: int) -> None:
        if not command_id:
            return
        self._prune_command_cache(now_ms)
        self._command_cache[command_id] = (now_ms + self.config.command_cache_ttl_ms, copy.deepcopy(frame))
        self._command_cache.move_to_end(command_id)
        while len(self._command_cache) > self.config.command_cache_max:
            self._command_cache.popitem(last=False)

    def _prune_command_cache(self, now_ms: int) -> None:
        expired = [k for k, (expiry, _) in self._command_cache.items() if expiry <= now_ms]
        for key in expired:
            self._command_cache.pop(key, None)


@dataclass
class TickEvent:
    session_id: str
    session: StreamSession
    websocket: Any | None
    frames: list[dict[str, Any]]


class SessionRegistry:
    """Per-process in-memory registry; recreated for every server start."""

    def __init__(
        self,
        config: SessionConfig | None = None,
        *,
        server_instance_id: str | None = None,
        now_ms: Callable[[], int] | None = None,
        fixture_loader: Callable[[str], FixtureSource] | None = None,
    ) -> None:
        self.config = config or SessionConfig()
        self.server_instance_id = server_instance_id or str(uuid.uuid4())
        self.now_ms = now_ms or _default_now_ms
        self.tickets = TicketStore(self.now_ms)
        self._fixture_loader = fixture_loader
        self._sessions: dict[str, StreamSession] = {}
        self._request_index: dict[str, str] = {}
        self._next_connection_id = 0
        self.tick_events = 0
        self._pending_close_websockets: list[Any] = []
        self._cleanup_frames: dict[str, list[dict[str, Any]]] = {}

    @property
    def session_count(self) -> int:
        return len(self._sessions)

    def fixture_path(self) -> str:
        configured = self.config.fixture_path
        if configured:
            return configured
        env_path = os.environ.get(DEFAULT_FIXTURE_ENV, "").strip()
        if env_path:
            return env_path
        raise SourceError("FIXTURE_MISSING", "未設定內建 EEG fixture 路徑（MIA_STREAM_FIXTURE_PATH）")

    def create_session(self, raw: Any) -> StreamSession:
        binding = validate_create_request(raw)
        request_id = binding["request_id"]
        existing_id = self._request_index.get(request_id)
        if existing_id is not None:
            existing = self._sessions.get(existing_id)
            if existing is not None:
                if existing.request_binding == binding:
                    return existing
                raise ConflictError(
                    "相同 request_id 已綁定不同的來源、版本或 destination，拒絕重新綁定"
                )
            self._request_index.pop(request_id, None)

        now = self.now_ms()
        try:
            path = self.fixture_path()
            if self._fixture_loader is not None:
                source = self._fixture_loader(path)
            else:
                from .replay import load_fixture

                source = load_fixture(path)
        except SourceError:
            raise
        except Exception as exc:
            raise SourceError("FIXTURE_INVALID", f"載入內建 fixture 失敗：{exc}") from exc

        session = StreamSession(
            registry=self,
            source=source,
            request_binding=binding,
            session_id=str(uuid.uuid4()),
            stream_id=str(uuid.uuid4()),
            now_ms=now,
        )
        self._sessions[session.session_id] = session
        self._request_index[request_id] = session.session_id
        return session

    def get_session(self, session_id: str) -> StreamSession:
        session = self._sessions.get(session_id)
        if session is None:
            raise NotFoundError()
        return session

    def stop_session(self, session_id: str) -> StreamSession:
        session = self.get_session(session_id)
        if not session.is_terminal:
            now = self.now_ms()
            session.pause_requested = False
            session.pending_pause_command = None
            session.in_flight_chunk = None
            session.in_flight_sequence = None
            session._transition("STOPPED", "user", now)
        return session

    def issue_ticket(self, session_id: str) -> tuple[str, dict[str, Any], StreamSession]:
        session = self.get_session(session_id)
        if session.is_terminal:
            raise SessionError(
                "SESSION_TERMINATED", "工作階段已終止，無法簽發 ticket", status_code=409
            )
        ticket, info = self.tickets.issue(
            session_id,
            self.server_instance_id,
            ttl_ms=self.config.ticket_ttl_ms,
        )
        return ticket, info, session

    def next_connection_id(self) -> int:
        self._next_connection_id += 1
        return self._next_connection_id

    def consume_ticket(self, ticket: str, session_id: str) -> bool:
        record = self.tickets.consume(
            ticket, session_id, self.server_instance_id, purpose="ws"
        )
        return record is not None

    def remove_session(self, session_id: str) -> None:
        session = self._sessions.pop(session_id, None)
        if session is not None:
            if self._request_index.get(session.request_id) == session_id:
                self._request_index.pop(session.request_id, None)
            session.cleanup()

    def tick(self, now_ms: int | None = None) -> list[TickEvent]:
        now = self.now_ms() if now_ms is None else now_ms
        self.tick_events += 1
        events: list[TickEvent] = []
        expired: list[str] = []
        self.tickets._purge_expired()
        for session_id, session in list(self._sessions.items()):
            if session.is_terminal:
                if (
                    session.tombstone_deadline_ms is not None
                    and now >= session.tombstone_deadline_ms
                ):
                    expired.append(session_id)
                continue
            ws = session.websocket
            frames = session._check_timeouts(now)
            if frames:
                events.append(TickEvent(session_id, session, ws, frames))
        for session_id in expired:
            self.remove_session(session_id)
        return events

    def shutdown_all(self) -> None:
        for session in list(self._sessions.values()):
            try:
                ws = session.websocket
                if not session.is_terminal:
                    session._transition("STOPPED", "server_shutdown", self.now_ms())
                else:
                    session.cleanup()
                session.websocket = None
                session.connected = False
                if ws is not None:
                    self._pending_close_websockets.append(ws)
            except Exception:
                pass
        self.tickets.invalidate_all()

    def take_closing_websockets(self) -> list[Any]:
        sockets = self._pending_close_websockets
        self._pending_close_websockets = []
        return sockets
