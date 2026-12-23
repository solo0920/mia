"""RunManifest schema v1, environment provenance and classification inheritance."""

from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
import platform
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .errors import EegAnalysisError
from .recipe import (
    OPERATOR_CATALOG_VERSION,
    canonical_dumps,
    canonicalize_recipe,
    recipe_sha256,
)

MANIFEST_SCHEMA_VERSION = 1
MIN_MNE_VERSION = (1, 6)
MIN_NUMPY_VERSION = (1, 24)
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _parse_version(text: str) -> tuple[int, ...]:
    match = re.match(r"^(\d+(?:\.\d+)*)", text.strip())
    if not match:
        return ()
    return tuple(int(part) for part in match.group(1).split("."))


def _version_at_least(actual: str, minimum: tuple[int, ...]) -> bool:
    parsed = list(_parse_version(actual)[: len(minimum)])
    if len(parsed) < len(minimum):
        parsed.extend([0] * (len(minimum) - len(parsed)))
    return tuple(parsed) >= minimum


def _package_version(distribution: str) -> str | None:
    try:
        return importlib.metadata.version(distribution)
    except importlib.metadata.PackageNotFoundError:
        return None
    except Exception:
        return None


def collect_environment(app_version: str | None = None) -> dict[str, str]:
    """Collect required runtime versions without importing Matplotlib."""
    env = {
        "python": platform.python_version(),
        "mne": _package_version("mne") or "",
        "numpy": _package_version("numpy") or "",
        "scipy": _package_version("scipy") or "",
        "matplotlib": _package_version("matplotlib") or "",
        "platform": platform.platform(),
        "app_version": app_version or os.environ.get("MIA_APP_VERSION", "") or "",
    }
    return env


def validate_environment(environment: Any) -> dict[str, str]:
    if not isinstance(environment, dict):
        raise EegAnalysisError("INVALID_ENVIRONMENT", "environment 必須是物件")
    required = (
        "python",
        "mne",
        "numpy",
        "scipy",
        "matplotlib",
        "platform",
        "app_version",
    )
    missing = [key for key in required if not isinstance(environment.get(key), str) or environment.get(key, "").strip() == ""]
    if missing:
        raise EegAnalysisError(
            "ENVIRONMENT_MISSING",
            f"缺少必要環境版本資訊：{', '.join(missing)}",
            {"missing": missing},
        )
    unknown = sorted(set(environment.keys()) - set(required))
    if unknown:
        raise EegAnalysisError("INVALID_MANIFEST", f"environment 含未知欄位：{unknown[0]}")
    env = {key: str(environment[key]) for key in required}
    if not _version_at_least(env["mne"], MIN_MNE_VERSION):
        raise EegAnalysisError(
            "UNSUPPORTED_ENVIRONMENT",
            f"需要 MNE>={MIN_MNE_VERSION[0]}.{MIN_MNE_VERSION[1]}（目前 {env['mne']}）",
        )
    if not _version_at_least(env["numpy"], MIN_NUMPY_VERSION):
        raise EegAnalysisError(
            "UNSUPPORTED_ENVIRONMENT",
            f"需要 NumPy>={MIN_NUMPY_VERSION[0]}.{MIN_NUMPY_VERSION[1]}（目前 {env['numpy']}）",
        )
    return env


def annotation_summary(annotations: Any) -> dict[str, Any]:
    """Build a normalized, non-PHI summary of annotations.

    The free-text descriptions are hashed (never stored) and the summary only
    records the count plus a deterministic SHA-256 digest.
    """
    items: list[dict[str, Any]] = []
    if annotations is not None:
        onsets = getattr(annotations, "onset", None)
        durations = getattr(annotations, "duration", None)
        descriptions = getattr(annotations, "description", None)
        if onsets is not None and durations is not None and descriptions is not None:
            for onset, duration, description in zip(onsets, durations, descriptions):
                items.append(
                    {
                        "onset": round(float(onset), 9),
                        "duration": round(float(duration), 9),
                        "description": _nfc(str(description)),
                    }
                )
        elif isinstance(annotations, (list, tuple)):
            for entry in annotations:
                if isinstance(entry, dict):
                    items.append(
                        {
                            "onset": round(float(entry.get("onset", 0.0)), 9),
                            "duration": round(float(entry.get("duration", 0.0)), 9),
                            "description": _nfc(str(entry.get("description", ""))),
                        }
                    )
                else:
                    items.append(
                        {
                            "onset": round(float(getattr(entry, "onset", 0.0)), 9),
                            "duration": round(float(getattr(entry, "duration", 0.0)), 9),
                            "description": _nfc(str(getattr(entry, "description", ""))),
                        }
                    )
    digest = hashlib.sha256(canonical_dumps(items).encode("utf-8")).hexdigest()
    return {"count": len(items), "sha256": digest}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _is_safe_relative_path(value: Any) -> bool:
    if not isinstance(value, str) or value.strip() == "" or value.startswith("/"):
        return False
    normalized = value.replace("\\", "/")
    if normalized != value:
        return False
    parts = normalized.split("/")
    return all(part not in ("", ".", "..") for part in parts)


