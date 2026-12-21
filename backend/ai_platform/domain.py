"""Pure contract validators for the MIA AI Research Platform Foundation.

Everything in this module is deterministic and side-effect free. It validates
schemas, canonical hashes, state machines, role isolation, fencing tokens,
tracker event rules, PHI gates, audit hash chains and evaluation authority
rules. No runtime service, database, MLflow dependency or training code is
implemented here.
"""

from __future__ import annotations

import copy
import json
import re
from datetime import datetime, timezone
from typing import Any, Iterable, Mapping, Sequence
from urllib.parse import urlparse

from .canonical import canonical_hash, is_sha256_hex, record_hash, sha256_text
from .schema_validator import ContractError, validate_definition

ID_PREFIXES = {
    "project": "PRJ",
    "experiment": "EXP",
    "snapshot": "SNAP",
    "execution_manifest": "EM",
    "training_job": "JOB",
    "training_run": "RUN",
    "artifact": "ART",
    "evaluation": "EVAL",
    "model": "MODEL",
    "model_version": "MVER",
    "template": "TPL",
    "training_projection": "TP",
    "upload": "UPL",
    "lease": "LEASE",
}

JOB_TRANSITIONS: dict[str, set[str]] = {
    "queued": {"leased", "canceled"},
    "leased": {"running", "expired", "canceled"},
    "running": {"succeeded", "failed", "canceled", "expired"},
    "failed": {"queued", "canceled"},
    "expired": {"queued", "canceled"},
    "succeeded": set(),
    "canceled": set(),
}

RUN_TRANSITIONS: dict[str, set[str]] = {
    "created": {"running", "aborted"},
    "running": {"completed", "failed", "aborted"},
    "completed": set(),
    "failed": set(),
    "aborted": set(),
}

TRACKING_TRANSITIONS: dict[str, set[str]] = {
    "local_only": {"local_only", "pending"},
    "pending": {"pending", "synced", "failed", "local_only"},
    "failed": {"failed", "pending"},
    "synced": set(),
}

ARTIFACT_STATUS_TRANSITIONS: dict[str, set[str]] = {
    "pending_staging": {"pending_staging", "available", "quarantined", "orphaned"},
    "available": {"available", "quarantined"},
    "quarantined": {"quarantined", "orphaned"},
    "orphaned": {"orphaned"},
}

MODEL_VERSION_TRANSITIONS: dict[str, set[str]] = {
    "candidate": {"candidate", "evaluating", "rejected"},
    "evaluating": {"evaluating", "validated", "rejected"},
    "validated": {"validated", "released", "rejected"},
    "released": {"released", "deprecated"},
    "rejected": {"rejected"},
    "deprecated": {"deprecated"},
}

PREPROCESSING_OPERATOR_FIELDS: dict[str, set[str]] = {
    "bandpass": {
        "operator",
        "implementation",
        "implementation_version",
        "l_freq_hz",
        "h_freq_hz",
        "method",
        "phase",
        "fir_design",
        "fir_window",
        "padding",
    },
    "resample": {
        "operator",
        "implementation",
        "implementation_version",
        "sampling_rate_hz",
        "method",
    },
    "epoch": {
        "operator",
        "implementation",
        "implementation_version",
        "tmin_s",
        "tmax_s",
        "reject_by_annotation",
    },
    "normalization": {
        "operator",
        "implementation",
        "implementation_version",
        "normalization_method",
        "fit_scope",
        "apply_to",
        "frozen_state_path",
    },
}

ARTIFACT_ALLOWED_EXTENSIONS: dict[str, set[str]] = {
    "checkpoint": {".pt"},
    "model_artifact": {".json"},
    "metrics": {".json"},
    "log": {".log"},
    "plot": {".png"},
    "report": {".json", ".md"},
}

ARTIFACT_TYPE_PRIVACY_DEFAULTS: dict[str, tuple[str, str]] = {
    "checkpoint": ("restricted", "restricted_governance"),
    "model_artifact": ("restricted", "restricted_governance"),
    "metrics": ("internal", "project_reviewers"),
    "log": ("internal", "project_reviewers"),
    "plot": ("internal", "project_reviewers"),
    "report": ("restricted", "restricted_governance"),
}

PHI_KEY_HINTS = (
    "patient",
    "patientid",
    "patient_id",
    "mrn",
    "name",
    "dob",
    "birth",
    "address",
    "phone",
    "email",
    "subject",
    "notes",
    "note",
)

TRACKER_PAYLOAD_ALLOWLIST: dict[str, dict[str, tuple[type, ...]]] = {
    "run_started": {
        "attempt": (int,),
        "execution_manifest_id": (str,),
    },
    "params_logged": {
        "model_name": (str,),
        "batch_size": (int,),
        "learning_rate": (int, float),
        "optimizer": (str,),
        "epochs": (int,),
        "seed": (int,),
        "sampling_rate_hz": (int, float),
        "window_seconds": (int, float),
    },
    "metrics_logged": {
        "epoch": (int,),
        "train_loss": (int, float),
        "validation_accuracy": (int, float),
        "balanced_accuracy": (int, float),
        "macro_f1": (int, float),
        "cohen_kappa": (int, float),
    },
    "tags_logged": {
        "dataset_snapshot_id": (str,),
        "execution_manifest_id": (str,),
        "model_name": (str,),
        "code_bundle_hash": (str,),
        "template_id": (str,),
    },
    "artifact_staged": {
        "artifact_id": (str,),
        "artifact_type": (str,),
        "size_bytes": (int,),
    },
    "artifact_registered": {
        "artifact_id": (str,),
        "artifact_type": (str,),
    },
    "run_finished": {
        "status": (str,),
    },
    "run_failed": {
        "error_code": (str,),
    },
}

_PHI_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("PHI_EMAIL", re.compile(r"\b[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}\b", re.IGNORECASE)),
    ("PHI_URL", re.compile(r"\bhttps?://\S+|\bwww\.\S+", re.IGNORECASE)),
    ("PHI_SSN", re.compile(r"\b\d{3}-\d{2}-\d{4}\b")),
    (
        "PHI_IDENTIFIER_LABEL",
        re.compile(
            r"\b(?:MRN|Patient\s*ID|PatientID|Acct(?:ount)?|Record\s*(?:No|Number)|病歷號|病歷|身分證|身份證)\b\s*[:#=]?\s*[A-Z0-9][A-Z0-9\-]{2,}",
            re.IGNORECASE,
        ),
    ),
    (
        "PHI_PATIENT_NAME",
        re.compile(r"\b(?:Patient(?:\s+Name)?|Name|姓名|病患)\b\s*[:=]\s*[A-Za-z\u4e00-\u9fff][A-Za-z\u4e00-\u9fff .'\-]{1,}", re.IGNORECASE),
    ),
    (
        "PHI_DOB",
        re.compile(r"\b(?:DOB|Date\s+of\s+Birth|Birth\s*Date|出生日期)\b\s*[:=]?\s*[\dA-Za-z/.\-]{4,}", re.IGNORECASE),
    ),
    ("PHI_LONG_NUMBER", re.compile(r"\b\d{6,}\b")),
)

_SAFE_RELATIVE = re.compile(r"^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$")
_NAMESPACED_SUBJECT = re.compile(r"^[A-Za-z0-9._-]+:SUBJ-[0-9]{4}$")


def _require(condition: bool, code: str, message: str) -> None:
    if not condition:
        raise ContractError(code, message)


def _ensure_schema(definition: str, instance: Any) -> dict[str, Any]:
    return validate_definition(definition, instance)


def _require_sha(value: Any, field_name: str, code: str = "INVALID_HASH") -> None:
    _require(is_sha256_hex(value), code, f"{field_name} 必須為小寫 64 位 hex SHA-256")


def _require_safe_relative(path: Any, field_name: str) -> None:
    _require(isinstance(path, str) and bool(_SAFE_RELATIVE.match(path)), "UNSAFE_PATH", f"{field_name} 必須為安全相對路徑：{path!r}")
    _require(all(part not in ("", ".", "..") for part in path.split("/")), "UNSAFE_PATH", f"{field_name} 不得含 . 或 ..：{path!r}")


def _parse_timestamp(value: str) -> datetime:
    _require(isinstance(value, str), "INVALID_TIMESTAMP", "timestamp 必須為字串")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ContractError("INVALID_TIMESTAMP", f"無效 timestamp：{value!r}") from exc
    _require(parsed.tzinfo is not None, "INVALID_TIMESTAMP", f"timestamp 必須含時區：{value!r}")
    return parsed.astimezone(timezone.utc)


def is_safe_relative_path(path: Any) -> bool:
    return isinstance(path, str) and bool(_SAFE_RELATIVE.match(path)) and all(part not in ("", ".", "..") for part in path.split("/"))


def _now_utc() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------------------
# Declarative specs
# ---------------------------------------------------------------------------


