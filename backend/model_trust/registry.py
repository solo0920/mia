"""Immutable local artifact registry (research/governance).

Artifacts are metadata records binding exported model files to their SHA-256,
training job, source/checkpoint/preprocessing contract hashes and restricted
local-only classification. Records are write-once JSON files with a canonical
hash that is verified on every read.
"""

from __future__ import annotations

import copy
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from backend.preprocessing_contract import parse_json_strict, sha256_canonical

from .errors import ModelTrustError

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_ALLOWED_FORMATS = {"onnx", "torchscript", "checkpoint", "model_source", "parquet", "other"}


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class ArtifactRegistry:
    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.dir = self.data_root / "model-registry" / "artifacts"
        self._lock = threading.RLock()

    def _record_path(self, sha256: str) -> Path:
        return self.dir / f"artifact-{sha256}.json"

    def register(self, payload: Mapping[str, Any], *, registered_by: str | None = None) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise ModelTrustError("INVALID_ARTIFACT", "artifact 註冊內容必須是物件", status_code=400)
        sha = payload.get("sha256")
        if not isinstance(sha, str) or not _SHA256_RE.match(sha):
            raise ModelTrustError("INVALID_ARTIFACT", "sha256 必須是 64 位小寫 hex", status_code=400)
        fmt = str(payload.get("format") or "").strip().lower()
        if fmt not in _ALLOWED_FORMATS:
            raise ModelTrustError("ARTIFACT_FORMAT_INVALID", f"不支援的 artifact format：{fmt}", status_code=400)
        size = payload.get("sizeBytes", 0)
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            raise ModelTrustError("INVALID_ARTIFACT", "sizeBytes 必須是非負整數", status_code=400)
        for field in ("contractSha256", "checkpointSha256"):
            value = payload.get(field)
            if value is not None and (not isinstance(value, str) or not _SHA256_RE.match(value)):
                raise ModelTrustError("INVALID_ARTIFACT", f"{field} 必須是 64 位 hex", status_code=400)
        actor = str(registered_by or payload.get("registeredBy") or "").strip()
        if not actor or len(actor) > 128:
            raise ModelTrustError("ACTOR_REQUIRED", "artifact 註冊需要 registeredBy（最多 128 字元）", status_code=400)
        job_id = payload.get("jobId")
        if job_id is not None and (not isinstance(job_id, str) or not _SAFE_ID_RE.match(job_id)):
            raise ModelTrustError("INVALID_ARTIFACT", "jobId 無效", status_code=400)
        model_id = payload.get("modelId")
        if model_id is not None and (not isinstance(model_id, str) or not _SAFE_ID_RE.match(model_id)):
            raise ModelTrustError("INVALID_ARTIFACT", "modelId 無效", status_code=400)
        version = payload.get("version")
        if version is not None and (not isinstance(version, str) or len(version) > 64):
            raise ModelTrustError("INVALID_ARTIFACT", "version 無效", status_code=400)
        note = payload.get("note")
        if note is not None:
            if not isinstance(note, str) or len(note) > 1000:
                raise ModelTrustError("INVALID_ARTIFACT", "note 必須是最多 1000 字元字串", status_code=400)
        artifact_type = str(payload.get("artifactType") or "model_artifact")
        if artifact_type not in {"model_artifact", "checkpoint", "recording", "report"}:
            raise ModelTrustError("ARTIFACT_TYPE_INVALID", "artifactType 無效", status_code=400)
        record = {
            "schema_version": 1,
            "registry_version": "artifact-registry-1",
            "artifact_id": f"ART-{sha[:12]}",
            "artifact_type": artifact_type,
            "format": fmt,
            "sha256": sha,
            "sizeBytes": size,
            "jobId": job_id,
            "modelId": model_id,
            "version": version,
            "contractSha256": payload.get("contractSha256"),
            "checkpointSha256": payload.get("checkpointSha256"),
            "registeredBy": actor,
            "note": note,
            "classification": {
                "source_trust": "source_unverified",
                "privacy_classification": "restricted_governance"
                if artifact_type in {"model_artifact", "checkpoint"}
                else "source_unverified",
                "distribution": "local_only",
                "remote_transfer_allowed": False,
                "redistribution_allowed": False,
            },
            "research_only": True,
            "non_clinical_disclaimer": "研究用途，非臨床診斷；不得作為臨床部署或醫療器材聲稱。",
            "created_at": _now(),
        }
        record["record_sha256"] = sha256_canonical(record)
        path = self._record_path(sha)
        with self._lock:
            self.dir.mkdir(parents=True, exist_ok=True)
            if path.exists():
                existing = self._read_record(path)
                # Idempotent by content hash; reject conflicting metadata.
                comparable = {key: existing.get(key) for key in ("format", "sizeBytes", "jobId", "modelId", "version", "contractSha256", "checkpointSha256")}
                incoming = {key: record.get(key) for key in comparable}
                if comparable != incoming:
                    raise ModelTrustError("ARTIFACT_CONFLICT", "相同 SHA-256 的 artifact 已存在但 metadata 不一致", status_code=409)
                return existing
            text = __import__("json").dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            try:
                with path.open("x", encoding="utf-8") as handle:
                    handle.write(text)
                try:
                    path.chmod(0o444)
                except OSError:
                    pass
            except FileExistsError as exc:
                raise ModelTrustError("ARTIFACT_CONFLICT", "artifact 已存在", status_code=409) from exc
            return copy.deepcopy(record)

    def _read_record(self, path: Path) -> dict[str, Any]:
        try:
            payload = parse_json_strict(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ModelTrustError("ARTIFACT_INTEGRITY_FAILED", f"artifact 紀錄無法讀取：{path.name}", status_code=409) from exc
        if not isinstance(payload, dict):
            raise ModelTrustError("ARTIFACT_INTEGRITY_FAILED", "artifact 紀錄格式無效", status_code=409)
        stored = payload.get("record_sha256")
        without = {key: value for key, value in payload.items() if key != "record_sha256"}
        if not isinstance(stored, str) or stored != sha256_canonical(without):
            raise ModelTrustError("ARTIFACT_INTEGRITY_FAILED", "artifact 紀錄 hash 不符（不可變性驗證失敗）", status_code=409)
        return copy.deepcopy(payload)

    def get_artifact(self, artifact_id_or_sha: str) -> dict[str, Any]:
        if not isinstance(artifact_id_or_sha, str):
            raise ModelTrustError("ARTIFACT_NOT_FOUND", "找不到 artifact", status_code=404)
        sha = artifact_id_or_sha.removeprefix("ART-")
        matches = [p for p in self.dir.glob("artifact-*.json")] if self.dir.is_dir() else []
        for path in matches:
            if path.name == f"artifact-{sha}.json" or path.stem.endswith(sha):
                return self._read_record(path)
        raise ModelTrustError("ARTIFACT_NOT_FOUND", f"找不到 artifact：{artifact_id_or_sha}", status_code=404)

    def list_artifacts(self) -> list[dict[str, Any]]:
        with self._lock:
            if not self.dir.is_dir():
                return []
            records = []
            for path in sorted(self.dir.glob("artifact-*.json")):
                if path.is_file() and not path.is_symlink():
                    records.append(self._read_record(path))
            records.sort(key=lambda item: (str(item.get("created_at") or ""), str(item.get("artifact_id") or "")), reverse=True)
            return records

    def count(self) -> int:
        try:
            return len(self.list_artifacts())
        except Exception:
            return 0
