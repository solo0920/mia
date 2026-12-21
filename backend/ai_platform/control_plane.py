"""SQLite control plane for MIA AI Platform execution runtime.

The control plane stores immutable snapshots/manifests, governance eligibility
status, jobs/runs/leases/workers, artifact upload/registration state and a
hash-chained append-only audit log. It uses stdlib sqlite3 in WAL mode with
explicit ``BEGIN IMMEDIATE`` transactions and never introduces PostgreSQL,
Redis, MinIO or MLflow.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import sqlite3
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping, Sequence

from .canonical import canonical_hash, canonical_json, record_hash, sha256_file, sha256_text
from .domain import (
    apply_job_transition,
    apply_run_transition,
    build_audit_entry,
    build_training_worker_projection,
    validate_audit_chain,
    validate_dataset_snapshot,
    validate_dataset_snapshot_status,
    validate_definition,
    validate_execution_manifest,
    validate_label_spec,
    validate_preprocessing_spec,
    validate_preprocessing_spec_against_environment,
    validate_snapshot_for_execution,
    validate_training_job,
    validate_training_run,
    validate_training_worker_projection,
    validate_worker_registration,
)
from .errors import PlatformError, as_platform_error

ROOT = Path(__file__).resolve().parents[2]
CONTROL_SCHEMA_VERSION = 1
_MAX_KNOWN_USER_VERSION = 2  # v2 is the additive Evaluation Center migration.
_ID_RE = re.compile(r"^[A-Z]+-([0-9]{4})$")
_HEX40_RE = re.compile(r"^[0-9a-f]{40}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

_BASE_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS schema_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_entries (
    sequence INTEGER PRIMARY KEY,
    entry_json TEXT NOT NULL,
    entry_hash TEXT NOT NULL UNIQUE
);
"""

