"""Dataset provenance (file SHA-256 manifests) and locked golden holdout.

All records are immutable JSON snapshots below
``<data_root>/pytorch-workbench/automation``. Tampering is detected on every
read by recomputing canonical content hashes. Records are research-governance
metadata only and never authorize remote transfer.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..errors import WorkbenchError

_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(value: str) -> str:
    return sha256_bytes(value.encode("utf-8"))


def sha256_json(value: Any) -> str:
    return sha256_text(canonical_json(value))


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _safe_segment(value: Any, field: str) -> str:
    if not isinstance(value, str) or not _SAFE_SEGMENT_RE.match(value):
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 格式無效", 400)
    return value


class DatasetProvenanceStore:
    """Immutable per-file SHA-256 manifests with a latest pointer."""

    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.root = self.data_root / "pytorch-workbench" / "automation" / "provenance"
        self._lock = threading.RLock()

    def _version_dir(self, dataset_id: str, version: str) -> Path:
        safe_dataset = _safe_segment(dataset_id, "datasetId")
        safe_version = _safe_segment(version, "version")
        return self.root / safe_dataset / safe_version

    def _read_snapshot(self, path: Path) -> dict[str, Any]:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", f"provenance snapshot 無法讀取：{path.name}", 409) from exc
        if not isinstance(payload, dict):
            raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", "provenance snapshot 格式無效", 409)
        stored = payload.get("manifestSha256")
        content = {key: value for key, value in payload.items() if key not in {"manifestSha256", "createdAt"}}
        if not isinstance(stored, str) or stored != sha256_json(content):
            raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", "provenance snapshot hash 不符（完整性驗證失敗）", 409)
        return payload

    def _write_snapshot(self, path: Path, payload: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        serialized = json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
        try:
            with path.open("x", encoding="utf-8") as handle:
                handle.write(serialized)
            try:
                path.chmod(0o444)
            except OSError:
                pass
        except FileExistsError:
            existing = self._read_snapshot(path)
            if existing.get("manifestSha256") != payload.get("manifestSha256"):
                raise WorkbenchError("PROVENANCE_CONFLICT", "provenance snapshot 內容衝突", 409)

    def _snapshot_path(self, dataset_id: str, version: str, manifest_sha: str) -> Path:
        return self._version_dir(dataset_id, version) / "snapshots" / f"{manifest_sha}.json"

    def _latest_path(self, dataset_id: str, version: str) -> Path:
        return self._version_dir(dataset_id, version) / "latest.json"

    def record(self, dataset_id: str, version: str, entries: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        if not entries:
            raise WorkbenchError("PROVENANCE_EMPTY", "沒有可記錄 provenance 的資料檔案", 422)
        files: list[dict[str, Any]] = []
        for entry in sorted(entries, key=lambda item: str(item.get("path") or "")):
            absolute = Path(str(entry.get("absolute_path") or ""))
            if not absolute.is_file():
                raise WorkbenchError("PROVENANCE_FILE_MISSING", f"資料檔案不存在：{entry.get('path')}", 404)
            files.append(
                {
                    "path": str(entry.get("path")),
                    "subject": str(entry.get("subject") or ""),
                    "suffix": str(entry.get("suffix") or absolute.suffix.lower()),
                    "sizeBytes": int(absolute.stat().st_size),
                    "sha256": sha256_file(absolute),
                }
            )
        content = {
            "schemaVersion": 1,
            "datasetId": dataset_id,
            "version": version,
            "files": files,
            "fileCount": len(files),
            "subjectCount": len({item["subject"] for item in files if item["subject"]}),
            "subjects": sorted({item["subject"] for item in files if item["subject"]}),
            "totalBytes": sum(item["sizeBytes"] for item in files),
            "classification": {"distribution": "local_only", "source_trust": "source_unverified"},
            "researchOnly": True,
        }
        manifest_sha = sha256_json(content)
        snapshot = {**content, "manifestSha256": manifest_sha, "createdAt": now_iso()}
        snapshot_path = self._snapshot_path(dataset_id, version, manifest_sha)
        latest_path = self._latest_path(dataset_id, version)
        with self._lock:
            snapshot_path.parent.mkdir(parents=True, exist_ok=True)
            if snapshot_path.exists():
                snapshot = self._read_snapshot(snapshot_path)
            else:
                self._write_snapshot(snapshot_path, snapshot)
            pointer = {"manifestSha256": manifest_sha, "snapshotFile": snapshot_path.name, "updatedAt": snapshot.get("createdAt")}
            if latest_path.exists():
                try:
                    existing_pointer = json.loads(latest_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError) as exc:
                    raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", "provenance latest 指標損壞", 409) from exc
                if existing_pointer.get("manifestSha256") != manifest_sha:
                    _atomic_write(latest_path, json.dumps(pointer, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
            else:
                _atomic_write(latest_path, json.dumps(pointer, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
            return copy.deepcopy(snapshot)

    def get_snapshot(self, dataset_id: str, version: str, manifest_sha: str) -> dict[str, Any] | None:
        if not isinstance(manifest_sha, str) or not _SHA256_RE.match(manifest_sha):
            raise WorkbenchError("VALIDATION_ERROR", "manifestSha256 必須是 64 位 hex", 400)
        path = self._snapshot_path(dataset_id, version, manifest_sha)
        if not path.is_file():
            return None
        return self._read_snapshot(path)

    def get_latest(self, dataset_id: str, version: str) -> dict[str, Any] | None:
        latest_path = self._latest_path(dataset_id, version)
        if not latest_path.is_file():
            return None
        try:
            pointer = json.loads(latest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", "provenance latest 指標損壞", 409) from exc
        manifest_sha = pointer.get("manifestSha256") if isinstance(pointer, dict) else None
        if not isinstance(manifest_sha, str) or not _SHA256_RE.match(manifest_sha):
            raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", "provenance latest 指標無效", 409)
        snapshot = self.get_snapshot(dataset_id, version, manifest_sha)
        if snapshot is None:
            raise WorkbenchError("PROVENANCE_INTEGRITY_FAILED", "provenance snapshot 缺失", 409)
        return snapshot

    def list_snapshots(self, dataset_id: str, version: str) -> list[dict[str, Any]]:
        directory = self._version_dir(dataset_id, version) / "snapshots"
        if not directory.is_dir():
            return []
        raw_dir = self._version_dir(dataset_id, version)
        snapshots: list[dict[str, Any]] = []
        for path in sorted(directory.glob("*.json")):
            try:
                resolved = path.resolve(strict=True)
                resolved.relative_to(raw_dir.resolve())
            except (OSError, ValueError):
                continue
            snapshots.append(self._read_snapshot(resolved))
        snapshots.sort(key=lambda item: (str(item.get("createdAt") or ""), str(item.get("manifestSha256") or "")))
        return snapshots

    def verify(self, dataset_id: str, version: str, entries: Sequence[Mapping[str, Any]] | None = None) -> dict[str, Any]:
        latest = self.get_latest(dataset_id, version)
        if latest is None:
            raise WorkbenchError("PROVENANCE_MISSING", "尚未記錄資料 provenance", 404)
        current_hashes: dict[str, str] = {}
        for entry in entries or []:
            absolute = Path(str(entry.get("absolute_path") or ""))
            if absolute.is_file():
                current_hashes[str(entry.get("path"))] = sha256_file(absolute)
        mismatches: list[dict[str, Any]] = []
        recorded = {str(item.get("path")): str(item.get("sha256")) for item in latest.get("files", [])}
        for path, digest in recorded.items():
            current = current_hashes.get(path)
            if current is None:
                if entries is not None:
                    mismatches.append({"path": path, "reason": "missing"})
            elif current != digest:
                mismatches.append({"path": path, "reason": "sha256_changed", "recorded": digest, "current": current})
        for path in current_hashes:
            if path not in recorded:
                mismatches.append({"path": path, "reason": "added"})
        verified = bool(entries is None) or not mismatches
        return {
            "datasetId": dataset_id,
            "version": version,
            "manifestSha256": latest["manifestSha256"],
            "snapshotIntact": True,
            "verified": verified,
            "mismatches": mismatches,
            "checkedAt": now_iso(),
        }


class HoldoutLockStore:
    """Write-once golden holdout subject lock bound to provenance."""

    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.root = self.data_root / "pytorch-workbench" / "automation" / "holdout"
        self._lock = threading.RLock()

    def _path(self, dataset_id: str, version: str) -> Path:
        safe_dataset = _safe_segment(dataset_id, "datasetId")
        safe_version = _safe_segment(version, "version")
        return self.root / safe_dataset / f"{safe_version}.json"

    def _read(self, path: Path) -> dict[str, Any]:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise WorkbenchError("HOLDOUT_LOCK_INTEGRITY_FAILED", f"holdout 鎖無法讀取：{path.name}", 409) from exc
        if not isinstance(payload, dict):
            raise WorkbenchError("HOLDOUT_LOCK_INTEGRITY_FAILED", "holdout 鎖格式無效", 409)
        stored = payload.get("lockSha256")
        content = {key: value for key, value in payload.items() if key not in {"lockSha256", "lockedAt"}}
        if not isinstance(stored, str) or stored != sha256_json(content):
            raise WorkbenchError("HOLDOUT_LOCK_INTEGRITY_FAILED", "holdout 鎖 hash 不符（完整性驗證失敗）", 409)
        return payload

    def lock(
        self,
        dataset_id: str,
        version: str,
        subjects: Sequence[str],
        *,
        provenance_sha256: str | None = None,
    ) -> dict[str, Any]:
        normalized = sorted(dict.fromkeys(str(item).strip() for item in subjects if str(item).strip()))
        if not normalized:
            raise WorkbenchError("HOLDOUT_LOCK_INVALID", "golden holdout 受試者清單不可為空", 400)
        if provenance_sha256 is not None and (
            not isinstance(provenance_sha256, str) or not _SHA256_RE.match(provenance_sha256)
        ):
            raise WorkbenchError("VALIDATION_ERROR", "provenanceSha256 必須是 64 位 hex", 400)
        content = {
            "schemaVersion": 1,
            "datasetId": dataset_id,
            "version": version,
            "subjectIds": normalized,
            "provenanceSha256": provenance_sha256,
            "purpose": "golden_holdout_final_evaluation_only",
            "researchOnly": True,
        }
        record = {**content, "lockSha256": sha256_json(content), "lockedAt": now_iso()}
        path = self._path(dataset_id, version)
        with self._lock:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists():
                existing = self._read(path)
                if existing.get("lockSha256") == record["lockSha256"]:
                    return copy.deepcopy(existing)
                raise WorkbenchError(
                    "HOLDOUT_LOCK_CONFLICT",
                    "golden holdout 已鎖定且與本次請求不同；不得變更保留受試者",
                    409,
                )
            serialized = json.dumps(record, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
            with path.open("x", encoding="utf-8") as handle:
                handle.write(serialized)
            try:
                path.chmod(0o444)
            except OSError:
                pass
            return copy.deepcopy(record)

    def get(self, dataset_id: str, version: str) -> dict[str, Any] | None:
        path = self._path(dataset_id, version)
        if not path.is_file():
            return None
        return self._read(path)

    def verify(self, dataset_id: str, version: str) -> dict[str, Any]:
        record = self.get(dataset_id, version)
        if record is None:
            raise WorkbenchError("HOLDOUT_LOCK_MISSING", "尚未鎖定 golden holdout", 404)
        return {"valid": True, "lock": record}


def ensure_no_holdout_usage(
    holdout: Mapping[str, Any] | None,
    used_subjects: Sequence[str],
    *,
    purpose: str,
) -> None:
    """Reject tuning/early-stopping/adaptation that overlaps the golden holdout."""
    if not holdout:
        return
    locked = {str(item) for item in holdout.get("subjectIds") or []}
    overlap = sorted(locked & {str(item) for item in used_subjects})
    if overlap:
        raise WorkbenchError(
            "HOLDOUT_LEAKAGE",
            f"{purpose} 不得使用 golden holdout 受試者：{', '.join(overlap)}",
            409,
        )


__all__ = [
    "DatasetProvenanceStore",
    "HoldoutLockStore",
    "canonical_json",
    "ensure_no_holdout_usage",
    "now_iso",
    "sha256_bytes",
    "sha256_file",
    "sha256_json",
    "sha256_text",
]