def local_classification() -> dict[str, Any]:
    """Most restrictive default classification for an ungoverned local file."""
    return {
        "source_trust": "source_unverified",
        "privacy_classification": "source_unverified",
        "distribution": "local_only",
        "remote_transfer_allowed": False,
        "redistribution_allowed": False,
        "approved_for": None,
        "license_id": None,
        "manifest_sha256": None,
        "approval_sha256": None,
    }


def _provenance_for_local(
    input_spec: dict[str, Any],
    file_path: Path,
    actual_sha256: str,
) -> dict[str, Any]:
    if actual_sha256 != input_spec["sha256"]:
        raise EegAnalysisError(
            "INPUT_SHA256_MISMATCH",
            "來源檔案 SHA-256 與 Recipe input.sha256 不符",
        )
    classification = local_classification()
    provenance = {
        "kind": "local-file",
        "source_ref": Path(file_path).name,
        "sha256": actual_sha256,
        "format": input_spec["format"],
        "classification": classification,
    }
    for key in ("dataset_id", "dataset_version", "relative_path"):
        if key in input_spec and input_spec[key] is not None:
            provenance[key] = input_spec[key]
    return provenance


def _provenance_for_governance(
    input_spec: dict[str, Any],
    *,
    workspace_root: Path | str,
    data_root: Path | str | None,
    action: str = "training",
) -> dict[str, Any]:
    from backend.governance import GovernanceError, GovernanceService, load_approval, load_manifest
    from backend.governance.checksum import sha256_file as governance_sha256_file

    dataset_id = input_spec.get("dataset_id")
    version = input_spec.get("dataset_version")
    relative_path = input_spec.get("relative_path")
    if not (
        isinstance(dataset_id, str)
        and _SAFE_SEGMENT_RE.match(dataset_id)
        and isinstance(version, str)
        and _SAFE_SEGMENT_RE.match(version)
        and _is_safe_relative_path(relative_path)
    ):
        raise EegAnalysisError(
            "GOVERNANCE_PROVENANCE_REQUIRED",
            "已治理來源 Recipe 必須包含 dataset_id、dataset_version 與 relative_path",
        )
    service = GovernanceService(workspace_root, data_root)
    try:
        read_result = service.read_for_use(dataset_id, version, action=action)
    except GovernanceError as exc:
        code = exc.code
        if code not in ("GATE_DENIED", "PROVENANCE_MISMATCH", "CHECKSUM_MISMATCH", "MANIFEST_HASH_MISMATCH"):
            code = "GATE_DENIED"
        raise EegAnalysisError(code, exc.message) from exc
    except Exception as exc:
        raise EegAnalysisError("GATE_DENIED", f"治理驗證失敗：{sanitize_text(str(exc))}") from exc

    files = {item["path"]: item for item in read_result.get("files", []) if isinstance(item, dict)}
    locked = files.get(relative_path)
    if locked is None:
        raise EegAnalysisError(
            "PROVENANCE_MISMATCH",
            "來源檔案不在治理 lockfile 驗證清單中",
        )
    locked_sha = locked.get("sha256", locked.get("actual_sha256"))
    if locked_sha != input_spec["sha256"]:
        raise EegAnalysisError(
            "PROVENANCE_MISMATCH",
            "來源檔案 SHA-256 與治理紀錄不符",
        )
    raw_path = service.storage.safe_under(service.storage.raw_dir(dataset_id, version), relative_path)
    if not raw_path.is_file() or raw_path.is_symlink():
        raise EegAnalysisError("PROVENANCE_MISMATCH", "找不到已驗證的來源檔案")
    actual_sha = governance_sha256_file(raw_path)
    if actual_sha != input_spec["sha256"]:
        raise EegAnalysisError(
            "PROVENANCE_MISMATCH",
            "來源檔案 SHA-256 與治理紀錄不符",
        )
    loaded_manifest = load_manifest(Path(workspace_root), dataset_id, version)
    loaded_approval = load_approval(Path(workspace_root), dataset_id, version)
    manifest = loaded_manifest.manifest
    approval = loaded_approval.approval
    license_info = manifest.get("license") or {}
    approved_for = dict(approval.get("approved_for") or {})
    tier = str(manifest.get("tier") or "T1")
    # Derived outputs never become a newly approved/redistributable dataset.
    source_trust = "governance_verified"
    classification = {
        "source_trust": source_trust,
        "privacy_classification": tier,
        "distribution": "local_only",
        "remote_transfer_allowed": False,
        "redistribution_allowed": False,
        "approved_for": approved_for,
        "license_id": license_info.get("id"),
        "manifest_sha256": loaded_manifest.manifest_sha256,
        "approval_sha256": loaded_approval.raw_sha256,
        "dataset_id": dataset_id,
        "dataset_version": version,
    }
    provenance = {
        "kind": "governance-dataset",
        "source_ref": f"{dataset_id}@{version}:{relative_path}",
        "dataset_id": dataset_id,
        "dataset_version": version,
        "relative_path": relative_path,
        "sha256": actual_sha,
        "format": input_spec["format"],
        "manifest_sha256": loaded_manifest.manifest_sha256,
        "approval_sha256": loaded_approval.raw_sha256,
        "license_id": license_info.get("id"),
        "license_url": license_info.get("url"),
        "tier": tier,
        "approved_for": approved_for,
        "classification": classification,
    }
    return provenance


