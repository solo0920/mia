"""Controlled local artifact staging with path, type, size and privacy gates."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from .. import domain
from ..schema_validator import ContractError
from .interface import TrackerError

DEFAULT_MAX_ARTIFACT_SIZE_BYTES = 100 * 1024 * 1024
_CHUNK_SIZE = 1024 * 1024
_BANNED_CLINICAL_EXTENSIONS = (".edf", ".dcm", ".dicom")
_SQLITE_FULL_MARKERS = ("no space left", "disk full", "not enough space")


def _now_utc() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class LocalArtifactStager:
    """Stage candidate artifacts into a MIA-controlled local directory.

    The stager is not a formal ArtifactRecord registry. Metadata it writes is
    explicitly marked ``staged``; formal registration and fencing remain the
    responsibility of the execution-manifest change.
    """

    def __init__(
        self,
        staging_root: str | Path,
        *,
        tracker: Any | None = None,
        capacity_probe: Callable[[], int] | None = None,
        max_size_bytes: int = DEFAULT_MAX_ARTIFACT_SIZE_BYTES,
        allowed_artifact_types: set[str] | None = None,
        workspace_root: str | Path | None = None,
        approved_workspace_root: str | Path | None = None,
        clock: Callable[[], Any] | None = None,
        artifact_id_factory: Callable[[], str] | None = None,
    ) -> None:
        self.staging_root = Path(staging_root).expanduser().resolve()
        self.tracker = tracker
        self._capacity_probe = capacity_probe
        self.max_size_bytes = int(max_size_bytes)
        self.allowed_artifact_types = (
            set(allowed_artifact_types)
            if allowed_artifact_types is not None
            else set(domain.ARTIFACT_ALLOWED_EXTENSIONS)
        )
        self.workspace_root = Path(
            approved_workspace_root if approved_workspace_root is not None else workspace_root
        ).expanduser() if (approved_workspace_root is not None or workspace_root is not None) else None
        self._clock = clock or _now_utc
        self._artifact_id_factory = artifact_id_factory
        self._ensure_dir(self.staging_root)

    @staticmethod
    def _ensure_dir(path: Path) -> None:
        path.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass

    def _now(self) -> str:
        raw = self._clock()
        if isinstance(raw, datetime):
            dt = raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        return str(raw)

    def _new_artifact_id(self) -> str:
        if self._artifact_id_factory is not None:
            return str(self._artifact_id_factory())
        value = int(uuid.uuid4().hex[:8], 16) % 10000
        return f"ART-{value:04d}"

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
            return int(shutil.disk_usage(str(self.staging_root)).free)
        except OSError as exc:
            raise TrackerError("SPOOL_WRITE_FAILED", "無法取得 staging 磁碟容量") from exc

    def _check_capacity(self, needed_bytes: int) -> None:
        free = self._free_bytes()
        try:
            domain.check_spool_capacity(free, max(0, int(needed_bytes)))
        except ContractError as exc:
            raise TrackerError(exc.code, exc.message) from exc

    @staticmethod
    def _is_no_space(exc: BaseException) -> bool:
        if isinstance(exc, OSError) and getattr(exc, "errno", None) == 28:
            return True
        text = str(exc).lower()
        return any(marker in text for marker in _SQLITE_FULL_MARKERS)

    def _write_error_metadata(self, staging_dir: Path, code: str, *, artifact_type: str, filename: str) -> None:
        try:
            if not staging_dir.is_dir():
                return
            payload = {
                "schema_version": 1,
                "status": "staging_failed",
                "staging_status": "failed",
                "code": code,
                "artifact_type": artifact_type,
                "filename": filename,
                "created_at": self._now(),
            }
            target = staging_dir / "error.json"
            temp = staging_dir / f".tmp-error-{uuid.uuid4().hex}"
            with temp.open("w", encoding="utf-8") as handle:
                handle.write(json.dumps(payload, ensure_ascii=False, sort_keys=True))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, target)
            try:
                os.chmod(target, 0o600)
            except OSError:
                pass
        except OSError:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass

    def _validate_relative_source(self, source_path: str | Path) -> str:
        if not isinstance(source_path, (str, Path)):
            raise TrackerError("UNSAFE_PATH", "source_path 必須為相對路徑字串")
        raw = str(source_path)
        if raw == "" or "\x00" in raw:
            raise TrackerError("UNSAFE_PATH", "source_path 不得為空")
        if raw.startswith("/") or raw.startswith("~") or "\\" in raw or Path(raw).is_absolute():
            raise TrackerError("UNSAFE_PATH", "拒絕絕對路徑、反斜線或家目錄路徑")
        parts = raw.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise TrackerError("UNSAFE_PATH", "拒絕含 . 或 .. 的相對路徑")
        return raw

    def _validate_filename(self, filename: str) -> str:
        if not isinstance(filename, str) or filename == "":
            raise TrackerError("ARTIFACT_PATH_DENIED", "filename 不得為空")
        if "\x00" in filename or "/" in filename or "\\" in filename or ".." in filename or filename.startswith("."):
            raise TrackerError("ARTIFACT_PATH_DENIED", "filename 不得含路徑、.. 或以 . 開頭")
        if filename.lower().endswith(_BANNED_CLINICAL_EXTENSIONS):
            raise TrackerError("ARTIFACT_EXTENSION_NOT_ALLOWED", "禁止 staging 原始 EDF／DICOM")
        return filename

    def _resolve_source(self, raw: str, workspace_root: str | Path | None) -> Path:
        root_value = workspace_root if workspace_root is not None else self.workspace_root
        if root_value is None:
            raise TrackerError("ARTIFACT_SOURCE_NOT_APPROVED", "未提供核准 workspace root")
        try:
            workspace_resolved = Path(root_value).expanduser().resolve(strict=True)
        except (OSError, RuntimeError) as exc:
            raise TrackerError("ARTIFACT_SOURCE_NOT_APPROVED", "核准 workspace 不存在或無法解析") from exc
        if not workspace_resolved.is_dir():
            raise TrackerError("ARTIFACT_SOURCE_NOT_APPROVED", "核准 workspace 不是目錄")
        candidate = workspace_resolved / raw
        try:
            resolved = candidate.resolve(strict=True)
        except FileNotFoundError as exc:
            raise TrackerError("ARTIFACT_SOURCE_NOT_FOUND", "找不到來源 artifact") from exc
        except (OSError, RuntimeError) as exc:
            raise TrackerError("UNSAFE_PATH", "來源路徑無法安全解析") from exc
        try:
            resolved.relative_to(workspace_resolved)
        except ValueError as exc:
            raise TrackerError("UNSAFE_PATH", "來源路徑逃逸核准 workspace（含 symlink）") from exc
        if not resolved.is_file():
            raise TrackerError("ARTIFACT_SOURCE_NOT_APPROVED", "來源必須為一般檔案")
        return resolved

    def _copy_to_temp(self, source: Path, temp_path: Path) -> tuple[str, int]:
        digest = hashlib.sha256()
        total = 0
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(temp_path, flags, 0o600)
        try:
            with os.fdopen(fd, "wb") as handle:
                with source.open("rb") as src:
                    while True:
                        chunk = src.read(_CHUNK_SIZE)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > self.max_size_bytes:
                            raise TrackerError("ARTIFACT_TOO_LARGE", "artifact 超過大小上限")
                        digest.update(chunk)
                        handle.write(chunk)
                handle.flush()
                os.fsync(handle.fileno())
        except TrackerError:
            raise
        except OSError as exc:
            if self._is_no_space(exc):
                raise TrackerError("SPOOL_CAPACITY_EXCEEDED", "staging 磁碟空間不足") from exc
            raise TrackerError("SPOOL_WRITE_FAILED", "artifact 暫存寫入失敗") from exc
        return digest.hexdigest(), total

    def _fsync_dir(self, path: Path) -> None:
        try:
            dir_fd = os.open(path, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass

    def stage(
        self,
        source_path: str | Path,
        artifact_type: str | None = None,
        *,
        workspace_root: str | Path | None = None,
        approved_workspace_root: str | Path | None = None,
        filename: str | None = None,
        run_id: str | None = None,
        privacy_class: str | None = None,
        access_policy: str | None = None,
        artifact_id: str | None = None,
        staging_id: str | None = None,
        tracker: Any | None = None,
    ) -> dict[str, Any]:
        raw_source = self._validate_relative_source(source_path)
        if artifact_type is None or not isinstance(artifact_type, str):
            raise TrackerError("ARTIFACT_TYPE_NOT_ALLOWED", "artifact_type 必須為字串")
        if artifact_type not in self.allowed_artifact_types or artifact_type not in domain.ARTIFACT_ALLOWED_EXTENSIONS:
            raise TrackerError("ARTIFACT_TYPE_NOT_ALLOWED", "artifact_type 不在允許清單")
        resolved_filename = self._validate_filename(filename if filename is not None else Path(raw_source).name)
        root_override = approved_workspace_root if approved_workspace_root is not None else workspace_root
        source = self._resolve_source(raw_source, root_override)

        default_privacy, default_access = domain.ARTIFACT_TYPE_PRIVACY_DEFAULTS[artifact_type]
        resolved_privacy = default_privacy if privacy_class is None else privacy_class
        resolved_access = default_access if access_policy is None else access_policy

        selected_tracker = tracker if tracker is not None else self.tracker
        if selected_tracker is not None and not run_id:
            raise TrackerError("RUN_ID_REQUIRED", "透過 LocalTracker 記錄 artifact_staged 時必須提供 run_id")

        try:
            source_size = source.stat().st_size
        except OSError as exc:
            raise TrackerError("ARTIFACT_SOURCE_NOT_APPROVED", "無法讀取來源 artifact metadata") from exc
        if source_size > self.max_size_bytes:
            raise TrackerError("ARTIFACT_TOO_LARGE", "artifact 超過大小上限")

        # Run Foundation gate before creating any staging file.
        try:
            domain.validate_artifact_privacy_gate(
                artifact_type,
                resolved_filename,
                source_size,
                privacy_class=resolved_privacy,
                access_policy=resolved_access,
            )
        except ContractError as exc:
            raise TrackerError(exc.code, exc.message) from exc

        if staging_id is not None:
            if (
                not isinstance(staging_id, str)
                or staging_id == ""
                or "/" in staging_id
                or "\\" in staging_id
                or ".." in staging_id
                or staging_id.startswith(".")
            ):
                raise TrackerError("ARTIFACT_PATH_DENIED", "staging_id 不合法")
            resolved_staging_id = staging_id
        else:
            resolved_staging_id = f"{run_id}-{uuid.uuid4().hex[:12]}" if run_id else uuid.uuid4().hex

        staging_dir = (self.staging_root / resolved_staging_id).resolve()
        try:
            staging_dir.relative_to(self.staging_root)
        except ValueError as exc:
            raise TrackerError("ARTIFACT_PATH_DENIED", "staging 目標逃逸 staging root") from exc

        resolved_artifact_id = artifact_id or self._new_artifact_id()
        temp_path = staging_dir / f".tmp-{uuid.uuid4().hex}"
        final_path = staging_dir / resolved_filename
        metadata_path = staging_dir / "metadata.json"
        metadata_temp = staging_dir / f".tmp-metadata-{uuid.uuid4().hex}"
        final_created = False
        metadata_created = False
        staging_dir_created = False
        try:
            self._check_capacity(source_size + 1024)
            try:
                staging_dir.mkdir(parents=False, exist_ok=False, mode=0o700)
                os.chmod(staging_dir, 0o700)
                staging_dir_created = True
            except FileExistsError as exc:
                raise TrackerError("ARTIFACT_PATH_DENIED", "staging 目錄已存在") from exc
            except OSError as exc:
                if self._is_no_space(exc):
                    raise TrackerError("SPOOL_CAPACITY_EXCEEDED", "staging 磁碟空間不足") from exc
                raise TrackerError("SPOOL_WRITE_FAILED", "無法建立 staging 目錄") from exc

            sha256, size_bytes = self._copy_to_temp(source, temp_path)
            if size_bytes > self.max_size_bytes:
                raise TrackerError("ARTIFACT_TOO_LARGE", "artifact 超過大小上限")
            self._check_capacity(1024)
            try:
                domain.validate_artifact_privacy_gate(
                    artifact_type,
                    resolved_filename,
                    size_bytes,
                    privacy_class=resolved_privacy,
                    access_policy=resolved_access,
                )
            except ContractError as exc:
                raise TrackerError(exc.code, exc.message) from exc

            try:
                os.replace(temp_path, final_path)
                final_created = True
                self._fsync_dir(staging_dir)
            except OSError as exc:
                if self._is_no_space(exc):
                    raise TrackerError("SPOOL_CAPACITY_EXCEEDED", "staging 空間不足，無法完成 rename") from exc
                raise TrackerError("SPOOL_WRITE_FAILED", "artifact atomic rename 失敗") from exc

            created_at = self._now()
            metadata = {
                "schema_version": 1,
                "artifact_id": resolved_artifact_id,
                "artifact_type": artifact_type,
                "filename": resolved_filename,
                "sha256": sha256,
                "size_bytes": size_bytes,
                "relative_path": f"{resolved_staging_id}/{resolved_filename}",
                "staging_id": resolved_staging_id,
                "created_at": created_at,
                "status": "staged",
                "staging_status": "staged",
                "record_kind": "staged_artifact",
                "privacy_class": resolved_privacy,
                "access_policy": resolved_access,
            }
            try:
                with metadata_temp.open("w", encoding="utf-8") as handle:
                    handle.write(json.dumps(metadata, ensure_ascii=False, sort_keys=True))
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(metadata_temp, metadata_path)
                metadata_created = True
                os.chmod(metadata_path, 0o600)
                self._fsync_dir(staging_dir)
            except OSError as exc:
                if self._is_no_space(exc):
                    raise TrackerError("SPOOL_CAPACITY_EXCEEDED", "staging metadata 寫入空間不足") from exc
                raise TrackerError("SPOOL_WRITE_FAILED", "staging metadata 寫入失敗") from exc

            if selected_tracker is not None:
                try:
                    selected_tracker.log_artifact(
                        run_id,
                        artifact_id=resolved_artifact_id,
                        artifact_type=artifact_type,
                        size_bytes=size_bytes,
                    )
                except Exception as exc:
                    code = getattr(exc, "code", "SPOOL_WRITE_FAILED")
                    raise TrackerError(code, "artifact_staged 事件寫入失敗") from exc

            return {
                **metadata,
                "staged_path": str(final_path),
                "metadata_path": str(metadata_path),
            }
        except TrackerError as exc:
            self._cleanup_failure(temp_path, metadata_temp, final_path if final_created else None, metadata_path if metadata_created else None, staging_dir)
            if staging_dir_created:
                self._write_error_metadata(
                    staging_dir,
                    exc.code,
                    artifact_type=artifact_type,
                    filename=resolved_filename,
                )
            raise
        except OSError as exc:
            code = "SPOOL_CAPACITY_EXCEEDED" if self._is_no_space(exc) else "SPOOL_WRITE_FAILED"
            self._cleanup_failure(temp_path, metadata_temp, final_path if final_created else None, metadata_path if metadata_created else None, staging_dir)
            if staging_dir_created:
                self._write_error_metadata(staging_dir, code, artifact_type=artifact_type, filename=resolved_filename)
            raise TrackerError(code, "staging 寫入失敗") from exc

    stage_artifact = stage

    @staticmethod
    def _cleanup_failure(
        temp_path: Path,
        metadata_temp: Path,
        final_path: Path | None,
        metadata_path: Path | None,
        staging_dir: Path,
    ) -> None:
        for target in (temp_path, metadata_temp, final_path, metadata_path):
            if target is None:
                continue
            try:
                target.unlink(missing_ok=True)
            except OSError:
                pass
        # If no error metadata exists yet, leave the directory for the caller's
        # error metadata write. Empty temp files are always removed above.
        _ = staging_dir
