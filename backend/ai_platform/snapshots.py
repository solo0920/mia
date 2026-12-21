"""DatasetSnapshot builder, read-only materialization and training projection.

Snapshots are created exclusively from governance-approved datasets through
the existing :class:`GovernanceService` gate and immutable Foundation
validators. Materialization uses staging + atomic rename and read-only file
permissions. The training projection and access guard only ever expose the
train/validation subset to Training Workers.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

from backend.governance import GovernanceError, GovernanceService, load_approval, load_manifest

from .canonical import canonical_hash, canonical_json, record_hash, sha256_file, sha256_text
from .control_plane import ROOT, ControlPlane, parse_timestamp
from .domain import (
    is_safe_relative_path,
    validate_dataset_snapshot,
    validate_dataset_snapshot_status,
    validate_label_spec,
    validate_preprocessing_spec,
    validate_snapshot_for_execution,
    validate_training_access,
    validate_training_worker_projection,
)
from .errors import PlatformError, as_platform_error

_SUBJECT_DIR_RE = re.compile(r"^(S[0-9]{3})$", re.IGNORECASE)
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _normalize_time(value: Any) -> str:
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    text = str(value).strip()
    if text.endswith("Z"):
        return text
    dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _raw_subject_from_path(relative_path: str) -> str:
    first = relative_path.split("/", 1)[0]
    if _SUBJECT_DIR_RE.match(first):
        return first.upper()
    stem = Path(relative_path).stem
    match = re.match(r"^(S[0-9]{3})", stem, re.IGNORECASE)
    if match:
        return match.group(1).upper()
    return first


def _canonical_write(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    with temp.open("w", encoding="utf-8") as handle:
        handle.write(canonical_json(payload))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, path)


def _read_json(path: Path, *, code: str, message: str) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise PlatformError(code, message) from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise PlatformError(code, message) from exc


def _copytree_readonly_cleanup(path: Path) -> None:
    """Best-effort recursive cleanup that handles read-only files/dirs."""
    if not path.exists():
        return
    for root, dirs, files in os.walk(path, topdown=False):
        root_path = Path(root)
        try:
            os.chmod(root_path, 0o700)
        except OSError:
            pass
        for name in files:
            try:
                os.chmod(root_path / name, 0o600)
            except OSError:
                pass
    shutil.rmtree(path, ignore_errors=True)


class SnapshotService:
    """Snapshot create/materialize/verify/projection runtime."""

    def __init__(
        self,
        workspace_root: Path | str = ROOT,
        data_root: Path | str | None = None,
        *,
        control_plane: ControlPlane | None = None,
        store_path: Path | str | None = None,
        governance: GovernanceService | None = None,
        clock: Any | None = None,
    ) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        if control_plane is not None:
            self.cp = control_plane
        else:
            self.cp = ControlPlane(
                data_root=data_root,
                store_path=store_path,
                workspace_root=self.workspace_root,
                clock=clock,
            )
        if governance is not None:
            self.governance = governance
        else:
            gov_data_root = self.cp.data_root
            if gov_data_root.name == "ai-platform":
                gov_data_root = gov_data_root.parent
            self.governance = GovernanceService(self.workspace_root, gov_data_root)
        self.ai_root = self.cp.ai_root
        self.snapshots_root = self.ai_root / "snapshots"
        self.snapshots_root.mkdir(parents=True, exist_ok=True)

    def close(self) -> None:
        self.cp.close()

    def __enter__(self) -> "SnapshotService":
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    def _now(self, timestamp: str | None = None) -> str:
        if timestamp:
            return _normalize_time(timestamp)
        raw = self.cp._clock()
        if isinstance(raw, (int, float)):
            return _normalize_time(datetime.fromtimestamp(float(raw), tz=timezone.utc))
        return _normalize_time(raw)

    def snapshot_dir(self, snapshot_id: str) -> Path:
        return self.snapshots_root / snapshot_id

    def files_dir(self, snapshot_id: str) -> Path:
        return self.snapshot_dir(snapshot_id) / "files"

    def _next_snapshot_id(self) -> str:
        rows = self.cp.store.connection.execute("SELECT snapshot_id FROM snapshots").fetchall()
        highest = 0
        for row in rows:
            match = re.match(r"^SNAP-([0-9]{4})$", str(row[0]))
            if match:
                highest = max(highest, int(match.group(1)))
        return f"SNAP-{highest + 1:04d}"

    # -- creation ------------------------------------------------------------
    def create_snapshot(
        self,
        *,
        dataset_id: str,
        version: str,
        label_spec: Mapping[str, Any],
        preprocessing_spec: Mapping[str, Any],
        split: Mapping[str, Any],
        pseudonym_namespace: str | None = None,
        cohort_definition: Mapping[str, Any] | None = None,
        snapshot_id: str | None = None,
        timestamp: str | None = None,
        actor: str = "snapshot-cli",
        model_spec: Mapping[str, Any] | None = None,
        action: str = "training",
    ) -> dict[str, Any]:
        ts = self._now(timestamp)
        try:
            return self._create_snapshot_inner(
                dataset_id=dataset_id,
                version=version,
                label_spec=label_spec,
                preprocessing_spec=preprocessing_spec,
                split=split,
                pseudonym_namespace=pseudonym_namespace,
                cohort_definition=cohort_definition,
                snapshot_id=snapshot_id,
                ts=ts,
                actor=actor,
                model_spec=model_spec,
                action=action,
            )
        except PlatformError as exc:
            self.cp._audit_best_effort(
                timestamp=ts,
                actor=actor,
                event_type="snapshot_create_failed",
                subject_ref=f"{dataset_id}@{version}",
                payload={"dataset_id": dataset_id, "version": version, "error_code": exc.code},
            )
            raise

    def _create_snapshot_inner(
        self,
        *,
        dataset_id: str,
        version: str,
        label_spec: Mapping[str, Any],
        preprocessing_spec: Mapping[str, Any],
        split: Mapping[str, Any],
        pseudonym_namespace: str | None,
        cohort_definition: Mapping[str, Any] | None,
        snapshot_id: str | None,
        ts: str,
        actor: str,
        model_spec: Mapping[str, Any] | None,
        action: str,
    ) -> dict[str, Any]:
        if not _SAFE_SEGMENT_RE.match(str(dataset_id)) or not _SAFE_SEGMENT_RE.match(str(version)):
            raise PlatformError("INVALID_DATASET", "無效的 dataset_id 或 version")
        try:
            validate_label_spec(label_spec)
            validate_preprocessing_spec(preprocessing_spec)
        except Exception as exc:
            raise as_platform_error(exc, "SNAPSHOT_SPEC_INVALID") from exc
        # Governance gate + full source file hash verification.
        decision = self.governance.verify_and_gate(dataset_id, version, action)
        if not decision.allowed:
            code = "GATE_DENIED"
            raise PlatformError(
                code,
                "來源資料集未通過治理閘門：" + "、".join(decision.reason_codes),
                details={"reason_codes": decision.reason_codes},
            )
        try:
            read = self.governance.read_for_use(dataset_id, version, action=action)
            loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
            loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        except GovernanceError as exc:
            if exc.code == "CHECKSUM_MISMATCH":
                raise PlatformError("SNAPSHOT_FILE_HASH_MISMATCH", "來源檔案 size/hash 與 manifest 不符") from exc
            if exc.code in {"NOT_MATERIALIZED", "MATERIALIZE_MISSING_FILE"}:
                raise PlatformError("SNAPSHOT_SOURCE_MISSING", "來源檔案不存在或尚未 materialize") from exc
            if exc.code == "GATE_DENIED":
                raise PlatformError("GATE_DENIED", exc.message) from exc
            raise as_platform_error(exc, "SNAPSHOT_SOURCE_INVALID") from exc
        manifest = loaded_manifest.manifest
        entries = manifest.get("entries") or []
        if not entries or any("path" not in entry for entry in entries):
            raise PlatformError("SNAPSHOT_SOURCE_INVALID", "Snapshot 來源 manifest 必須包含 path entries")
        read_by_path = {item["path"]: item for item in read["files"]}
        raw_subjects = sorted({_raw_subject_from_path(entry["path"]) for entry in entries})
        namespace = str(pseudonym_namespace or dataset_id)
        if not _SAFE_SEGMENT_RE.match(namespace):
            raise PlatformError("SNAPSHOT_NAMESPACE_INVALID", "pseudonym namespace 無效")
        raw_to_pseudo = {
            raw_subject: f"{namespace}:SUBJ-{index:04d}"
            for index, raw_subject in enumerate(raw_subjects, start=1)
        }
        pseudo_to_raw = {value: key for key, value in raw_to_pseudo.items()}
        if not isinstance(split, Mapping):
            raise PlatformError("SNAPSHOT_SPLIT_INVALID", "split 必須為物件")
        split_manifest = self._build_split_manifest(
            split,
            raw_subjects=raw_subjects,
            raw_to_pseudo=raw_to_pseudo,
            pseudo_to_raw=pseudo_to_raw,
        )

        file_manifest: list[dict[str, Any]] = []
        for entry in sorted(entries, key=lambda item: item["path"]):
            source_path = entry["path"]
            if not is_safe_relative_path(source_path):
                raise PlatformError("UNSAFE_PATH", f"來源路徑不安全：{source_path!r}")
            actual = read_by_path.get(source_path)
            if actual is None:
                raise PlatformError("SNAPSHOT_SOURCE_MISSING", f"找不到來源檔案：{source_path}")
            size = int(actual["size_bytes"])
            sha = str(actual["sha256"])
            if size != int(entry["size_bytes"]):
                raise PlatformError("SNAPSHOT_FILE_HASH_MISMATCH", f"來源檔案大小不符：{source_path}")
            if entry.get("source_sha256") is not None and sha != entry["source_sha256"]:
                raise PlatformError("SNAPSHOT_FILE_HASH_MISMATCH", f"來源檔案 SHA-256 不符：{source_path}")
            raw_subject = _raw_subject_from_path(source_path)
            pseudo = raw_to_pseudo[raw_subject]
            local_subject = pseudo.split(":", 1)[1]
            relative_path = f"{local_subject}/{Path(source_path).name}"
            if not is_safe_relative_path(relative_path):
                raise PlatformError("UNSAFE_PATH", "snapshot 內部路徑不安全")
            file_manifest.append(
                {
                    "path": relative_path,
                    "subject_id": pseudo,
                    "size_bytes": size,
                    "sha256": sha,
                    "source_path": source_path,
                }
            )
        file_manifest.sort(key=lambda item: item["path"])
        quality_report = self._build_quality_report(
            dataset_id=dataset_id,
            version=version,
            manifest_sha256=loaded_manifest.manifest_sha256,
            file_manifest=file_manifest,
            read_by_path=read_by_path,
            subject_count=len(raw_subjects),
        )
        quality_hash = canonical_hash(quality_report)
        cohort = dict(cohort_definition or {})
        cohort.setdefault(
            "inclusion_rule",
            f"{dataset_id}@{version} 全部 {len(file_manifest)} 個 recordings（{len(raw_subjects)} 位受試者）",
        )
        cohort.setdefault("exclusion_rule", "未列入 split 定義的 subject 不納入；T0 rest annotation 不納入分類任務")
        cohort["subject_count"] = int(cohort.get("subject_count", len(raw_subjects)))
        cohort["recording_count"] = int(cohort.get("recording_count", len(file_manifest)))
        if snapshot_id is not None:
            try:
                existing = self.cp.get_snapshot(snapshot_id)
            except PlatformError as exc:
                if exc.code != "SNAPSHOT_NOT_FOUND":
                    raise
                existing = None
            if existing is not None:
                # Idempotent only for an identical snapshot record.
                candidate = dict(existing)
                if (
                    candidate.get("label_spec_hash") == canonical_hash(label_spec)
                    and candidate.get("preprocessing_spec_hash") == canonical_hash(preprocessing_spec)
                    and canonical_json(candidate.get("split_manifest")) == canonical_json(split_manifest)
                ):
                    return {
                        "ok": True,
                        "snapshot": existing,
                        "status": self.cp.get_snapshot_status(snapshot_id),
                        "quality_report": self.cp.get_snapshot_specs(snapshot_id)["quality_report"],
                        "snapshot_id": snapshot_id,
                        "snapshot_manifest_hash": existing["snapshot_manifest_hash"],
                        "idempotent": True,
                    }
                raise PlatformError("IMMUTABLE_RECORD_MODIFIED", f"snapshot_id 已存在且內容不同：{snapshot_id}")
        resolved_id = snapshot_id or self._next_snapshot_id()
        if not re.match(r"^SNAP-[0-9]{4}$", resolved_id):
            raise PlatformError("SNAPSHOT_ID_INVALID", "snapshot_id 必須符合 SNAP-NNNN")
        source_datasets = [
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "license_id": manifest["license"]["id"],
                "license_snapshot_sha256": manifest["license"]["snapshot_sha256"],
            }
        ]
        snapshot: dict[str, Any] = {
            "schema_version": 1,
            "snapshot_id": resolved_id,
            "source_datasets": source_datasets,
            "cohort_definition": cohort,
            "label_spec_id": label_spec["spec_id"],
            "label_spec_hash": canonical_hash(label_spec),
            "preprocessing_spec_id": preprocessing_spec["spec_id"],
            "preprocessing_spec_hash": canonical_hash(preprocessing_spec),
            "split_manifest": split_manifest,
            "split_manifest_hash": canonical_hash(split_manifest),
            "quality_report_hash": quality_hash,
            "file_manifest": file_manifest,
            "privacy_status": "approved",
            "created_at": ts,
            "updated_at": ts,
        }
        snapshot["snapshot_manifest_hash"] = record_hash(snapshot, "snapshot_manifest_hash")
        status: dict[str, Any] = {
            "schema_version": 1,
            "snapshot_id": resolved_id,
            "lifecycle_status": "active",
            "governance_eligibility": "approved",
            "reason": "snapshot 建立；來源治理核准有效",
            "created_at": ts,
            "updated_at": ts,
        }
        try:
            validate_dataset_snapshot(snapshot)
            validate_dataset_snapshot_status(status, snapshot)
        except Exception as exc:
            raise as_platform_error(exc) from exc

        snap_dir = self.snapshot_dir(resolved_id)
        if snap_dir.exists():
            raise PlatformError("IMMUTABLE_RECORD_MODIFIED", f"snapshot 目錄已存在：{resolved_id}")
        staging = self.snapshots_root / f".staging-{resolved_id}-{uuid.uuid4().hex[:8]}"
        staging.mkdir(parents=True, exist_ok=False)
        try:
            _canonical_write(staging / "manifest.json", snapshot)
            _canonical_write(staging / "status.json", status)
            _canonical_write(staging / "quality-report.json", quality_report)
            _canonical_write(staging / "label-spec.json", dict(label_spec))
            _canonical_write(staging / "preprocessing-spec.json", dict(preprocessing_spec))
            if model_spec is not None:
                _canonical_write(staging / "model-spec.json", dict(model_spec))
            self.cp.store_snapshot(
                snapshot=snapshot,
                status=status,
                label_spec=label_spec,
                preprocessing_spec=preprocessing_spec,
                quality_report=quality_report,
                model_spec=model_spec,
                timestamp=ts,
                actor=actor,
            )
            try:
                os.replace(staging, snap_dir)
            except OSError as exc:
                # Remove DB rows if the atomic directory rename failed.
                try:
                    with self.cp.store.transaction() as conn:
                        conn.execute("DELETE FROM snapshots WHERE snapshot_id = ?", (resolved_id,))
                        conn.execute("DELETE FROM snapshot_status WHERE snapshot_id = ?", (resolved_id,))
                        conn.execute("DELETE FROM snapshot_specs WHERE snapshot_id = ?", (resolved_id,))
                except Exception:
                    pass
                raise PlatformError("SNAPSHOT_STORE_FAILED", "snapshot 目錄 atomic rename 失敗") from exc
        except Exception:
            _copytree_readonly_cleanup(staging)
            raise
        return {
            "ok": True,
            "snapshot": snapshot,
            "status": status,
            "quality_report": quality_report,
            "snapshot_id": resolved_id,
            "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
        }

    def _build_split_manifest(
        self,
        split: Mapping[str, Any],
        *,
        raw_subjects: Sequence[str],
        raw_to_pseudo: Mapping[str, str],
        pseudo_to_raw: Mapping[str, str],
    ) -> dict[str, Any]:
        known_pseudo = set(pseudo_to_raw)

        def normalize(items: Any, split_name: str) -> list[str]:
            if not isinstance(items, (list, tuple)):
                raise PlatformError("SNAPSHOT_SPLIT_INVALID", f"split.{split_name} 必須為陣列")
            result: list[str] = []
            for item in items:
                text = str(item)
                if text in known_pseudo:
                    pseudo = text
                elif text in raw_to_pseudo:
                    pseudo = raw_to_pseudo[text]
                else:
                    raise PlatformError("SUBJECT_KEY_INVALID", f"split.{split_name} 含未知 subject：{text!r}")
                if pseudo in result:
                    raise PlatformError("SUBJECT_SPLIT_LEAKAGE", f"split.{split_name} 重複 subject：{pseudo}")
                result.append(pseudo)
            return sorted(result)

        parts: dict[str, list[str]] = {}
        for name in ("train", "validation", "test", "external_test"):
            raw_items = split.get(name, [])
            if name == "external_test" and raw_items is None:
                raw_items = []
            parts[name] = normalize(raw_items if raw_items is not None else [], name)
        seen: dict[str, str] = {}
        for name, items in parts.items():
            for pseudo in items:
                if pseudo in seen and seen[pseudo] != name:
                    raise PlatformError(
                        "SUBJECT_SPLIT_LEAKAGE",
                        f"受試者跨 split 重複：{pseudo}（{seen[pseudo]} / {name}）",
                    )
                seen[pseudo] = name
        missing = sorted(known_pseudo - set(seen))
        if missing:
            raise PlatformError(
                "SPLIT_SUBJECT_MISMATCH",
                f"split 未涵蓋所有來源 subject：{sorted(missing)}",
            )
        external = parts["external_test"]
        overlap_status = split.get("external_overlap_status")
        if overlap_status is None:
            overlap_status = "not_applicable" if not external else "unknown"
        overlap_basis = split.get("external_overlap_basis") or (
            "僅使用單一來源資料集；未宣告 external_test split。"
            if not external
            else "external_test 來源重疊尚未驗證。"
        )
        subject_key_rule = split.get("subject_key_rule") or (
            "dataset_id:SUBJ-NNNN（來源對照表留在 MIA Governance，不進 Worker projection）"
        )
        result = {
            "subject_key_rule": str(subject_key_rule),
            "train": parts["train"],
            "validation": parts["validation"],
            "test": parts["test"],
            "external_test": external,
            "external_overlap_status": str(overlap_status),
            "external_overlap_basis": str(overlap_basis),
        }
        return result

    def _build_quality_report(
        self,
        *,
        dataset_id: str,
        version: str,
        manifest_sha256: str,
        file_manifest: Sequence[Mapping[str, Any]],
        read_by_path: Mapping[str, Mapping[str, Any]],
        subject_count: int,
    ) -> dict[str, Any]:
        import mne

        mne.set_log_level("ERROR")
        channels: list[int] = []
        rates: list[float] = []
        samples: list[int] = []
        durations: list[float] = []
        annotation_totals: dict[str, int] = {}
        for item in file_manifest:
            absolute = Path(str(read_by_path[item["source_path"]]["absolute_path"]))
            suffix = absolute.suffix.lower()
            try:
                if suffix == ".edf":
                    raw = mne.io.read_raw_edf(str(absolute), preload=False, verbose="ERROR")
                elif suffix == ".bdf":
                    raw = mne.io.read_raw_bdf(str(absolute), preload=False, verbose="ERROR")
                elif suffix == ".fif":
                    raw = mne.io.read_raw_fif(str(absolute), preload=False, verbose="ERROR")
                else:
                    raw = mne.io.read_raw(str(absolute), preload=False, verbose="ERROR")
                n_channels = len(raw.ch_names)
                sfreq = float(raw.info["sfreq"])
                n_times = int(raw.n_times)
                desc = [str(text).strip() for text in raw.annotations.description]
                for text in desc:
                    if text:
                        annotation_totals[text] = annotation_totals.get(text, 0) + 1
                channels.append(n_channels)
                rates.append(sfreq)
                samples.append(n_times)
                durations.append(n_times / sfreq if sfreq > 0 else 0.0)
                try:
                    raw.close()
                except Exception:
                    pass
            except Exception as exc:
                raise PlatformError(
                    "SNAPSHOT_QUALITY_REPORT_FAILED",
                    f"無法讀取 EEG header 產生 quality report：{item['path']}",
                ) from exc
        return {
            "schema_version": 1,
            "source_dataset_id": dataset_id,
            "source_version": version,
            "source_manifest_sha256": manifest_sha256,
            "recording_count": len(file_manifest),
            "subject_count": subject_count,
            "channels_per_recording": channels,
            "sampling_rates_hz": rates,
            "sample_counts": samples,
            "duration_seconds": {
                "min": min(durations) if durations else 0.0,
                "max": max(durations) if durations else 0.0,
            },
            "annotation_totals": dict(sorted(annotation_totals.items())),
            "checks": {
                "all_hashes_match_manifest": True,
                "all_recordings_present": True,
                "missing_data_detected": False,
            },
        }

    # -- queries / status ----------------------------------------------------
    def get_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        snapshot = self.cp.get_snapshot(snapshot_id)
        manifest_path = self.snapshot_dir(snapshot_id) / "manifest.json"
        if manifest_path.is_file():
            persisted = _read_json(
                manifest_path,
                code="SNAPSHOT_HASH_MISMATCH",
                message="snapshot manifest.json 無法讀取",
            )
            if canonical_json(persisted) != canonical_json(snapshot):
                raise PlatformError("IMMUTABLE_RECORD_MODIFIED", "snapshot manifest.json 與控制平面紀錄不一致")
        return snapshot

    def get_status(self, snapshot_id: str) -> dict[str, Any]:
        return self.cp.get_snapshot_status(snapshot_id)

    def update_status(
        self,
        snapshot_id: str,
        *,
        lifecycle_status: str | None = None,
        governance_eligibility: str | None = None,
        reason: str,
        timestamp: str | None = None,
        actor: str = "governance",
    ) -> dict[str, Any]:
        return self.cp.update_snapshot_status(
            snapshot_id,
            lifecycle_status=lifecycle_status,
            governance_eligibility=governance_eligibility,
            reason=reason,
            timestamp=timestamp,
            actor=actor,
        )

    # -- materialization -----------------------------------------------------
    def _validate_manifest_file(self, snapshot_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
        try:
            snapshot_db = self.cp.get_snapshot(snapshot_id)
        except PlatformError:
            raise
        manifest_path = self.snapshot_dir(snapshot_id) / "manifest.json"
        snapshot_file = _read_json(
            manifest_path,
            code="SNAPSHOT_MANIFEST_MISSING",
            message=f"snapshot manifest.json 不存在：{snapshot_id}",
        )
        try:
            validate_dataset_snapshot(snapshot_file)
        except Exception as exc:
            raise as_platform_error(exc) from exc
        if canonical_json(snapshot_file) != canonical_json(snapshot_db):
            raise PlatformError("SNAPSHOT_HASH_MISMATCH", "snapshot manifest.json 與控制平面紀錄不一致")
        status = self.cp.get_snapshot_status(snapshot_id)
        return snapshot_file, status

    def _source_file_root(self, snapshot: Mapping[str, Any]) -> Path:
        source = snapshot["source_datasets"][0]
        raw_root = self.governance.storage.raw_dir(source["dataset_id"], source["version"])
        if not raw_root.is_dir():
            raise PlatformError("SNAPSHOT_SOURCE_MISSING", "來源 raw 資料目錄不存在")
        return raw_root

    def materialize(
        self,
        snapshot_id: str,
        *,
        timestamp: str | None = None,
        actor: str = "snapshot-cli",
        force: bool = False,
    ) -> dict[str, Any]:
        ts = self._now(timestamp)
        try:
            snapshot, status = self._validate_manifest_file(snapshot_id)
            files_dir = self.files_dir(snapshot_id)
            if files_dir.exists() and not force:
                verified = self.verify_materialization(snapshot_id, mode="quick", actor=actor)
                return {
                    "ok": True,
                    "snapshot_id": snapshot_id,
                    "manifest_hash": snapshot["snapshot_manifest_hash"],
                    "materialized_dir": str(files_dir),
                    "already_materialized": True,
                    "verification": verified["verification"],
                    "files": verified["files"],
                }
            source_root = self._source_file_root(snapshot)
            staging_root = self.ai_root / "staging" / f"{snapshot_id}-{uuid.uuid4().hex[:10]}"
            staging_files = staging_root / "files"
            staging_files.mkdir(parents=True, exist_ok=False)
            file_stats: list[dict[str, Any]] = []
            try:
                for item in snapshot["file_manifest"]:
                    relative = item["path"]
                    if not is_safe_relative_path(relative):
                        raise PlatformError("UNSAFE_PATH", f"snapshot 路徑不安全：{relative!r}")
                    source_rel = item["source_path"]
                    if not is_safe_relative_path(source_rel):
                        raise PlatformError("UNSAFE_PATH", f"來源路徑不安全：{source_rel!r}")
                    source_path = (source_root / source_rel).resolve()
                    try:
                        source_path.relative_to(source_root.resolve())
                    except ValueError as exc:
                        raise PlatformError("UNSAFE_PATH", "來源路徑越界") from exc
                    if source_path.is_symlink() or not source_path.is_file():
                        raise PlatformError("SNAPSHOT_SOURCE_MISSING", f"找不到來源檔案：{source_rel}")
                    if source_path.stat().st_size != int(item["size_bytes"]):
                        raise PlatformError("SNAPSHOT_FILE_HASH_MISMATCH", f"來源檔案大小不符：{source_rel}")
                    destination = staging_files / relative
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    digest = hashlib.sha256()
                    total = 0
                    with source_path.open("rb") as src, destination.open("wb") as dst:
                        while True:
                            chunk = src.read(1024 * 1024)
                            if not chunk:
                                break
                            total += len(chunk)
                            digest.update(chunk)
                            dst.write(chunk)
                        dst.flush()
                        os.fsync(dst.fileno())
                    actual_sha = digest.hexdigest()
                    if total != int(item["size_bytes"]) or actual_sha != item["sha256"]:
                        raise PlatformError(
                            "SNAPSHOT_FILE_HASH_MISMATCH",
                            f"來源檔案 size/hash 與 snapshot 不符：{source_rel}",
                        )
                    os.chmod(destination, 0o444)
                    stat = destination.stat()
                    file_stats.append(
                        {
                            "path": relative,
                            "size_bytes": total,
                            "sha256": actual_sha,
                            "mtime_ns": int(stat.st_mtime_ns),
                        }
                    )
                # Read-only subdirectories bottom-up. The staging root itself
                # must remain writable until the atomic rename completes
                # (APFS requires write permission on the source directory).
                for root, dirs, _files in os.walk(staging_files, topdown=False):
                    if Path(root) != staging_files:
                        os.chmod(root, 0o555)
                os.chmod(staging_files, 0o755)
                materialization = {
                    "schema_version": 1,
                    "snapshot_id": snapshot_id,
                    "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
                    "materialized_at": ts,
                    "files": sorted(file_stats, key=lambda item: item["path"]),
                    "read_only": True,
                    "file_mode": "0444",
                    "directory_mode": "0555",
                }
                snap_dir = self.snapshot_dir(snapshot_id)
                backup_dir: Path | None = None
                if files_dir.exists():
                    backup_dir = snap_dir / f".old-files-{uuid.uuid4().hex[:8]}"
                    os.replace(files_dir, backup_dir)
                try:
                    os.replace(staging_files, files_dir)
                except OSError:
                    if backup_dir is not None and backup_dir.exists() and not files_dir.exists():
                        os.replace(backup_dir, files_dir)
                    raise
                os.chmod(files_dir, 0o555)
                _canonical_write(snap_dir / "materialization.json", materialization)
                # Persist manifest/status/quality in canonical form as well.
                _canonical_write(snap_dir / "manifest.json", snapshot)
                _canonical_write(snap_dir / "status.json", status)
                if backup_dir is not None:
                    _copytree_readonly_cleanup(backup_dir)
                staging_root_cleanup = staging_root
                if staging_root_cleanup.exists():
                    _copytree_readonly_cleanup(staging_root_cleanup)
            except Exception:
                _copytree_readonly_cleanup(staging_root)
                raise
            self.cp.append_audit_entry(
                timestamp=ts,
                actor=actor,
                event_type="snapshot_materialized",
                subject_ref=snapshot_id,
                payload={
                    "snapshot_id": snapshot_id,
                    "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
                    "file_count": len(file_stats),
                    "read_only": True,
                },
            )
            return {
                "ok": True,
                "snapshot_id": snapshot_id,
                "manifest_hash": snapshot["snapshot_manifest_hash"],
                "materialized_dir": str(files_dir),
                "already_materialized": False,
                "files": sorted(file_stats, key=lambda item: item["path"]),
                "materialization": materialization,
            }
        except PlatformError as exc:
            self.cp._audit_best_effort(
                timestamp=ts,
                actor=actor,
                event_type="snapshot_materialize_failed",
                subject_ref=snapshot_id,
                payload={"snapshot_id": snapshot_id, "error_code": exc.code},
            )
            raise

    def _load_materialization(self, snapshot_id: str) -> dict[str, Any]:
        materialization = _read_json(
            self.snapshot_dir(snapshot_id) / "materialization.json",
            code="SNAPSHOT_NOT_MATERIALIZED",
            message=f"snapshot 尚未 materialize：{snapshot_id}",
        )
        if not isinstance(materialization, dict):
            raise PlatformError("SNAPSHOT_MATERIALIZATION_ANOMALY", "materialization metadata 格式無效")
        return materialization

    def _full_verify_files(
        self,
        snapshot: Mapping[str, Any],
        files_dir: Path,
        *,
        actor: str,
        ts: str,
        snapshot_id: str,
    ) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        files_root = files_dir.resolve()
        try:
            for item in snapshot["file_manifest"]:
                relative = item["path"]
                if not is_safe_relative_path(relative):
                    raise PlatformError("UNSAFE_PATH", f"snapshot 路徑不安全：{relative!r}")
                target = files_dir / relative
                if target.is_symlink():
                    raise PlatformError("SNAPSHOT_PATH_UNSAFE", f"拒絕 symlink：{relative}")
                # Check every path component for symlink traversal.
                cursor = files_dir
                for part in Path(relative).parts:
                    cursor = cursor / part
                    if cursor.is_symlink():
                        raise PlatformError("SNAPSHOT_PATH_UNSAFE", f"路徑含 symlink：{relative}")
                try:
                    resolved = target.resolve(strict=True)
                    resolved.relative_to(files_root)
                except FileNotFoundError as exc:
                    raise PlatformError("SNAPSHOT_MATERIALIZATION_MISSING", f"缺少物化檔案：{relative}") from exc
                except ValueError as exc:
                    raise PlatformError("SNAPSHOT_PATH_UNSAFE", f"物化路徑越界：{relative}") from exc
                if not resolved.is_file():
                    raise PlatformError("SNAPSHOT_MATERIALIZATION_MISSING", f"物化路徑不是檔案：{relative}")
                size = resolved.stat().st_size
                if size != int(item["size_bytes"]):
                    raise PlatformError("SNAPSHOT_FILE_HASH_MISMATCH", f"物化檔案大小不符：{relative}")
                actual = sha256_file(resolved)
                if actual != item["sha256"]:
                    raise PlatformError("SNAPSHOT_FILE_HASH_MISMATCH", f"物化檔案 SHA-256 不符：{relative}")
                results.append(
                    {
                        "path": relative,
                        "size_bytes": size,
                        "sha256": actual,
                        "mtime_ns": int(resolved.stat().st_mtime_ns),
                    }
                )
        except PlatformError as exc:
            self.cp.append_audit_entry(
                timestamp=ts,
                actor=actor,
                event_type="snapshot_verify_failed",
                subject_ref=snapshot_id,
                payload={"snapshot_id": snapshot_id, "mode": "full", "error_code": exc.code},
            )
            raise
        self.cp.append_audit_entry(
            timestamp=ts,
            actor=actor,
            event_type="snapshot_verified",
            subject_ref=snapshot_id,
            payload={
                "snapshot_id": snapshot_id,
                "mode": "full",
                "file_count": len(results),
                "manifest_hash": snapshot["snapshot_manifest_hash"],
            },
        )
        return results

    def verify_materialization(
        self,
        snapshot_id: str,
        *,
        mode: str = "quick",
        timestamp: str | None = None,
        actor: str = "snapshot-verifier",
    ) -> dict[str, Any]:
        if mode not in {"quick", "full"}:
            raise PlatformError("SNAPSHOT_VERIFY_MODE_INVALID", "mode 必須為 quick 或 full")
        ts = self._now(timestamp)
        try:
            snapshot, _status = self._validate_manifest_file(snapshot_id)
            files_dir = self.files_dir(snapshot_id)
            materialization = self._load_materialization(snapshot_id)
            if materialization.get("snapshot_manifest_hash") != snapshot["snapshot_manifest_hash"]:
                raise PlatformError("SNAPSHOT_HASH_MISMATCH", "materialization manifest hash 不一致")
            if not files_dir.is_dir() or files_dir.is_symlink():
                raise PlatformError("SNAPSHOT_MATERIALIZATION_MISSING", "物化目錄不存在")
            if mode == "full":
                files = self._full_verify_files(
                    snapshot, files_dir, actor=actor, ts=ts, snapshot_id=snapshot_id
                )
                return {
                    "ok": True,
                    "snapshot_id": snapshot_id,
                    "manifest_hash": snapshot["snapshot_manifest_hash"],
                    "verification": "full",
                    "files": files,
                }
            recorded = {item["path"]: item for item in materialization.get("files", []) if isinstance(item, dict)}
            expected_paths = {item["path"] for item in snapshot["file_manifest"]}
            if set(recorded) != expected_paths:
                anomalies = ["MATERIALIZATION_FILE_SET_MISMATCH"]
            else:
                anomalies = []
            files_quick: list[dict[str, Any]] = []
            files_root = files_dir.resolve()
            for item in snapshot["file_manifest"]:
                relative = item["path"]
                if not is_safe_relative_path(relative):
                    anomalies.append(f"UNSAFE_PATH:{relative}")
                    continue
                target = files_dir / relative
                if target.is_symlink():
                    anomalies.append(f"SYMLINK:{relative}")
                    continue
                try:
                    resolved = target.resolve(strict=True)
                    resolved.relative_to(files_root)
                except FileNotFoundError:
                    anomalies.append(f"MISSING:{relative}")
                    continue
                except ValueError:
                    anomalies.append(f"OUTSIDE_ROOT:{relative}")
                    continue
                if not resolved.is_file():
                    anomalies.append(f"NOT_FILE:{relative}")
                    continue
                stat = resolved.stat()
                entry = recorded.get(relative)
                if stat.st_size != int(item["size_bytes"]):
                    anomalies.append(f"SIZE:{relative}")
                if entry is None or int(stat.st_size) != int(entry.get("size_bytes", -1)):
                    anomalies.append(f"SIZE_RECORD:{relative}")
                if entry is None or int(stat.st_mtime_ns) != int(entry.get("mtime_ns", -1)):
                    anomalies.append(f"MTIME:{relative}")
                files_quick.append(
                    {
                        "path": relative,
                        "size_bytes": int(stat.st_size),
                        "mtime_ns": int(stat.st_mtime_ns),
                    }
                )
            if anomalies:
                # Quick-check anomaly must never be silently accepted: run full
                # SHA-256 verification (and reject if content changed).
                self.cp.append_audit_entry(
                    timestamp=ts,
                    actor=actor,
                    event_type="snapshot_full_verify_triggered",
                    subject_ref=snapshot_id,
                    payload={
                        "snapshot_id": snapshot_id,
                        "anomalies": anomalies[:10],
                    },
                )
                try:
                    full_files = self._full_verify_files(
                        snapshot, files_dir, actor=actor, ts=ts, snapshot_id=snapshot_id
                    )
                except PlatformError as exc:
                    raise
                self.cp.append_audit_entry(
                    timestamp=ts,
                    actor=actor,
                    event_type="snapshot_verify_failed",
                    subject_ref=snapshot_id,
                    payload={
                        "snapshot_id": snapshot_id,
                        "mode": "quick",
                        "error_code": "SNAPSHOT_MATERIALIZATION_ANOMALY",
                        "full_verify_ok": True,
                    },
                )
                raise PlatformError(
                    "SNAPSHOT_MATERIALIZATION_ANOMALY",
                    "快速檢查發現 size/mtime 異常；已全量重驗，請重新物化後再使用",
                    details={"anomalies": anomalies[:10], "full_verify_files": len(full_files)},
                )
            self.cp.append_audit_entry(
                timestamp=ts,
                actor=actor,
                event_type="snapshot_verified",
                subject_ref=snapshot_id,
                payload={
                    "snapshot_id": snapshot_id,
                    "mode": "quick",
                    "file_count": len(files_quick),
                    "manifest_hash": snapshot["snapshot_manifest_hash"],
                },
            )
            return {
                "ok": True,
                "snapshot_id": snapshot_id,
                "manifest_hash": snapshot["snapshot_manifest_hash"],
                "verification": "quick",
                "files": files_quick,
            }
        except PlatformError as exc:
            if exc.code not in {"SNAPSHOT_MATERIALIZATION_ANOMALY"}:
                self.cp._audit_best_effort(
                    timestamp=ts,
                    actor=actor,
                    event_type="snapshot_verify_failed",
                    subject_ref=snapshot_id,
                    payload={"snapshot_id": snapshot_id, "mode": mode, "error_code": exc.code},
                )
            raise

    def verify(self, snapshot_id: str, *, full: bool = False, timestamp: str | None = None, actor: str = "snapshot-verifier") -> dict[str, Any]:
        return self.verify_materialization(
            snapshot_id, mode="full" if full else "quick", timestamp=timestamp, actor=actor
        )

    def verify_for_confirmatory(
        self,
        snapshot_id: str,
        *,
        timestamp: str | None = None,
        actor: str = "confirmatory-verifier",
    ) -> dict[str, Any]:
        return self.verify_materialization(snapshot_id, mode="full", timestamp=timestamp, actor=actor)

    # -- training projection + access guard ---------------------------------
    def build_training_projection(
        self,
        execution_manifest_id: str,
        *,
        projection_id: str | None = None,
        timestamp: str | None = None,
        actor: str = "projection-builder",
    ) -> dict[str, Any]:
        return self.cp.build_training_projection(
            execution_manifest_id,
            projection_id=projection_id,
            timestamp=timestamp,
            actor=actor,
        )

    def get_training_projection(self, projection_id: str) -> dict[str, Any]:
        return self.cp.get_training_projection(projection_id)

    def authorize_training_access(
        self,
        projection: Mapping[str, Any],
        requested_path: str,
        *,
        materialized_root: Path | str | None = None,
        timestamp: str | None = None,
        actor: str = "training-worker",
    ) -> dict[str, Any]:
        ts = self._now(timestamp)
        projection_id = str(projection.get("projection_id", "TP-0000"))
        snapshot_id = str(projection.get("dataset_snapshot_id", "SNAP-0000"))
        try:
            snapshot, status = self.cp.validate_snapshot_eligible(snapshot_id)
            # Revalidate projection contract before any access decision.
            manifest = self.cp.get_execution_manifest(projection["source_execution_manifest_id"])
            validate_training_worker_projection(projection, manifest, snapshot)
        except PlatformError as exc:
            self.cp._audit_best_effort(
                timestamp=ts,
                actor=actor,
                event_type="training_access_denied",
                subject_ref=projection_id,
                payload={
                    "projection_id": projection_id,
                    "snapshot_id": snapshot_id,
                    "reason_code": exc.code,
                },
            )
            raise
        except Exception as exc:
            err = as_platform_error(exc, "TRAINING_ACCESS_DENIED")
            self.cp._audit_best_effort(
                timestamp=ts,
                actor=actor,
                event_type="training_access_denied",
                subject_ref=projection_id,
                payload={
                    "projection_id": projection_id,
                    "snapshot_id": snapshot_id,
                    "reason_code": err.code,
                },
            )
            raise err from exc
        # Explicitly reject source paths and test/external_test snapshot paths.
        if isinstance(requested_path, str):
            source_paths = {item["source_path"] for item in snapshot["file_manifest"]}
            test_subjects = set(snapshot["split_manifest"]["test"]) | set(snapshot["split_manifest"]["external_test"])
            forbidden_paths = {
                item["path"] for item in snapshot["file_manifest"] if item["subject_id"] in test_subjects
            }
            if requested_path in source_paths or requested_path in forbidden_paths:
                self.cp.append_audit_entry(
                    timestamp=ts,
                    actor=actor,
                    event_type="training_access_denied",
                    subject_ref=projection_id,
                    payload={
                        "projection_id": projection_id,
                        "snapshot_id": snapshot_id,
                        "reason_code": "TRAINING_ACCESS_DENIED",
                        "path_hash": sha256_text(requested_path),
                    },
                )
                raise PlatformError("TRAINING_ACCESS_DENIED", "Training projection 無權存取此路徑")
        try:
            validate_training_access(projection, snapshot, requested_path)
        except Exception as exc:
            err = PlatformError(str(getattr(exc, "code", "TRAINING_ACCESS_DENIED")), str(getattr(exc, "message", "Training access denied")))
            self.cp._audit_best_effort(
                timestamp=ts,
                actor=actor,
                event_type="training_access_denied",
                subject_ref=projection_id,
                payload={
                    "projection_id": projection_id,
                    "snapshot_id": snapshot_id,
                    "reason_code": err.code,
                    "path_hash": sha256_text(str(requested_path)),
                },
            )
            raise err from exc
        resolved_target: str | None = None
        if materialized_root is not None:
            root = Path(materialized_root).resolve()
            candidate = root / requested_path
            cursor = root
            for part in Path(requested_path).parts:
                cursor = cursor / part
                if cursor.is_symlink():
                    self.cp._audit_best_effort(
                        timestamp=ts,
                        actor=actor,
                        event_type="training_access_denied",
                        subject_ref=projection_id,
                        payload={
                            "projection_id": projection_id,
                            "snapshot_id": snapshot_id,
                            "reason_code": "TRAINING_ACCESS_DENIED",
                            "path_hash": sha256_text(str(requested_path)),
                        },
                    )
                    raise PlatformError("TRAINING_ACCESS_DENIED", "拒絕 symlink 路徑")
            try:
                resolved = candidate.resolve(strict=True)
                resolved.relative_to(root)
            except (FileNotFoundError, ValueError) as exc:
                raise PlatformError("TRAINING_ACCESS_DENIED", "訓練檔案不存在或路徑越界") from exc
            if not resolved.is_file():
                raise PlatformError("TRAINING_ACCESS_DENIED", "訓練路徑不是一般檔案")
            # Verify size/hash against the projection entry before use.
            entry = next(item for item in projection["files"] if item["path"] == requested_path)
            if resolved.stat().st_size != int(entry["size_bytes"]) or sha256_file(resolved) != entry["sha256"]:
                raise PlatformError("TRAINING_ACCESS_DENIED", "訓練檔案內容與 projection hash 不符")
            resolved_target = str(resolved)
        self.cp.append_audit_entry(
            timestamp=ts,
            actor=actor,
            event_type="training_access_granted",
            subject_ref=projection_id,
            payload={
                "projection_id": projection_id,
                "snapshot_id": snapshot_id,
                "path_hash": sha256_text(str(requested_path)),
            },
        )
        return {
            "ok": True,
            "projection_id": projection_id,
            "snapshot_id": snapshot_id,
            "path": requested_path,
            "resolved_path": resolved_target,
            "status": status["governance_eligibility"],
        }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _read_json_arg(path: str | None) -> Any:
    if not path:
        return None
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="MIA AI Platform snapshot CLI")
    parser.add_argument("--data-root", help="MIA data root")
    parser.add_argument("--store", help="control-plane SQLite 路徑")
    parser.add_argument("--root", default=str(ROOT), help="專案根目錄")
    sub = parser.add_subparsers(dest="command", required=True)

    create = sub.add_parser("create", help="建立 immutable DatasetSnapshot")
    create.add_argument("--dataset-id", required=True)
    create.add_argument("--version", required=True)
    create.add_argument("--label-spec-file", required=True)
    create.add_argument("--preprocessing-spec-file", required=True)
    create.add_argument("--split-file", required=True)
    create.add_argument("--cohort-file")
    create.add_argument("--model-spec-file")
    create.add_argument("--pseudonym-namespace")
    create.add_argument("--snapshot-id")
    create.add_argument("--timestamp")
    create.add_argument("--actor", default="snapshot-cli")

    get_cmd = sub.add_parser("get", help="查詢 snapshot 與 status")
    get_cmd.add_argument("--snapshot-id", required=True)

    status = sub.add_parser("status", help="查詢 snapshot status")
    status.add_argument("--snapshot-id", required=True)

    update_status = sub.add_parser("update-status", help="更新 snapshot status")
    update_status.add_argument("--snapshot-id", required=True)
    update_status.add_argument("--lifecycle-status", choices=["active", "superseded"])
    update_status.add_argument("--governance-eligibility", choices=["approved", "suspended", "revoked"])
    update_status.add_argument("--reason", required=True)
    update_status.add_argument("--timestamp")
    update_status.add_argument("--actor", default="governance-cli")

    materialize = sub.add_parser("materialize", help="唯讀物化 snapshot")
    materialize.add_argument("--snapshot-id", required=True)
    materialize.add_argument("--force", action="store_true")
    materialize.add_argument("--timestamp")
    materialize.add_argument("--actor", default="snapshot-cli")

    verify = sub.add_parser("verify", help="快速或全量驗證 materialization")
    verify.add_argument("--snapshot-id", required=True)
    verify.add_argument("--mode", choices=["quick", "full"], default="quick")
    verify.add_argument("--timestamp")

    projection = sub.add_parser("projection", help="由 manifest 建立 trainingWorkerProjection")
    projection.add_argument("--manifest-id", required=True)
    projection.add_argument("--projection-id")
    projection.add_argument("--timestamp")

    access = sub.add_parser("access-check", help="檢查 training access guard")
    access.add_argument("--projection-file", required=True)
    access.add_argument("--path", required=True)
    access.add_argument("--materialized-root")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _cli_parser()
    args = parser.parse_args(argv)
    svc = SnapshotService(
        workspace_root=args.root,
        data_root=args.data_root,
        store_path=args.store,
    )
    try:
        if args.command == "create":
            result = svc.create_snapshot(
                dataset_id=args.dataset_id,
                version=args.version,
                label_spec=_read_json_arg(args.label_spec_file),
                preprocessing_spec=_read_json_arg(args.preprocessing_spec_file),
                split=_read_json_arg(args.split_file),
                cohort_definition=_read_json_arg(args.cohort_file),
                model_spec=_read_json_arg(args.model_spec_file),
                pseudonym_namespace=args.pseudonym_namespace,
                snapshot_id=args.snapshot_id,
                timestamp=args.timestamp,
                actor=args.actor,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "get":
            snapshot = svc.get_snapshot(args.snapshot_id)
            status = svc.get_status(args.snapshot_id)
            print(json.dumps({"ok": True, "snapshot": snapshot, "status": status}, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "status":
            print(json.dumps({"ok": True, "status": svc.get_status(args.snapshot_id)}, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "update-status":
            status = svc.update_status(
                args.snapshot_id,
                lifecycle_status=args.lifecycle_status,
                governance_eligibility=args.governance_eligibility,
                reason=args.reason,
                timestamp=args.timestamp,
                actor=args.actor,
            )
            print(json.dumps({"ok": True, "status": status}, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "materialize":
            result = svc.materialize(
                args.snapshot_id,
                timestamp=args.timestamp,
                actor=args.actor,
                force=args.force,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "verify":
            result = svc.verify_materialization(args.snapshot_id, mode=args.mode, timestamp=args.timestamp)
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "projection":
            projection = svc.build_training_projection(
                args.manifest_id,
                projection_id=args.projection_id,
                timestamp=args.timestamp,
            )
            print(json.dumps({"ok": True, "projection": projection}, ensure_ascii=False, indent=2, sort_keys=True))
        elif args.command == "access-check":
            projection = _read_json_arg(args.projection_file)
            result = svc.authorize_training_access(
                projection,
                args.path,
                materialized_root=args.materialized_root,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except PlatformError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        svc.close()


if __name__ == "__main__":
    raise SystemExit(main())

__all__ = ["SnapshotService"]