def resolve_input_provenance(
    input_spec: dict[str, Any],
    *,
    file_path: Path | str,
    workspace_root: Path | str | None = None,
    data_root: Path | str | None = None,
    action: str = "training",
) -> dict[str, Any]:
    """Validate source provenance and return sanitized provenance metadata.

    Already-governed datasets go through the existing GovernanceService gates,
    manifest/approval/license/lockfile and SHA-256 verification. Local files
    are SHA-256 verified and tagged with the most restrictive classification.
    """
    path = Path(file_path)
    if not path.is_file():
        raise EegAnalysisError("INPUT_NOT_FOUND", "找不到來源檔案")
    kind = input_spec.get("kind")
    if kind == "governance-dataset" or (
        kind is None and input_spec.get("dataset_id") and input_spec.get("dataset_version")
    ):
        workspace = Path(workspace_root) if workspace_root is not None else Path.cwd()
        provenance = _provenance_for_governance(
            input_spec,
            workspace_root=workspace,
            data_root=data_root,
            action=action,
        )
        # Resolve the canonical raw file path separately in the caller.
        return provenance
    if kind not in (None, "local-file"):
        raise EegAnalysisError("INVALID_RECIPE", "input.kind 無效")
    actual_sha = sha256_file(path)
    return _provenance_for_local(input_spec, path, actual_sha)


def classify_from_provenance(provenance: dict[str, Any]) -> dict[str, Any]:
    classification = provenance.get("classification")
    if isinstance(classification, dict):
        return dict(classification)
    return local_classification()


def sanitize_text(text: Any, *, max_length: int = 300) -> str:
    """Remove absolute paths and secrets-like content from log/error text."""
    value = str(text)
    value = re.sub(r"(?:[A-Za-z]:\\[^\s'\"]+)|(?:/(?:Users|home|private|tmp|var|opt|Volumes)/[^\s'\"]+)", "<path>", value)
    value = re.sub(r"(?i)(token|password|secret|authorization)\s*[:=]\s*\S+", r"\1=<redacted>", value)
    value = re.sub(r"(?i)(annotations?)\s*[:=]\s*\S+", r"\1=<redacted>", value)
    lines = [line.strip() for line in value.replace("\r", "\n").split("\n") if line.strip()]
    first = lines[0] if lines else ""
    if len(first) > max_length:
        return first[: max_length - 1] + "…"
    return first


def sanitize_error(error: Any) -> dict[str, Any]:
    if isinstance(error, EegAnalysisError):
        return {"code": error.code, "message": sanitize_text(error.message)}
    if isinstance(error, dict):
        code = str(error.get("code") or "ANALYSIS_ERROR")
        return {"code": code, "message": sanitize_text(error.get("message") or code)}
    return {"code": "ANALYSIS_ERROR", "message": sanitize_text(str(error) or "分析失敗")}