_CONTROL_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id TEXT PRIMARY KEY,
    manifest_json TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot_status (
    snapshot_id TEXT PRIMARY KEY,
    lifecycle_status TEXT NOT NULL,
    governance_eligibility TEXT NOT NULL,
    reason TEXT NOT NULL,
    status_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot_specs (
    snapshot_id TEXT PRIMARY KEY,
    label_spec_json TEXT NOT NULL,
    preprocessing_spec_json TEXT NOT NULL,
    quality_report_json TEXT NOT NULL,
    model_spec_json TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_specs (
    model_spec_id TEXT PRIMARY KEY,
    spec_json TEXT NOT NULL,
    spec_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS execution_manifests (
    execution_manifest_id TEXT PRIMARY KEY,
    manifest_json TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS training_projections (
    projection_id TEXT PRIMARY KEY,
    projection_json TEXT NOT NULL,
    projection_hash TEXT NOT NULL,
    execution_manifest_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    manifest_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    state TEXT NOT NULL,
    attempt_count INTEGER NOT NULL,
    run_ids_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    worker_id TEXT NOT NULL,
    lease_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL,
    execution_manifest_id TEXT NOT NULL,
    status TEXT NOT NULL,
    exit_reason TEXT NOT NULL,
    tracking_status TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leases (
    lease_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workers (
    worker_id TEXT PRIMARY KEY,
    record_json TEXT NOT NULL,
    credential_fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_uploads (
    upload_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    lease_id TEXT NOT NULL,
    fencing_token INTEGER NOT NULL,
    artifact_type TEXT NOT NULL,
    filename TEXT NOT NULL,
    max_size INTEGER NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    staged_path TEXT,
    sha256 TEXT,
    size_bytes INTEGER,
    auth_json TEXT NOT NULL,
    artifact_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_records (
    artifact_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    upload_id TEXT,
    record_json TEXT NOT NULL,
    status TEXT NOT NULL,
    storage_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_job ON runs(job_id);
CREATE INDEX IF NOT EXISTS idx_leases_job ON leases(job_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifact_records(run_id);
"""


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _normalize_time(value: Any) -> str:
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    if isinstance(value, str):
        text = value.strip()
        if text.endswith("Z"):
            return text
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        except ValueError:
            return text
    return str(value)


def parse_timestamp(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError as exc:
        raise PlatformError("INVALID_TIMESTAMP", f"無效 timestamp：{value!r}") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _format_dt(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _contract_error(exc: BaseException, default_code: str = "CONTROL_PLANE_INVALID") -> PlatformError:
    return as_platform_error(exc, default_code)


def capture_environment(
    *,
    container_digest: str,
    environment_lock_hash: str,
    container_platform: str | None = None,
    gpu_model: str | None = None,
    gpu_compute_capability: str | None = None,
    nvidia_driver_version: str | None = None,
    cuda_runtime_version: str | None = None,
    cudnn_version: str | None = None,
    pytorch_version: str | None = None,
    mne_version: str | None = None,
    deterministic_algorithms: bool = True,
    cudnn_deterministic: bool = True,
    cudnn_benchmark: bool = False,
    random_seed: int = 42,
    fixture: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Capture a measured environment record (or an explicitly marked fixture).

    Missing measurements are recorded as ``unknown`` / ``none`` instead of
    fabricated values. A fixture may be supplied by deterministic tests.
    """
    if fixture is not None:
        env = {
            "container_digest": container_digest,
            "container_platform": container_platform or "linux/amd64",
            "environment_lock_hash": environment_lock_hash,
            "gpu_model": gpu_model or "fixture-gpu",
            "gpu_compute_capability": gpu_compute_capability or "fixture",
            "nvidia_driver_version": nvidia_driver_version or "fixture",
            "cuda_runtime_version": cuda_runtime_version or "fixture",
            "cudnn_version": cudnn_version or "fixture",
            "pytorch_version": pytorch_version or "fixture",
            "mne_version": mne_version or "fixture",
            "deterministic_algorithms": bool(deterministic_algorithms),
            "cudnn_deterministic": bool(cudnn_deterministic),
            "cudnn_benchmark": bool(cudnn_benchmark),
            "random_seed": int(random_seed),
        }
        env.update({key: value for key, value in fixture.items() if value is not None})
        try:
            validate_definition("environment", env)
        except Exception as exc:
            raise _contract_error(exc, "ENVIRONMENT_INVALID") from exc
        return env

    measured_mne = mne_version
    measured_torch = pytorch_version
    measured_cuda = cuda_runtime_version
    measured_cudnn = cudnn_version
    measured_gpu = gpu_model
    measured_cap = gpu_compute_capability
    try:
        import mne  # type: ignore

        measured_mne = measured_mne or str(mne.__version__)
    except Exception:
        measured_mne = measured_mne or "unknown"
    try:
        import torch  # type: ignore

        measured_torch = measured_torch or str(torch.__version__)
        measured_cuda = measured_cuda or (str(torch.version.cuda) if torch.version.cuda else "none")
        if measured_cudnn is None:
            try:
                measured_cudnn = str(torch.backends.cudnn.version()) if torch.backends.cudnn.is_available() else "none"
            except Exception:
                measured_cudnn = "none"
        if torch.cuda.is_available():
            measured_gpu = measured_gpu or str(torch.cuda.get_device_name(0))
            measured_cap = measured_cap or ".".join(str(part) for part in torch.cuda.get_device_capability(0))
        else:
            measured_gpu = measured_gpu or "none"
            measured_cap = measured_cap or "none"
    except Exception:
        measured_torch = measured_torch or "unknown"
        measured_cuda = measured_cuda or "unknown"
        measured_cudnn = measured_cudnn or "unknown"
        measured_gpu = measured_gpu or "unknown"
        measured_cap = measured_cap or "unknown"
    if nvidia_driver_version is None:
        driver = "unknown"
        try:
            text = Path("/proc/driver/nvidia/version").read_text(encoding="utf-8")
            match = re.search(r"Kernel Module\s+([0-9.]+)", text)
            if match:
                driver = match.group(1)
        except OSError:
            pass
        nvidia_driver_version = driver
    machine = platform.machine().lower()
    computed_platform = "linux/amd64" if machine in {"x86_64", "amd64"} else f"linux/{machine or 'unknown'}"
    env = {
        "container_digest": container_digest,
        "container_platform": container_platform or computed_platform,
        "environment_lock_hash": environment_lock_hash,
        "gpu_model": measured_gpu or "unknown",
        "gpu_compute_capability": measured_cap or "unknown",
        "nvidia_driver_version": nvidia_driver_version,
        "cuda_runtime_version": measured_cuda or "unknown",
        "cudnn_version": measured_cudnn or "unknown",
        "pytorch_version": measured_torch or "unknown",
        "mne_version": measured_mne or "unknown",
        "deterministic_algorithms": bool(deterministic_algorithms),
        "cudnn_deterministic": bool(cudnn_deterministic),
        "cudnn_benchmark": bool(cudnn_benchmark),
        "random_seed": int(random_seed),
    }
    try:
        validate_definition("environment", env)
    except Exception as exc:
        raise _contract_error(exc, "ENVIRONMENT_INVALID") from exc
    return env


def compute_code_bundle_hash(root: Path | str = ROOT) -> str:
    root_path = Path(root)
    files = [
        "backend/training/eegnet.py",
        "backend/training/preprocess.py",
        "backend/training/train.py",
        "backend/ai_platform/training_runner.py",
    ]
    hashes: dict[str, str] = {}
    for relative in files:
        path = root_path / relative
        if path.is_file():
            hashes[relative] = sha256_file(path)
    if not hashes:
        hashes["backend/training/eegnet.py"] = "0" * 64
    return canonical_hash(hashes)


class ControlPlaneStore:
    """Durable SQLite store with WAL, schema versioning and transactions."""

    def __init__(self, path: Path | str) -> None:
        self.path = Path(path).expanduser()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.path.parent, 0o700)
        except OSError:
            pass
        self._conn: sqlite3.Connection | None = None
        self._lock = threading.RLock()
        try:
            conn = sqlite3.connect(
                str(self.path), timeout=30.0, isolation_level=None, check_same_thread=False
            )
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=FULL")
            conn.execute("PRAGMA busy_timeout=5000")
            self._conn = conn
            self._migrate()
        except PlatformError:
            self._safe_close()
            raise
        except (sqlite3.DatabaseError, OSError) as exc:
            self._safe_close()
            raise PlatformError("CONTROL_PLANE_STORE_CORRUPTED", "control-plane SQLite 無法開啟") from exc

    def _safe_close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None  # type: ignore[assignment]

    def close(self) -> None:
        self._safe_close()

    def reopen(self) -> "ControlPlaneStore":
        self.close()
        self._conn = None  # type: ignore[assignment]
        conn = sqlite3.connect(
            str(self.path), timeout=30.0, isolation_level=None, check_same_thread=False
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA busy_timeout=5000")
        self._conn = conn
        self._migrate()
        return self

    def __enter__(self) -> "ControlPlaneStore":
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    @property
    def lock(self) -> threading.RLock:
        return self._lock

    @property
    def connection(self) -> sqlite3.Connection:
        if self._conn is None:
            raise PlatformError("CONTROL_PLANE_STORE_CLOSED", "control-plane store 已關閉")
        return self._conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = self.connection
            if conn.in_transaction:
                # Re-entrant call from the same thread while a transaction is
                # already open: reuse it so nested helpers stay atomic.
                yield conn
                return
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise
            else:
                conn.execute("COMMIT")

    def _migrate(self) -> None:
        conn = self.connection
        try:
            row = conn.execute("PRAGMA user_version").fetchone()
            user_version = int(row[0]) if row else 0
        except sqlite3.DatabaseError as exc:
            raise PlatformError("CONTROL_PLANE_STORE_CORRUPTED", "無法讀取 schema version") from exc
        if user_version > _MAX_KNOWN_USER_VERSION:
            raise PlatformError(
                "CONTROL_PLANE_SCHEMA_UNSUPPORTED",
                f"不支援的 control-plane schema version：{user_version}",
            )
        if user_version < 1:
            conn.executescript(_BASE_SCHEMA_SQL + _CONTROL_SCHEMA_SQL)
            conn.execute("PRAGMA user_version = 1")
            conn.execute(
                "INSERT INTO schema_meta (id, schema_version) VALUES (1, ?) "
                "ON CONFLICT(id) DO UPDATE SET schema_version = excluded.schema_version",
                (CONTROL_SCHEMA_VERSION,),
            )
        else:
            # Migration path for both a legacy v1 audit-only database and the
            # additive Evaluation Center v2 database: (re)create missing tables
            # idempotently without lowering the shared user_version.
            conn.executescript(_BASE_SCHEMA_SQL + _CONTROL_SCHEMA_SQL)
            exists = conn.execute("SELECT schema_version FROM schema_meta WHERE id = 1").fetchone()
            if exists is None:
                conn.execute(
                    "INSERT INTO schema_meta (id, schema_version) VALUES (1, ?)",
                    (user_version,),
                )
            if user_version == 1:
                conn.execute("UPDATE schema_meta SET schema_version = ? WHERE id = 1", (CONTROL_SCHEMA_VERSION,))

    @property
    def schema_version(self) -> int:
        row = self.connection.execute("SELECT schema_version FROM schema_meta WHERE id = 1").fetchone()
        return int(row[0]) if row else 0

    @property
    def user_version(self) -> int:
        row = self.connection.execute("PRAGMA user_version").fetchone()
        return int(row[0]) if row else 0


class ControlPlane:
    """High-level control plane operations (snapshot status, manifests, jobs, leases)."""

    def __init__(
        self,
        *,
        data_root: Path | str | None = None,
        store_path: Path | str | None = None,
        workspace_root: Path | str = ROOT,
        clock: Callable[[], Any] | None = None,
        default_lease_seconds: int = 60,
        default_upload_ttl_seconds: int = 300,
    ) -> None:
        base = Path(
            data_root
            or os.environ.get("MIA_AI_PLATFORM_DATA_ROOT")
            or os.environ.get("MIA_DATA_ROOT")
            or (Path(workspace_root) / "var" / "mia-data")
        ).expanduser()
        self.workspace_root = Path(workspace_root).resolve()
        if store_path is not None:
            self.store_path = Path(store_path).expanduser()
            self.data_root = self.store_path.parent.parent if self.store_path.name == "control-plane.sqlite3" else self.store_path.parent
        else:
            self.data_root = base / "ai-platform"
            self.store_path = self.data_root / "control-plane.sqlite3"
        self.data_root = Path(self.data_root)
        self.ai_root = self.data_root if self.data_root.name == "ai-platform" else self.data_root / "ai-platform"
        if store_path is not None and self.store_path.name == "control-plane.sqlite3":
            self.ai_root = self.store_path.parent
        self.ai_root.mkdir(parents=True, exist_ok=True)
        for sub in ("snapshots", "staging", "artifacts", "tracker", "model-specs", "projections", "workers"):
            (self.ai_root / sub).mkdir(parents=True, exist_ok=True)
        self.store = ControlPlaneStore(self.store_path)
        self._clock = clock or _utc_now
        self.default_lease_seconds = int(default_lease_seconds)
        self.default_upload_ttl_seconds = int(default_upload_ttl_seconds)
        self._artifacts: Any | None = None

    # -- lifecycle -----------------------------------------------------------
    def close(self) -> None:
        self.store.close()

    def __enter__(self) -> "ControlPlane":
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    @property
    def artifacts(self) -> Any:
        if self._artifacts is None:
            from .artifacts import ArtifactRegistry

            self._artifacts = ArtifactRegistry(self)
        return self._artifacts

    def now(self) -> str:
        raw = self._clock()
        if isinstance(raw, (int, float)):
            return _format_dt(datetime.fromtimestamp(float(raw), tz=timezone.utc))
        return _normalize_time(raw)

    def _timestamp(self, timestamp: str | None) -> str:
        return _normalize_time(timestamp) if timestamp else self.now()

    # -- low-level helpers ---------------------------------------------------
    def _next_id(self, conn: sqlite3.Connection, table: str, column: str, prefix: str) -> str:
        rows = conn.execute(f"SELECT {column} FROM {table}").fetchall()
        highest = 0
        for row in rows:
            value = str(row[0])
            match = _ID_RE.match(value)
            if match and value.startswith(prefix + "-"):
                highest = max(highest, int(match.group(1)))
        return f"{prefix}-{highest + 1:04d}"

    def _append_audit(
        self,
        conn: sqlite3.Connection,
        *,
        timestamp: str,
        actor: str,
        event_type: str,
        subject_ref: str,
        payload: Mapping[str, Any],
    ) -> dict[str, Any]:
        last_row = conn.execute(
            "SELECT entry_json FROM audit_entries ORDER BY sequence DESC LIMIT 1"
        ).fetchone()
        previous = json.loads(last_row["entry_json"]) if last_row else None
        sequence = int(previous["sequence"]) + 1 if previous else 1
        prev_hash = previous["entry_hash"] if previous else "0" * 64
        entry = build_audit_entry(
            sequence=sequence,
            timestamp=timestamp,
            actor=actor,
            event_type=event_type,
            subject_ref=subject_ref,
            payload=dict(payload),
            prev_hash=prev_hash,
        )
        conn.execute(
            "INSERT INTO audit_entries (sequence, entry_json, entry_hash) VALUES (?, ?, ?)",
            (entry["sequence"], canonical_json(entry), entry["entry_hash"]),
        )
        return entry

    def append_audit_entry(
        self,
        *,
        timestamp: str | None = None,
        actor: str,
        event_type: str,
        subject_ref: str,
        payload: Mapping[str, Any],
        connection: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        ts = self._timestamp(timestamp)

        def _write(conn: sqlite3.Connection) -> dict[str, Any]:
            return self._append_audit(
                conn,
                timestamp=ts,
                actor=actor,
                event_type=event_type,
                subject_ref=subject_ref,
                payload=payload,
            )

        if connection is not None:
            return _write(connection)
        with self.store.transaction() as tx:
            return _write(tx)

    def _audit_best_effort(
        self,
        *,
        timestamp: str,
        actor: str,
        event_type: str,
        subject_ref: str,
        payload: Mapping[str, Any],
    ) -> None:
        try:
            self.append_audit_entry(
                timestamp=timestamp,
                actor=actor,
                event_type=event_type,
                subject_ref=subject_ref,
                payload=payload,
            )
        except Exception:
            pass

    def list_audit_entries(self) -> list[dict[str, Any]]:
        rows = self.store.connection.execute(
            "SELECT sequence, entry_json, entry_hash FROM audit_entries ORDER BY sequence ASC"
        ).fetchall()
        entries: list[dict[str, Any]] = []
        for row in rows:
            try:
                entry = json.loads(row["entry_json"])
            except json.JSONDecodeError as exc:
                raise PlatformError("AUDIT_HASH_MISMATCH", "audit entry JSON 損壞") from exc
            if int(row["sequence"]) != int(entry.get("sequence", -1)):
                raise PlatformError("AUDIT_SEQUENCE_INVALID", "audit sequence 欄位與 payload 不一致")
            if str(row["entry_hash"]) != str(entry.get("entry_hash", "")):
                raise PlatformError("AUDIT_HASH_MISMATCH", "audit entry_hash 欄位與 payload 不一致")
            entries.append(entry)
        return entries

    def verify_audit(self) -> dict[str, Any]:
        entries = self.list_audit_entries()
        if not entries:
            return {"ok": True, "valid": True, "entries": 0, "entry_count": 0, "head": None, "head_hash": None}
        try:
            validated = validate_audit_chain(entries)
        except Exception as exc:
            err = _contract_error(exc, "AUDIT_HASH_MISMATCH")
            raise err from exc
        return {
            "ok": True,
            "valid": True,
            "entries": len(validated),
            "entry_count": len(validated),
            "head": validated[-1]["entry_hash"],
            "head_hash": validated[-1]["entry_hash"],
        }

    # -- snapshots / status / specs -----------------------------------------
    def store_snapshot(
        self,
        *,
        snapshot: Mapping[str, Any],
        status: Mapping[str, Any],
        label_spec: Mapping[str, Any],
        preprocessing_spec: Mapping[str, Any],
        quality_report: Mapping[str, Any],
        model_spec: Mapping[str, Any] | None = None,
        timestamp: str | None = None,
        actor: str = "snapshot-cli",
        connection: sqlite3.Connection | None = None,
        audit: bool = True,
    ) -> dict[str, Any]:
        try:
            validate_dataset_snapshot(snapshot)
            validate_dataset_snapshot_status(status, snapshot)
            validate_label_spec(label_spec)
            validate_preprocessing_spec(preprocessing_spec)
            if canonical_hash(label_spec) != snapshot["label_spec_hash"]:
                raise PlatformError("MANIFEST_LABEL_SPEC_MISMATCH", "label spec hash 與 snapshot 不一致")
            if canonical_hash(preprocessing_spec) != snapshot["preprocessing_spec_hash"]:
                raise PlatformError("MANIFEST_PREPROCESSING_SPEC_MISMATCH", "preprocessing spec hash 與 snapshot 不一致")
            if canonical_hash(quality_report) != snapshot["quality_report_hash"]:
                raise PlatformError("SNAPSHOT_HASH_MISMATCH", "quality report hash 與 snapshot 不一致")
        except PlatformError:
            raise
        except Exception as exc:
            raise _contract_error(exc) from exc
        ts = self._timestamp(timestamp or snapshot["created_at"])
        snapshot_json = canonical_json(snapshot)
        manifest_hash = str(snapshot["snapshot_manifest_hash"])

        def _write(conn: sqlite3.Connection) -> dict[str, Any]:
            existing = conn.execute(
                "SELECT manifest_json, manifest_hash FROM snapshots WHERE snapshot_id = ?",
                (snapshot["snapshot_id"],),
            ).fetchone()
            if existing is not None:
                if existing["manifest_hash"] == manifest_hash and existing["manifest_json"] == snapshot_json:
                    return dict(snapshot)
                raise PlatformError("IMMUTABLE_RECORD_MODIFIED", f"snapshot 不可變紀錄不得原地修改：{snapshot['snapshot_id']}")
            conn.execute(
                "INSERT INTO snapshots (snapshot_id, manifest_json, manifest_hash, created_at) VALUES (?, ?, ?, ?)",
                (snapshot["snapshot_id"], snapshot_json, manifest_hash, snapshot["created_at"]),
            )
            conn.execute(
                "INSERT INTO snapshot_status "
                "(snapshot_id, lifecycle_status, governance_eligibility, reason, status_json, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    status["snapshot_id"],
                    status["lifecycle_status"],
                    status["governance_eligibility"],
                    status["reason"],
                    canonical_json(status),
                    status["created_at"],
                    status["updated_at"],
                ),
            )
            conn.execute(
                "INSERT INTO snapshot_specs "
                "(snapshot_id, label_spec_json, preprocessing_spec_json, quality_report_json, model_spec_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    snapshot["snapshot_id"],
                    canonical_json(label_spec),
                    canonical_json(preprocessing_spec),
                    canonical_json(quality_report),
                    canonical_json(model_spec) if model_spec is not None else None,
                    snapshot["created_at"],
                ),
            )
            if audit:
                self._append_audit(
                    conn,
                    timestamp=ts,
                    actor=actor,
                    event_type="snapshot_created",
                    subject_ref=snapshot["snapshot_id"],
                    payload={
                        "snapshot_id": snapshot["snapshot_id"],
                        "snapshot_manifest_hash": manifest_hash,
                        "source_datasets": [
                            {
                                "dataset_id": item["dataset_id"],
                                "version": item["version"],
                                "manifest_sha256": item["manifest_sha256"],
                            }
                            for item in snapshot["source_datasets"]
                        ],
                        "subject_count": snapshot["cohort_definition"]["subject_count"],
                        "recording_count": snapshot["cohort_definition"]["recording_count"],
                    },
                )
            return dict(snapshot)

        if connection is not None:
            return _write(connection)
        with self.store.transaction() as tx:
            return _write(tx)

    def get_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT manifest_json, manifest_hash FROM snapshots WHERE snapshot_id = ?", (snapshot_id,)
        ).fetchone()
        if row is None:
            raise PlatformError("SNAPSHOT_NOT_FOUND", f"找不到 snapshot：{snapshot_id}")
        try:
            snapshot = json.loads(row["manifest_json"])
        except json.JSONDecodeError as exc:
            raise PlatformError("SNAPSHOT_HASH_MISMATCH", "snapshot JSON 損壞") from exc
        if not isinstance(snapshot, dict):
            raise PlatformError("SNAPSHOT_HASH_MISMATCH", "snapshot 格式無效")
        if snapshot.get("snapshot_manifest_hash") != row["manifest_hash"]:
            raise PlatformError("SNAPSHOT_HASH_MISMATCH", "snapshot_manifest_hash 與儲存 hash 不一致")
        try:
            validate_dataset_snapshot(snapshot)
        except Exception as exc:
            raise _contract_error(exc) from exc
        return snapshot

    def get_snapshot_status(self, snapshot_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT status_json FROM snapshot_status WHERE snapshot_id = ?", (snapshot_id,)
        ).fetchone()
        if row is None:
            raise PlatformError("SNAPSHOT_STATUS_NOT_FOUND", f"找不到 snapshot status：{snapshot_id}")
        try:
            status = json.loads(row["status_json"])
        except json.JSONDecodeError as exc:
            raise PlatformError("SNAPSHOT_STATUS_INVALID", "snapshot status JSON 損壞") from exc
        snapshot = self.get_snapshot(snapshot_id)
        try:
            validate_dataset_snapshot_status(status, snapshot)
        except Exception as exc:
            raise _contract_error(exc) from exc
        return status

    def get_snapshot_specs(self, snapshot_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT label_spec_json, preprocessing_spec_json, quality_report_json, model_spec_json "
            "FROM snapshot_specs WHERE snapshot_id = ?",
            (snapshot_id,),
        ).fetchone()
        if row is None:
            raise PlatformError("SNAPSHOT_SPECS_NOT_FOUND", f"找不到 snapshot specs：{snapshot_id}")
        return {
            "label_spec": json.loads(row["label_spec_json"]),
            "preprocessing_spec": json.loads(row["preprocessing_spec_json"]),
            "quality_report": json.loads(row["quality_report_json"]),
            "model_spec": json.loads(row["model_spec_json"]) if row["model_spec_json"] else None,
        }

    def list_snapshots(self) -> list[dict[str, Any]]:
        rows = self.store.connection.execute("SELECT snapshot_id FROM snapshots ORDER BY snapshot_id").fetchall()
        results: list[dict[str, Any]] = []
        for row in rows:
            snapshot = self.get_snapshot(row["snapshot_id"])
            status = self.get_snapshot_status(row["snapshot_id"])
            results.append({"snapshot": snapshot, "status": status})
        return results

    def update_snapshot_status(
        self,
        snapshot_id: str,
        *,
        lifecycle_status: str | None = None,
        governance_eligibility: str | None = None,
        reason: str,
        timestamp: str | None = None,
        actor: str = "governance",
    ) -> dict[str, Any]:
        if not isinstance(reason, str) or not reason.strip():
            raise PlatformError("APPROVAL_REQUIRED", "status 變更需要非空 reason")
        ts = self._timestamp(timestamp)
        with self.store.transaction() as conn:
            snapshot = self.get_snapshot(snapshot_id)
            current = self.get_snapshot_status(snapshot_id)
            new_lifecycle = lifecycle_status or current["lifecycle_status"]
            new_eligibility = governance_eligibility or current["governance_eligibility"]
            if new_lifecycle not in {"active", "superseded"}:
                raise PlatformError("SNAPSHOT_STATUS_INVALID", "lifecycle_status 無效")
            if new_eligibility not in {"approved", "suspended", "revoked"}:
                raise PlatformError("SNAPSHOT_STATUS_INVALID", "governance_eligibility 無效")
            if parse_timestamp(ts) < parse_timestamp(current["updated_at"]):
                ts = current["updated_at"]
            updated = {
                "schema_version": 1,
                "snapshot_id": snapshot_id,
                "lifecycle_status": new_lifecycle,
                "governance_eligibility": new_eligibility,
                "reason": reason.strip(),
                "created_at": current["created_at"],
                "updated_at": ts,
            }
            try:
                validate_dataset_snapshot_status(updated, snapshot)
            except Exception as exc:
                raise _contract_error(exc) from exc
            conn.execute(
                "UPDATE snapshot_status SET lifecycle_status = ?, governance_eligibility = ?, reason = ?, "
                "status_json = ?, updated_at = ? WHERE snapshot_id = ?",
                (new_lifecycle, new_eligibility, updated["reason"], canonical_json(updated), ts, snapshot_id),
            )
            self._append_audit(
                conn,
                timestamp=ts,
                actor=actor,
                event_type="snapshot_status_updated",
                subject_ref=snapshot_id,
                payload={
                    "snapshot_id": snapshot_id,
                    "lifecycle_status": new_lifecycle,
                    "governance_eligibility": new_eligibility,
                    "reason": updated["reason"],
                },
            )
        status_path = self.ai_root / "snapshots" / snapshot_id / "status.json"
        if status_path.parent.is_dir():
            tmp = status_path.with_name(f".status-{os.getpid()}.tmp")
            tmp.write_text(canonical_json(updated) + "\n", encoding="utf-8")
            os.replace(tmp, status_path)
        return updated

    def validate_snapshot_eligible(self, snapshot_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
        snapshot = self.get_snapshot(snapshot_id)
        status = self.get_snapshot_status(snapshot_id)
        try:
            validate_snapshot_for_execution(snapshot, status)
        except Exception as exc:
            raise _contract_error(exc) from exc
        return snapshot, status

    # -- model specs / execution manifests ----------------------------------
    def store_model_spec(
        self,
        model_spec: Mapping[str, Any],
        *,
        timestamp: str | None = None,
        connection: sqlite3.Connection | None = None,
    ) -> tuple[str, str]:
        if not isinstance(model_spec, Mapping):
            raise PlatformError("MODEL_SPEC_INVALID", "model_spec 必須為物件")
        spec = dict(model_spec)
        if spec.get("schema_version") != 1:
            raise PlatformError("MODEL_SPEC_INVALID", "model spec schema_version 必須為 1")
        spec_id = spec.get("model_spec_id")
        if not isinstance(spec_id, str) or not spec_id.strip():
            raise PlatformError("MODEL_SPEC_INVALID", "model spec 缺少 model_spec_id")
        if spec.get("architecture") != "EEGNet":
            raise PlatformError("MODEL_SPEC_INVALID", "只接受核准的 EEGNet 架構")
        try:
            input_spec = spec["input"]
            channels = int(input_spec["channels"])
            samples = int(input_spec["samples"])
            n_classes = int(spec["n_classes"])
        except (KeyError, TypeError, ValueError) as exc:
            raise PlatformError("MODEL_SPEC_INVALID", "model spec 缺少 input 或 n_classes") from exc
        if channels <= 0 or samples <= 0 or n_classes < 2:
            raise PlatformError("MODEL_SPEC_INVALID", "model spec input/n_classes 無效")
        spec_hash = canonical_hash(spec)
        spec_json = canonical_json(spec)
        ts = self._timestamp(timestamp)

        def _write(conn: sqlite3.Connection) -> tuple[str, str]:
            existing = conn.execute(
                "SELECT spec_json, spec_hash FROM model_specs WHERE model_spec_id = ?", (spec_id,)
            ).fetchone()
            if existing is not None:
                if existing["spec_hash"] == spec_hash and existing["spec_json"] == spec_json:
                    return spec_id, spec_hash
                raise PlatformError("IMMUTABLE_RECORD_MODIFIED", f"model spec 不可變紀錄不得原地修改：{spec_id}")
            conn.execute(
                "INSERT INTO model_specs (model_spec_id, spec_json, spec_hash, created_at) VALUES (?, ?, ?, ?)",
                (spec_id, spec_json, spec_hash, ts),
            )
            return spec_id, spec_hash

        if connection is not None:
            result = _write(connection)
        else:
            with self.store.transaction() as tx:
                result = _write(tx)
        spec_path = self.ai_root / "model-specs" / f"{spec_id}.json"
        if not spec_path.exists():
            temp = spec_path.with_name(f".{spec_id}-{os.getpid()}.tmp")
            temp.write_text(json.dumps(spec, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            os.replace(temp, spec_path)
            try:
                os.chmod(spec_path, 0o444)
            except OSError:
                pass
        return result

    def get_model_spec(self, model_spec_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT spec_json, spec_hash FROM model_specs WHERE model_spec_id = ?", (model_spec_id,)
        ).fetchone()
        if row is None:
            raise PlatformError("MODEL_SPEC_NOT_FOUND", f"找不到 model spec：{model_spec_id}")
        spec = json.loads(row["spec_json"])
        if canonical_hash(spec) != row["spec_hash"]:
            raise PlatformError("MODEL_SPEC_HASH_MISMATCH", "model spec hash 不符")
        return spec

    def create_execution_manifest(
        self,
        *,
        snapshot_id: str,
        model_spec: Mapping[str, Any],
        environment: Mapping[str, Any],
        project_id: str = "PRJ-0001",
        experiment_id: str = "EXP-0001",
        label_spec: Mapping[str, Any] | None = None,
        preprocessing_spec: Mapping[str, Any] | None = None,
        code_bundle_hash: str | None = None,
        git_commit: str | None = None,
        worker_requirements: Mapping[str, Any] | None = None,
        resource_limits: Mapping[str, Any] | None = None,
        timeout_policy: Mapping[str, Any] | None = None,
        timeout_seconds: int | None = None,
        retry_policy: Mapping[str, Any] | None = None,
        cancellation_policy: str = "cooperative_then_terminate",
        artifact_upload_policy: Mapping[str, Any] | None = None,
        approval_ids: Sequence[str] | None = None,
        tracker_config: Mapping[str, Any] | None = None,
        execution_manifest_id: str | None = None,
        timestamp: str | None = None,
        actor: str = "manifest-cli",
    ) -> dict[str, Any]:
        ts = self._timestamp(timestamp)
        try:
            snapshot, status = self.validate_snapshot_eligible(snapshot_id)
        except PlatformError:
            raise
        specs = self.get_snapshot_specs(snapshot_id)
        resolved_label = dict(label_spec) if label_spec is not None else specs["label_spec"]
        resolved_preproc = dict(preprocessing_spec) if preprocessing_spec is not None else specs["preprocessing_spec"]
        try:
            validate_label_spec(resolved_label)
            validate_preprocessing_spec(resolved_preproc)
            validate_definition("environment", environment)
            validate_preprocessing_spec_against_environment(resolved_preproc, environment)
        except Exception as exc:
            raise _contract_error(exc) from exc
        if canonical_hash(resolved_label) != snapshot["label_spec_hash"]:
            raise PlatformError("MANIFEST_LABEL_SPEC_MISMATCH", "label spec hash 與 snapshot 不一致")
        if canonical_hash(resolved_preproc) != snapshot["preprocessing_spec_hash"]:
            raise PlatformError("MANIFEST_PREPROCESSING_SPEC_MISMATCH", "preprocessing spec hash 與 snapshot 不一致")

        with self.store.transaction() as conn:
            model_spec_id, model_spec_hash = self.store_model_spec(model_spec, timestamp=ts, connection=conn)
            manifest_id = execution_manifest_id or self._next_id(
                conn, "execution_manifests", "execution_manifest_id", "EM"
            )
            if code_bundle_hash is None:
                code_bundle_hash = compute_code_bundle_hash(self.workspace_root)
            if not _SHA256_RE.match(str(code_bundle_hash)):
                raise PlatformError("MANIFEST_INPUT_INVALID", "code_bundle_hash 必須為 64 位 hex SHA-256")
            if git_commit is None:
                git_commit = self._git_commit()
            if not _HEX40_RE.match(str(git_commit)):
                raise PlatformError("MANIFEST_INPUT_INVALID", "git_commit 必須為 40 位 hex")
            if approval_ids is None:
                approval_ids = [
                    f"APR-{item['dataset_id'].upper()}-{item['version']}-{str(item['approval_sha256'])[:12]}"
                    for item in snapshot["source_datasets"]
                ]
            manifest: dict[str, Any] = {
                "schema_version": 1,
                "execution_manifest_id": manifest_id,
                "project_id": project_id,
                "experiment_id": experiment_id,
                "dataset_snapshot_id": snapshot["snapshot_id"],
                "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
                "split_manifest_hash": snapshot["split_manifest_hash"],
                "label_spec_hash": snapshot["label_spec_hash"],
                "preprocessing_spec_hash": snapshot["preprocessing_spec_hash"],
                "model_spec_id": model_spec_id,
                "model_spec_hash": model_spec_hash,
                "code_bundle_hash": str(code_bundle_hash),
                "git_commit": str(git_commit),
                "environment": dict(environment),
                "worker_requirements": dict(
                    worker_requirements or {"device": "cuda", "gpu_count": 1, "min_vram_gb": 12}
                ),
                "resource_limits": dict(
                    resource_limits or {"cpu_cores": 8, "ram_gb": 32, "gpu_memory_gb": 12}
                ),
                "timeout_policy": dict(
                    timeout_policy or {"timeout_seconds": int(timeout_seconds or 3600), "on_timeout": "fail_job"}
                ),
                "retry_policy": dict(retry_policy or {"max_attempts": 2, "retry_on": ["worker_lost"]}),
                "cancellation_policy": cancellation_policy,
                "network_access_policy": "deny_all",
                "artifact_upload_policy": dict(
                    artifact_upload_policy
                    or {
                        "allowed_artifact_types": [
                            "checkpoint",
                            "model_artifact",
                            "metrics",
                            "log",
                        ],
                        "max_size_bytes": 200 * 1024 * 1024,
                        "require_approved_workspace": True,
                        "checkpoint_access_policy": "restricted",
                    }
                ),
                "approval_ids": [str(item) for item in approval_ids],
                "tracker_config": dict(
                    tracker_config or {"adapter": "local_event_spool", "sync_mode": "offline_spool"}
                ),
                "created_at": ts,
                "updated_at": ts,
            }
            manifest["execution_manifest_hash"] = record_hash(manifest, "execution_manifest_hash")
            try:
                validate_execution_manifest(
                    manifest, snapshot, status, resolved_label, resolved_preproc
                )
                validate_definition("executionManifest", manifest)
            except Exception as exc:
                raise _contract_error(exc) from exc
            manifest_json = canonical_json(manifest)
            existing = conn.execute(
                "SELECT manifest_json, manifest_hash FROM execution_manifests "
                "WHERE execution_manifest_id = ?",
                (manifest_id,),
            ).fetchone()
            if existing is not None:
                if existing["manifest_hash"] == manifest["execution_manifest_hash"] and existing["manifest_json"] == manifest_json:
                    return manifest
                raise PlatformError("IMMUTABLE_RECORD_MODIFIED", f"manifest 不可變紀錄不得原地修改：{manifest_id}")
            conn.execute(
                "INSERT INTO execution_manifests "
                "(execution_manifest_id, manifest_json, manifest_hash, created_at) VALUES (?, ?, ?, ?)",
                (manifest_id, manifest_json, manifest["execution_manifest_hash"], ts),
            )
            self._append_audit(
                conn,
                timestamp=ts,
                actor=actor,
                event_type="execution_manifest_created",
                subject_ref=manifest_id,
                payload={
                    "execution_manifest_id": manifest_id,
                    "execution_manifest_hash": manifest["execution_manifest_hash"],
                    "dataset_snapshot_id": snapshot_id,
                    "model_spec_hash": model_spec_hash,
                    "approval_ids": list(manifest["approval_ids"]),
                },
            )
            return manifest

    def _git_commit(self) -> str:
        try:
            import subprocess

            completed = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=str(self.workspace_root),
                capture_output=True,
                text=True,
                check=False,
                timeout=10,
            )
            value = (completed.stdout or "").strip()
            if _HEX40_RE.match(value):
                return value
        except Exception:
            pass
        return "0" * 40

    def get_execution_manifest(self, execution_manifest_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT manifest_json, manifest_hash FROM execution_manifests "
            "WHERE execution_manifest_id = ?",
            (execution_manifest_id,),
        ).fetchone()
        if row is None:
            raise PlatformError("MANIFEST_NOT_FOUND", f"找不到 ExecutionManifest：{execution_manifest_id}")
        try:
            manifest = json.loads(row["manifest_json"])
        except json.JSONDecodeError as exc:
            raise PlatformError("MANIFEST_HASH_MISMATCH", "manifest JSON 損壞") from exc
        if manifest.get("execution_manifest_hash") != row["manifest_hash"]:
            raise PlatformError("MANIFEST_HASH_MISMATCH", "manifest hash 與儲存內容不一致")
        if manifest.get("execution_manifest_hash") != record_hash(manifest, "execution_manifest_hash"):
            raise PlatformError("MANIFEST_HASH_MISMATCH", "manifest 內容已被修改")
        return manifest

    def revalidate_execution_manifest(
        self,
        execution_manifest_id: str,
        *,
        label_spec: Mapping[str, Any] | None = None,
        preprocessing_spec: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        manifest = self.get_execution_manifest(execution_manifest_id)
        snapshot, status = self.validate_snapshot_eligible(manifest["dataset_snapshot_id"])
        specs = self.get_snapshot_specs(manifest["dataset_snapshot_id"])
        resolved_label = dict(label_spec) if label_spec is not None else specs["label_spec"]
        resolved_preproc = dict(preprocessing_spec) if preprocessing_spec is not None else specs["preprocessing_spec"]
        try:
            validate_execution_manifest(manifest, snapshot, status, resolved_label, resolved_preproc)
            validate_definition("executionManifest", manifest)
            model_spec = self.get_model_spec(manifest["model_spec_id"])
            if canonical_hash(model_spec) != manifest["model_spec_hash"]:
                raise PlatformError("MANIFEST_HASH_MISMATCH", "model spec hash 與 manifest 不一致")
        except PlatformError:
            raise
        except Exception as exc:
            raise _contract_error(exc) from exc
        return manifest

    def get_manifest_model_spec(self, execution_manifest_id: str) -> dict[str, Any]:
        manifest = self.get_execution_manifest(execution_manifest_id)
        spec = self.get_model_spec(manifest["model_spec_id"])
        if canonical_hash(spec) != manifest["model_spec_hash"]:
            raise PlatformError("MODEL_SPEC_HASH_MISMATCH", "model spec hash 與 manifest 不一致")
        return spec

    def list_execution_manifests(self) -> list[dict[str, Any]]:
        rows = self.store.connection.execute(
            "SELECT execution_manifest_id FROM execution_manifests ORDER BY execution_manifest_id"
        ).fetchall()
        return [self.get_execution_manifest(row[0]) for row in rows]

    # -- training projection ------------------------------------------------
    def build_training_projection(
        self,
        execution_manifest_id: str,
        *,
        projection_id: str | None = None,
        timestamp: str | None = None,
        actor: str = "projection-builder",
    ) -> dict[str, Any]:
        ts = self._timestamp(timestamp)
        with self.store.transaction() as conn:
            manifest = self.revalidate_execution_manifest(execution_manifest_id)
            snapshot = self.get_snapshot(manifest["dataset_snapshot_id"])
            status = self.get_snapshot_status(manifest["dataset_snapshot_id"])
            try:
                validate_snapshot_for_execution(snapshot, status)
                if projection_id is None:
                    projection_id = self._next_id(conn, "training_projections", "projection_id", "TP")
                projection = build_training_worker_projection(
                    manifest,
                    snapshot,
                    projection_id=projection_id,
                    created_at=ts,
                )
                validate_training_worker_projection(projection, manifest, snapshot)
            except PlatformError:
                raise
            except Exception as exc:
                raise _contract_error(exc) from exc
            projection_json = canonical_json(projection)
            existing = conn.execute(
                "SELECT projection_json, projection_hash FROM training_projections WHERE projection_id = ?",
                (projection_id,),
            ).fetchone()
            if existing is not None:
                if existing["projection_hash"] == projection["projection_hash"] and existing["projection_json"] == projection_json:
                    return projection
                raise PlatformError("IMMUTABLE_RECORD_MODIFIED", f"projection 不可變紀錄不得原地修改：{projection_id}")
            conn.execute(
                "INSERT INTO training_projections "
                "(projection_id, projection_json, projection_hash, execution_manifest_id, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    projection_id,
                    projection_json,
                    projection["projection_hash"],
                    execution_manifest_id,
                    ts,
                ),
            )
            self._append_audit(
                conn,
                timestamp=ts,
                actor=actor,
                event_type="training_projection_created",
                subject_ref=projection_id,
                payload={
                    "projection_id": projection_id,
                    "execution_manifest_id": execution_manifest_id,
                    "projection_hash": projection["projection_hash"],
                    "dataset_snapshot_id": snapshot["snapshot_id"],
                },
            )
        proj_path = self.ai_root / "projections" / f"{projection_id}.json"
        temp = proj_path.with_name(f".{projection_id}-{os.getpid()}.tmp")
        temp.write_text(canonical_json(projection) + "\n", encoding="utf-8")
        os.replace(temp, proj_path)
        try:
            os.chmod(proj_path, 0o444)
        except OSError:
            pass
        return projection

    def get_training_projection(self, projection_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT projection_json, projection_hash FROM training_projections WHERE projection_id = ?",
            (projection_id,),
        ).fetchone()
        if row is not None:
            projection = json.loads(row["projection_json"])
            if projection.get("projection_hash") != row["projection_hash"] or projection.get(
                "projection_hash"
            ) != record_hash(projection, "projection_hash"):
                raise PlatformError("PROJECTION_HASH_MISMATCH", "projection hash 不符")
            manifest = self.get_execution_manifest(projection["source_execution_manifest_id"])
            snapshot = self.get_snapshot(projection["dataset_snapshot_id"])
            try:
                validate_training_worker_projection(projection, manifest, snapshot)
            except Exception as exc:
                raise _contract_error(exc) from exc
            return projection
        path = self.ai_root / "projections" / f"{projection_id}.json"
        if path.is_file():
            projection = json.loads(path.read_text(encoding="utf-8"))
            if projection.get("projection_hash") != record_hash(projection, "projection_hash"):
                raise PlatformError("PROJECTION_HASH_MISMATCH", "projection hash 不符")
            return projection
        raise PlatformError("PROJECTION_NOT_FOUND", f"找不到 training projection：{projection_id}")

    # -- workers -------------------------------------------------------------
    def register_worker(
        self,
        *,
        worker_id: str,
        display_name: str,
        device: str,
        gpu_model: str,
        cpu_cores: int,
        ram_gb: float,
        credential_fingerprint: str,
        timestamp: str | None = None,
        actor: str = "worker",
    ) -> dict[str, Any]:
        ts = self._timestamp(timestamp)
        with self.store.transaction() as conn:
            existing = conn.execute(
                "SELECT record_json, created_at FROM workers WHERE worker_id = ?", (worker_id,)
            ).fetchone()
            created_at = existing["created_at"] if existing is not None else ts
            record: dict[str, Any] = {
                "schema_version": 1,
                "worker_id": worker_id,
                "display_name": display_name,
                "device": device,
                "gpu_model": gpu_model,
                "cpu_cores": int(cpu_cores),
                "ram_gb": float(ram_gb),
                "credential_fingerprint": credential_fingerprint,
                "created_at": created_at,
                "updated_at": ts,
            }
            try:
                validate_worker_registration(record)
            except Exception as exc:
                raise _contract_error(exc, "WORKER_REGISTRATION_INVALID") from exc
            if parse_timestamp(record["updated_at"]) < parse_timestamp(record["created_at"]):
                raise PlatformError("INVALID_TIMESTAMP", "worker updated_at 不得早於 created_at")
            conn.execute(
                "INSERT INTO workers (worker_id, record_json, credential_fingerprint, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT(worker_id) DO UPDATE SET record_json = excluded.record_json, "
                "credential_fingerprint = excluded.credential_fingerprint, updated_at = excluded.updated_at",
                (worker_id, canonical_json(record), credential_fingerprint, created_at, ts),
            )
            self._append_audit(
                conn,
                timestamp=ts,
                actor=actor,
                event_type="worker_registered",
                subject_ref=worker_id,
                payload={
                    "worker_id": worker_id,
                    "device": device,
                    "credential_fingerprint": credential_fingerprint,
                },
            )
        return record

    def get_worker(self, worker_id: str) -> dict[str, Any]:
        row = self.store.connection.execute(
            "SELECT record_json FROM workers WHERE worker_id = ?", (worker_id,)
        ).fetchone()
        if row is None:
            raise PlatformError("WORKER_NOT_REGISTERED", f"Worker 尚未註冊：{worker_id}")
        return json.loads(row["record_json"])

    # -- jobs / runs / leases ------------------------------------------------
    def create_job(
        self,
        *,
        execution_manifest_id: str,
        timestamp: str | None = None,
        actor: str = "job-cli",
    ) -> dict[str, Any]:
        ts = self._timestamp(timestamp)
        with self.store.transaction() as conn:
            manifest = self.revalidate_execution_manifest(execution_manifest_id)
            job_id = self._next_id(conn, "jobs", "job_id", "JOB")
            job: dict[str, Any] = {
                "schema_version": 1,
                "job_id": job_id,
                "execution_manifest_id": execution_manifest_id,
                "dataset_snapshot_id": manifest["dataset_snapshot_id"],
                "state": "queued",
                "attempt_count": 0,
                "run_ids": [],
                "created_at": ts,
                "updated_at": ts,
            }
            try:
                validate_training_job(job)
            except Exception as exc:
                raise _contract_error(exc) from exc
            conn.execute(
                "INSERT INTO jobs (job_id, manifest_id, snapshot_id, state, attempt_count, run_ids_json, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    job["job_id"],
                    execution_manifest_id,
                    job["dataset_snapshot_id"],
                    "queued",
                    0,
                    "[]",
                    ts,
                    ts,
                ),
            )
            self._append_audit(
                conn,
                timestamp=ts,
                actor=actor,
                event_type="job_created",
                subject_ref=job_id,
                payload={
                    "job_id": job_id,
                    "execution_manifest_id": execution_manifest_id,
                    "dataset_snapshot_id": job["dataset_snapshot_id"],
                },
            )
            return job

    def _row_to_job(self, row: sqlite3.Row) -> dict[str, Any]:
        job = {
            "schema_version": 1,
            "job_id": row["job_id"],
            "execution_manifest_id": row["manifest_id"],
            "dataset_snapshot_id": row["snapshot_id"],
            "state": row["state"],
            "attempt_count": int(row["attempt_count"]),
            "run_ids": json.loads(row["run_ids_json"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }
        try:
            validate_training_job(job)
        except Exception as exc:
            raise _contract_error(exc) from exc
        return job

    def _row_to_run(self, row: sqlite3.Row) -> dict[str, Any]:
        run = {
            "schema_version": 1,
            "run_id": row["run_id"],
            "job_id": row["job_id"],
            "attempt": int(row["attempt"]),
            "worker_id": row["worker_id"],
            "lease_id": row["lease_id"],
            "fencing_token": int(row["fencing_token"]),
            "execution_manifest_id": row["execution_manifest_id"],
            "status": row["status"],
            "exit_reason": row["exit_reason"],
            "tracking_status": row["tracking_status"],
            "started_at": row["started_at"],
            "finished_at": row["finished_at"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }
        try:
            validate_training_run(run)
        except Exception as exc:
            raise _contract_error(exc) from exc
        return run

    def _row_to_lease(self, row: sqlite3.Row) -> dict[str, Any]:
        lease = {
            "schema_version": 1,
            "lease_id": row["lease_id"],
            "job_id": row["job_id"],
            "worker_id": row["worker_id"],
            "fencing_token": int(row["fencing_token"]),
            "state": row["state"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "expires_at": row["expires_at"],
        }
        validate_definition("workerLease", lease)
        return lease

    def _save_job(self, conn: sqlite3.Connection, job: Mapping[str, Any]) -> None:
        conn.execute(
            "UPDATE jobs SET state = ?, attempt_count = ?, run_ids_json = ?, updated_at = ? WHERE job_id = ?",
            (
                job["state"],
                int(job["attempt_count"]),
                canonical_json(job["run_ids"]),
                job["updated_at"],
                job["job_id"],
            ),
        )

    def _save_run(self, conn: sqlite3.Connection, run: Mapping[str, Any]) -> None:
        conn.execute(
            "UPDATE runs SET status = ?, exit_reason = ?, tracking_status = ?, started_at = ?, finished_at = ?, updated_at = ? "
            "WHERE run_id = ?",
            (
                run["status"],
                run["exit_reason"],
                run["tracking_status"],
                run["started_at"],
                run["finished_at"],
                run["updated_at"],
                run["run_id"],
            ),
        )

    def _save_lease(self, conn: sqlite3.Connection, lease: Mapping[str, Any]) -> None:
        conn.execute(
            "UPDATE leases SET state = ?, updated_at = ?, expires_at = ? WHERE lease_id = ?",
            (lease["state"], lease["updated_at"], lease["expires_at"], lease["lease_id"]),
        )

    def get_job(self, job_id: str) -> dict[str, Any]:
        row = self.store.connection.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
        if row is None:
            raise PlatformError("JOB_NOT_FOUND", f"找不到 Job：{job_id}")
        return self._row_to_job(row)

    def list_jobs(self) -> list[dict[str, Any]]:
        self.sweep_expired()
        rows = self.store.connection.execute("SELECT * FROM jobs ORDER BY job_id").fetchall()
        return [self._row_to_job(row) for row in rows]

    def get_run(self, run_id: str) -> dict[str, Any]:
        row = self.store.connection.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
        if row is None:
            raise PlatformError("RUN_NOT_FOUND", f"找不到 Run：{run_id}")
        return self._row_to_run(row)

    def list_runs(self, job_id: str | None = None) -> list[dict[str, Any]]:
        if job_id is None:
            rows = self.store.connection.execute("SELECT * FROM runs ORDER BY run_id").fetchall()
        else:
            rows = self.store.connection.execute("SELECT * FROM runs WHERE job_id = ? ORDER BY run_id", (job_id,)).fetchall()
        return [self._row_to_run(row) for row in rows]

    def get_lease(self, lease_id: str) -> dict[str, Any]:
        row = self.store.connection.execute("SELECT * FROM leases WHERE lease_id = ?", (lease_id,)).fetchone()
        if row is None:
            raise PlatformError("LEASE_NOT_FOUND", f"找不到 Lease：{lease_id}")
        return self._row_to_lease(row)

    def _sweep_expired(self, conn: sqlite3.Connection, now: str) -> None:
        now_dt = parse_timestamp(now)
        leases = conn.execute("SELECT * FROM leases WHERE state = 'active'").fetchall()
        for lease_row in leases:
            if parse_timestamp(lease_row["expires_at"]) > now_dt:
                continue
            lease = self._row_to_lease(lease_row)
            lease["state"] = "expired"
            lease["updated_at"] = now
            self._save_lease(conn, lease)
            self._append_audit(
                conn,
                timestamp=now,
                actor="control-plane",
                event_type="lease_expired",
                subject_ref=lease["lease_id"],
                payload={
                    "lease_id": lease["lease_id"],
                    "job_id": lease["job_id"],
                    "worker_id": lease["worker_id"],
                    "fencing_token": lease["fencing_token"],
                },
            )
            run_row = conn.execute(
                "SELECT * FROM runs WHERE lease_id = ? ORDER BY run_id DESC LIMIT 1",
                (lease["lease_id"],),
            ).fetchone()
            if run_row is not None:
                run = self._row_to_run(run_row)
                if run["status"] in {"created", "running"}:
                    try:
                        updated_run = apply_run_transition(
                            run, "aborted", updated_at=now, exit_reason="WORKER_LOST"
                        )
                    except Exception as exc:
                        raise _contract_error(exc) from exc
                    self._save_run(conn, updated_run)
                    self._append_audit(
                        conn,
                        timestamp=now,
                        actor="control-plane",
                        event_type="run_aborted",
                        subject_ref=updated_run["run_id"],
                        payload={
                            "run_id": updated_run["run_id"],
                            "job_id": updated_run["job_id"],
                            "attempt": updated_run["attempt"],
                            "exit_reason": "WORKER_LOST",
                        },
                    )
            job_row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (lease["job_id"],)).fetchone()
            if job_row is not None:
                job = self._row_to_job(job_row)
                if job["state"] in {"leased", "running"}:
                    try:
                        updated_job = apply_job_transition(job, "expired", updated_at=now)
                    except Exception as exc:
                        raise _contract_error(exc) from exc
                    self._save_job(conn, updated_job)
                    self._append_audit(
                        conn,
                        timestamp=now,
                        actor="control-plane",
                        event_type="job_expired",
                        subject_ref=updated_job["job_id"],
                        payload={"job_id": updated_job["job_id"]},
                    )
        # Expired artifact authorizations/stagings become traceable orphans.
        uploads = conn.execute(
            "SELECT * FROM artifact_uploads WHERE state IN ('authorized', 'pending_staging')"
        ).fetchall()
        for upload_row in uploads:
            if parse_timestamp(upload_row["expires_at"]) > now_dt:
                continue
            conn.execute(
                "UPDATE artifact_uploads SET state = 'orphaned', updated_at = ? WHERE upload_id = ?",
                (now, upload_row["upload_id"]),
            )
            artifact_id = upload_row["artifact_id"]
            if artifact_id:
                record_row = conn.execute(
                    "SELECT * FROM artifact_records WHERE artifact_id = ?", (artifact_id,)
                ).fetchone()
                if record_row is not None and record_row["status"] == "pending_staging":
                    record = json.loads(record_row["record_json"])
                    record["status"] = "orphaned"
                    record["updated_at"] = now
                    conn.execute(
                        "UPDATE artifact_records SET status = 'orphaned', record_json = ?, updated_at = ? WHERE artifact_id = ?",
                        (canonical_json(record), now, artifact_id),
                    )
            self._append_audit(
                conn,
                timestamp=now,
                actor="control-plane",
                event_type="artifact_orphaned",
                subject_ref=upload_row["upload_id"],
                payload={
                    "upload_id": upload_row["upload_id"],
                    "run_id": upload_row["run_id"],
                    "artifact_id": artifact_id,
                    "reason": "authorization_expired",
                },
            )

    def sweep_expired(self, timestamp: str | None = None) -> dict[str, Any]:
        now = self._timestamp(timestamp)
        with self.store.transaction() as conn:
            self._sweep_expired(conn, now)
        return {"ok": True, "server_time": now}

    def _max_fencing_token(self, conn: sqlite3.Connection, job_id: str) -> int:
        row = conn.execute(
            "SELECT COALESCE(MAX(fencing_token), 0) AS max_token FROM leases WHERE job_id = ?", (job_id,)
        ).fetchone()
        return int(row["max_token"]) if row else 0

    def claim_job(
        self,
        *,
        worker_id: str,
        job_id: str | None = None,
        lease_seconds: int | None = None,
        timestamp: str | None = None,
        actor: str | None = None,
    ) -> dict[str, Any]:
        now = self._timestamp(timestamp)
        ttl = int(lease_seconds or self.default_lease_seconds)
        if ttl <= 0:
            raise PlatformError("LEASE_TIME_INVALID", "lease_seconds 必須大於 0")
        actor_name = actor or worker_id
        with self.store.transaction() as conn:
            self._sweep_expired(conn, now)
            worker_row = conn.execute(
                "SELECT worker_id FROM workers WHERE worker_id = ?", (worker_id,)
            ).fetchone()
            if worker_row is None:
                raise PlatformError("WORKER_NOT_REGISTERED", f"Worker 尚未註冊：{worker_id}")
            if job_id is not None:
                job_row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
                if job_row is None:
                    raise PlatformError("JOB_NOT_FOUND", f"找不到 Job：{job_id}")
                job = self._row_to_job(job_row)
                if job["state"] != "queued":
                    raise PlatformError("JOB_NOT_QUEUED", f"Job 狀態不是 queued：{job['state']}")
            else:
                job_row = conn.execute(
                    "SELECT * FROM jobs WHERE state = 'queued' ORDER BY created_at ASC, job_id ASC LIMIT 1"
                ).fetchone()
                if job_row is None:
                    raise PlatformError("NO_QUEUED_JOB", "目前沒有 queued Job")
                job = self._row_to_job(job_row)
            manifest = self.revalidate_execution_manifest(job["execution_manifest_id"])
            token = self._max_fencing_token(conn, job["job_id"]) + 1
            lease_id = f"LEASE-{job['job_id'].split('-')[1]}-{token:04d}"
            expires_at = _format_dt(parse_timestamp(now) + timedelta(seconds=ttl))
            lease: dict[str, Any] = {
                "schema_version": 1,
                "lease_id": lease_id,
                "job_id": job["job_id"],
                "worker_id": worker_id,
                "fencing_token": token,
                "state": "active",
                "created_at": now,
                "updated_at": now,
                "expires_at": expires_at,
            }
            try:
                validate_definition("workerLease", lease)
            except Exception as exc:
                raise _contract_error(exc) from exc
            conn.execute(
                "INSERT INTO leases (lease_id, job_id, worker_id, fencing_token, state, expires_at, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (lease_id, job["job_id"], worker_id, token, "active", expires_at, now, now),
            )
            run_id = self._next_id(conn, "runs", "run_id", "RUN")
            attempt = int(job["attempt_count"]) + 1
            run: dict[str, Any] = {
                "schema_version": 1,
                "run_id": run_id,
                "job_id": job["job_id"],
                "attempt": attempt,
                "worker_id": worker_id,
                "lease_id": lease_id,
                "fencing_token": token,
                "execution_manifest_id": job["execution_manifest_id"],
                "status": "created",
                "exit_reason": "",
                "tracking_status": "local_only",
                "started_at": None,
                "finished_at": None,
                "created_at": now,
                "updated_at": now,
            }
            try:
                validate_training_run(run)
                updated_job = apply_job_transition(job, "leased", updated_at=now, run_id=run_id)
            except Exception as exc:
                raise _contract_error(exc) from exc
            conn.execute(
                "INSERT INTO runs (run_id, job_id, attempt, worker_id, lease_id, fencing_token, execution_manifest_id, "
                "status, exit_reason, tracking_status, started_at, finished_at, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    run["run_id"],
                    run["job_id"],
                    run["attempt"],
                    run["worker_id"],
                    run["lease_id"],
                    run["fencing_token"],
                    run["execution_manifest_id"],
                    run["status"],
                    run["exit_reason"],
                    run["tracking_status"],
                    run["started_at"],
                    run["finished_at"],
                    run["created_at"],
                    run["updated_at"],
                ),
            )
            self._save_job(conn, updated_job)
            self._append_audit(
                conn,
                timestamp=now,
                actor=actor_name,
                event_type="job_claimed",
                subject_ref=job["job_id"],
                payload={
                    "job_id": job["job_id"],
                    "run_id": run_id,
                    "lease_id": lease_id,
                    "worker_id": worker_id,
                    "fencing_token": token,
                    "attempt": attempt,
                },
            )
            self._append_audit(
                conn,
                timestamp=now,
                actor=actor_name,
                event_type="run_created",
                subject_ref=run_id,
                payload={
                    "run_id": run_id,
                    "job_id": job["job_id"],
                    "attempt": attempt,
                    "lease_id": lease_id,
                    "fencing_token": token,
                },
            )
            return {
                "ok": True,
                "job": updated_job,
                "run": run,
                "lease": lease,
                "lease_id": lease_id,
                "run_id": run_id,
                "job_id": job["job_id"],
                "fencing_token": token,
                "execution_manifest_id": job["execution_manifest_id"],
                "manifest": manifest,
                "server_time": now,
            }

    def heartbeat(
        self,
        *,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        lease_seconds: int | None = None,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        now = self._timestamp(timestamp)
        ttl = int(lease_seconds or self.default_lease_seconds)
        with self.store.transaction() as conn:
            self._sweep_expired(conn, now)
            row = conn.execute("SELECT * FROM leases WHERE lease_id = ?", (lease_id,)).fetchone()
            if row is None:
                raise PlatformError("LEASE_INACTIVE", f"找不到 lease：{lease_id}")
            lease = self._row_to_lease(row)
            max_token = self._max_fencing_token(conn, lease["job_id"])
            if (
                lease["worker_id"] != worker_id
                or int(fencing_token) != lease["fencing_token"]
                or lease["fencing_token"] < max_token
            ):
                raise PlatformError("FENCING_TOKEN_REJECTED", "fencing token 或 worker 不符")
            active = lease["state"] == "active" and parse_timestamp(now) < parse_timestamp(lease["expires_at"])
            heartbeat = {
                "schema_version": 1,
                "worker_id": worker_id,
                "lease_id": lease_id,
                "fencing_token": int(fencing_token),
                "accepted": bool(active),
                "server_time": now,
                "lease_expires_at": lease["expires_at"],
            }
            if active:
                new_expiry = _format_dt(parse_timestamp(now) + timedelta(seconds=max(1, ttl)))
                lease["expires_at"] = new_expiry
                lease["updated_at"] = now
                self._save_lease(conn, lease)
                heartbeat["lease_expires_at"] = new_expiry
                self._append_audit(
                    conn,
                    timestamp=now,
                    actor=worker_id,
                    event_type="lease_heartbeat",
                    subject_ref=lease_id,
                    payload={
                        "lease_id": lease_id,
                        "job_id": lease["job_id"],
                        "fencing_token": lease["fencing_token"],
                        "lease_expires_at": new_expiry,
                    },
                )
            else:
                self._append_audit(
                    conn,
                    timestamp=now,
                    actor=worker_id,
                    event_type="lease_heartbeat_rejected",
                    subject_ref=lease_id,
                    payload={"lease_id": lease_id, "reason": "lease_inactive"},
                )
            try:
                validate_definition("workerHeartbeat", heartbeat)
            except Exception as exc:
                raise _contract_error(exc) from exc
            return heartbeat

    def _validate_active_actor(
        self,
        conn: sqlite3.Connection,
        *,
        now: str,
        lease_id: str,
        worker_id: str,
        fencing_token: int,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        row = conn.execute("SELECT * FROM leases WHERE lease_id = ?", (lease_id,)).fetchone()
        if row is None:
            raise PlatformError("LEASE_INACTIVE", f"找不到 lease：{lease_id}")
        lease = self._row_to_lease(row)
        max_token = self._max_fencing_token(conn, lease["job_id"])
        if int(fencing_token) != lease["fencing_token"] or lease["fencing_token"] < max_token:
            raise PlatformError("FENCING_TOKEN_REJECTED", "fencing token 已過期")
        if lease["worker_id"] != worker_id:
            raise PlatformError("LEASE_INACTIVE", "worker_id 與 lease 不符")
        if lease["state"] != "active":
            raise PlatformError("LEASE_INACTIVE", f"lease 狀態為 {lease['state']}")
        if parse_timestamp(now) >= parse_timestamp(lease["expires_at"]):
            raise PlatformError("LEASE_INACTIVE", "lease 已到期")
        job_row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (lease["job_id"],)).fetchone()
        if job_row is None:
            raise PlatformError("JOB_NOT_FOUND", f"找不到 Job：{lease['job_id']}")
        return lease, self._row_to_job(job_row)

    def update_run(
        self,
        *,
        run_id: str,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        status: str,
        exit_reason: str | None = None,
        tracking_status: str | None = None,
        timestamp: str | None = None,
        actor: str | None = None,
    ) -> dict[str, Any]:
        now = self._timestamp(timestamp)
        actor_name = actor or worker_id
        if status not in {"running", "completed", "failed", "aborted"}:
            raise PlatformError("RUN_STATE_TRANSITION_INVALID", f"無效的 Run 目標狀態：{status}")
        with self.store.transaction() as conn:
            self._sweep_expired(conn, now)
            lease, job = self._validate_active_actor(
                conn, now=now, lease_id=lease_id, worker_id=worker_id, fencing_token=fencing_token
            )
            run_row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
            if run_row is None:
                raise PlatformError("RUN_NOT_FOUND", f"找不到 Run：{run_id}")
            run = self._row_to_run(run_row)
            if run["lease_id"] != lease_id or run["worker_id"] != worker_id or run["fencing_token"] != int(fencing_token):
                raise PlatformError("FENCING_TOKEN_REJECTED", "Run 與 lease/fencing token 不一致")
            if run["status"] in {"completed", "failed", "aborted"}:
                raise PlatformError("RUN_STATE_TRANSITION_INVALID", f"Run 已為終止狀態：{run['status']}")
            reason = exit_reason
            if status in {"completed", "failed", "aborted"} and (not reason or not str(reason).strip()):
                reason = {
                    "completed": "COMPLETED",
                    "failed": "FAILED",
                    "aborted": "ABORTED",
                }[status]
            try:
                updated_run = apply_run_transition(run, status, updated_at=now, exit_reason=reason)
                if tracking_status is not None:
                    updated_run["tracking_status"] = tracking_status
                    validate_training_run(updated_run)
                if job["state"] == "leased" and status == "running":
                    job = apply_job_transition(job, "running", updated_at=now)
                elif job["state"] == "leased" and status in {"failed", "aborted"}:
                    job = apply_job_transition(job, "running", updated_at=now)
                    job = apply_job_transition(job, "failed", updated_at=now)
                elif job["state"] == "running":
                    if status == "completed":
                        job = apply_job_transition(job, "succeeded", updated_at=now)
                    elif status == "failed":
                        job = apply_job_transition(job, "failed", updated_at=now)
                    elif status == "aborted":
                        job = apply_job_transition(job, "failed", updated_at=now)
                elif status == "completed":
                    raise PlatformError("JOB_STATE_TRANSITION_INVALID", "Job 狀態不允許對應 completed")
            except PlatformError:
                raise
            except Exception as exc:
                raise _contract_error(exc) from exc
            self._save_run(conn, updated_run)
            if job["state"] != "running" or status != "running":
                self._save_job(conn, job)
            elif job != self._row_to_job(conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job["job_id"],)).fetchone()):
                self._save_job(conn, job)
            if status in {"completed", "failed", "aborted"}:
                lease["state"] = "released"
                lease["updated_at"] = now
                self._save_lease(conn, lease)
            self._append_audit(
                conn,
                timestamp=now,
                actor=actor_name,
                event_type=f"run_{status}",
                subject_ref=run_id,
                payload={
                    "run_id": run_id,
                    "job_id": run["job_id"],
                    "attempt": run["attempt"],
                    "status": status,
                    "exit_reason": updated_run["exit_reason"],
                    "fencing_token": run["fencing_token"],
                },
            )
            if status in {"completed", "failed", "aborted"}:
                self._append_audit(
                    conn,
                    timestamp=now,
                    actor=actor_name,
                    event_type=f"job_{job['state']}",
                    subject_ref=job["job_id"],
                    payload={"job_id": job["job_id"], "run_id": run_id, "state": job["state"]},
                )
            return {"ok": True, "run": updated_run, "job": job, "lease": lease, "server_time": now}

    def retry_job(
        self,
        *,
        job_id: str,
        timestamp: str | None = None,
        actor: str = "retry-cli",
        reason: str = "manual_retry",
    ) -> dict[str, Any]:
        now = self._timestamp(timestamp)
        with self.store.transaction() as conn:
            self._sweep_expired(conn, now)
            job_row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
            if job_row is None:
                raise PlatformError("JOB_NOT_FOUND", f"找不到 Job：{job_id}")
            job = self._row_to_job(job_row)
            if job["state"] not in {"failed", "expired"}:
                raise PlatformError(
                    "JOB_STATE_TRANSITION_INVALID",
                    f"Job 不允許重試狀態 {job['state']}",
                )
            manifest = self.get_execution_manifest(job["execution_manifest_id"])
            max_attempts = int(manifest["retry_policy"]["max_attempts"])
            if int(job["attempt_count"]) >= max_attempts:
                raise PlatformError(
                    "JOB_RETRY_LIMIT_REACHED",
                    f"已達 retry 上限：{job['attempt_count']}/{max_attempts}",
                )
            try:
                updated = apply_job_transition(job, "queued", updated_at=now)
            except Exception as exc:
                raise _contract_error(exc) from exc
            self._save_job(conn, updated)
            self._append_audit(
                conn,
                timestamp=now,
                actor=actor,
                event_type="job_retried",
                subject_ref=job_id,
                payload={
                    "job_id": job_id,
                    "attempt_count": updated["attempt_count"],
                    "run_ids": list(updated["run_ids"]),
                    "reason": reason,
                },
            )
            return {"ok": True, "job": updated}


# ---------------------------------------------------------------------------
# CLI for retry / audit verify
# ---------------------------------------------------------------------------


def _cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="MIA AI Platform control plane CLI")
    parser.add_argument("--store", help="control-plane SQLite 路徑")
    parser.add_argument("--data-root", help="MIA data root")
    sub = parser.add_subparsers(dest="command", required=True)
    retry = sub.add_parser("retry-job", help="重試 failed/expired Job")
    retry.add_argument("--job-id", required=True)
    retry.add_argument("--timestamp")
    retry.add_argument("--actor", default="retry-cli")
    retry.add_argument("--reason", default="manual_retry")
    verify = sub.add_parser("audit-verify", help="驗證 hash-chained audit")
    verify.add_argument("--json", action="store_true", default=True)
    list_jobs = sub.add_parser("jobs", help="列出 Jobs")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _cli_parser()
    args = parser.parse_args(argv)
    cp = ControlPlane(store_path=args.store, data_root=args.data_root)
    try:
        if args.command == "retry-job":
            result = cp.retry_job(
                job_id=args.job_id,
                timestamp=args.timestamp,
                actor=args.actor,
                reason=args.reason,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "audit-verify":
            result = cp.verify_audit()
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "jobs":
            print(json.dumps({"ok": True, "jobs": cp.list_jobs()}, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except PlatformError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        cp.close()


if __name__ == "__main__":
    raise SystemExit(main())

__all__ = [
    "CONTROL_SCHEMA_VERSION",
    "ControlPlane",
    "ControlPlaneStore",
    "capture_environment",
    "compute_code_bundle_hash",
    "parse_timestamp",
]
