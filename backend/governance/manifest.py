"""Dataset manifest and approval loading / validation."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .checksum import is_sha256_hex, sha256_bytes
from .errors import GovernanceError

_SAFE_SEGMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_MODALITIES = {"dicom", "eeg", "synthetic", "mixed"}
_TIERS = {"T0", "T1", "T2", "T3"}
_ACTIONS = ("download", "training", "demo", "redistribution", "remote_transfer")
_MANIFEST_KEYS = {
    "schema_version",
    "dataset_id",
    "version",
    "title",
    "modality",
    "tier",
    "source",
    "license",
    "license_verified",
    "generator",
    "entries",
    "citation",
    "attribution",
    "notes",
    "dua",
    "snapshot",
    "collection",
    "derivation",
}
_DERIVATION_ROLES = {"waveform": "1.2.840.10008.5.1.4.1.1.9.7.1", "preview": "1.2.840.10008.5.1.4.1.1.7.2"}
_UID_PATTERN = re.compile(r"^[0-9]+(?:\.[0-9]+)*$")
_APPROVAL_KEYS = {
    "schema_version",
    "manifest_sha256",
    "license_snapshot_sha256",
    "approved_for",
    "reviewed_at",
    "review_note",
    "privacy_reviews",
}


def is_safe_segment(value: object) -> bool:
    return isinstance(value, str) and bool(_SAFE_SEGMENT.match(value)) and value not in (".", "..")


def is_safe_relative_path(value: object) -> bool:
    if not isinstance(value, str) or value.strip() == "" or value.startswith("/"):
        return False
    normalized = value.replace("\\", "/")
    if normalized != value:
        return False
    parts = normalized.split("/")
    return all(part not in ("", ".", "..") for part in parts)


def _require(condition: bool, errors: list[str], message: str) -> None:
    if not condition:
        errors.append(message)


def validate_manifest(data: object, *, dataset_id: str | None = None, version: str | None = None) -> dict[str, Any]:
    errors: list[str] = []
    _require(isinstance(data, dict), errors, "manifest must be an object")
    if not isinstance(data, dict):
        raise GovernanceError("INVALID_MANIFEST", "; ".join(errors))
    unknown = sorted(set(data.keys()) - _MANIFEST_KEYS)
    _require(not unknown, errors, f"unknown manifest fields: {', '.join(unknown)}")
    _require(data.get("schema_version") == 1, errors, "schema_version must be 1")
    if dataset_id is not None:
        _require(data.get("dataset_id") == dataset_id, errors, "dataset_id mismatch")
    _require(is_safe_segment(data.get("dataset_id")), errors, "invalid dataset_id")
    if version is not None:
        _require(data.get("version") == version, errors, "version mismatch")
    _require(is_safe_segment(data.get("version")), errors, "invalid version")
    _require(isinstance(data.get("title"), str) and data["title"].strip() != "", errors, "title required")
    _require(data.get("modality") in _MODALITIES, errors, "invalid modality")
    _require(data.get("tier") in _TIERS, errors, "invalid tier")
    source = data.get("source")
    _require(isinstance(source, dict), errors, "source must be an object")
    if isinstance(source, dict):
        _require(isinstance(source.get("name"), str) and source["name"].strip() != "", errors, "source.name required")
        _require(isinstance(source.get("url"), str) and source["url"].strip() != "", errors, "source.url required")
        _require(
            source.get("doi") is None or isinstance(source.get("doi"), str),
            errors,
            "source.doi must be string or null",
        )
    license_info = data.get("license")
    _require(isinstance(license_info, dict), errors, "license must be an object")
    if isinstance(license_info, dict):
        _require(
            isinstance(license_info.get("id"), str) and license_info["id"].strip() != "",
            errors,
            "license.id required",
        )
        _require(isinstance(license_info.get("url"), str), errors, "license.url required")
        _require(is_safe_relative_path(license_info.get("snapshot_path")), errors, "invalid license.snapshot_path")
        _require(is_sha256_hex(license_info.get("snapshot_sha256")), errors, "invalid license.snapshot_sha256")
        _require(
            isinstance(license_info.get("captured_at"), str) and license_info["captured_at"].strip() != "",
            errors,
            "license.captured_at required",
        )
    _require(isinstance(data.get("license_verified"), bool), errors, "license_verified must be boolean")
    for optional_text_key in ("citation", "attribution", "notes", "collection"):
        value = data.get(optional_text_key)
        _require(value is None or isinstance(value, str), errors, f"{optional_text_key} must be string or null")
    dua = data.get("dua")
    if dua is not None:
        _require(isinstance(dua, dict), errors, "dua must be an object")
        if isinstance(dua, dict):
            _require(set(dua.keys()) <= {"required", "notes"}, errors, "dua has unknown fields")
            _require(isinstance(dua.get("required"), bool), errors, "dua.required must be boolean")
            _require(dua.get("notes") is None or isinstance(dua.get("notes"), str), errors, "dua.notes must be string")
    snapshot = data.get("snapshot")
    if snapshot is not None:
        _require(isinstance(snapshot, dict), errors, "snapshot must be an object")
        if isinstance(snapshot, dict):
            _require(set(snapshot.keys()) <= {"id", "captured_at", "url"}, errors, "snapshot has unknown fields")
            _require(isinstance(snapshot.get("id"), str) and snapshot["id"].strip() != "", errors, "snapshot.id required")
            _require(
                snapshot.get("captured_at") is None or isinstance(snapshot.get("captured_at"), str),
                errors,
                "snapshot.captured_at must be string",
            )
    generator = data.get("generator")
    if generator is not None:
        _require(data.get("tier") == "T0", errors, "generator allowed only for T0")
        _require(isinstance(generator, dict), errors, "generator must be an object")
        if isinstance(generator, dict):
            _require(generator.get("kind") == "t0-synthetic", errors, "unsupported generator.kind")
            _require(isinstance(generator.get("seed"), str) and generator["seed"] != "", errors, "generator.seed required")
    derivation = data.get("derivation")
    if derivation is not None:
        _validate_derivation(derivation, data, errors)
    entries = data.get("entries")
    _require(isinstance(entries, list) and len(entries) > 0, errors, "entries must be non-empty list")
    seen: set[str] = set()
    if isinstance(entries, list):
        for index, entry in enumerate(entries):
            prefix = f"entries[{index}]"
            if not isinstance(entry, dict):
                errors.append(f"{prefix} must be an object")
                continue
            license_id = entry.get("license_id")
            _require(
                isinstance(license_id, str) and license_id.strip() != "",
                errors,
                f"{prefix}.license_id required",
            )
            _require(
                isinstance(entry.get("size_bytes"), int)
                and not isinstance(entry.get("size_bytes"), bool)
                and entry["size_bytes"] >= 0,
                errors,
                f"{prefix}.size_bytes invalid",
            )
            source_hash = entry.get("source_sha256")
            _require(
                source_hash is None or is_sha256_hex(source_hash),
                errors,
                f"{prefix}.source_sha256 invalid",
            )
            path = entry.get("path")
            series_uid = entry.get("series_instance_uid")
            if path is not None:
                _require(is_safe_relative_path(path), errors, f"{prefix}.path invalid")
                key = f"path:{path}"
                if isinstance(path, str):
                    _require(key not in seen, errors, f"{prefix}.path duplicate")
                    seen.add(key)
            elif series_uid is not None:
                _require(
                    isinstance(series_uid, str) and series_uid.strip() != "",
                    errors,
                    f"{prefix}.series_instance_uid invalid",
                )
                _require(
                    isinstance(entry.get("instance_count"), int) and entry["instance_count"] > 0,
                    errors,
                    f"{prefix}.instance_count invalid",
                )
                _require(
                    isinstance(entry.get("idc_index_version"), str)
                    and entry["idc_index_version"].strip() != "",
                    errors,
                    f"{prefix}.idc_index_version required",
                )
                key = f"series:{series_uid}"
                _require(key not in seen, errors, f"{prefix}.series_instance_uid duplicate")
                seen.add(key)
            else:
                errors.append(f"{prefix} needs path or series_instance_uid")
    if derivation is not None:
        _validate_derivation_entries(derivation, data, errors)
    elif isinstance(entries, list) and entries:
        entry_list = [entry for entry in entries if isinstance(entry, dict)]
        paths = [entry.get("path") for entry in entry_list]
        looks_derived = (
            data.get("modality") == "dicom"
            and data.get("tier") == "T1"
            and len(entry_list) == len(entries)
            and all(
                isinstance(path, str)
                and path.startswith("dicom/")
                and path.endswith(".dcm")
                for path in paths
            )
            and any(is_sha256_hex(entry.get("source_sha256")) for entry in entry_list)
        )
        if looks_derived:
            errors.append("derivation provenance is required for derived DICOM manifests")
    if errors:
        raise GovernanceError("INVALID_MANIFEST", "; ".join(errors), {"errors": errors})
    return data


def _is_valid_uid(value: object) -> bool:
    return isinstance(value, str) and 0 < len(value) <= 64 and bool(_UID_PATTERN.match(value))


def _validate_derivation(derivation: object, data: dict[str, Any], errors: list[str]) -> None:
    _require(isinstance(derivation, dict), errors, "derivation must be an object")
    if not isinstance(derivation, dict):
        return
    unknown = sorted(set(derivation.keys()) - {"source", "converter", "uid_derivation", "outputs"})
    _require(not unknown, errors, f"unknown derivation fields: {', '.join(unknown)}")
    source = derivation.get("source")
    _require(isinstance(source, dict), errors, "derivation.source must be an object")
    if isinstance(source, dict):
        unknown_source = sorted(
            set(source.keys()) - {"dataset_id", "version", "path", "relative_path", "sha256", "license_id"}
        )
        _require(not unknown_source, errors, f"unknown derivation.source fields: {', '.join(unknown_source)}")
        _require(is_safe_segment(source.get("dataset_id")), errors, "derivation.source.dataset_id invalid")
        _require(is_safe_segment(source.get("version")), errors, "derivation.source.version invalid")
        source_path = source.get("path", source.get("relative_path"))
        _require(is_safe_relative_path(source_path), errors, "derivation.source.path invalid")
        _require(is_sha256_hex(source.get("sha256")), errors, "derivation.source.sha256 invalid")
        if source.get("license_id") is not None:
            _require(
                isinstance(source.get("license_id"), str) and source["license_id"].strip() != "",
                errors,
                "derivation.source.license_id invalid",
            )
    converter = derivation.get("converter")
    _require(isinstance(converter, dict), errors, "derivation.converter must be an object")
    if isinstance(converter, dict):
        unknown_converter = sorted(set(converter.keys()) - {"name", "version", "options"})
        _require(not unknown_converter, errors, f"unknown derivation.converter fields: {', '.join(unknown_converter)}")
        _require(
            isinstance(converter.get("name"), str) and converter["name"].strip() != "",
            errors,
            "derivation.converter.name required",
        )
        _require(
            isinstance(converter.get("version"), str) and converter["version"].strip() != "",
            errors,
            "derivation.converter.version required",
        )
        if converter.get("options") is not None:
            _require(isinstance(converter.get("options"), dict), errors, "derivation.converter.options must be object")
    uid_info = derivation.get("uid_derivation")
    _require(isinstance(uid_info, dict), errors, "derivation.uid_derivation must be an object")
    if isinstance(uid_info, dict):
        unknown_uid = sorted(
            set(uid_info.keys()) - {"namespace", "rule", "source_sha256", "converter_version", "inputs"}
        )
        _require(not unknown_uid, errors, f"unknown derivation.uid_derivation fields: {', '.join(unknown_uid)}")
        _require(
            isinstance(uid_info.get("namespace"), str) and uid_info["namespace"].strip() != "",
            errors,
            "derivation.uid_derivation.namespace required",
        )
        _require(
            isinstance(uid_info.get("rule"), str) and uid_info["rule"].strip() != "",
            errors,
            "derivation.uid_derivation.rule required",
        )
        _require(is_sha256_hex(uid_info.get("source_sha256")), errors, "derivation.uid_derivation.source_sha256 invalid")
        _require(
            isinstance(uid_info.get("converter_version"), str) and uid_info["converter_version"].strip() != "",
            errors,
            "derivation.uid_derivation.converter_version required",
        )
        _require(isinstance(uid_info.get("inputs"), dict) and bool(uid_info.get("inputs")), errors, "derivation.uid_derivation.inputs required")
        if isinstance(source, dict) and is_sha256_hex(source.get("sha256")):
            _require(
                uid_info.get("source_sha256") == source.get("sha256"),
                errors,
                "derivation.uid_derivation.source_sha256 must equal derivation.source.sha256",
            )
        if isinstance(converter, dict) and isinstance(converter.get("version"), str):
            _require(
                uid_info.get("converter_version") == converter.get("version"),
                errors,
                "derivation.uid_derivation.converter_version must equal derivation.converter.version",
            )
    outputs = derivation.get("outputs")
    _require(isinstance(outputs, list) and len(outputs) > 0, errors, "derivation.outputs must be non-empty list")
    if not isinstance(outputs, list):
        return
    seen_roles: set[str] = set()
    seen_paths: set[str] = set()
    study_uids: set[str] = set()
    series_by_role: dict[str, str] = {}
    for index, output in enumerate(outputs):
        prefix = f"derivation.outputs[{index}]"
        if not isinstance(output, dict):
            errors.append(f"{prefix} must be an object")
            continue
        unknown_output = sorted(
            set(output.keys())
            - {
                "role",
                "path",
                "relative_path",
                "sop_class_uid",
                "study_instance_uid",
                "series_instance_uid",
                "sop_instance_uid",
            }
        )
        _require(not unknown_output, errors, f"{prefix} has unknown fields: {', '.join(unknown_output)}")
        role = output.get("role")
        _require(role in _DERIVATION_ROLES, errors, f"{prefix}.role invalid")
        if isinstance(role, str):
            _require(role not in seen_roles, errors, f"{prefix}.role duplicate")
            seen_roles.add(role)
        output_path = output.get("path", output.get("relative_path"))
        _require(is_safe_relative_path(output_path), errors, f"{prefix}.path invalid")
        if isinstance(output_path, str):
            _require(output_path not in seen_paths, errors, f"{prefix}.path duplicate")
            seen_paths.add(output_path)
        sop_class = output.get("sop_class_uid")
        _require(_is_valid_uid(sop_class), errors, f"{prefix}.sop_class_uid invalid")
        if isinstance(role, str) and role in _DERIVATION_ROLES and isinstance(sop_class, str):
            _require(
                sop_class == _DERIVATION_ROLES[role],
                errors,
                f"{prefix}.sop_class_uid does not match role {role}",
            )
        study_uid = output.get("study_instance_uid")
        _require(_is_valid_uid(study_uid), errors, f"{prefix}.study_instance_uid invalid")
        if isinstance(study_uid, str):
            study_uids.add(study_uid)
        series_uid = output.get("series_instance_uid")
        _require(_is_valid_uid(series_uid), errors, f"{prefix}.series_instance_uid invalid")
        if isinstance(role, str) and isinstance(series_uid, str):
            series_by_role[role] = series_uid
        _require(_is_valid_uid(output.get("sop_instance_uid")), errors, f"{prefix}.sop_instance_uid invalid")
    _require(seen_roles == set(_DERIVATION_ROLES), errors, "derivation.outputs must contain waveform and preview roles")
    if study_uids:
        _require(len(study_uids) == 1, errors, "derivation.outputs must share one study_instance_uid")
    if len(series_by_role) == 2:
        _require(
            series_by_role.get("waveform") != series_by_role.get("preview"),
            errors,
            "derivation.outputs waveform and preview series_instance_uid must differ",
        )


def _validate_derivation_entries(derivation: object, data: dict[str, Any], errors: list[str]) -> None:
    if not isinstance(derivation, dict):
        return
    outputs = derivation.get("outputs")
    entries = data.get("entries")
    if not isinstance(outputs, list) or not isinstance(entries, list):
        return
    output_paths: list[str] = []
    for output in outputs:
        if isinstance(output, dict):
            path = output.get("path", output.get("relative_path"))
            if isinstance(path, str):
                output_paths.append(path)
    entry_paths: list[str] = []
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            continue
        entry_paths.append(entry["path"])
        if entry["path"] in output_paths:
            _require(
                is_sha256_hex(entry.get("source_sha256")),
                errors,
                f"derived entry {entry['path']} must record expected output sha256",
            )
    _require(
        set(entry_paths) == set(output_paths) and len(entry_paths) == len(output_paths),
        errors,
        "derivation.outputs paths must exactly match manifest entries",
    )


def validate_approval(data: object) -> dict[str, Any]:
    errors: list[str] = []
    _require(isinstance(data, dict), errors, "approval must be an object")
    if not isinstance(data, dict):
        raise GovernanceError("INVALID_APPROVAL", "; ".join(errors))
    unknown = sorted(set(data.keys()) - _APPROVAL_KEYS)
    _require(not unknown, errors, f"unknown approval fields: {', '.join(unknown)}")
    _require(data.get("schema_version") == 1, errors, "schema_version must be 1")
    _require(is_sha256_hex(data.get("manifest_sha256")), errors, "invalid manifest_sha256")
    _require(is_sha256_hex(data.get("license_snapshot_sha256")), errors, "invalid license_snapshot_sha256")
    approved = data.get("approved_for")
    _require(isinstance(approved, dict), errors, "approved_for must be an object")
    if isinstance(approved, dict):
        _require(set(approved.keys()) == set(_ACTIONS), errors, "approved_for must contain exact actions")
        for action in _ACTIONS:
            _require(isinstance(approved.get(action), bool), errors, f"approved_for.{action} must be boolean")
    _require(
        isinstance(data.get("reviewed_at"), str) and data["reviewed_at"].strip() != "",
        errors,
        "reviewed_at required",
    )
    _require(isinstance(data.get("review_note"), str), errors, "review_note must be string")
    reviews = data.get("privacy_reviews")
    if reviews is not None:
        _require(isinstance(reviews, list), errors, "privacy_reviews must be a list")
        if isinstance(reviews, list):
            for index, review in enumerate(reviews):
                prefix = f"privacy_reviews[{index}]"
                _require(isinstance(review, dict), errors, f"{prefix} must be an object")
                if not isinstance(review, dict):
                    continue
                _require(
                    set(review.keys()) == {"file_sha256", "reviewed_at", "review_note", "result"},
                    errors,
                    f"{prefix} has invalid fields",
                )
                _require(is_sha256_hex(review.get("file_sha256")), errors, f"{prefix}.file_sha256 invalid")
                _require(
                    isinstance(review.get("reviewed_at"), str) and review["reviewed_at"].strip() != "",
                    errors,
                    f"{prefix}.reviewed_at required",
                )
                _require(
                    isinstance(review.get("review_note"), str) and review["review_note"].strip() != "",
                    errors,
                    f"{prefix}.review_note required",
                )
                _require(
                    review.get("result") == "manual_review_accepted",
                    errors,
                    f"{prefix}.result must be manual_review_accepted",
                )
    if errors:
        raise GovernanceError("INVALID_APPROVAL", "; ".join(errors), {"errors": errors})
    return data


@dataclass(frozen=True)
class LoadedManifest:
    manifest: dict[str, Any]
    manifest_sha256: str
    path: Path


@dataclass(frozen=True)
class LoadedApproval:
    approval: dict[str, Any]
    path: Path
    raw_sha256: str


def manifest_path(workspace_root: Path, dataset_id: str, version: str) -> Path:
    if not is_safe_segment(dataset_id) or not is_safe_segment(version):
        raise GovernanceError("INVALID_DATASET", "無效的 dataset_id 或 version")
    return workspace_root / "datasets" / "manifests" / dataset_id / f"{version}.json"


def approval_path(workspace_root: Path, dataset_id: str, version: str) -> Path:
    if not is_safe_segment(dataset_id) or not is_safe_segment(version):
        raise GovernanceError("INVALID_DATASET", "無效的 dataset_id 或 version")
    return workspace_root / "datasets" / "approvals" / dataset_id / f"{version}.json"


def load_manifest(workspace_root: Path, dataset_id: str, version: str) -> LoadedManifest:
    path = manifest_path(workspace_root, dataset_id, version)
    try:
        raw = path.read_bytes()
    except FileNotFoundError as exc:
        raise GovernanceError("MANIFEST_MISSING", f"找不到 manifest：{dataset_id}@{version}") from exc
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GovernanceError("INVALID_MANIFEST", f"manifest 不是有效 JSON：{exc}") from exc
    manifest = validate_manifest(parsed, dataset_id=dataset_id, version=version)
    return LoadedManifest(manifest=manifest, manifest_sha256=sha256_bytes(raw), path=path)


def load_approval(workspace_root: Path, dataset_id: str, version: str) -> LoadedApproval:
    path = approval_path(workspace_root, dataset_id, version)
    try:
        raw = path.read_bytes()
    except FileNotFoundError as exc:
        raise GovernanceError("APPROVAL_MISSING", f"找不到 approval：{dataset_id}@{version}") from exc
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GovernanceError("INVALID_APPROVAL", f"approval 不是有效 JSON：{exc}") from exc
    approval = validate_approval(parsed)
    return LoadedApproval(approval=approval, path=path, raw_sha256=sha256_bytes(raw))