def build_artifact_entry(
    *,
    role: str,
    relative_path: str,
    fmt: str,
    path: Path | None = None,
    size_bytes: int | None = None,
    sha256: str | None = None,
) -> dict[str, Any]:
    if path is not None:
        size_bytes = Path(path).stat().st_size
        sha256 = sha256_file(Path(path))
    if not isinstance(role, str) or role.strip() == "":
        raise EegAnalysisError("INVALID_MANIFEST", "artifact role 不可為空")
    if not _is_safe_relative_path(relative_path):
        raise EegAnalysisError("INVALID_MANIFEST", "artifact relative_path 無效")
    if not isinstance(size_bytes, int) or size_bytes < 0:
        raise EegAnalysisError("INVALID_MANIFEST", "artifact size_bytes 無效")
    if not isinstance(sha256, str) or not _SHA256_RE.match(sha256):
        raise EegAnalysisError("INVALID_MANIFEST", "artifact sha256 無效")
    return {
        "role": role,
        "relative_path": relative_path,
        "format": fmt,
        "size_bytes": size_bytes,
        "sha256": sha256,
    }


_MANIFEST_FIELDS = {
    "schema_version",
    "run_id",
    "job_id",
    "kind",
    "status",
    "created_at",
    "started_at",
    "finished_at",
    "recipe",
    "recipe_sha256",
    "operator_catalog_version",
    "input",
    "environment",
    "steps",
    "excluded_channels",
    "channels",
    "annotations_summary",
    "artifacts",
    "metrics",
    "error",
    "classification",
    "provenance",
}