def parse_declarative_spec(text: str) -> Any:
    """Parse JSON or YAML into a plain object.

    JSON is parsed with stdlib; YAML uses the already-available PyYAML in the
    development environment. No dependency is added by the Foundation change.
    """
    stripped = text.lstrip()
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise ContractError("INVALID_JSON", str(exc)) from exc
    try:
        import yaml  # type: ignore
    except Exception as exc:  # pragma: no cover - only when optional PyYAML absent
        raise ContractError("YAML_PARSER_UNAVAILABLE", "此環境未安裝 PyYAML；請使用 JSON 或既有環境的 PyYAML") from exc
    try:
        return yaml.safe_load(text)
    except Exception as exc:
        raise ContractError("INVALID_YAML", str(exc)) from exc


def validate_label_spec(spec: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("labelSpec", spec)
    seen_rule_ids: set[str] = set()
    covered: set[tuple[str, str]] = set()
    mapped_labels: set[str] = set()
    for rule in spec["rules"]:
        rid = rule["rule_id"]
        _require(rid not in seen_rule_ids, "LABEL_RULE_DUPLICATE", f"重複 rule_id：{rid}")
        seen_rule_ids.add(rid)
        for run in rule["run_numbers"]:
            key = (run, rule["annotation_code"])
            _require(key not in covered, "LABEL_RULE_CONFLICT", f"run={run} annotation={rule['annotation_code']} 被多條規則匹配")
            covered.add(key)
        label = rule["label"]
        _require(
            label in spec["task_labels"] or label == "rest",
            "LABEL_UNKNOWN",
            f"規則 {rid} 映射到未定義標籤：{label}",
        )
        mapped_labels.add(label)
    for label in spec["task_labels"]:
        _require(label in mapped_labels, "LABEL_TASK_NOT_MAPPED", f"task label 未被任何規則映射：{label}")
    return dict(spec)


def apply_label_spec(spec: Mapping[str, Any], run_number: str, annotation_code: str) -> str:
    validate_label_spec(spec)
    normalized_run = str(run_number).zfill(2)
    matches = [
        rule["label"]
        for rule in spec["rules"]
        if normalized_run in rule["run_numbers"] and annotation_code == rule["annotation_code"]
    ]
    if not matches:
        raise ContractError("UNMAPPED_ANNOTATION", f"無法依 run={normalized_run} annotation={annotation_code} 映射標籤")
    _require(len(matches) == 1, "LABEL_RULE_CONFLICT", "多條規則同時匹配")
    return matches[0]


def validate_preprocessing_spec(spec: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("preprocessingSpec", spec)
    for index, operator in enumerate(spec["operators"]):
        op_name = operator["operator"]
        expected = PREPROCESSING_OPERATOR_FIELDS[op_name]
        actual = set(operator.keys())
        missing = sorted(expected - actual)
        extra = sorted(actual - expected)
        _require(not missing, "PREPROCESSING_OPERATOR_INVALID", f"operators[{index}] {op_name} 缺少欄位 {missing}")
        _require(not extra, "PREPROCESSING_OPERATOR_INVALID", f"operators[{index}] {op_name} 有不屬於此 operator 的欄位 {extra}")
        _require(
            isinstance(operator["implementation"], str) and operator["implementation"].strip() != "",
            "PREPROCESSING_OPERATOR_INVALID",
            f"operators[{index}] 缺少 implementation",
        )
        _require(
            isinstance(operator["implementation_version"], str) and operator["implementation_version"].strip() != "",
            "PREPROCESSING_OPERATOR_INVALID",
            f"operators[{index}] 缺少 implementation_version",
        )
        if op_name == "bandpass":
            _require(float(operator["l_freq_hz"]) < float(operator["h_freq_hz"]), "PREPROCESSING_RANGE_INVALID", "bandpass l_freq_hz 必須小於 h_freq_hz")
        elif op_name == "resample":
            _require(float(operator["sampling_rate_hz"]) > 0, "PREPROCESSING_RANGE_INVALID", "sampling_rate_hz 必須大於 0")
        elif op_name == "epoch":
            _require(float(operator["tmin_s"]) < float(operator["tmax_s"]), "PREPROCESSING_RANGE_INVALID", "epoch tmin_s 必須小於 tmax_s")
        elif op_name == "normalization":
            _require(operator["fit_scope"] == "train_only", "NORMALIZATION_SCOPE_INVALID", "normalization fit_scope 必須為 train_only")
            _require(
                set(operator["apply_to"]) == {"train", "validation", "test"},
                "NORMALIZATION_APPLY_INVALID",
                "normalization apply_to 必須涵蓋 train、validation、test",
            )
            _require_safe_relative(operator["frozen_state_path"], "frozen_state_path")
    return dict(spec)


def validate_preprocessing_spec_against_environment(spec: Mapping[str, Any], environment: Mapping[str, Any]) -> None:
    validate_preprocessing_spec(spec)
    _ensure_schema("environment", environment)
    for index, operator in enumerate(spec["operators"]):
        implementation = str(operator["implementation"])
        if implementation.startswith("mne."):
            _require(
                operator["implementation_version"] == environment["mne_version"],
                "ENVIRONMENT_SPEC_MISMATCH",
                f"operators[{index}] implementation_version={operator['implementation_version']} 與 manifest environment.mne_version={environment['mne_version']} 不一致",
            )


# ---------------------------------------------------------------------------
# Dataset Snapshot and status
# ---------------------------------------------------------------------------


def compute_test_split_hash(snapshot: Mapping[str, Any]) -> str:
    test_subjects = sorted(snapshot["split_manifest"]["test"])
    test_set = set(test_subjects)
    test_files = sorted(
        ({"path": item["path"], "sha256": item["sha256"]} for item in snapshot["file_manifest"] if item["subject_id"] in test_set),
        key=lambda item: item["path"],
    )
    return canonical_hash(
        {
            "dataset_snapshot_id": snapshot["snapshot_id"],
            "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
            "test_subject_ids": test_subjects,
            "test_files": test_files,
        }
    )


def validate_dataset_snapshot(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("datasetSnapshot", snapshot)
    _require(snapshot["updated_at"] == snapshot["created_at"], "IMMUTABLE_RECORD_MODIFIED", "immutable DatasetSnapshot 必須 updated_at == created_at")
    _require(
        snapshot["snapshot_manifest_hash"] == record_hash(snapshot, "snapshot_manifest_hash"),
        "SNAPSHOT_HASH_MISMATCH",
        "snapshot_manifest_hash 與 snapshot 內容不一致",
    )
    _require(
        snapshot["split_manifest_hash"] == canonical_hash(snapshot["split_manifest"]),
        "SPLIT_HASH_MISMATCH",
        "split_manifest_hash 與 split_manifest 內容不一致",
    )
    split = snapshot["split_manifest"]
    splits = [set(split["train"]), set(split["validation"]), set(split["test"]), set(split["external_test"])]
    for left_index in range(len(splits)):
        for right_index in range(left_index + 1, len(splits)):
            overlap = splits[left_index] & splits[right_index]
            _require(not overlap, "SUBJECT_SPLIT_LEAKAGE", f"受試者跨 split 重複：{sorted(overlap)}")
    manifest_subjects = {item["subject_id"] for item in snapshot["file_manifest"]}
    split_subjects = set().union(*splits)
    _require(manifest_subjects == split_subjects, "SPLIT_SUBJECT_MISMATCH", "split subjects 與 file_manifest subjects 不一致")
    _require(
        len(snapshot["file_manifest"]) == snapshot["cohort_definition"]["recording_count"],
        "COHORT_COUNT_MISMATCH",
        "file_manifest 筆數與 cohort_definition.recording_count 不一致",
    )
    _require(
        len(split_subjects) == snapshot["cohort_definition"]["subject_count"],
        "COHORT_COUNT_MISMATCH",
        "split 受試者數與 cohort_definition.subject_count 不一致",
    )
    if split["external_test"]:
        _require(
            split["external_overlap_status"] != "not_applicable",
            "EXTERNAL_OVERLAP_STATUS_INVALID",
            "宣告 external_test 時不得標記 not_applicable",
        )
        _require(
            split["external_overlap_status"] in {"verified_no_overlap", "unknown"},
            "EXTERNAL_OVERLAP_STATUS_INVALID",
            "external_overlap_status 無效",
        )
    else:
        _require(
            split["external_overlap_status"] in {"not_applicable", "unknown"},
            "EXTERNAL_OVERLAP_STATUS_INVALID",
            "未宣告 external_test 時 overlap status 應為 not_applicable 或 unknown",
        )
    seen_paths: set[str] = set()
    seen_source_paths: set[str] = set()
    for index, item in enumerate(snapshot["file_manifest"]):
        _require(is_safe_relative_path(item["path"]), "UNSAFE_PATH", f"file_manifest[{index}].path 不安全")
        _require(is_safe_relative_path(item["source_path"]), "UNSAFE_PATH", f"file_manifest[{index}].source_path 不安全")
        _require(item["path"] not in seen_paths, "SNAPSHOT_FILE_DUPLICATE", f"重複 snapshot 路徑：{item['path']}")
        _require(item["source_path"] not in seen_source_paths, "SNAPSHOT_FILE_DUPLICATE", f"重複來源路徑：{item['source_path']}")
        seen_paths.add(item["path"])
        seen_source_paths.add(item["source_path"])
        _require(bool(_NAMESPACED_SUBJECT.match(item["subject_id"])), "SUBJECT_KEY_INVALID", f"無效 subject key：{item['subject_id']}")
    return dict(snapshot)


def validate_dataset_snapshot_status(status: Mapping[str, Any], snapshot: Mapping[str, Any] | None = None) -> dict[str, Any]:
    _ensure_schema("datasetSnapshotStatus", status)
    if snapshot is not None:
        _require(status["snapshot_id"] == snapshot["snapshot_id"], "SNAPSHOT_STATUS_MISMATCH", "status.snapshot_id 與 snapshot 不一致")
        validate_dataset_snapshot(snapshot)
    _require(_parse_timestamp(status["updated_at"]) >= _parse_timestamp(status["created_at"]), "INVALID_TIMESTAMP", "status.updated_at 不得早於 created_at")
    return dict(status)


def validate_snapshot_for_execution(snapshot: Mapping[str, Any], status: Mapping[str, Any]) -> None:
    validate_dataset_snapshot(snapshot)
    validate_dataset_snapshot_status(status, snapshot)
    _require(status["lifecycle_status"] == "active", "SNAPSHOT_SUPERSEDED", "Snapshot 已非 active")
    _require(status["governance_eligibility"] == "approved", "GOVERNANCE_ELIGIBILITY_DENIED", "Snapshot governance eligibility 不是 approved")
    _require(snapshot["privacy_status"] == "approved", "PRIVACY_STATUS_DENIED", "Snapshot privacy_status 不是 approved")


def validate_snapshot_file_hashes(snapshot: Mapping[str, Any], files_by_source_path: Mapping[str, Mapping[str, Any]]) -> None:
    validate_dataset_snapshot(snapshot)
    for item in snapshot["file_manifest"]:
        actual = files_by_source_path.get(item["source_path"])
        _require(actual is not None, "SNAPSHOT_SOURCE_MISSING", f"找不到來源檔案：{item['source_path']}")
        _require(
            int(actual["size_bytes"]) == int(item["size_bytes"]) and actual["sha256"] == item["sha256"],
            "SNAPSHOT_FILE_HASH_MISMATCH",
            f"來源檔案 size/hash 與 snapshot 不符：{item['source_path']}",
        )


# ---------------------------------------------------------------------------
# Execution manifest, projection, job/run
# ---------------------------------------------------------------------------


def validate_execution_manifest(
    manifest: Mapping[str, Any],
    snapshot: Mapping[str, Any],
    status: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
) -> dict[str, Any]:
    _ensure_schema("executionManifest", manifest)
    _require(manifest["updated_at"] == manifest["created_at"], "IMMUTABLE_RECORD_MODIFIED", "immutable ExecutionManifest 必須 updated_at == created_at")
    _require(
        manifest["execution_manifest_hash"] == record_hash(manifest, "execution_manifest_hash"),
        "MANIFEST_HASH_MISMATCH",
        "execution_manifest_hash 與 manifest 內容不一致",
    )
    validate_snapshot_for_execution(snapshot, status)
    validate_label_spec(label_spec)
    validate_preprocessing_spec(preprocessing_spec)
    _require(manifest["dataset_snapshot_id"] == snapshot["snapshot_id"], "MANIFEST_SNAPSHOT_MISMATCH", "snapshot_id 不一致")
    _require(manifest["snapshot_manifest_hash"] == snapshot["snapshot_manifest_hash"], "MANIFEST_SNAPSHOT_MISMATCH", "snapshot manifest hash 不一致")
    _require(manifest["split_manifest_hash"] == snapshot["split_manifest_hash"], "MANIFEST_SPLIT_MISMATCH", "split manifest hash 不一致")
    _require(manifest["label_spec_hash"] == canonical_hash(label_spec), "MANIFEST_LABEL_SPEC_MISMATCH", "label spec hash 不一致")
    _require(
        manifest["preprocessing_spec_hash"] == canonical_hash(preprocessing_spec),
        "MANIFEST_PREPROCESSING_SPEC_MISMATCH",
        "preprocessing spec hash 不一致",
    )
    validate_preprocessing_spec_against_environment(preprocessing_spec, manifest["environment"])
    _require(bool(manifest["approval_ids"]), "APPROVAL_REQUIRED", "manifest 必須記錄 approval_ids")
    return dict(manifest)


def build_training_worker_projection(
    manifest: Mapping[str, Any],
    snapshot: Mapping[str, Any],
    *,
    projection_id: str = "TP-0001",
    created_at: str | None = None,
) -> dict[str, Any]:
    validate_dataset_snapshot(snapshot)
    _require(manifest["dataset_snapshot_id"] == snapshot["snapshot_id"], "MANIFEST_SNAPSHOT_MISMATCH", "snapshot_id 不一致")
    _require(manifest["snapshot_manifest_hash"] == snapshot["snapshot_manifest_hash"], "MANIFEST_SNAPSHOT_MISMATCH", "snapshot manifest hash 不一致")
    split = snapshot["split_manifest"]
    train_subjects = sorted(split["train"])
    val_subjects = sorted(split["validation"])
    allowed_subjects = set(train_subjects) | set(val_subjects)
    files = [
        {
            "path": item["path"],
            "subject_id": item["subject_id"],
            "size_bytes": item["size_bytes"],
            "sha256": item["sha256"],
        }
        for item in sorted(snapshot["file_manifest"], key=lambda row: row["path"])
        if item["subject_id"] in allowed_subjects
    ]
    projection: dict[str, Any] = {
        "schema_version": 1,
        "projection_id": projection_id,
        "created_at": created_at or _now_utc(),
        "source_execution_manifest_id": manifest["execution_manifest_id"],
        "execution_manifest_hash": manifest["execution_manifest_hash"],
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "train_subject_ids": train_subjects,
        "validation_subject_ids": val_subjects,
        "files": files,
        "mounts": [
            {"split": "train", "mount_path": "/data/snapshot/train", "read_only": True},
            {"split": "validation", "mount_path": "/data/snapshot/validation", "read_only": True},
        ],
    }
    projection["projection_hash"] = record_hash(projection, "projection_hash")
    validate_training_worker_projection(projection, manifest, snapshot)
    return projection


def _contains_forbidden_projection_content(value: Any, forbidden_literals: set[str], forbidden_keys: set[str], path: str = "$") -> list[str]:
    hits: list[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            if key in forbidden_keys:
                hits.append(f"{path}.{key}：不得出現禁止欄位 {key}")
            hits.extend(_contains_forbidden_projection_content(item, forbidden_literals, forbidden_keys, f"{path}.{key}"))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            hits.extend(_contains_forbidden_projection_content(item, forbidden_literals, forbidden_keys, f"{path}[{index}]"))
    elif isinstance(value, str):
        for literal in sorted(forbidden_literals):
            if literal and literal in value:
                hits.append(f"{path}：洩漏 test/source 字串 {literal!r}")
    return hits


def validate_training_worker_projection(
    projection: Mapping[str, Any],
    manifest: Mapping[str, Any],
    snapshot: Mapping[str, Any],
) -> dict[str, Any]:
    _ensure_schema("trainingWorkerProjection", projection)
    _require(
        projection["projection_hash"] == record_hash(projection, "projection_hash"),
        "PROJECTION_HASH_MISMATCH",
        "projection_hash 與 projection 內容不一致",
    )
    _require(projection["source_execution_manifest_id"] == manifest["execution_manifest_id"], "PROJECTION_MANIFEST_MISMATCH", "manifest id 不一致")
    _require(projection["execution_manifest_hash"] == manifest["execution_manifest_hash"], "PROJECTION_MANIFEST_MISMATCH", "manifest hash 不一致")
    _require(projection["dataset_snapshot_id"] == snapshot["snapshot_id"], "PROJECTION_SNAPSHOT_MISMATCH", "snapshot id 不一致")
    split = snapshot["split_manifest"]
    _require(projection["train_subject_ids"] == sorted(split["train"]), "PROJECTION_SPLIT_MISMATCH", "train subject projection 不一致")
    _require(projection["validation_subject_ids"] == sorted(split["validation"]), "PROJECTION_SPLIT_MISMATCH", "validation subject projection 不一致")
    allowed_subjects = set(split["train"]) | set(split["validation"])
    expected_files = sorted(
        (
            {
                "path": item["path"],
                "subject_id": item["subject_id"],
                "size_bytes": item["size_bytes"],
                "sha256": item["sha256"],
            }
            for item in snapshot["file_manifest"]
            if item["subject_id"] in allowed_subjects
        ),
        key=lambda row: row["path"],
    )
    _require(projection["files"] == expected_files, "PROJECTION_FILES_MISMATCH", "projection files 不是 snapshot 的 train/validation 子集")
    mounts = {(item["split"], item["mount_path"], item["read_only"]) for item in projection["mounts"]}
    _require(mounts == {("train", "/data/snapshot/train", True), ("validation", "/data/snapshot/validation", True)}, "PROJECTION_MOUNT_MISMATCH", "projection mounts 只允許 train/validation 唯讀掛載")
    test_subjects = set(split["test"]) | set(split["external_test"])
    forbidden_literals: set[str] = set()
    for item in snapshot["file_manifest"]:
        if item["subject_id"] in test_subjects:
            forbidden_literals.update({item["path"], item["sha256"], item["subject_id"], item["source_path"]})
        else:
            forbidden_literals.add(item["source_path"])
    for subject in test_subjects:
        forbidden_literals.add(subject)
        local = subject.split(":", 1)[-1]
        forbidden_literals.add(local)
    hits = _contains_forbidden_projection_content(
        projection,
        forbidden_literals,
        {"source_path", "test", "test_split", "test_subject_ids", "external_test"},
    )
    _require(not hits, "PROJECTION_LEAK", "；".join(hits[:5]))
    return dict(projection)


def validate_training_access(projection: Mapping[str, Any], snapshot: Mapping[str, Any], requested_path: str) -> None:
    """Contract-level mount access check for a training container request."""
    validate_training_worker_projection(projection, _projection_manifest_stub(projection), snapshot)
    if not isinstance(requested_path, str) or requested_path == "":
        raise ContractError("TRAINING_ACCESS_DENIED", "路徑不得為空")
    if requested_path.startswith("/") or "\\" in requested_path:
        raise ContractError("TRAINING_ACCESS_DENIED", f"拒絕絕對路徑或反斜線路徑：{requested_path!r}")
    if any(part in ("", ".", "..") for part in requested_path.split("/")):
        raise ContractError("TRAINING_ACCESS_DENIED", f"拒絕含路徑遍歷的請求：{requested_path!r}")
    allowed = {item["path"] for item in projection["files"]}
    if requested_path not in allowed:
        raise ContractError("TRAINING_ACCESS_DENIED", f"Training projection 無權存取：{requested_path}")
    all_snapshot = {item["path"] for item in snapshot["file_manifest"]}
    if requested_path not in all_snapshot:
        raise ContractError("TRAINING_ACCESS_DENIED", f"Snapshot 不存在檔案：{requested_path}")


def _projection_manifest_stub(projection: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "execution_manifest_id": projection["source_execution_manifest_id"],
        "execution_manifest_hash": projection["execution_manifest_hash"],
        "dataset_snapshot_id": projection["dataset_snapshot_id"],
    }


def validate_training_job(job: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("trainingJob", job)
    _require(
        _parse_timestamp(job["updated_at"]) >= _parse_timestamp(job["created_at"]),
        "INVALID_TIMESTAMP",
        "job.updated_at 不得早於 created_at",
    )
    _require(len(job["run_ids"]) == len(set(job["run_ids"])), "JOB_RUN_DUPLICATE", "run_ids 不得重複")
    return dict(job)


def validate_training_run(run: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("trainingRun", run)
    _require(
        _parse_timestamp(run["updated_at"]) >= _parse_timestamp(run["created_at"]),
        "INVALID_TIMESTAMP",
        "run.updated_at 不得早於 created_at",
    )
    return dict(run)


def apply_job_transition(
    job: Mapping[str, Any],
    next_state: str,
    *,
    updated_at: str,
    run_id: str | None = None,
) -> dict[str, Any]:
    validate_training_job(job)
    current = job["state"]
    _require(
        next_state in JOB_TRANSITIONS[current],
        "JOB_STATE_TRANSITION_INVALID",
        f"Job 不允許狀態轉換 {current} -> {next_state}",
    )
    _require(_parse_timestamp(updated_at) >= _parse_timestamp(job["updated_at"]), "INVALID_TIMESTAMP", "job updated_at 不得倒退")
    result = dict(job)
    result["state"] = next_state
    result["updated_at"] = updated_at
    if next_state == "leased":
        result["attempt_count"] = int(job["attempt_count"]) + 1
        if run_id is not None:
            _require(run_id not in job["run_ids"], "JOB_RUN_DUPLICATE", "run_id 已存在")
            result["run_ids"] = [*job["run_ids"], run_id]
    validate_training_job(result)
    return result


def apply_run_transition(
    run: Mapping[str, Any],
    next_status: str,
    *,
    updated_at: str,
    exit_reason: str | None = None,
) -> dict[str, Any]:
    validate_training_run(run)
    current = run["status"]
    _require(
        next_status in RUN_TRANSITIONS[current],
        "RUN_STATE_TRANSITION_INVALID",
        f"Run 不允許狀態轉換 {current} -> {next_status}",
    )
    _require(_parse_timestamp(updated_at) >= _parse_timestamp(run["updated_at"]), "INVALID_TIMESTAMP", "run updated_at 不得倒退")
    result = dict(run)
    result["status"] = next_status
    result["updated_at"] = updated_at
    if next_status == "running" and result["started_at"] is None:
        result["started_at"] = updated_at
    if next_status in {"completed", "failed", "aborted"}:
        result["finished_at"] = updated_at
        _require(exit_reason is not None and exit_reason.strip() != "", "EXIT_REASON_REQUIRED", "終止 Run 必須提供 exit_reason")
        result["exit_reason"] = exit_reason
    elif exit_reason is not None:
        result["exit_reason"] = exit_reason
    validate_training_run(result)
    return result


def validate_tracking_status_transition(current: str, next_status: str) -> None:
    _require(current in TRACKING_TRANSITIONS, "TRACKING_STATUS_INVALID", f"未知 tracking_status：{current}")
    _require(
        next_status in TRACKING_TRANSITIONS[current],
        "TRACKING_STATUS_TRANSITION_INVALID",
        f"tracking_status 不允許 {current} -> {next_status}",
    )


# ---------------------------------------------------------------------------
# Worker lease / heartbeat / fencing / artifact upload
# ---------------------------------------------------------------------------


def validate_worker_registration(record: Mapping[str, Any]) -> dict[str, Any]:
    return _ensure_schema("workerRegistration", record)


def validate_worker_lease(lease: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("workerLease", lease)
    _require(
        _parse_timestamp(lease["expires_at"]) > _parse_timestamp(lease["created_at"]),
        "LEASE_TIME_INVALID",
        "lease.expires_at 必須晚於 created_at",
    )
    return dict(lease)


def lease_is_active(lease: Mapping[str, Any], server_time: str) -> bool:
    validate_worker_lease(lease)
    return lease["state"] == "active" and _parse_timestamp(server_time) < _parse_timestamp(lease["expires_at"])


def heartbeat_contract(
    lease: Mapping[str, Any],
    worker_id: str,
    fencing_token: int,
    server_time: str,
) -> dict[str, Any]:
    validate_worker_lease(lease)
    accepted = lease["worker_id"] == worker_id and lease["fencing_token"] == fencing_token and lease_is_active(lease, server_time)
    result = {
        "schema_version": 1,
        "worker_id": worker_id,
        "lease_id": lease["lease_id"],
        "fencing_token": fencing_token,
        "accepted": accepted,
        "server_time": server_time,
        "lease_expires_at": lease["expires_at"],
    }
    validate_definition("workerHeartbeat", result)
    return result


def validate_active_fencing(
    lease: Mapping[str, Any],
    *,
    lease_id: str,
    fencing_token: int,
    worker_id: str,
    server_time: str,
    context: str,
) -> None:
    validate_worker_lease(lease)
    _require(lease["lease_id"] == lease_id, "LEASE_MISMATCH", f"{context}：lease_id 不一致")
    _require(lease["worker_id"] == worker_id, "LEASE_MISMATCH", f"{context}：worker_id 不一致")
    _require(lease["state"] == "active", "LEASE_INACTIVE", f"{context}：lease 狀態為 {lease['state']}")
    _require(lease["fencing_token"] == fencing_token, "FENCING_TOKEN_REJECTED", f"{context}：fencing_token 已過期")
    _require(_parse_timestamp(server_time) < _parse_timestamp(lease["expires_at"]), "LEASE_EXPIRED", f"{context}：lease 已到期")


def validate_artifact_record(
    record: Mapping[str, Any],
    *,
    manifest: Mapping[str, Any] | None = None,
    run: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    _ensure_schema("artifactRecord", record)
    expected_privacy, expected_access = ARTIFACT_TYPE_PRIVACY_DEFAULTS[record["artifact_type"]]
    if record["artifact_type"] in {"checkpoint", "model_artifact"}:
        _require(record["privacy_class"] == expected_privacy, "ARTIFACT_PRIVACY_POLICY_VIOLATION", "checkpoint/model artifact 必須 restricted")
        _require(record["access_policy"] == expected_access, "ARTIFACT_ACCESS_POLICY_VIOLATION", "checkpoint/model artifact 必須限制存取")
    if manifest is not None:
        policy = manifest["artifact_upload_policy"]
        _require(record["artifact_type"] in policy["allowed_artifact_types"], "ARTIFACT_TYPE_NOT_ALLOWED", "artifact 類型不在 manifest allowlist")
        _require(record["size_bytes"] <= policy["max_size_bytes"], "ARTIFACT_TOO_LARGE", "artifact 超過 manifest 大小上限")
        _require(record["source_path_class"] == "approved_run_workspace", "ARTIFACT_SOURCE_NOT_APPROVED", "artifact 必須來自核准 run workspace")
    if run is not None:
        _require(record["run_id"] == run["run_id"], "ARTIFACT_RUN_MISMATCH", "artifact.run_id 與 run 不一致")
        _require(record["fencing_token"] == run["fencing_token"], "FENCING_TOKEN_REJECTED", "artifact.fencing_token 與 run 不一致")
    _require(_parse_timestamp(record["updated_at"]) >= _parse_timestamp(record["created_at"]), "INVALID_TIMESTAMP", "artifact updated_at 不得早於 created_at")
    return dict(record)


def validate_artifact_status_transition(current: str, next_status: str) -> None:
    _require(current in ARTIFACT_STATUS_TRANSITIONS, "ARTIFACT_STATUS_INVALID", f"未知 artifact status：{current}")
    _require(
        next_status in ARTIFACT_STATUS_TRANSITIONS[current],
        "ARTIFACT_STATUS_TRANSITION_INVALID",
        f"artifact status 不允許 {current} -> {next_status}",
    )


def _safe_upload_filename(filename: str) -> None:
    _require(isinstance(filename, str) and filename != "", "INVALID_ARTIFACT_FILENAME", "filename 不得為空")
    _require("/" not in filename and "\\" not in filename and ".." not in filename, "INVALID_ARTIFACT_FILENAME", "filename 不得含路徑或 ..")
    _require(not filename.startswith("."), "INVALID_ARTIFACT_FILENAME", "filename 不得以 . 開頭")


def authorize_artifact_upload(
    manifest: Mapping[str, Any],
    run: Mapping[str, Any],
    lease: Mapping[str, Any],
    *,
    upload_id: str,
    worker_id: str,
    fencing_token: int,
    artifact_type: str,
    filename: str,
    server_time: str,
    expires_at: str,
) -> dict[str, Any]:
    validate_training_run(run)
    validate_worker_lease(lease)
    validate_active_fencing(
        lease,
        lease_id=run["lease_id"],
        fencing_token=fencing_token,
        worker_id=worker_id,
        server_time=server_time,
        context="artifact authorization",
    )
    _require(run["worker_id"] == worker_id, "WORKER_MISMATCH", "run 與 worker 不一致")
    _require(run["fencing_token"] == fencing_token, "FENCING_TOKEN_REJECTED", "run fencing token 不一致")
    _require(run["status"] == "running", "RUN_NOT_RUNNING", "只有 running Run 可授權 artifact 上傳")
    policy = manifest["artifact_upload_policy"]
    _require(artifact_type in policy["allowed_artifact_types"], "ARTIFACT_TYPE_NOT_ALLOWED", "artifact 類型不在 manifest allowlist")
    _safe_upload_filename(filename)
    extensions = ARTIFACT_ALLOWED_EXTENSIONS[artifact_type]
    _require(any(filename.lower().endswith(ext) for ext in extensions), "ARTIFACT_EXTENSION_NOT_ALLOWED", f"{artifact_type} 只允許 {sorted(extensions)}")
    _require(_parse_timestamp(expires_at) > _parse_timestamp(server_time), "INVALID_TIMESTAMP", "authorization expires_at 必須晚於 server_time")
    result = {
        "schema_version": 1,
        "upload_id": upload_id,
        "job_id": run["job_id"],
        "run_id": run["run_id"],
        "worker_id": worker_id,
        "lease_id": lease["lease_id"],
        "fencing_token": fencing_token,
        "artifact_type": artifact_type,
        "filename": filename,
        "max_size_bytes": int(policy["max_size_bytes"]),
        "expires_at": expires_at,
    }
    validate_definition("artifactUploadAuthorization", result)
    return result


def begin_artifact_registration(
    authorization: Mapping[str, Any],
    request: Mapping[str, Any],
    manifest: Mapping[str, Any],
    run: Mapping[str, Any],
    lease: Mapping[str, Any],
    *,
    artifact_id: str,
    created_at: str,
    retention_policy: str,
    uri_prefix: str = "artifact://",
) -> dict[str, Any]:
    validate_definition("artifactUploadAuthorization", authorization)
    validate_definition("artifactFinalizeRequest", request)
    validate_training_run(run)
    validate_worker_lease(lease)
    _require(request["upload_id"] == authorization["upload_id"], "UPLOAD_AUTH_MISMATCH", "upload_id 不一致")
    for key in ("job_id", "run_id", "worker_id", "lease_id"):
        _require(request[key] == authorization[key] == run[key], "UPLOAD_AUTH_MISMATCH", f"{key} 不一致")
    _require(request["fencing_token"] == authorization["fencing_token"] == run["fencing_token"], "FENCING_TOKEN_REJECTED", "fencing token 不一致")
    validate_active_fencing(
        lease,
        lease_id=request["lease_id"],
        fencing_token=request["fencing_token"],
        worker_id=request["worker_id"],
        server_time=created_at,
        context="artifact staging registration",
    )
    _require(request["size_bytes"] <= authorization["max_size_bytes"], "ARTIFACT_TOO_LARGE", "artifact 超過授權上限")
    _safe_upload_filename(authorization["filename"])
    policy = manifest["artifact_upload_policy"]
    _require(authorization["artifact_type"] in policy["allowed_artifact_types"], "ARTIFACT_TYPE_NOT_ALLOWED", "artifact 類型不在 manifest allowlist")
    privacy_class, access_policy = ARTIFACT_TYPE_PRIVACY_DEFAULTS[authorization["artifact_type"]]
    record: dict[str, Any] = {
        "schema_version": 1,
        "artifact_id": artifact_id,
        "run_id": request["run_id"],
        "artifact_type": authorization["artifact_type"],
        "uri": f"{uri_prefix}{request['run_id']}/{authorization['filename']}",
        "sha256": request["sha256"],
        "size_bytes": request["size_bytes"],
        "privacy_class": privacy_class,
        "access_policy": access_policy,
        "retention_policy": retention_policy,
        "source_path_class": "approved_run_workspace",
        "fencing_token": request["fencing_token"],
        "status": "pending_staging",
        "created_at": created_at,
        "updated_at": created_at,
    }
    validate_artifact_record(record, manifest=manifest, run=run)
    return record


def complete_artifact_registration(
    record: Mapping[str, Any],
    *,
    lease: Mapping[str, Any],
    current_fencing_token: int,
    server_time: str,
    atomic_rename_completed: bool = True,
) -> dict[str, Any]:
    validate_artifact_record(record)
    _require(record["status"] == "pending_staging", "ARTIFACT_STATUS_INVALID", "只有 pending_staging artifact 可完成登錄")
    # Second fencing check immediately before the formal record becomes available.
    validate_active_fencing(
        lease,
        lease_id=lease["lease_id"],
        fencing_token=current_fencing_token,
        worker_id=lease["worker_id"],
        server_time=server_time,
        context="artifact final registration",
    )
    _require(record["fencing_token"] == current_fencing_token, "FENCING_TOKEN_REJECTED", "artifact fencing token 與目前 lease 不一致")
    if not atomic_rename_completed:
        updated = dict(record)
        updated["status"] = "orphaned"
        updated["updated_at"] = server_time
        validate_artifact_record(updated)
        return updated
    validate_artifact_status_transition(record["status"], "available")
    updated = dict(record)
    updated["status"] = "available"
    updated["updated_at"] = server_time
    validate_artifact_record(updated)
    return updated


# ---------------------------------------------------------------------------
# Tracker event spool and PHI gates
# ---------------------------------------------------------------------------


def _scan_text_for_phi(value: str) -> list[str]:
    findings: list[str] = []
    for code, pattern in _PHI_PATTERNS:
        if pattern.search(value):
            findings.append(code)
    return findings


def sanitize_telemetry(event_type: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """Whitelist-first telemetry gate; pattern scan is an auxiliary defence."""
    _require(event_type in TRACKER_PAYLOAD_ALLOWLIST, "PHI_GATE_REJECTED", f"未允許的 event_type：{event_type}")
    allowed = TRACKER_PAYLOAD_ALLOWLIST[event_type]
    _require(isinstance(payload, Mapping), "PHI_GATE_REJECTED", "payload 必須為物件")
    sanitized: dict[str, Any] = {}
    for key, value in payload.items():
        lowered = str(key).lower()
        _require(key in allowed, "PHI_GATE_REJECTED", f"payload key 不在白名單：{key}")
        # Explicitly allowlisted structured keys (e.g. model_name) are trusted
        # identifiers, not free-text PHI-bearing keys. Every non-allowlisted key
        # is already rejected above with PHI_GATE_REJECTED.
        if any(hint in lowered for hint in PHI_KEY_HINTS) and key != "model_name":
            raise ContractError("PHI_GATE_REJECTED", f"payload key 含禁止的 PHI 類欄位：{key}")
        _require(isinstance(value, allowed[key]) and not isinstance(value, bool) or (bool in allowed[key] and isinstance(value, bool)), "PHI_GATE_REJECTED", f"payload[{key}] 型別不符")
        if isinstance(value, str):
            _require(len(value) <= 120, "PHI_GATE_REJECTED", f"payload[{key}] 字串過長")
            findings = _scan_text_for_phi(value)
            _require(not findings, "PHI_GATE_REJECTED", f"payload[{key}] 疑似 PHI：{','.join(findings)}")
        sanitized[key] = value
    return sanitized


def validate_tracker_event(event: Mapping[str, Any], *, sanitize: bool = True) -> dict[str, Any]:
    _ensure_schema("trackerEvent", event)
    _require(event["payload_hash"] == canonical_hash(event["payload"]), "EVENT_PAYLOAD_HASH_MISMATCH", "payload_hash 與 payload 不一致")
    if sanitize:
        sanitize_telemetry(event["event_type"], event["payload"])
    return dict(event)


def validate_event_sequence(events: Sequence[Mapping[str, Any]], *, expected_run_id: str | None = None) -> list[dict[str, Any]]:
    validated: list[dict[str, Any]] = []
    seen_event_ids: set[str] = set()
    run_id: str | None = expected_run_id
    for index, event in enumerate(events, start=1):
        validate_tracker_event(event)
        _require(event["event_id"] not in seen_event_ids, "EVENT_ID_DUPLICATE", f"event_id 重複：{event['event_id']}")
        seen_event_ids.add(event["event_id"])
        if run_id is None:
            run_id = event["run_id"]
        _require(event["run_id"] == run_id, "EVENT_RUN_MISMATCH", "同一 spool 不得混用 run_id")
        _require(event["sequence_number"] == index, "EVENT_SEQUENCE_GAP", f"sequence_number 必須連續，期望 {index}，實際 {event['sequence_number']}")
        validated.append(dict(event))
    return validated


def append_event_contract(events: Sequence[Mapping[str, Any]], new_event: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Append-only contract simulation. Duplicate event_id is idempotent."""
    existing = validate_event_sequence(events)
    validate_tracker_event(new_event)
    if any(item["event_id"] == new_event["event_id"] for item in existing):
        return existing
    _require(new_event["sequence_number"] == len(existing) + 1, "EVENT_SEQUENCE_GAP", "append event sequence_number 必須接續")
    if existing:
        _require(new_event["run_id"] == existing[0]["run_id"], "EVENT_RUN_MISMATCH", "run_id 不一致")
    return [*existing, dict(new_event)]


def plan_event_sync(events: Sequence[Mapping[str, Any]], synced_event_ids: Iterable[str]) -> list[dict[str, Any]]:
    """Idempotent sync plan: only events whose event_id is not yet synced."""
    validated = validate_event_sequence(events)
    synced = set(synced_event_ids)
    return [event for event in validated if event["event_id"] not in synced]


def check_spool_capacity(free_bytes: int, needed_bytes: int) -> None:
    _require(free_bytes >= needed_bytes, "SPOOL_CAPACITY_EXCEEDED", "磁碟空間不足；LocalTracker 必須明確停止或降級，不得靜默丟棄事件")


def validate_artifact_privacy_gate(
    artifact_type: str,
    filename: str,
    size_bytes: int,
    *,
    privacy_class: str,
    access_policy: str,
) -> None:
    _safe_upload_filename(filename)
    _require(artifact_type in ARTIFACT_ALLOWED_EXTENSIONS, "ARTIFACT_TYPE_NOT_ALLOWED", f"未知 artifact type：{artifact_type}")
    extensions = ARTIFACT_ALLOWED_EXTENSIONS[artifact_type]
    _require(any(filename.lower().endswith(ext) for ext in extensions), "ARTIFACT_EXTENSION_NOT_ALLOWED", "副檔名不在白名單")
    _require(size_bytes >= 0, "ARTIFACT_TOO_LARGE", "artifact 大小不得為負")
    if artifact_type in {"checkpoint", "model_artifact"}:
        expected_privacy, expected_access = ARTIFACT_TYPE_PRIVACY_DEFAULTS[artifact_type]
        _require(privacy_class == expected_privacy, "ARTIFACT_PRIVACY_POLICY_VIOLATION", "checkpoint/model artifact 必須 restricted")
        _require(access_policy == expected_access, "ARTIFACT_ACCESS_POLICY_VIOLATION", "checkpoint/model artifact 必須 restricted_governance")


# ---------------------------------------------------------------------------
# Audit hash chain
# ---------------------------------------------------------------------------


def build_audit_entry(
    *,
    sequence: int,
    timestamp: str,
    actor: str,
    event_type: str,
    subject_ref: str,
    payload: Mapping[str, Any],
    prev_hash: str,
) -> dict[str, Any]:
    entry = {
        "schema_version": 1,
        "sequence": sequence,
        "timestamp": timestamp,
        "actor": actor,
        "event_type": event_type,
        "subject_ref": subject_ref,
        "payload": dict(payload),
        "prev_hash": prev_hash,
    }
    entry["entry_hash"] = record_hash(entry, "entry_hash")
    _ensure_schema("auditEntry", entry)
    _require(entry["entry_hash"] == record_hash(entry, "entry_hash"), "AUDIT_HASH_MISMATCH", "新 audit entry hash 不一致")
    return entry


def validate_audit_entry(entry: Mapping[str, Any], *, previous: Mapping[str, Any] | None = None) -> dict[str, Any]:
    _ensure_schema("auditEntry", entry)
    _require(
        entry["entry_hash"] == record_hash(entry, "entry_hash"),
        "AUDIT_HASH_MISMATCH",
        f"audit sequence {entry['sequence']} entry_hash 不一致",
    )
    if previous is None:
        _require(entry["sequence"] == 1, "AUDIT_SEQUENCE_INVALID", "audit chain 必須從 sequence 1 開始")
        _require(entry["prev_hash"] == "0" * 64, "AUDIT_PREV_HASH_MISMATCH", "genesis prev_hash 必須為 64 個 0")
    else:
        _require(entry["sequence"] == previous["sequence"] + 1, "AUDIT_SEQUENCE_INVALID", "audit sequence 必須連續")
        _require(entry["prev_hash"] == previous["entry_hash"], "AUDIT_PREV_HASH_MISMATCH", "audit prev_hash 與前一筆 entry_hash 不一致")
    return dict(entry)


def validate_audit_chain(entries: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    _require(len(entries) > 0, "AUDIT_CHAIN_EMPTY", "audit chain 不得為空")
    validated: list[dict[str, Any]] = []
    previous: Mapping[str, Any] | None = None
    for entry in entries:
        validate_audit_entry(entry, previous=previous)
        validated.append(dict(entry))
        previous = entry
    return validated


def append_audit_entry(
    entries: Sequence[Mapping[str, Any]],
    *,
    timestamp: str,
    actor: str,
    event_type: str,
    subject_ref: str,
    payload: Mapping[str, Any],
) -> list[dict[str, Any]]:
    validated = validate_audit_chain(entries) if entries else []
    prev_hash = validated[-1]["entry_hash"] if validated else "0" * 64
    entry = build_audit_entry(
        sequence=len(validated) + 1,
        timestamp=timestamp,
        actor=actor,
        event_type=event_type,
        subject_ref=subject_ref,
        payload=payload,
        prev_hash=prev_hash,
    )
    return [*validated, entry]


# ---------------------------------------------------------------------------
# Model template, package, evaluation authority, test usage, registry
# ---------------------------------------------------------------------------


def validate_model_template_approval(record: Mapping[str, Any]) -> dict[str, Any]:
    _ensure_schema("modelTemplateApproval", record)
    _require(record["updated_at"] == record["created_at"], "IMMUTABLE_RECORD_MODIFIED", "template approval 必須 updated_at == created_at")
    _require(record["approved_by"].strip() != "", "APPROVAL_REQUIRED", "approved_by 不得為空")
    _require(record["approval_record_id"].strip() != "", "APPROVAL_REQUIRED", "approval_record_id 不得為空")
    return dict(record)


def validate_model_package_manifest(
    package: Mapping[str, Any],
    *,
    template_approval: Mapping[str, Any] | None = None,
    environment: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    _ensure_schema("modelPackageManifest", package)
    _require_safe_relative(package["weights_path"], "weights_path")
    _require(package["weights_path"].endswith(".pt"), "MODEL_PACKAGE_INVALID", "weights_path 必須為 .pt state_dict")
    _require_safe_relative(package["preprocessing_state_path"], "preprocessing_state_path")
    _require_safe_relative(package["model_card_stub_path"], "model_card_stub_path")
    if template_approval is not None:
        validate_model_template_approval(template_approval)
        _require(package["template_id"] == template_approval["template_id"], "TEMPLATE_MISMATCH", "model package template_id 與核准模板不一致")
        _require(package["template_hash"] == template_approval["template_sha256"], "TEMPLATE_MISMATCH", "model package template_hash 與核准模板不一致")
    if environment is not None:
        _ensure_schema("environment", environment)
        _require(package["container_digest"] == environment["container_digest"], "ENVIRONMENT_MISMATCH", "model package container_digest 與環境不一致")
        _require(package["environment_lock_hash"] == environment["environment_lock_hash"], "ENVIRONMENT_MISMATCH", "model package environment_lock_hash 與環境不一致")
    return dict(package)


def validate_tolerance_policy(policy: Mapping[str, Any]) -> dict[str, Any]:
    _require(isinstance(policy, Mapping), "TOLERANCE_POLICY_INVALID", "tolerance_policy 必須為物件")
    required = {
        "policy_id",
        "policy_hash",
        "labels_must_match_exactly",
        "metric_abs_tolerance",
        "metric_rel_tolerance",
        "fixed_before_evaluation",
    }
    _require(set(policy.keys()) == required, "TOLERANCE_POLICY_INVALID", "tolerance_policy 欄位不完整")
    _require(policy["fixed_before_evaluation"] is True, "TOLERANCE_POLICY_NOT_FIXED", "tolerance policy 必須在評鑑前固定")
    _require(policy["labels_must_match_exactly"] is True, "TOLERANCE_POLICY_INVALID", "分類標籤必須要求完全一致")
    _require(
        policy["policy_hash"] == record_hash(policy, "policy_hash"),
        "TOLERANCE_POLICY_HASH_MISMATCH",
        "tolerance_policy.policy_hash 不一致",
    )
    return dict(policy)


def derive_evaluation_status(*, environment_match: bool, training_self_report_status: str, label_exact_match: bool) -> str:
    if not environment_match:
        return "environment_mismatch"
    if training_self_report_status == "reproducibility_warning" or not label_exact_match:
        return "reproducibility_warning"
    if training_self_report_status == "match" or training_self_report_status == "not_available":
        return "complete"
    raise ContractError("EVALUATION_STATUS_INVALID", f"未知 training_self_report_status：{training_self_report_status}")


def validate_evaluation_manifest(
    manifest: Mapping[str, Any],
    snapshot: Mapping[str, Any],
    status: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    template_approval: Mapping[str, Any],
) -> dict[str, Any]:
    _ensure_schema("evaluationManifest", manifest)
    _require(manifest["updated_at"] == manifest["created_at"], "IMMUTABLE_RECORD_MODIFIED", "immutable EvaluationManifest 必須 updated_at == created_at")
    _require(
        manifest["evaluation_manifest_hash"] == record_hash(manifest, "evaluation_manifest_hash"),
        "EVALUATION_MANIFEST_HASH_MISMATCH",
        "evaluation_manifest_hash 不一致",
    )
    validate_snapshot_for_execution(snapshot, status)
    validate_label_spec(label_spec)
    validate_preprocessing_spec(preprocessing_spec)
    validate_model_template_approval(template_approval)
    _require(manifest["dataset_snapshot_id"] == snapshot["snapshot_id"], "EVALUATION_MANIFEST_MISMATCH", "snapshot id 不一致")
    _require(manifest["snapshot_manifest_hash"] == snapshot["snapshot_manifest_hash"], "EVALUATION_MANIFEST_MISMATCH", "snapshot manifest hash 不一致")
    _require(manifest["split_manifest_hash"] == snapshot["split_manifest_hash"], "EVALUATION_MANIFEST_MISMATCH", "split manifest hash 不一致")
    _require(manifest["test_split_hash"] == compute_test_split_hash(snapshot), "TEST_SPLIT_HASH_MISMATCH", "test_split_hash 不一致")
    _require(manifest["label_spec_hash"] == canonical_hash(label_spec), "EVALUATION_MANIFEST_MISMATCH", "label spec hash 不一致")
    _require(manifest["preprocessing_spec_hash"] == canonical_hash(preprocessing_spec), "EVALUATION_MANIFEST_MISMATCH", "preprocessing spec hash 不一致")
    _require(manifest["template_id"] == template_approval["template_id"], "TEMPLATE_NOT_APPROVED", "template_id 不存在於核准模板")
    _require(manifest["template_hash"] == template_approval["template_sha256"], "TEMPLATE_NOT_APPROVED", "template_hash 與核准模板不一致")
    validate_preprocessing_spec_against_environment(preprocessing_spec, manifest["environment"])
    return dict(manifest)


def validate_evaluation_report(
    report: Mapping[str, Any],
    *,
    evaluation_manifest: Mapping[str, Any],
    snapshot: Mapping[str, Any],
    status: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    template_approval: Mapping[str, Any],
    training_manifest: Mapping[str, Any] | None = None,
    model_package: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    _ensure_schema("evaluationReport", report)
    _require(report["updated_at"] == report["created_at"], "IMMUTABLE_RECORD_MODIFIED", "immutable EvaluationReport 必須 updated_at == created_at")
    _require(report["evaluation_report_hash"] == record_hash(report, "evaluation_report_hash"), "EVALUATION_REPORT_HASH_MISMATCH", "evaluation_report_hash 不一致")
    validate_snapshot_for_execution(snapshot, status)
    validate_label_spec(label_spec)
    validate_preprocessing_spec(preprocessing_spec)
    validate_model_template_approval(template_approval)
    _require(report["evaluation_manifest_id"] == evaluation_manifest["evaluation_manifest_id"], "EVALUATION_REPORT_MISMATCH", "evaluation_manifest_id 不一致")
    _require(report["dataset_snapshot_id"] == snapshot["snapshot_id"] == evaluation_manifest["dataset_snapshot_id"], "EVALUATION_REPORT_MISMATCH", "snapshot id 不一致")
    _require(report["test_split_hash"] == evaluation_manifest["test_split_hash"] == compute_test_split_hash(snapshot), "TEST_SPLIT_HASH_MISMATCH", "test_split_hash 不一致")
    _require(report["model_version_id"] == evaluation_manifest["model_version_id"], "EVALUATION_REPORT_MISMATCH", "model_version_id 不一致")
    _require(report["model_spec_hash"] == evaluation_manifest["model_spec_hash"], "EVALUATION_REPORT_MISMATCH", "model_spec_hash 不一致")
    _require(report["model_artifact_sha256"] == evaluation_manifest["model_artifact_sha256"], "EVALUATION_REPORT_MISMATCH", "model_artifact_sha256 不一致")
    _require(
        report["preprocessing_state_sha256"] == evaluation_manifest["preprocessing_state_sha256"],
        "EVALUATION_REPORT_MISMATCH",
        "preprocessing_state_sha256 不一致",
    )
    _require(report["template_id"] == evaluation_manifest["template_id"] == template_approval["template_id"], "TEMPLATE_NOT_APPROVED", "template_id 不一致")
    _require(report["template_hash"] == evaluation_manifest["template_hash"] == template_approval["template_sha256"], "TEMPLATE_NOT_APPROVED", "template_hash 不一致")
    _require(report["environment"] == evaluation_manifest["environment"], "ENVIRONMENT_MISMATCH", "report environment 與 evaluation manifest 不一致")
    validate_tolerance_policy(report["tolerance_policy"])
    _require(
        report["metric_authority"] == "independent_evaluation_center",
        "EVALUATION_AUTHORITY_INVALID",
        "正式指標只能由 independent_evaluation_center 產生",
    )
    if model_package is not None:
        validate_model_package_manifest(model_package, template_approval=template_approval, environment=evaluation_manifest["environment"])
        _require(report["model_spec_hash"] == model_package["model_spec_hash"], "EVALUATION_REPORT_MISMATCH", "model_spec_hash 與 model package 不一致")
        _require(
            report["preprocessing_state_sha256"] == model_package["preprocessing_state_sha256"],
            "PREPROCESSING_STATE_MISMATCH",
            "Evaluation 必須使用凍結 preprocessing state，不得重新 fit",
        )
    if training_manifest is not None:
        env_matches = training_manifest["environment"] == evaluation_manifest["environment"]
        _require(
            report["environment_match"] is env_matches,
            "ENVIRONMENT_MISMATCH",
            "environment_match 與 training/evaluation environment 比對不一致",
        )
    expected_status = derive_evaluation_status(
        environment_match=report["environment_match"],
        training_self_report_status=report["training_self_report_status"],
        label_exact_match=report["label_exact_match"],
    )
    _require(report["status"] == expected_status, "EVALUATION_STATUS_INCONSISTENT", f"status 應為 {expected_status}")
    _require(report["reproducibility_level"] in {"environment", "computational"}, "BITWISE_REPRODUCIBILITY_NOT_CLAIMED", "第一版不承諾 bitwise reproducibility")
    metrics = report["metrics"]
    labels = metrics["confusion_matrix"]["labels"]
    values = metrics["confusion_matrix"]["values"]
    _require(labels == label_spec["task_labels"], "CONFUSION_MATRIX_LABELS_MISMATCH", "confusion matrix labels 必須等於 task_labels")
    _require(len(values) == len(labels) and all(len(row) == len(labels) for row in values), "CONFUSION_MATRIX_SHAPE_INVALID", "confusion matrix 必須為 N×N")
    _require("baseline_comparison" in metrics, "BASELINE_COMPARISON_REQUIRED", "EvaluationReport metrics 必須包含 baseline_comparison")
    baseline_comparison = metrics["baseline_comparison"]
    _require(
        isinstance(baseline_comparison.get("note"), str) and baseline_comparison["note"].strip() != "",
        "BASELINE_COMPARISON_INVALID",
        "baseline_comparison 必須標記研究對照用途",
    )
    for baseline_name in ("majority_class", "logistic_regression"):
        baseline_entry = baseline_comparison[baseline_name]
        baseline_matrix = baseline_entry["confusion_matrix"]
        baseline_labels = baseline_matrix["labels"]
        baseline_values = baseline_matrix["values"]
        _require(
            baseline_labels == label_spec["task_labels"],
            "BASELINE_COMPARISON_INVALID",
            f"{baseline_name} confusion matrix labels 必須等於 task_labels",
        )
        _require(
            len(baseline_values) == len(baseline_labels)
            and all(len(row) == len(baseline_labels) for row in baseline_values),
            "BASELINE_COMPARISON_INVALID",
            f"{baseline_name} confusion matrix 必須為 N×N",
        )
    _require(
        baseline_comparison["majority_class"]["label"] in label_spec["task_labels"],
        "BASELINE_COMPARISON_INVALID",
        "majority_class label 必須在 task_labels 內",
    )
    test_subjects = set(snapshot["split_manifest"]["test"])
    for row in metrics["per_subject"]:
        _require(row["subject_id"] in test_subjects, "PER_SUBJECT_SPLIT_LEAKAGE", f"per_subject 包含非 test subject：{row['subject_id']}")
    return dict(report)


def validate_test_evaluation_usage(
    usage: Mapping[str, Any],
    report: Mapping[str, Any],
    *,
    history: Sequence[Mapping[str, Any]] = (),
) -> str:
    _ensure_schema("testEvaluationUsage", usage)
    _require(usage["evaluation_id"] == report["evaluation_id"], "TEST_USAGE_MISMATCH", "evaluation_id 不一致")
    _require(usage["dataset_snapshot_id"] == report["dataset_snapshot_id"], "TEST_USAGE_MISMATCH", "dataset_snapshot_id 不一致")
    _require(usage["test_split_hash"] == report["test_split_hash"], "TEST_USAGE_MISMATCH", "test_split_hash 不一致")
    _require(usage["model_version_id"] == report["model_version_id"], "TEST_USAGE_MISMATCH", "model_version_id 不一致")
    _require(usage["model_artifact_sha256"] == report["model_artifact_sha256"], "TEST_USAGE_MISMATCH", "model_artifact_sha256 不一致")
    _require(usage["purpose"] == report["purpose"], "TEST_USAGE_MISMATCH", "purpose 不一致")
    _require(usage["container_digest"] == report["environment"]["container_digest"], "TEST_USAGE_MISMATCH", "container_digest 不一致")
    if usage["purpose"] == "confirmatory":
        _require(
            isinstance(usage["approval_id"], str) and usage["approval_id"].strip() != "",
            "CONFIRMATORY_APPROVAL_REQUIRED",
            "confirmatory test evaluation 必須有 approval_id",
        )
    prior_confirmatory = [
        item
        for item in history
        if item.get("test_split_hash") == usage["test_split_hash"] and item.get("purpose") == "confirmatory"
    ]
    if usage["purpose"] == "confirmatory":
        for prior in prior_confirmatory:
            _require(
                prior.get("approval_id") != usage["approval_id"],
                "REPEAT_APPROVAL_REUSED",
                "重複 confirmatory evaluation 不得重用相同 approval_id",
            )
    risk = "none"
    if prior_confirmatory:
        risk = "possible"
    _require(
        report["test_contamination_risk"] == risk,
        "TEST_CONTAMINATION_RISK_MISMATCH",
        f"test_contamination_risk 應為 {risk}",
    )
    return risk


def validate_model_version(
    version: Mapping[str, Any],
    *,
    report: Mapping[str, Any] | None = None,
    artifact_record: Mapping[str, Any] | None = None,
    model_package: Mapping[str, Any] | None = None,
    template_approval: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    _ensure_schema("modelVersion", version)
    if model_package is not None:
        validate_model_package_manifest(model_package, template_approval=template_approval)
        _require(version["model_spec_id"] == model_package["model_spec_id"], "MODEL_VERSION_MISMATCH", "model_spec_id 不一致")
        _require(version["model_spec_hash"] == model_package["model_spec_hash"], "MODEL_VERSION_MISMATCH", "model_spec_hash 不一致")
    if report is not None:
        _require(version["model_version_id"] == report["model_version_id"], "MODEL_VERSION_MISMATCH", "model_version_id 不一致")
        _require(version["evaluation_report_id"] == report["evaluation_id"], "MODEL_VERSION_MISMATCH", "evaluation_report_id 不一致")
        _require(version["dataset_snapshot_id"] == report["dataset_snapshot_id"], "MODEL_VERSION_MISMATCH", "dataset_snapshot_id 不一致")
        _require(version["artifact_sha256"] == report["model_artifact_sha256"], "MODEL_VERSION_MISMATCH", "artifact_sha256 不一致")
        _require(version["model_spec_hash"] == report["model_spec_hash"], "MODEL_VERSION_MISMATCH", "model_spec_hash 不一致")
    if artifact_record is not None:
        validate_artifact_record(artifact_record)
        _require(version["artifact_id"] == artifact_record["artifact_id"], "MODEL_VERSION_MISMATCH", "artifact_id 不一致")
        _require(version["artifact_sha256"] == artifact_record["sha256"], "MODEL_VERSION_MISMATCH", "artifact_sha256 不一致")
        _require(version["source_run_id"] == artifact_record["run_id"], "MODEL_VERSION_MISMATCH", "source_run_id 與 artifact run 不一致")
    if version["status"] in {"validated", "released"}:
        _require(version["human_review_status"] == "approved", "HUMAN_REVIEW_REQUIRED", "validated/released 必須有人工審核 approved")
        if report is not None:
            _require(report["status"] == "complete", "EVALUATION_NOT_COMPLETE", "validated/released 必須有 complete EvaluationReport")
    return dict(version)


def validate_model_version_transition(
    current_status: str,
    next_status: str,
    *,
    human_review_status: str,
    evaluation_status: str,
) -> None:
    _require(current_status in MODEL_VERSION_TRANSITIONS, "MODEL_STATUS_INVALID", f"未知 model status：{current_status}")
    _require(
        next_status in MODEL_VERSION_TRANSITIONS[current_status],
        "MODEL_STATUS_TRANSITION_INVALID",
        f"ModelVersion 不允許 {current_status} -> {next_status}",
    )
    if next_status == "validated":
        _require(human_review_status == "approved", "HUMAN_REVIEW_REQUIRED", "evaluating -> validated 需要人工審核 approved")
        _require(evaluation_status == "complete", "EVALUATION_NOT_COMPLETE", "evaluating -> validated 需要 complete evaluation")
    if next_status == "released":
        _require(human_review_status == "approved", "HUMAN_REVIEW_REQUIRED", "validated -> released 需要人工審核 approved")


__all__ = [name for name in globals() if not name.startswith("_")]
