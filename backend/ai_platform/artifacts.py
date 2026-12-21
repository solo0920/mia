"""Artifact Registry runtime: upload authorization, staging and finalization."""

from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import uuid
from datetime import timedelta
from pathlib import Path
from typing import Any, BinaryIO, Mapping

from .canonical import canonical_json, record_hash
from .control_plane import parse_timestamp
from .domain import (
    ARTIFACT_TYPE_PRIVACY_DEFAULTS,
    authorize_artifact_upload,
    begin_artifact_registration,
    complete_artifact_registration,
    validate_artifact_privacy_gate,
    validate_artifact_record,
    validate_definition,
)
from .errors import PlatformError, as_platform_error


def _format_expiry(ts: str, seconds: int) -> str:
    from .control_plane import parse_timestamp, _format_dt

    return _format_dt(parse_timestamp(ts) + timedelta(seconds=int(seconds)))


class ArtifactRegistry:
    """Fenced artifact upload/staging/finalize runtime backed by ControlPlane."""

    def __init__(self, control_plane: Any) -> None:
        self.cp = control_plane
        self.root = Path(self.cp.ai_root)
        self.staging_root = self.root / "staging" / "artifacts"
        self.artifacts_root = self.root / "artifacts"
        self.staging_root.mkdir(parents=True, exist_ok=True)
        self.artifacts_root.mkdir(parents=True, exist_ok=True)

    def _next_artifact_id(self, conn: Any) -> str:
        return self.cp._next_id(conn, "artifact_records", "artifact_id", "ART")

    def _get_upload_row(self, upload_id: str, conn: Any | None = None) -> Any:
        connection = conn or self.cp.store.connection
        row = connection.execute(
            "SELECT * FROM artifact_uploads WHERE upload_id = ?", (upload_id,)
        ).fetchone()
        if row is None:
            raise PlatformError("UPLOAD_NOT_FOUND", f"找不到 upload authorization：{upload_id}")
        return row

    def get_upload(self, upload_id: str) -> dict[str, Any]:
        row = self._get_upload_row(upload_id)
        return {
            "upload_id": row["upload_id"],
            "job_id": row["job_id"],
            "run_id": row["run_id"],
            "worker_id": row["worker_id"],
            "lease_id": row["lease_id"],
            "fencing_token": int(row["fencing_token"]),
            "artifact_type": row["artifact_type"],
            "filename": row["filename"],
            "max_size_bytes": int(row["max_size"]),
            "state": row["state"],
            "expires_at": row["expires_at"],
            "staged_path": row["staged_path"],
            "sha256": row["sha256"],
            "size_bytes": row["size_bytes"],
            "artifact_id": row["artifact_id"],
        }

    def _record_row(self, artifact_id: str, conn: Any | None = None) -> Any:
        connection = conn or self.cp.store.connection
        return connection.execute(
            "SELECT * FROM artifact_records WHERE artifact_id = ?", (artifact_id,)
        ).fetchone()

    def authorize_upload(
        self,
        *,
        worker_id: str,
        run_id: str,
        lease_id: str,
        fencing_token: int,
        artifact_type: str,
        filename: str,
        size_bytes: int,
        source_path_class: str = "approved_run_workspace",
        ttl_seconds: int | None = None,
        timestamp: str | None = None,
        actor: str | None = None,
    ) -> dict[str, Any]:
        ts = self.cp._timestamp(timestamp)
        actor_name = actor or worker_id
        ttl = int(ttl_seconds or self.cp.default_upload_ttl_seconds)
        if ttl <= 0:
            raise PlatformError("INVALID_TIMESTAMP", "upload authorization ttl 必須大於 0")
        with self.cp.store.transaction() as conn:
            self.cp._sweep_expired(conn, ts)
            run_row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
            if run_row is None:
                raise PlatformError("RUN_NOT_FOUND", f"找不到 Run：{run_id}")
            run = self.cp._row_to_run(run_row)
            if (
                run["lease_id"] != lease_id
                or run["worker_id"] != worker_id
                or run["fencing_token"] != int(fencing_token)
            ):
                raise PlatformError("FENCING_TOKEN_REJECTED", "Run 與 lease/fencing token 不一致")
            lease, _job = self.cp._validate_active_actor(
                conn, now=ts, lease_id=lease_id, worker_id=worker_id, fencing_token=int(fencing_token)
            )
            manifest = self.cp.get_execution_manifest(run["execution_manifest_id"])
            if run["status"] != "running":
                raise PlatformError("RUN_NOT_RUNNING", "只有 running Run 可授權 artifact 上傳")
            policy = manifest["artifact_upload_policy"]
            max_size = int(policy["max_size_bytes"])
            if int(size_bytes) < 0:
                raise PlatformError("ARTIFACT_TOO_LARGE", "artifact 大小不得為負")
            if int(size_bytes) > max_size:
                raise PlatformError("ARTIFACT_TOO_LARGE", "artifact 超過 manifest 大小上限")
            if source_path_class != "approved_run_workspace":
                raise PlatformError("ARTIFACT_SOURCE_NOT_APPROVED", "artifact 必須來自核准 run workspace")
            upload_id = self.cp._next_id(conn, "artifact_uploads", "upload_id", "UPL")
            expires_at = _format_expiry(ts, ttl)
            try:
                authorization = authorize_artifact_upload(
                    manifest,
                    run,
                    lease,
                    upload_id=upload_id,
                    worker_id=worker_id,
                    fencing_token=int(fencing_token),
                    artifact_type=artifact_type,
                    filename=filename,
                    server_time=ts,
                    expires_at=expires_at,
                )
            except PlatformError:
                raise
            except Exception as exc:
                raise as_platform_error(exc, "ARTIFACT_AUTHORIZATION_INVALID") from exc
            conn.execute(
                "INSERT INTO artifact_uploads "
                "(upload_id, job_id, run_id, worker_id, lease_id, fencing_token, artifact_type, filename, "
                "max_size, state, expires_at, staged_path, sha256, size_bytes, auth_json, artifact_id, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    upload_id,
                    authorization["job_id"],
                    authorization["run_id"],
                    worker_id,
                    lease_id,
                    int(fencing_token),
                    artifact_type,
                    authorization["filename"],
                    max_size,
                    "authorized",
                    expires_at,
                    None,
                    None,
                    None,
                    canonical_json(authorization),
                    None,
                    ts,
                    ts,
                ),
            )
            self.cp._append_audit(
                conn,
                timestamp=ts,
                actor=actor_name,
                event_type="artifact_upload_authorized",
                subject_ref=upload_id,
                payload={
                    "upload_id": upload_id,
                    "job_id": authorization["job_id"],
                    "run_id": run_id,
                    "worker_id": worker_id,
                    "fencing_token": int(fencing_token),
                    "artifact_type": artifact_type,
                    "filename": authorization["filename"],
                    "max_size_bytes": max_size,
                    "expires_at": expires_at,
                },
            )
            return authorization

    # -- upload content ------------------------------------------------------
    def _validate_upload_actor(
        self,
        upload_id: str,
        *,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        now: str,
        allowed_states: set[str],
        conn: Any,
    ) -> tuple[Any, dict[str, Any], dict[str, Any]]:
        row = self._get_upload_row(upload_id, conn)
        if row["state"] not in allowed_states:
            raise PlatformError("ARTIFACT_UPLOAD_STATE_INVALID", f"upload 狀態為 {row['state']}")
        if (
            row["worker_id"] != worker_id
            or row["lease_id"] != lease_id
            or int(row["fencing_token"]) != int(fencing_token)
        ):
            raise PlatformError("FENCING_TOKEN_REJECTED", "upload authorization fencing 不一致")
        if parse_timestamp(now) >= parse_timestamp(row["expires_at"]):
            raise PlatformError("ARTIFACT_UPLOAD_EXPIRED", "upload authorization 已到期")
        lease, job = self.cp._validate_active_actor(
            conn, now=now, lease_id=lease_id, worker_id=worker_id, fencing_token=int(fencing_token)
        )
        run_row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (row["run_id"],)).fetchone()
        if run_row is None:
            raise PlatformError("RUN_NOT_FOUND", f"找不到 Run：{row['run_id']}")
        run = self.cp._row_to_run(run_row)
        if run["status"] != "running":
            raise PlatformError("RUN_NOT_RUNNING", "只有 running Run 可上傳 artifact")
        if run["lease_id"] != lease_id or run["fencing_token"] != int(fencing_token):
            raise PlatformError("FENCING_TOKEN_REJECTED", "Run fencing token 不一致")
        manifest = self.cp.get_execution_manifest(run["execution_manifest_id"])
        return row, run, manifest

    def _mark_orphaned(self, upload_id: str, *, timestamp: str, actor: str, reason_code: str) -> None:
        with self.cp.store.transaction() as conn:
            row = self._get_upload_row(upload_id, conn)
            conn.execute(
                "UPDATE artifact_uploads SET state = 'orphaned', updated_at = ? WHERE upload_id = ?",
                (timestamp, upload_id),
            )
            artifact_id = row["artifact_id"]
            if artifact_id:
                record_row = self._record_row(artifact_id, conn)
                if record_row is not None and record_row["status"] == "pending_staging":
                    record = json.loads(record_row["record_json"])
                    record["status"] = "orphaned"
                    record["updated_at"] = timestamp
                    conn.execute(
                        "UPDATE artifact_records SET status = 'orphaned', record_json = ?, updated_at = ? "
                        "WHERE artifact_id = ?",
                        (canonical_json(record), timestamp, artifact_id),
                    )
            self.cp._append_audit(
                conn,
                timestamp=timestamp,
                actor=actor,
                event_type="artifact_orphaned",
                subject_ref=upload_id,
                payload={
                    "upload_id": upload_id,
                    "artifact_id": artifact_id,
                    "run_id": row["run_id"],
                    "reason": reason_code,
                },
            )

    @staticmethod
    def _safe_unlink(path: str | None) -> None:
        if not path:
            return
        try:
            target = Path(path)
            if target.is_file() or target.is_symlink():
                target.unlink()
            parent = target.parent
            if parent.is_dir() and not any(parent.iterdir()):
                parent.rmdir()
        except OSError:
            pass

    def receive_upload(
        self,
        upload_id: str,
        stream: BinaryIO | bytes,
        *,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        timestamp: str | None = None,
        actor: str | None = None,
    ) -> dict[str, Any]:
        ts = self.cp._timestamp(timestamp)
        actor_name = actor or worker_id
        # First fence check and authorization lookup.
        with self.cp.store.transaction() as conn:
            self.cp._sweep_expired(conn, ts)
            row, run, manifest = self._validate_upload_actor(
                upload_id,
                worker_id=worker_id,
                lease_id=lease_id,
                fencing_token=int(fencing_token),
                now=ts,
                allowed_states={"authorized"},
                conn=conn,
            )
            max_size = int(row["max_size"])
            filename = row["filename"]
            auth = json.loads(row["auth_json"])
        staging_dir = (self.staging_root / upload_id).resolve()
        try:
            staging_dir.relative_to(self.staging_root.resolve())
        except ValueError as exc:
            raise PlatformError("UNSAFE_PATH", "上傳暫存目錄越界") from exc
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)
        staging_dir.mkdir(parents=True, exist_ok=False, mode=0o700)
        temp_path = staging_dir / f"content-{uuid.uuid4().hex[:8]}.part"
        digest = hashlib.sha256()
        total = 0
        try:
            source = io.BytesIO(stream) if isinstance(stream, (bytes, bytearray)) else stream
            fd = os.open(temp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as handle:
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_size:
                        raise PlatformError("ARTIFACT_TOO_LARGE", "上傳內容超過授權大小上限")
                    digest.update(chunk)
                    handle.write(chunk)
                handle.flush()
                os.fsync(handle.fileno())
            sha256 = digest.hexdigest()
        except Exception as exc:
            self._safe_unlink(str(temp_path))
            try:
                staging_dir.rmdir()
            except OSError:
                pass
            with self.cp.store.transaction() as conn:
                conn.execute(
                    "UPDATE artifact_uploads SET state = 'failed', updated_at = ? WHERE upload_id = ?",
                    (ts, upload_id),
                )
                self.cp._append_audit(
                    conn,
                    timestamp=ts,
                    actor=actor_name,
                    event_type="artifact_upload_failed",
                    subject_ref=upload_id,
                    payload={
                        "upload_id": upload_id,
                        "run_id": row["run_id"],
                        "error_code": getattr(exc, "code", "ARTIFACT_UPLOAD_FAILED"),
                    },
                )
            if isinstance(exc, PlatformError):
                raise
            raise PlatformError("ARTIFACT_UPLOAD_FAILED", "artifact 暫存寫入失敗") from exc

        try:
            with self.cp.store.transaction() as conn:
                self.cp._sweep_expired(conn, ts)
                row, run, manifest = self._validate_upload_actor(
                    upload_id,
                    worker_id=worker_id,
                    lease_id=lease_id,
                    fencing_token=int(fencing_token),
                    now=ts,
                    allowed_states={"authorized"},
                    conn=conn,
                )
                lease_row = conn.execute(
                    "SELECT * FROM leases WHERE lease_id = ?", (lease_id,)
                ).fetchone()
                lease = self.cp._row_to_lease(lease_row)
                artifact_id = self._next_artifact_id(conn)
                request = {
                    "schema_version": 1,
                    "upload_id": upload_id,
                    "job_id": auth["job_id"],
                    "run_id": auth["run_id"],
                    "worker_id": worker_id,
                    "lease_id": lease_id,
                    "fencing_token": int(fencing_token),
                    "sha256": sha256,
                    "size_bytes": total,
                }
                try:
                    validate_definition("artifactFinalizeRequest", request)
                    record = begin_artifact_registration(
                        auth,
                        request,
                        manifest,
                        run,
                        lease,
                        artifact_id=artifact_id,
                        created_at=ts,
                        retention_policy="project_default",
                    )
                    validate_artifact_record(record, manifest=manifest, run=run)
                except PlatformError:
                    raise
                except Exception as exc:
                    raise as_platform_error(exc, "ARTIFACT_STAGING_INVALID") from exc
                # Explicit privacy/access gate on the staged content.
                try:
                    validate_artifact_privacy_gate(
                        record["artifact_type"],
                        filename,
                        total,
                        privacy_class=record["privacy_class"],
                        access_policy=record["access_policy"],
                    )
                except Exception as exc:
                    raise as_platform_error(exc, "ARTIFACT_PRIVACY_POLICY_VIOLATION") from exc
                conn.execute(
                    "INSERT INTO artifact_records "
                    "(artifact_id, run_id, upload_id, record_json, status, storage_path, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        record["artifact_id"],
                        record["run_id"],
                        upload_id,
                        canonical_json(record),
                        "pending_staging",
                        str(temp_path),
                        ts,
                        ts,
                    ),
                )
                conn.execute(
                    "UPDATE artifact_uploads SET state = 'pending_staging', staged_path = ?, sha256 = ?, "
                    "size_bytes = ?, artifact_id = ?, updated_at = ? WHERE upload_id = ?",
                    (str(temp_path), sha256, total, record["artifact_id"], ts, upload_id),
                )
                self.cp._append_audit(
                    conn,
                    timestamp=ts,
                    actor=actor_name,
                    event_type="artifact_upload_pending_staging",
                    subject_ref=upload_id,
                    payload={
                        "upload_id": upload_id,
                        "artifact_id": record["artifact_id"],
                        "run_id": record["run_id"],
                        "artifact_type": record["artifact_type"],
                        "filename": filename,
                        "sha256": sha256,
                        "size_bytes": total,
                        "status": "pending_staging",
                    },
                )
                return {
                    "ok": True,
                    "upload_id": upload_id,
                    "artifact": record,
                    "status": "pending_staging",
                    "sha256": sha256,
                    "size_bytes": total,
                }
        except Exception:
            self._safe_unlink(str(temp_path))
            try:
                staging_dir.rmdir()
            except OSError:
                pass
            raise

    # -- finalize ------------------------------------------------------------
    def finalize_upload(
        self,
        upload_id: str,
        *,
        job_id: str | None = None,
        run_id: str | None = None,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        sha256: str,
        size_bytes: int,
        timestamp: str | None = None,
        actor: str | None = None,
    ) -> dict[str, Any]:
        ts = self.cp._timestamp(timestamp)
        actor_name = actor or worker_id
        staged_path: str | None = None
        try:
            with self.cp.store.transaction() as conn:
                self.cp._sweep_expired(conn, ts)
                row = self._get_upload_row(upload_id, conn)
                if row["state"] == "available":
                    artifact_id = row["artifact_id"]
                    record_row = self._record_row(artifact_id, conn)
                    record = json.loads(record_row["record_json"])
                    if (
                        record["sha256"] == sha256
                        and int(record["size_bytes"]) == int(size_bytes)
                        and (job_id in (None, row["job_id"]))
                        and (run_id in (None, row["run_id"]))
                        and row["worker_id"] == worker_id
                        and row["lease_id"] == lease_id
                        and int(row["fencing_token"]) == int(fencing_token)
                    ):
                        return {"ok": True, "artifact": record, "idempotent": True, "upload_id": upload_id}
                    raise PlatformError("ARTIFACT_ALREADY_FINALIZED", "upload 已完成登錄且內容不同")
                if row["state"] in {"orphaned", "failed"}:
                    raise PlatformError("ARTIFACT_ORPHANED", f"upload 狀態為 {row['state']}，不可完成登錄")
                if row["state"] != "pending_staging":
                    raise PlatformError("ARTIFACT_UPLOAD_NOT_STAGED", "upload 尚未完成暫存")
                if int(row["fencing_token"]) != int(fencing_token) or row["lease_id"] != lease_id or row["worker_id"] != worker_id:
                    raise PlatformError("FENCING_TOKEN_REJECTED", "finalize fencing token 不一致")
                if job_id is not None and job_id != row["job_id"]:
                    raise PlatformError("UPLOAD_AUTH_MISMATCH", "job_id 不一致")
                if run_id is not None and run_id != row["run_id"]:
                    raise PlatformError("UPLOAD_AUTH_MISMATCH", "run_id 不一致")
                request = {
                    "schema_version": 1,
                    "upload_id": upload_id,
                    "job_id": job_id or row["job_id"],
                    "run_id": run_id or row["run_id"],
                    "worker_id": worker_id,
                    "lease_id": lease_id,
                    "fencing_token": int(fencing_token),
                    "sha256": sha256,
                    "size_bytes": int(size_bytes),
                }
                try:
                    validate_definition("artifactFinalizeRequest", request)
                except Exception as exc:
                    raise as_platform_error(exc, "ARTIFACT_FINALIZE_INVALID") from exc
                auth = json.loads(row["auth_json"])
                if request["size_bytes"] != int(row["size_bytes"] or -1):
                    staged_path = row["staged_path"]
                    raise PlatformError("ARTIFACT_SIZE_MISMATCH", "finalize size 與 staging 內容不一致")
                if request["sha256"] != row["sha256"]:
                    staged_path = row["staged_path"]
                    raise PlatformError("ARTIFACT_HASH_MISMATCH", "finalize hash 與 staging 內容不一致")
                # Second fencing check must happen immediately before the formal
                # ArtifactRecord becomes available.
                lease, _job = self.cp._validate_active_actor(
                    conn,
                    now=ts,
                    lease_id=lease_id,
                    worker_id=worker_id,
                    fencing_token=int(fencing_token),
                )
                if row["fencing_token"] != fencing_token:
                    raise PlatformError("FENCING_TOKEN_REJECTED", "upload authorization fencing token 不一致")
                # Verify staged content again (hash/size + path safety).
                staged_raw = row["staged_path"]
                if not staged_raw:
                    raise PlatformError("ARTIFACT_STAGING_MISSING", "找不到 staged 內容")
                staged = Path(staged_raw)
                try:
                    staged.resolve().relative_to(self.staging_root.resolve())
                except ValueError as exc:
                    raise PlatformError("UNSAFE_PATH", "staged 路徑越界") from exc
                if staged.is_symlink() or not staged.is_file():
                    raise PlatformError("ARTIFACT_STAGING_MISSING", "staged 內容不存在")
                actual_size = staged.stat().st_size
                actual_sha = hashlib.sha256()
                with staged.open("rb") as handle:
                    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                        actual_sha.update(chunk)
                if actual_size != int(size_bytes):
                    staged_path = staged_raw
                    raise PlatformError("ARTIFACT_SIZE_MISMATCH", "finalize size 與 staged 內容不一致")
                if actual_sha.hexdigest() != sha256:
                    staged_path = staged_raw
                    raise PlatformError("ARTIFACT_HASH_MISMATCH", "finalize SHA-256 與 staged 內容不一致")
                run_row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (row["run_id"],)).fetchone()
                if run_row is None:
                    raise PlatformError("RUN_NOT_FOUND", f"找不到 Run：{row['run_id']}")
                run = self.cp._row_to_run(run_row)
                if run["status"] != "running":
                    raise PlatformError("RUN_NOT_RUNNING", "只有 running Run 可完成 artifact 登錄")
                if run["lease_id"] != lease_id or run["fencing_token"] != int(fencing_token):
                    raise PlatformError("FENCING_TOKEN_REJECTED", "Run fencing token 不一致")
                manifest = self.cp.get_execution_manifest(run["execution_manifest_id"])
                record_row = self._record_row(row["artifact_id"], conn)
                if record_row is None:
                    raise PlatformError("ARTIFACT_NOT_FOUND", f"找不到 pending artifact：{row['artifact_id']}")
                record = json.loads(record_row["record_json"])
                if record["status"] != "pending_staging":
                    raise PlatformError("ARTIFACT_STATUS_INVALID", f"artifact 狀態為 {record['status']}")
                try:
                    # Validate complete registration fencing contract before rename.
                    complete_artifact_registration(
                        record,
                        lease=lease,
                        current_fencing_token=int(fencing_token),
                        server_time=ts,
                        atomic_rename_completed=True,
                    )
                except Exception as exc:
                    raise as_platform_error(exc, "FENCING_TOKEN_REJECTED") from exc
                target_dir = self.artifacts_root / run["run_id"] / record["artifact_id"]
                target_dir.mkdir(parents=True, exist_ok=True)
                target = target_dir / row["filename"]
                try:
                    os.replace(staged, target)
                    os.chmod(target, 0o440)
                    try:
                        staged.parent.rmdir()
                    except OSError:
                        pass
                except OSError as exc:
                    raise PlatformError("ARTIFACT_STORE_FAILED", "artifact atomic store 失敗") from exc
                try:
                    available = complete_artifact_registration(
                        record,
                        lease=lease,
                        current_fencing_token=int(fencing_token),
                        server_time=ts,
                        atomic_rename_completed=True,
                    )
                    validate_artifact_record(available, manifest=manifest, run=run)
                except Exception as exc:
                    try:
                        target.unlink(missing_ok=True)
                    except OSError:
                        pass
                    raise as_platform_error(exc, "ARTIFACT_REGISTRATION_INVALID") from exc
                relative_storage = target.relative_to(self.artifacts_root).as_posix()
                conn.execute(
                    "UPDATE artifact_records SET record_json = ?, status = 'available', storage_path = ?, updated_at = ? "
                    "WHERE artifact_id = ?",
                    (canonical_json(available), relative_storage, ts, available["artifact_id"]),
                )
                conn.execute(
                    "UPDATE artifact_uploads SET state = 'available', updated_at = ? WHERE upload_id = ?",
                    (ts, upload_id),
                )
                self.cp._append_audit(
                    conn,
                    timestamp=ts,
                    actor=actor_name,
                    event_type="artifact_finalized",
                    subject_ref=available["artifact_id"],
                    payload={
                        "artifact_id": available["artifact_id"],
                        "upload_id": upload_id,
                        "run_id": available["run_id"],
                        "job_id": row["job_id"],
                        "fencing_token": int(fencing_token),
                        "artifact_type": available["artifact_type"],
                        "filename": row["filename"],
                        "sha256": available["sha256"],
                        "size_bytes": int(available["size_bytes"]),
                        "privacy_class": available["privacy_class"],
                        "access_policy": available["access_policy"],
                        "status": "available",
                    },
                )
                return {
                    "ok": True,
                    "artifact": available,
                    "upload_id": upload_id,
                    "idempotent": False,
                    "storage_path": str(target),
                }
        except PlatformError as exc:
            # On any finalize rejection, preserve the upload/record as traceable
            # orphan and remove partial temp content. Never leave "available".
            try:
                current = self._get_upload_row(upload_id)
                if current["state"] in {"authorized", "pending_staging"}:
                    self._mark_orphaned(upload_id, timestamp=ts, actor=actor_name, reason_code=exc.code)
                    candidate = staged_path or current["staged_path"]
                    self._safe_unlink(candidate)
            except Exception:
                pass
            if self.cp.store.connection is not None:
                try:
                    self.cp.append_audit_entry(
                        timestamp=ts,
                        actor=actor_name,
                        event_type="artifact_finalize_rejected",
                        subject_ref=upload_id,
                        payload={"upload_id": upload_id, "error_code": exc.code},
                    )
                except Exception:
                    pass
            raise

    # -- queries / recovery --------------------------------------------------
    def get_artifact(self, artifact_id: str, *, role: str = "project_reviewer") -> dict[str, Any]:
        row = self._record_row(artifact_id)
        if row is None:
            raise PlatformError("ARTIFACT_NOT_FOUND", f"找不到 ArtifactRecord：{artifact_id}")
        record = json.loads(row["record_json"])
        try:
            validate_artifact_record(record)
        except Exception as exc:
            raise as_platform_error(exc, "ARTIFACT_RECORD_INVALID") from exc
        if role not in {"control_plane", "service", "worker", "restricted_governance"} and record["access_policy"] == "restricted_governance":
            raise PlatformError("ARTIFACT_ACCESS_DENIED", "restricted artifact 不允許一般 reviewer 讀取")
        return record

    def list_artifacts(self, run_id: str | None = None, *, role: str = "project_reviewer") -> list[dict[str, Any]]:
        if run_id is None:
            rows = self.cp.store.connection.execute(
                "SELECT record_json FROM artifact_records ORDER BY artifact_id"
            ).fetchall()
        else:
            rows = self.cp.store.connection.execute(
                "SELECT record_json FROM artifact_records WHERE run_id = ? ORDER BY artifact_id", (run_id,)
            ).fetchall()
        results: list[dict[str, Any]] = []
        for row in rows:
            record = json.loads(row["record_json"])
            if role not in {"control_plane", "service", "worker", "restricted_governance"} and record["access_policy"] == "restricted_governance":
                continue
            results.append(record)
        return results

    def cleanup_orphaned_uploads(
        self,
        *,
        timestamp: str | None = None,
        actor: str = "artifact-recovery",
    ) -> dict[str, Any]:
        ts = self.cp._timestamp(timestamp)
        cleaned: list[str] = []
        with self.cp.store.transaction() as conn:
            self.cp._sweep_expired(conn, ts)
            rows = conn.execute(
                "SELECT * FROM artifact_uploads WHERE state IN ('orphaned', 'failed') AND staged_path IS NOT NULL"
            ).fetchall()
            for row in rows:
                staged_path = row["staged_path"]
                self._safe_unlink(staged_path)
                conn.execute(
                    "UPDATE artifact_uploads SET staged_path = NULL, updated_at = ? WHERE upload_id = ?",
                    (ts, row["upload_id"]),
                )
                self.cp._append_audit(
                    conn,
                    timestamp=ts,
                    actor=actor,
                    event_type="artifact_orphan_cleaned",
                    subject_ref=row["upload_id"],
                    payload={
                        "upload_id": row["upload_id"],
                        "artifact_id": row["artifact_id"],
                        "run_id": row["run_id"],
                    },
                )
                cleaned.append(row["upload_id"])
        return {"ok": True, "cleaned": cleaned, "count": len(cleaned)}


__all__ = ["ArtifactRegistry"]