def _validate_manifest_input(value: Any) -> None:
    if not isinstance(value, dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest input 必須是物件")
    if not isinstance(value.get("sha256"), str) or not _SHA256_RE.match(value["sha256"]):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest input.sha256 無效")
    if not isinstance(value.get("format"), str) or value["format"].strip() == "":
        raise EegAnalysisError("INVALID_MANIFEST", "manifest input.format 必要")
    classification = value.get("classification")
    if not isinstance(classification, dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest input.classification 必要")
    for required in (
        "source_trust",
        "privacy_classification",
        "distribution",
        "remote_transfer_allowed",
        "redistribution_allowed",
    ):
        if required not in classification:
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest classification 缺少 {required}")
    if classification.get("distribution") == "local_only":
        if classification.get("remote_transfer_allowed") is not False:
            raise EegAnalysisError("INVALID_MANIFEST", "local_only 不可允許遠端傳輸")
        if classification.get("redistribution_allowed") is not False:
            raise EegAnalysisError("INVALID_MANIFEST", "local_only 不可允許再散布")


def validate_run_manifest(manifest: Any) -> dict[str, Any]:
    if not isinstance(manifest, dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest 必須是 JSON 物件")
    unknown = sorted(set(manifest.keys()) - _MANIFEST_FIELDS)
    if unknown:
        raise EegAnalysisError("UNKNOWN_FIELD", f"manifest 含未知欄位：{unknown[0]}")
    missing = sorted(_MANIFEST_FIELDS - set(manifest.keys()))
    if missing:
        raise EegAnalysisError(
            "INVALID_MANIFEST",
            f"manifest 缺少必要欄位：{', '.join(missing)}",
            {"missing": missing},
        )
    if manifest.get("schema_version") != MANIFEST_SCHEMA_VERSION:
        raise EegAnalysisError("UNSUPPORTED_MANIFEST_VERSION", "manifest schema_version 必須是 1")
    for key in ("run_id", "job_id", "created_at", "started_at", "finished_at"):
        if not isinstance(manifest.get(key), str) or manifest[key].strip() == "":
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest {key} 無效")
    if manifest.get("kind") != "run":
        raise EegAnalysisError("INVALID_MANIFEST", "manifest kind 必須是 run")
    status = manifest.get("status")
    if status not in ("completed", "failed"):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest status 無效")
    if manifest.get("operator_catalog_version") not in (OPERATOR_CATALOG_VERSION, "eeg-analysis-foundation-2"):
        raise EegAnalysisError("INVALID_MANIFEST", "operator_catalog_version 不符")
    recipe = manifest.get("recipe")
    try:
        canonical = canonicalize_recipe(recipe)
    except EegAnalysisError as exc:
        raise EegAnalysisError("INVALID_MANIFEST", f"manifest recipe 無效：{exc.message}") from exc
    expected_hash = recipe_sha256(canonical)
    if manifest.get("recipe_sha256") != expected_hash:
        raise EegAnalysisError("RECIPE_HASH_MISMATCH", "manifest recipe_sha256 與 canonical recipe 不符")
    _validate_manifest_input(manifest.get("input"))
    validate_environment(manifest.get("environment"))
    steps = manifest.get("steps")
    if not isinstance(steps, list) or len(steps) != len(canonical["steps"]):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest steps 與 recipe 不符")
    for index, (step, canonical_step) in enumerate(zip(steps, canonical["steps"])):
        if not isinstance(step, dict):
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest steps[{index}] 無效")
        if (
            step.get("id") != canonical_step["id"]
            or step.get("op") != canonical_step["op"]
            or step.get("op_version") != canonical_step["op_version"]
            or step.get("params") != canonical_step["params"]
        ):
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest steps[{index}] 與 recipe 不符")
        for key in ("resolved_params", "duration_ms", "warnings"):
            if key not in step:
                raise EegAnalysisError("INVALID_MANIFEST", f"manifest steps[{index}] 缺少 {key}")
    if manifest.get("excluded_channels") != canonical["excluded_channels"]:
        raise EegAnalysisError("INVALID_MANIFEST", "manifest excluded_channels 與 recipe 不符")
    channels = manifest.get("channels")
    if not isinstance(channels, dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest channels 必須是物件")
    for key in ("participating", "excluded", "ignored"):
        if not isinstance(channels.get(key), list) or not all(isinstance(x, str) for x in channels[key]):
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest channels.{key} 無效")
    annotations = manifest.get("annotations_summary")
    if not isinstance(annotations, dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest annotations_summary 必須是物件")
    if not isinstance(annotations.get("count"), int) or annotations["count"] < 0:
        raise EegAnalysisError("INVALID_MANIFEST", "annotations_summary.count 無效")
    if not isinstance(annotations.get("sha256"), str) or not _SHA256_RE.match(annotations["sha256"]):
        raise EegAnalysisError("INVALID_MANIFEST", "annotations_summary.sha256 無效")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest artifacts 必須是陣列")
    if status == "completed":
        if len(artifacts) == 0:
            raise EegAnalysisError("INVALID_MANIFEST", "completed manifest 需要 artifacts")
        if manifest.get("error") is not None:
            raise EegAnalysisError("INVALID_MANIFEST", "completed manifest error 必須為 null")
    roles_seen: set[str] = set()
    for index, artifact in enumerate(artifacts):
        if not isinstance(artifact, dict):
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] 無效")
        if set(artifact.keys()) != {"role", "relative_path", "format", "size_bytes", "sha256"}:
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] 欄位不符")
        if not isinstance(artifact["role"], str) or artifact["role"] in roles_seen:
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] role 無效")
        roles_seen.add(artifact["role"])
        if not _is_safe_relative_path(artifact["relative_path"]):
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] relative_path 無效")
        if not isinstance(artifact["format"], str) or artifact["format"] == "":
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] format 無效")
        if not isinstance(artifact["size_bytes"], int) or isinstance(artifact["size_bytes"], bool) or artifact["size_bytes"] < 0:
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] size_bytes 無效")
        if not isinstance(artifact["sha256"], str) or not _SHA256_RE.match(artifact["sha256"]):
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest artifacts[{index}] sha256 無效")
    metrics = manifest.get("metrics")
    if not isinstance(metrics, dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest metrics 必須是物件")
    for key in ("samples", "channels", "sfreq", "duration_seconds", "processing_seconds"):
        if key not in metrics:
            raise EegAnalysisError("INVALID_MANIFEST", f"manifest metrics 缺少 {key}")
    error = manifest.get("error")
    if error is not None:
        if not isinstance(error, dict) or not isinstance(error.get("code"), str) or not isinstance(error.get("message"), str):
            raise EegAnalysisError("INVALID_MANIFEST", "manifest error 必須含 code/message")
    if not isinstance(manifest.get("classification"), dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest classification 必須是物件")
    if not isinstance(manifest.get("provenance"), dict):
        raise EegAnalysisError("INVALID_MANIFEST", "manifest provenance 必須是物件")
    return manifest


def build_run_manifest(
    *,
    run_id: str,
    job_id: str,
    recipe: Any,
    provenance: dict[str, Any],
    environment: dict[str, str] | None = None,
    app_version: str | None = None,
    steps: Iterable[dict[str, Any]] | None = None,
    channels: dict[str, list[str]] | None = None,
    annotations: Any = None,
    annotations_summary: dict[str, Any] | None = None,
    artifacts: list[dict[str, Any]] | None = None,
    metrics: dict[str, Any] | None = None,
    status: str = "completed",
    error: Any = None,
    created_at: str | None = None,
    started_at: str | None = None,
    finished_at: str | None = None,
) -> dict[str, Any]:
    canonical = canonicalize_recipe(recipe)
    canonical_hash = recipe_sha256(canonical)
    env = environment if environment is not None else collect_environment(app_version)
    env = validate_environment(env)
    classification = classify_from_provenance(provenance)
    input_section = {
        "sha256": provenance["sha256"],
        "format": provenance["format"],
        "kind": provenance.get("kind", "local-file"),
        "source_ref": provenance.get("source_ref"),
        "classification": classification,
    }
    for key in ("dataset_id", "dataset_version", "relative_path", "manifest_sha256", "approval_sha256", "license_id"):
        if provenance.get(key) is not None:
            input_section[key] = provenance[key]
    if "dataset_id" in provenance:
        input_section["dataset_id"] = provenance["dataset_id"]
    if "dataset_version" in provenance:
        input_section["dataset_version"] = provenance["dataset_version"]
    summary = annotations_summary if annotations_summary is not None else annotation_summary(annotations)
    now = _utc_now()
    step_list = list(steps) if steps is not None else []
    if not step_list:
        step_list = [
            {
                "id": step["id"],
                "op": step["op"],
                "op_version": step["op_version"],
                "params": step["params"],
                "resolved_params": {},
                "duration_ms": 0.0,
                "warnings": [],
            }
            for step in canonical["steps"]
        ]
    channel_lists = channels or {"participating": [], "excluded": list(canonical["excluded_channels"]), "ignored": []}
    manifest = {
        "schema_version": MANIFEST_SCHEMA_VERSION,
        "run_id": run_id,
        "job_id": job_id,
        "kind": "run",
        "status": status,
        "created_at": created_at or now,
        "started_at": started_at or now,
        "finished_at": finished_at or now,
        "recipe": canonical,
        "recipe_sha256": canonical_hash,
        "operator_catalog_version": canonical["operator_catalog_version"],
        "input": input_section,
        "environment": env,
        "steps": step_list,
        "excluded_channels": canonical["excluded_channels"],
        "channels": {
            "participating": list(channel_lists.get("participating", [])),
            "excluded": list(channel_lists.get("excluded", [])),
            "ignored": list(channel_lists.get("ignored", [])),
        },
        "annotations_summary": summary,
        "artifacts": artifacts or [],
        "metrics": metrics
        or {
            "samples": 0,
            "channels": 0,
            "sfreq": 0.0,
            "duration_seconds": 0.0,
            "processing_seconds": 0.0,
        },
        "error": sanitize_error(error) if error is not None else None,
        "classification": classification,
        "provenance": provenance,
    }
    return validate_run_manifest(manifest)


def manifest_sha256(manifest: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_dumps(manifest).encode("utf-8")).hexdigest()


def audit_payload(
    *,
    job_id: str,
    run_id: str | None = None,
    recipe_sha256_value: str | None = None,
    input_sha256: str | None = None,
    status: str | None = None,
    reason: str | None = None,
    duration_ms: float | None = None,
    manifest_sha256_value: str | None = None,
    artifacts: list[dict[str, Any]] | None = None,
    recovered: bool | None = None,
) -> dict[str, Any]:
    """Build an audit payload containing only whitelisted, non-PHI fields."""
    payload: dict[str, Any] = {"job_id": job_id}
    if run_id is not None:
        payload["run_id"] = run_id
    if recipe_sha256_value is not None:
        payload["recipe_sha256"] = recipe_sha256_value
    if input_sha256 is not None:
        payload["input_sha256"] = input_sha256
    if status is not None:
        payload["status"] = status
    if reason is not None:
        payload["reason"] = reason
    if duration_ms is not None:
        payload["duration_ms"] = duration_ms
    if manifest_sha256_value is not None:
        payload["manifest_sha256"] = manifest_sha256_value
    if artifacts is not None:
        payload["artifacts"] = [
            {
                "role": item.get("role"),
                "size_bytes": item.get("size_bytes"),
                "sha256": item.get("sha256"),
            }
            for item in artifacts
            if isinstance(item, dict)
        ]
    if recovered is not None:
        payload["recovered"] = recovered
    return payload

# Common aliases for external callers.
validate_manifest = validate_run_manifest
get_environment = collect_environment
