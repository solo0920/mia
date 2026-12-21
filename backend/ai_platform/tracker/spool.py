"""Stdlib SQLite WAL append-only event spool (LocalTracker).

LocalTracker is an offline event buffer and synchronization bookmark store. It
is intentionally not an Experiment Registry, does not start MLflow and keeps
all durable state in a single SQLite database (WAL mode, synchronous=FULL).
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from .. import domain
from ..canonical import canonical_hash, canonical_json
from ..schema_validator import ContractError, validate_definition
from .interface import TrackerError, next_tracking_status
from .sanitizer import TelemetrySanitizer

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DATA_ROOT = ROOT / "var" / "mia-data"
SCHEMA_VERSION = 1
_SQLITE_FULL_MARKERS = ("database or disk is full", "disk is full", "sqlite_full")
_SQLITE_CORRUPT_MARKERS = ("database disk image is malformed", "file is not a database", "malformed")


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _normalize_timestamp(value: str | None, clock: Callable[[], Any]) -> str:
    if value is not None:
        return str(value)
    raw = clock()
    if isinstance(raw, datetime):
        dt = raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return str(raw)


class LocalTracker:
    """SQLite WAL event spool implementing the :class:`Tracker` interface."""

    SCHEMA_VERSION = SCHEMA_VERSION

    def __init__(
        self,
        spool_path: str | Path | None = None,
        *,
        data_root: str | Path | None = None,
        spool_name: str = "default",
        name: str | None = None,
        capacity_probe: Callable[[], int] | None = None,
        reserve_bytes: int = 0,
        clock: Callable[[], Any] | None = None,
        sanitizer: TelemetrySanitizer | None = None,
    ) -> None:
        self._capacity_probe = capacity_probe
        self._reserve_bytes = int(reserve_bytes)
        self._clock = clock or utc_now
        self._sanitizer = sanitizer or TelemetrySanitizer()
        self._conn: sqlite3.Connection | None = None
        self._closed = False

        if spool_path is not None:
            candidate = Path(spool_path).expanduser()
            if candidate.exists() and candidate.is_dir():
                self.spool_path = candidate / "events.sqlite3"
            elif candidate.suffix.lower() in {".sqlite3", ".sqlite", ".db"}:
                self.spool_path = candidate
            elif candidate.exists() and candidate.is_file():
                self.spool_path = candidate
            else:
                self.spool_path = candidate / "events.sqlite3"
        else:
            root = Path(data_root).expanduser() if data_root is not None else Path(
                os.environ.get("MIA_DATA_ROOT", str(DEFAULT_DATA_ROOT))
            ).expanduser()
            self.spool_path = root / "ai-platform" / "tracker" / (name or spool_name) / "events.sqlite3"
        self.spool_path = self.spool_path.resolve()
        self.spool_dir = self.spool_path.parent

        try:
            self._ensure_dir(self.spool_dir)
            self._connect_and_initialize()
        except TrackerError:
            self._safe_close()
            raise
        except (sqlite3.DatabaseError, OSError) as exc:
            self._safe_close()
            if self._is_corruption_exception(exc):
                raise TrackerError("SPOOL_CORRUPTED", "spool 無法開啟或已損壞") from exc
            raise TrackerError("SPOOL_WRITE_FAILED", "spool 初始化失敗") from exc

    # ------------------------------------------------------------------
    # Connection / schema
    # ------------------------------------------------------------------
    @staticmethod
    def _ensure_dir(path: Path) -> None:
        path.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass

    def _connect_and_initialize(self) -> None:
        conn = sqlite3.connect(str(self.spool_path), timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        self._conn = conn
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=FULL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            self._initialize_schema()
            self._validate_integrity(record_error=True)
        except TrackerError:
            raise
        except (sqlite3.DatabaseError, sqlite3.OperationalError) as exc:
            if self._is_full_exception(exc):
                raise TrackerError("SPOOL_CAPACITY_EXCEEDED", "spool 磁碟空間不足") from exc
            if self._is_corruption_exception(exc):
                self._record_error_best_effort("SPOOL_CORRUPTED", "sqlite open/verify failed")
                raise TrackerError("SPOOL_CORRUPTED", "spool 檔案損壞或無法讀取") from exc
            raise TrackerError("SPOOL_WRITE_FAILED", "spool 資料庫操作失敗") from exc

    def _initialize_schema(self) -> None:
        conn = self._require_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS spool_meta (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    schema_version INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS events (
                    run_id TEXT NOT NULL,
                    sequence_number INTEGER NOT NULL,
                    event_id TEXT NOT NULL UNIQUE,
                    event_type TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    payload_hash TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (run_id, sequence_number)
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS sync_bookmarks (
                    event_id TEXT PRIMARY KEY,
                    synced_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS spool_errors (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp TEXT NOT NULL,
                    code TEXT NOT NULL,
                    detail TEXT NOT NULL
                )
                """
            )
            row = conn.execute("SELECT schema_version FROM spool_meta WHERE id = 1").fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO spool_meta(id, schema_version, created_at) VALUES (1, ?, ?)",
                    (SCHEMA_VERSION, self._now()),
                )
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            else:
                version = int(row["schema_version"])
                if version != SCHEMA_VERSION:
                    conn.execute("ROLLBACK")
                    raise TrackerError(
                        "SPOOL_SCHEMA_VERSION_UNSUPPORTED",
                        f"不支援的 spool schema_version：{version}",
                    )
            conn.execute("COMMIT")
        except TrackerError:
            self._rollback_quietly(conn)
            raise
        except sqlite3.Error:
            self._rollback_quietly(conn)
            raise

    def _require_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            raise TrackerError("SPOOL_CLOSED", "LocalTracker 已關閉")
        return self._conn

    @staticmethod
    def _rollback_quietly(conn: sqlite3.Connection | None) -> None:
        if conn is None:
            return
        try:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass

    def _safe_close(self) -> None:
        if self._conn is not None:
            try:
                self._rollback_quietly(self._conn)
            finally:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None

    def close(self) -> None:
        if not self._closed:
            self._safe_close()
            self._closed = True

    def reopen(self) -> "LocalTracker":
        """Close and reopen the same spool, validating WAL recovery on open."""

        if self._conn is not None:
            self._safe_close()
        self._closed = False
        self._connect_and_initialize()
        return self

    def __enter__(self) -> "LocalTracker":
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    def __del__(self) -> None:  # pragma: no cover - best effort cleanup
        try:
            self._safe_close()
        except Exception:
            pass

    @property
    def connection(self) -> sqlite3.Connection:
        return self._require_conn()

    def _now(self) -> str:
        raw = self._clock()
        if isinstance(raw, datetime):
            dt = raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        return str(raw)

    # ------------------------------------------------------------------
    # Errors / capacity
    # ------------------------------------------------------------------
    @staticmethod
    def _is_full_exception(exc: BaseException) -> bool:
        text = str(exc).lower()
        return any(marker in text for marker in _SQLITE_FULL_MARKERS) or getattr(exc, "sqlite_errorcode", None) == 13

    @staticmethod
    def _is_corruption_exception(exc: BaseException) -> bool:
        text = str(exc).lower()
        if any(marker in text for marker in _SQLITE_CORRUPT_MARKERS):
            return True
        return isinstance(exc, sqlite3.DatabaseError) and not isinstance(
            exc, (sqlite3.OperationalError, sqlite3.IntegrityError)
        )

    def _record_error_best_effort(self, code: str, detail: str) -> None:
        """Persist only an error code and non-PHI technical description."""

        timestamp = self._now()
        safe_detail = str(detail)[:400]
        conn = self._conn
        if conn is not None:
            try:
                nested_tx = conn.in_transaction
                if not nested_tx:
                    conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    "INSERT INTO spool_errors(timestamp, code, detail) VALUES (?, ?, ?)",
                    (timestamp, code, safe_detail),
                )
                if not nested_tx:
                    conn.execute("COMMIT")
                return
            except sqlite3.Error:
                self._rollback_quietly(conn)
        # Fallback readable sidecar when SQLite itself is unusable/full.
        try:
            sidecar = self.spool_dir / "errors.jsonl"
            with sidecar.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps({"timestamp": timestamp, "code": code, "detail": safe_detail}, ensure_ascii=False) + "\n")
            try:
                os.chmod(sidecar, 0o600)
            except OSError:
                pass
        except OSError:
            pass

    def record_error(self, code: str, detail: str) -> None:
        self._record_error_best_effort(code, detail)

    def list_errors(self) -> list[dict[str, Any]]:
        conn = self._require_conn()
        try:
            rows = conn.execute("SELECT id, timestamp, code, detail FROM spool_errors ORDER BY id").fetchall()
        except sqlite3.DatabaseError as exc:
            raise self._translate_sqlite_error(exc, "read errors") from exc
        return [dict(row) for row in rows]

    get_errors = list_errors

    def _free_bytes(self) -> int:
        if self._capacity_probe is not None:
            try:
                value = self._capacity_probe()
            except Exception as exc:
                raise TrackerError("SPOOL_CAPACITY_EXCEEDED", "容量探針失敗") from exc
            if hasattr(value, "free"):
                value = getattr(value, "free")
            return int(value)
        try:
            return int(shutil.disk_usage(str(self.spool_dir)).free)
        except OSError as exc:
            raise TrackerError("SPOOL_WRITE_FAILED", "無法取得 spool 磁碟容量") from exc

    def _check_capacity(self, needed_bytes: int) -> None:
        free = self._free_bytes()
        try:
            domain.check_spool_capacity(free, max(0, int(needed_bytes)) + self._reserve_bytes)
        except ContractError as exc:
            raise TrackerError(exc.code, exc.message) from exc

    def _translate_sqlite_error(self, exc: BaseException, context: str) -> TrackerError:
        if self._is_full_exception(exc):
            return TrackerError("SPOOL_CAPACITY_EXCEEDED", "spool 磁碟空間不足")
        if isinstance(exc, sqlite3.DatabaseError) and self._is_corruption_exception(exc):
            return TrackerError("SPOOL_CORRUPTED", "spool 檔案損壞或無法讀取")
        return TrackerError("SPOOL_WRITE_FAILED", f"spool {context} 失敗")

    # ------------------------------------------------------------------
    # Integrity / corruption detection
    # ------------------------------------------------------------------
    def _row_to_event(self, row: sqlite3.Row) -> dict[str, Any]:
        try:
            payload = json.loads(row["payload_json"])
        except (TypeError, json.JSONDecodeError) as exc:
            self._record_error_best_effort(
                "SPOOL_CORRUPTED",
                f"run_id={row['run_id']} sequence={row['sequence_number']} payload_json invalid",
            )
            raise TrackerError("SPOOL_CORRUPTED", "spool event payload_json 無法解析") from exc
        event = {
            "schema_version": 1,
            "event_id": row["event_id"],
            "run_id": row["run_id"],
            "sequence_number": int(row["sequence_number"]),
            "event_type": row["event_type"],
            "timestamp": row["timestamp"],
            "payload": payload,
            "payload_hash": row["payload_hash"],
        }
        try:
            computed = canonical_hash(payload)
        except (TypeError, ValueError) as exc:
            self._record_error_best_effort(
                "SPOOL_CORRUPTED",
                f"run_id={row['run_id']} sequence={row['sequence_number']} payload not canonicalizable",
            )
            raise TrackerError("SPOOL_CORRUPTED", "spool event payload 無法計算 hash") from exc
        if computed != row["payload_hash"]:
            self._record_error_best_effort(
                "EVENT_PAYLOAD_HASH_MISMATCH",
                f"run_id={row['run_id']} sequence={row['sequence_number']} payload_hash mismatch",
            )
            raise TrackerError(
                "EVENT_PAYLOAD_HASH_MISMATCH",
                f"run_id={row['run_id']} sequence_number={row['sequence_number']} payload_hash 與 payload 不一致",
            )
        try:
            validate_definition("trackerEvent", event)
            domain.validate_tracker_event(event)
        except ContractError as exc:
            self._record_error_best_effort(
                "SPOOL_CORRUPTED",
                f"run_id={row['run_id']} sequence={row['sequence_number']} invalid event: {exc.code}",
            )
            raise TrackerError("SPOOL_CORRUPTED", f"spool event schema 無效：{exc.code}") from exc
        return event

    def _validate_integrity(self, *, record_error: bool = True) -> list[dict[str, Any]]:
        conn = self._require_conn()
        try:
            rows = conn.execute(
                "SELECT run_id, sequence_number, event_id, event_type, timestamp, payload_json, payload_hash, created_at "
                "FROM events ORDER BY run_id ASC, sequence_number ASC"
            ).fetchall()
        except sqlite3.DatabaseError as exc:
            if record_error:
                self._record_error_best_effort("SPOOL_CORRUPTED", "events table unreadable")
            raise TrackerError("SPOOL_CORRUPTED", "spool events table 無法讀取") from exc
        events: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        last_sequence: dict[str, int] = {}
        for row in rows:
            run_id = row["run_id"]
            sequence = int(row["sequence_number"])
            expected = last_sequence.get(run_id, 0) + 1
            if sequence != expected:
                detail = f"run_id={run_id} expected_sequence={expected} actual_sequence={sequence}"
                if record_error:
                    self._record_error_best_effort("EVENT_SEQUENCE_GAP", detail)
                raise TrackerError("EVENT_SEQUENCE_GAP", f"sequence_number 必須連續：{detail}")
            if row["event_id"] in seen_ids:
                detail = f"event_id duplicate detected at run_id={run_id} sequence={sequence}"
                if record_error:
                    self._record_error_best_effort("EVENT_ID_DUPLICATE", detail)
                raise TrackerError("EVENT_ID_DUPLICATE", "spool 含重複 event_id")
            event = self._row_to_event(row)
            seen_ids.add(event["event_id"])
            last_sequence[run_id] = sequence
            events.append(event)
        return events

    def validate_integrity(self) -> None:
        self._validate_integrity(record_error=True)

    # ------------------------------------------------------------------
    # Event validation / append
    # ------------------------------------------------------------------
    def _validate_new_event(self, event: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(event, Mapping):
            raise TrackerError("EVENT_INVALID", "event 必須為 mapping")
        try:
            schema_event = validate_definition("trackerEvent", dict(event))
        except ContractError as exc:
            raise TrackerError("EVENT_INVALID", exc.message) from exc
        payload = schema_event.get("payload")
        event_type = schema_event.get("event_type")
        if not isinstance(payload, Mapping) or not isinstance(event_type, str):
            raise TrackerError("EVENT_INVALID", "event 缺少 payload 或 event_type")
        sanitized_payload = self._sanitizer.sanitize(event_type, payload)
        expected_hash = canonical_hash(sanitized_payload)
        if schema_event.get("payload_hash") != expected_hash:
            raise TrackerError("EVENT_PAYLOAD_HASH_MISMATCH", "payload_hash 與 payload 不一致")
        result = dict(schema_event)
        result["payload"] = sanitized_payload
        result["payload_hash"] = expected_hash
        return result

    def _new_event(self, run_id: str, sequence: int, event_type: str, payload: Mapping[str, Any], timestamp: str) -> dict[str, Any]:
        sanitized_payload = self._sanitizer.sanitize(event_type, payload)
        event_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"mia.local-tracker/{uuid.uuid4().hex}"))
        event = {
            "schema_version": 1,
            "event_id": event_id,
            "run_id": run_id,
            "sequence_number": sequence,
            "event_type": event_type,
            "timestamp": timestamp,
            "payload": sanitized_payload,
            "payload_hash": canonical_hash(sanitized_payload),
        }
        try:
            validate_definition("trackerEvent", event)
            domain.validate_tracker_event(event)
        except ContractError as exc:
            raise TrackerError(exc.code, exc.message) from exc
        return event

    def _insert_event_in_tx(self, event: Mapping[str, Any]) -> dict[str, Any]:
        conn = self._require_conn()
        existing = conn.execute("SELECT 1 FROM events WHERE event_id = ?", (event["event_id"],)).fetchone()
        if existing is not None:
            raise TrackerError("EVENT_ID_DUPLICATE", "event_id 已存在，拒絕重複寫入")
        row = conn.execute(
            "SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM events WHERE run_id = ?",
            (event["run_id"],),
        ).fetchone()
        expected = int(row["max_seq"]) + 1
        if int(event["sequence_number"]) != expected:
            raise TrackerError(
                "EVENT_SEQUENCE_GAP",
                f"sequence_number 必須接續，期望 {expected}",
            )
        payload_json = canonical_json(event["payload"])
        self._check_capacity(len(payload_json.encode("utf-8")) + 512)
        conn.execute(
            "INSERT INTO events(run_id, sequence_number, event_id, event_type, timestamp, payload_json, payload_hash, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                event["run_id"],
                int(event["sequence_number"]),
                event["event_id"],
                event["event_type"],
                event["timestamp"],
                payload_json,
                event["payload_hash"],
                self._now(),
            ),
        )
        return dict(event)

    def append_event(self, event: Mapping[str, Any]) -> dict[str, Any]:
        """Validate and append an explicitly supplied event envelope atomically."""

        validated = self._validate_new_event(event)
        conn = self._require_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            result = self._insert_event_in_tx(validated)
            conn.execute("COMMIT")
            return result
        except TrackerError as exc:
            self._rollback_quietly(conn)
            self._record_error_best_effort(exc.code, exc.message)
            raise
        except sqlite3.Error as exc:
            self._rollback_quietly(conn)
            translated = self._translate_sqlite_error(exc, "append")
            self._record_error_best_effort(translated.code, translated.message)
            raise translated from exc

    def _log_new(
        self,
        run_id: str,
        event_type: str,
        payload: Mapping[str, Any],
        timestamp: str | None,
    ) -> dict[str, Any]:
        # Sanitize before opening any transaction so rejected payloads never
        # touch disk (and errors never contain raw values).
        if not isinstance(payload, Mapping):
            raise TrackerError("PHI_GATE_REJECTED", "payload 必須為物件")
        sanitized = self._sanitizer.sanitize(event_type, payload)
        ts = _normalize_timestamp(timestamp, self._clock)
        conn = self._require_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM events WHERE run_id = ?",
                (run_id,),
            ).fetchone()
            sequence = int(row["max_seq"]) + 1
            event = self._new_event(run_id, sequence, event_type, sanitized, ts)
            result = self._insert_event_in_tx(event)
            conn.execute("COMMIT")
            return result
        except TrackerError as exc:
            self._rollback_quietly(conn)
            self._record_error_best_effort(exc.code, exc.message)
            raise
        except sqlite3.Error as exc:
            self._rollback_quietly(conn)
            translated = self._translate_sqlite_error(exc, "write")
            self._record_error_best_effort(translated.code, translated.message)
            raise translated from exc

    # ------------------------------------------------------------------
    # Tracker interface methods
    # ------------------------------------------------------------------
    def start_run(
        self,
        run_id: str,
        *,
        attempt: int = 1,
        execution_manifest_id: str | None = None,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"attempt": attempt}
        if execution_manifest_id is not None:
            payload["execution_manifest_id"] = execution_manifest_id
        return self._log_new(run_id, "run_started", payload, timestamp)

    def log_params(
        self,
        run_id: str,
        params: Mapping[str, Any],
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(params, Mapping):
            raise TrackerError("PHI_GATE_REJECTED", "params 必須為物件")
        return self._log_new(run_id, "params_logged", dict(params), timestamp)

    def log_metrics(
        self,
        run_id: str,
        metrics: Mapping[str, Any],
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(metrics, Mapping):
            raise TrackerError("PHI_GATE_REJECTED", "metrics 必須為物件")
        return self._log_new(run_id, "metrics_logged", dict(metrics), timestamp)

    def set_tags(
        self,
        run_id: str,
        tags: Mapping[str, Any],
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(tags, Mapping):
            raise TrackerError("PHI_GATE_REJECTED", "tags 必須為物件")
        return self._log_new(run_id, "tags_logged", dict(tags), timestamp)

    def log_artifact(
        self,
        run_id: str,
        artifact_id: str | Mapping[str, Any],
        artifact_type: str | None = None,
        size_bytes: int | None = None,
        *,
        payload: Mapping[str, Any] | None = None,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        if payload is not None:
            body = dict(payload)
        elif isinstance(artifact_id, Mapping):
            body = dict(artifact_id)
        else:
            body = {
                "artifact_id": artifact_id,
                "artifact_type": artifact_type,
                "size_bytes": size_bytes,
            }
        return self._log_new(run_id, "artifact_staged", body, timestamp)

    def end_run(
        self,
        run_id: str,
        status: str = "completed",
        *,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        return self._log_new(run_id, "run_finished", {"status": status}, timestamp)

    # ------------------------------------------------------------------
    # Queries / sync bookmarks / tracking status helper
    # ------------------------------------------------------------------
    def _select_events(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        conn = self._require_conn()
        try:
            rows = conn.execute(sql, params).fetchall()
        except sqlite3.DatabaseError as exc:
            raise self._translate_sqlite_error(exc, "read") from exc
        events: list[dict[str, Any]] = []
        for row in rows:
            events.append(self._row_to_event(row))
        return events

    def get_events(self, run_id: str | None = None) -> list[dict[str, Any]]:
        self._validate_integrity(record_error=True)
        conn = self._require_conn()
        try:
            if run_id is None:
                rows = conn.execute(
                    "SELECT run_id, sequence_number, event_id, event_type, timestamp, payload_json, payload_hash, created_at "
                    "FROM events ORDER BY run_id ASC, sequence_number ASC"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT run_id, sequence_number, event_id, event_type, timestamp, payload_json, payload_hash, created_at "
                    "FROM events WHERE run_id = ? ORDER BY sequence_number ASC",
                    (run_id,),
                ).fetchall()
        except sqlite3.DatabaseError as exc:
            raise self._translate_sqlite_error(exc, "read") from exc
        return [self._row_to_event(row) for row in rows]

    def get_pending_events(self, run_id: str | None = None) -> list[dict[str, Any]]:
        self._validate_integrity(record_error=True)
        conn = self._require_conn()
        base = (
            "SELECT e.run_id, e.sequence_number, e.event_id, e.event_type, e.timestamp, e.payload_json, e.payload_hash, e.created_at "
            "FROM events e LEFT JOIN sync_bookmarks b ON b.event_id = e.event_id "
            "WHERE b.event_id IS NULL "
        )
        try:
            if run_id is None:
                rows = conn.execute(base + "ORDER BY e.run_id ASC, e.sequence_number ASC").fetchall()
            else:
                rows = conn.execute(
                    base + "AND e.run_id = ? ORDER BY e.sequence_number ASC",
                    (run_id,),
                ).fetchall()
        except sqlite3.DatabaseError as exc:
            raise self._translate_sqlite_error(exc, "read pending") from exc
        return [self._row_to_event(row) for row in rows]

    def mark_synced(self, event_ids: str | Iterable[str], *, synced_at: str | None = None) -> list[str]:
        if isinstance(event_ids, str):
            ids = [event_ids]
        else:
            ids = [str(item) for item in event_ids]
        if not ids:
            return []
        self._validate_integrity(record_error=True)
        ts = synced_at or self._now()
        conn = self._require_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            for event_id in ids:
                exists = conn.execute("SELECT 1 FROM events WHERE event_id = ?", (event_id,)).fetchone()
                if exists is None:
                    raise TrackerError("EVENT_NOT_FOUND", "找不到要標記同步的 event_id")
            for event_id in ids:
                conn.execute(
                    "INSERT INTO sync_bookmarks(event_id, synced_at) VALUES (?, ?) "
                    "ON CONFLICT(event_id) DO NOTHING",
                    (event_id, ts),
                )
            conn.execute("COMMIT")
            return ids
        except TrackerError as exc:
            self._rollback_quietly(conn)
            self._record_error_best_effort(exc.code, exc.message)
            raise
        except sqlite3.Error as exc:
            self._rollback_quietly(conn)
            translated = self._translate_sqlite_error(exc, "mark synced")
            self._record_error_best_effort(translated.code, translated.message)
            raise translated from exc

    def get_synced_event_ids(self) -> list[str]:
        conn = self._require_conn()
        try:
            rows = conn.execute("SELECT event_id FROM sync_bookmarks ORDER BY event_id").fetchall()
        except sqlite3.DatabaseError as exc:
            raise self._translate_sqlite_error(exc, "read bookmarks") from exc
        return [row["event_id"] for row in rows]

    def transition_tracking_status(self, current: str, next_status: str) -> str:
        return next_tracking_status(current, next_status)

    def tracking_status(self, current: str, next_status: str) -> str:
        return next_tracking_status(current, next_status)
