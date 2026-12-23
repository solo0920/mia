"""A1 pilot/final-holdout boundaries, QC, governance readiness and usage lock."""

from __future__ import annotations

import copy
import hashlib
import json
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

from backend.preprocessing_contract import sha256_canonical

from .errors import ModelTrustError
from .policy import (
    FINAL_HOLDOUT_MIN_COUNT,
    FINAL_HOLDOUT_NAME,
    FINAL_HOLDOUT_START_SUBJECT,
    FINAL_HOLDOUT_TARGET_COUNT,
    HOLDOUT_SELECTION_RULE_VERSION,
    MIN_DEVELOPMENT_SUBJECTS,
    PILOT_SUBJECT_IDS,
    QC_RULE_VERSION,
    RESERVED_SUBJECT_IDS,
    now_iso,
)

PASSED = "passed"
NOT_EXECUTED = "not_executed"
_SUBJECT_RE = re.compile(r"^S(\d{3})$", re.IGNORECASE)
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_MODEL_EXCLUSION_TOKENS = ("model", "performance", "accuracy", "score", "metric", "prediction")


def _error(code: str, message: str, **details: Any) -> ModelTrustError:
    return ModelTrustError(code, message, details)


def _subject_number(subject: str) -> int | None:
    if not isinstance(subject, str):
        return None
    match = _SUBJECT_RE.match(subject.strip())
    return int(match.group(1)) if match else None


def classify_subject_scope(subject: str) -> str:
    number = _subject_number(subject)
    if number is None:
        return "unknown"
    if 1 <= number <= 8:
        return "pilot_development"
    if number in {9, 10}:
        return "reserved"
    return "final_holdout_candidate"


def validate_pilot_subjects(subjects: Sequence[str]) -> dict[str, Any]:
    if not isinstance(subjects, Sequence) or isinstance(subjects, (str, bytes)):
        raise _error("PILOT_SPLIT_VIOLATION", "pilot subjects 必須是清單")
    invalid: list[str] = []
    reserved: list[str] = []
    for subject in subjects:
        number = _subject_number(subject)
        if number is None or not (1 <= number <= 8):
            invalid.append(str(subject))
            if number in {9, 10}:
                reserved.append(str(subject))
    if invalid:
        raise _error(
            "PILOT_SPLIT_VIOLATION",
            "pilot／development 僅允許 S001–S008；保留受試者與其他資料不可用於 pilot 或調參",
            reason="reserved_subject_used" if reserved else "outside_pilot_scope",
            invalid_subjects=invalid,
        )
    return {"valid": True, "subjects": sorted(set(str(item) for item in subjects))}


def assert_holdout_naming(name: Any) -> str:
    if not isinstance(name, str) or name.strip() != FINAL_HOLDOUT_NAME:
        raise _error(
            "INVALID_HOLDOUT_NAMING",
            f"正式 holdout 名稱必須是「{FINAL_HOLDOUT_NAME}」，不得稱為 external validation",
            actual=name,
            expected=FINAL_HOLDOUT_NAME,
        )
    return FINAL_HOLDOUT_NAME


def _normalize_qc_entry(subject: str, entry: Mapping[str, Any], qc_rule_version: str, evaluated_at: str) -> dict[str, Any]:
    passed = bool(entry.get("passed")) and not list(entry.get("issues") or [])
    issues = [str(item) for item in (entry.get("issues") or [])]
    return {
        "subject_id": subject,
        "passed": passed,
        "issues": issues,
        "files": copy.deepcopy(entry.get("files") or []),
        "qc_rule_version": str(entry.get("qc_rule_version") or qc_rule_version),
        "evaluated_at": str(entry.get("evaluated_at") or evaluated_at),
    }


def select_preregistered_holdout(
    qc_results: Mapping[str, Mapping[str, Any]],
    *,
    excluded_subjects: Mapping[str, Mapping[str, Any]] | None = None,
    target_count: int = FINAL_HOLDOUT_TARGET_COUNT,
    min_count: int = FINAL_HOLDOUT_MIN_COUNT,
    qc_rule_version: str = QC_RULE_VERSION,
    evaluated_at: str | None = None,
    dataset_id: str = "eegmmidb",
    version: str = "1.0.0",
) -> dict[str, Any]:
    if not isinstance(qc_results, Mapping):
        raise _error("INVALID_HOLDOUT_QC", "qc_results 必須是物件")
    if target_count < min_count or min_count < 1:
        raise _error("INVALID_HOLDOUT_RULE", "holdout target_count/min_count 無效")
    when = evaluated_at or now_iso()
    candidates: list[str] = []
    excluded: list[dict[str, Any]] = []
    qc_passed: dict[str, dict[str, Any]] = {}
    for subject in sorted(qc_results, key=lambda item: (_subject_number(item) or 10**9, str(item))):
        if classify_subject_scope(subject) != "final_holdout_candidate":
            continue
        entry = qc_results[subject]
        if not isinstance(entry, Mapping):
            entry = {"passed": False, "issues": ["invalid_qc_record"]}
        normalized = _normalize_qc_entry(subject, entry, qc_rule_version, when)
        candidates.append(subject)
        if normalized["passed"]:
            qc_passed[subject] = normalized
        else:
            excluded.append(
                {
                    "subject_id": subject,
                    "reason_code": "qc_failed",
                    "issues": list(normalized["issues"]),
                    "evidence": {"issues": list(normalized["issues"]), "files": normalized["files"]},
                    "qc_rule_version": normalized["qc_rule_version"],
                    "evaluated_at": normalized["evaluated_at"],
                }
            )
    manual_excluded: dict[str, dict[str, Any]] = {}
    if excluded_subjects:
        if not isinstance(excluded_subjects, Mapping):
            raise _error("INVALID_HOLDOUT_EXCLUSION", "excluded_subjects 必須是物件")
        for subject, record in excluded_subjects.items():
            if classify_subject_scope(subject) != "final_holdout_candidate":
                continue
            record = dict(record or {})
            reason_code = str(record.get("reason_code") or "qc_failed")
            evidence = record.get("evidence", "")
            text = f"{reason_code} {evidence}".lower()
            if any(token in text for token in _MODEL_EXCLUSION_TOKENS):
                raise _error(
                    "MODEL_BASED_EXCLUSION_FORBIDDEN",
                    "不得依模型表現、分數或預測結果排除 final holdout 受試者",
                    subject_id=subject,
                    reason_code=reason_code,
                )
            item = {
                "subject_id": subject,
                "reason_code": reason_code,
                "evidence": copy.deepcopy(evidence),
                "qc_rule_version": qc_rule_version,
                "evaluated_at": when,
            }
            manual_excluded[subject] = item
            excluded.append(item)

    eligible = [subject for subject in sorted(qc_passed, key=lambda item: (_subject_number(item) or 10**9, item)) if subject not in manual_excluded]
    selected = eligible[:target_count]
    ready = len(selected) >= min_count
    split_payload = {
        "dataset_id": dataset_id,
        "version": version,
        "selection_rule_version": HOLDOUT_SELECTION_RULE_VERSION,
        "qc_rule_version": qc_rule_version,
        "subjects": selected,
    }
    split_hash = sha256_canonical(split_payload)
    return {
        "ready": ready,
        "status": PASSED if ready else NOT_EXECUTED,
        "reason": None if ready else "insufficient_final_holdout",
        "holdout_name": FINAL_HOLDOUT_NAME,
        "selected_subjects": selected,
        "candidate_subjects": candidates,
        "eligible_subjects": eligible,
        "excluded": sorted(excluded, key=lambda item: item["subject_id"]),
        "subject_count": len(selected),
        "target_count": target_count,
        "min_count": min_count,
        "split_hash": split_hash,
        "selection_rule": {
            "start_subject": FINAL_HOLDOUT_START_SUBJECT,
            "order": "ascending_subject",
            "target_count": target_count,
            "min_count": min_count,
            "selection_rule_version": HOLDOUT_SELECTION_RULE_VERSION,
        },
        "qc_rule_version": qc_rule_version,
        "counts_before_exclusion": len(candidates),
        "counts_after_exclusion": len(eligible),
        "total_excluded_count": len(excluded),
        "hardcoded_exclusions": False,
        "evaluated_at": when,
    }


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def qc_validate_eeg_file(
    path: Path | str,
    contract: Mapping[str, Any],
    *,
    expected_sha256: str | None = None,
    expected_size: int | None = None,
) -> dict[str, Any]:
    file_path = Path(path)
    issues: list[str] = []
    result: dict[str, Any] = {
        "path": str(file_path),
        "passed": False,
        "issues": issues,
        "sha256": None,
        "size_bytes": None,
        "sfreq": None,
        "channel_count": None,
        "channel_names": [],
        "t1_t2_present": False,
        "qc_rule_version": QC_RULE_VERSION,
    }
    if not file_path.is_file() or file_path.is_symlink():
        issues.append("file_missing_or_symlink")
        return result
    try:
        result["size_bytes"] = file_path.stat().st_size
        result["sha256"] = _sha256_file(file_path)
    except OSError as exc:
        issues.append(f"file_unreadable:{type(exc).__name__}")
        return result
    if expected_sha256 is not None and result["sha256"] != expected_sha256:
        issues.append("sha256_mismatch")
    if expected_size is not None and result["size_bytes"] != expected_size:
        issues.append("size_mismatch")
    try:
        import mne

        mne.set_log_level("ERROR")
        suffix = file_path.suffix.lower()
        if suffix == ".edf":
            raw = mne.io.read_raw_edf(str(file_path), preload=True, verbose="ERROR")
        elif suffix == ".bdf":
            raw = mne.io.read_raw_bdf(str(file_path), preload=True, verbose="ERROR")
        elif suffix == ".fif":
            raw = mne.io.read_raw_fif(str(file_path), preload=True, verbose="ERROR")
        else:
            issues.append(f"unsupported_format:{suffix}")
            return result
    except Exception as exc:  # noqa: BLE001
        issues.append(f"unreadable_eeg:{type(exc).__name__}")
        return result

    sfreq = float(raw.info["sfreq"])
    result["sfreq"] = sfreq
    if abs(sfreq - 160.0) > 1e-6:
        issues.append(f"sfreq_mismatch:{sfreq}")
    contract_sfreq = contract.get("sampling_rate_hz") if isinstance(contract, Mapping) else None
    if isinstance(contract_sfreq, (int, float)) and abs(sfreq - float(contract_sfreq)) > 1e-6:
        issues.append(f"sfreq_contract_mismatch:{contract_sfreq}")
    channel_count = len(raw.ch_names)
    result["channel_count"] = channel_count
    result["channel_names"] = list(raw.ch_names)
    if channel_count != 64:
        issues.append(f"channel_count_mismatch:{channel_count}")
    contract_channels = contract.get("channel_names") if isinstance(contract, Mapping) else None
    if isinstance(contract_channels, list):
        if channel_count != len(contract_channels):
            issues.append("channel_count_contract_mismatch")
        if list(raw.ch_names) != list(contract_channels):
            issues.append("channel_names_mismatch")
    contract_unit = contract.get("unit") if isinstance(contract, Mapping) else None
    source_unit = contract.get("source_unit") if isinstance(contract, Mapping) else None
    if contract_unit != "uV" or source_unit not in {"V", "uV"}:
        issues.append("unit_mismatch")
    data = raw.get_data()
    if data.size and not bool((data == data).all()):
        issues.append("non_finite_samples")

    descriptions = {str(desc).strip() for desc in raw.annotations.description}
    t1_t2_present = {"T1", "T2"}.issubset(descriptions)
    result["t1_t2_present"] = t1_t2_present
    if not t1_t2_present:
        issues.append("missing_t1_t2_events")
    else:
        try:
            events, _ = mne.events_from_annotations(raw, event_id={"T1": 1, "T2": 2}, verbose="ERROR")
            if len(events) == 0:
                issues.append("missing_t1_t2_events")
        except Exception as exc:  # noqa: BLE001
            issues.append(f"unparseable_events:{type(exc).__name__}")
    result["passed"] = not issues
    return result


def evaluate_subject_qc(
    subject_id: str,
    files: Sequence[Path | str | Mapping[str, Any]],
    contract: Mapping[str, Any],
    *,
    qc_rule_version: str = QC_RULE_VERSION,
    evaluated_at: str | None = None,
) -> dict[str, Any]:
    file_results: list[dict[str, Any]] = []
    issues: list[str] = []
    seen_paths: set[str] = set()
    for entry in files:
        expected_sha256 = None
        expected_size = None
        if isinstance(entry, Mapping):
            raw_path = entry.get("absolute_path") or entry.get("path")
            if not raw_path:
                file_results.append({"path": None, "passed": False, "issues": ["missing_path"], "qc_rule_version": qc_rule_version})
                issues.append("missing_path")
                continue
            path = Path(str(raw_path))
            expected_sha256 = entry.get("source_sha256")
            size_raw = entry.get("size_bytes")
            expected_size = int(size_raw) if isinstance(size_raw, int) and not isinstance(size_raw, bool) else None
            display_path = str(entry.get("path") or path)
        else:
            path = Path(entry)
            display_path = str(entry)
        key = str(path.resolve()) if path.exists() else display_path
        if key in seen_paths:
            issues.append("duplicate_file")
        seen_paths.add(key)
        checked = qc_validate_eeg_file(
            path,
            contract,
            expected_sha256=expected_sha256,
            expected_size=expected_size,
        )
        checked["path"] = display_path
        checked["qc_rule_version"] = qc_rule_version
        file_results.append(checked)
        issues.extend(checked["issues"])
    if not file_results:
        issues.append("no_files")
    passed = bool(file_results) and all(item.get("passed") for item in file_results) and not issues
    return {
        "subject_id": subject_id,
        "passed": passed,
        "issues": sorted(set(issues)),
        "files": file_results,
        "qc_rule_version": qc_rule_version,
        "evaluated_at": evaluated_at or now_iso(),
    }


def evaluate_governance_readiness(
    manifest: Mapping[str, Any] | None,
    approval: Mapping[str, Any] | None,
    lockfile: Mapping[str, Any] | None,
    *,
    selected_subjects: Sequence[str],
    raw_root: Path | str | None = None,
) -> dict[str, Any]:
    reasons: list[str] = []
    selected = [str(item) for item in selected_subjects]
    if len(set(selected)) < FINAL_HOLDOUT_MIN_COUNT:
        reasons.append("insufficient_final_holdout")
    if not isinstance(manifest, Mapping) or not isinstance(manifest.get("entries"), list):
        reasons.append("manifest_invalid")
        manifest = {}
    if not isinstance(approval, Mapping) or not isinstance(approval.get("approved_for"), Mapping):
        reasons.append("approval_invalid")
        approval = {}
    approved_for = approval.get("approved_for") if isinstance(approval.get("approved_for"), Mapping) else {}
    if approved_for.get("download") is not True:
        reasons.append("download_not_approved")
    if approved_for.get("redistribution") is True:
        reasons.append("redistribution_not_allowed")
    if approved_for.get("remote_transfer") is True:
        reasons.append("remote_transfer_not_allowed")
    if not isinstance(lockfile, Mapping) or not isinstance(lockfile.get("files"), list):
        reasons.append("lockfile_missing")
        lockfile = {}
    manifest_entries = [entry for entry in manifest.get("entries", []) if isinstance(entry, Mapping) and isinstance(entry.get("path"), str)]
    lock_entries = {
        str(entry.get("path")): entry
        for entry in lockfile.get("files", [])
        if isinstance(entry, Mapping) and isinstance(entry.get("path"), str)
    }
    by_subject: dict[str, list[Mapping[str, Any]]] = {subject: [] for subject in selected}
    for entry in manifest_entries:
        subject = str(entry["path"]).split("/", 1)[0].upper()
        if subject in by_subject:
            by_subject[subject].append(entry)
    dataset_id = str(manifest.get("dataset_id") or "eegmmidb")
    version = str(manifest.get("version") or "1.0.0")
    base = None
    if raw_root is not None:
        candidate = Path(raw_root) / "raw" / dataset_id / version
        base = candidate if candidate.is_dir() else Path(raw_root)
    for subject in selected:
        entries = by_subject.get(subject, [])
        if not entries:
            reasons.append(f"manifest_missing_subject:{subject}")
            continue
        for entry in entries:
            rel_path = str(entry["path"])
            locked = lock_entries.get(rel_path)
            if locked is None:
                reasons.append(f"lockfile_missing_file:{rel_path}")
                continue
            source_sha = entry.get("source_sha256")
            actual_sha = locked.get("actual_sha256")
            if isinstance(source_sha, str) and actual_sha != source_sha:
                reasons.append(f"lockfile_hash_mismatch:{rel_path}")
            if base is not None:
                raw_file = base / rel_path
                if not raw_file.is_file() or raw_file.is_symlink():
                    reasons.append(f"raw_missing:{rel_path}")
                else:
                    try:
                        if _sha256_file(raw_file) != (actual_sha or source_sha):
                            reasons.append(f"raw_hash_mismatch:{rel_path}")
                    except OSError:
                        reasons.append(f"raw_unreadable:{rel_path}")
    unique_reasons = sorted(set(reasons))
    return {
        "ready": not unique_reasons,
        "reasons": unique_reasons,
        "selected_subjects": selected,
        "manifest_sha256": sha256_canonical(manifest) if manifest else None,
        "approval_sha256": sha256_canonical(approval) if approval else None,
        "lockfile_present": isinstance(lockfile, Mapping) and isinstance(lockfile.get("files"), list),
        "dataset_id": dataset_id,
        "version": version,
    }


def evaluate_final_holdout_readiness(
    selection: Mapping[str, Any],
    *,
    manifest: Mapping[str, Any] | None,
    approval: Mapping[str, Any] | None,
    lockfile: Mapping[str, Any] | None,
    raw_root: Path | str | None = None,
) -> dict[str, Any]:
    if not isinstance(selection, Mapping) or not selection.get("ready"):
        reason = str((selection or {}).get("reason") or "insufficient_final_holdout")
        return {
            "ready": False,
            "status": NOT_EXECUTED,
            "reason": reason,
            "reasons": [reason],
            "holdout_name": FINAL_HOLDOUT_NAME,
            "selected_subjects": list((selection or {}).get("selected_subjects") or []),
            "split_hash": (selection or {}).get("split_hash"),
            "subject_count": len((selection or {}).get("selected_subjects") or []),
            "selection": copy.deepcopy(dict(selection or {})),
        }
    governance = evaluate_governance_readiness(
        manifest,
        approval,
        lockfile,
        selected_subjects=list(selection.get("selected_subjects") or []),
        raw_root=raw_root,
    )
    if not governance["ready"]:
        return {
            "ready": False,
            "status": NOT_EXECUTED,
            "reason": "holdout_governance_not_ready",
            "reasons": governance["reasons"],
            "holdout_name": FINAL_HOLDOUT_NAME,
            "selected_subjects": list(selection.get("selected_subjects") or []),
            "split_hash": selection.get("split_hash"),
            "subject_count": len(selection.get("selected_subjects") or []),
            "governance": governance,
            "selection": copy.deepcopy(dict(selection)),
        }
    return {
        "ready": True,
        "status": PASSED,
        "reason": None,
        "reasons": [],
        "holdout_name": FINAL_HOLDOUT_NAME,
        "selected_subjects": list(selection.get("selected_subjects") or []),
        "split_hash": selection.get("split_hash"),
        "subject_count": len(selection.get("selected_subjects") or []),
        "governance": governance,
        "selection": copy.deepcopy(dict(selection)),
    }


def verify_final_holdout_ready(
    workspace_root: Path | str,
    data_root: Path | str,
    selection: Mapping[str, Any],
    *,
    dataset_id: str = "eegmmidb",
    version: str = "1.0.0",
) -> dict[str, Any]:
    if not isinstance(selection, Mapping) or not selection.get("ready"):
        return evaluate_final_holdout_readiness(
            selection if isinstance(selection, Mapping) else {},
            manifest=None,
            approval=None,
            lockfile=None,
        )
    from backend.governance.manifest import load_approval, load_manifest
    from backend.governance.service import GovernanceService
    from backend.governance.storage import StorageLayout

    workspace = Path(workspace_root).expanduser().resolve()
    data_root_path = Path(data_root).expanduser().resolve()
    reasons: list[str] = []
    try:
        manifest = load_manifest(workspace, dataset_id, version).manifest
        approval = load_approval(workspace, dataset_id, version).approval
    except Exception as exc:  # noqa: BLE001
        return {
            "ready": False,
            "status": NOT_EXECUTED,
            "reason": "holdout_governance_not_ready",
            "reasons": [f"manifest_or_approval_invalid:{type(exc).__name__}"],
            "holdout_name": FINAL_HOLDOUT_NAME,
            "selected_subjects": list(selection.get("selected_subjects") or []),
            "split_hash": selection.get("split_hash"),
            "subject_count": len(selection.get("selected_subjects") or []),
        }
    try:
        service = GovernanceService(workspace, data_root_path)
        decision = service.verify_and_gate(dataset_id, version, "download", audit=False)
        if not decision.allowed:
            reasons.extend(decision.reason_codes or ["download_not_approved"])
    except Exception as exc:  # noqa: BLE001
        reasons.append(f"governance_check_failed:{type(exc).__name__}")
    storage = StorageLayout(data_root_path)
    lockfile_path = storage.lockfile_path(dataset_id, version)
    lockfile = None
    if lockfile_path.is_file() and not lockfile_path.is_symlink():
        try:
            lockfile = storage.read_json(lockfile_path)
        except Exception:  # noqa: BLE001
            lockfile = None
    governance = evaluate_governance_readiness(
        manifest,
        approval,
        lockfile,
        selected_subjects=list(selection.get("selected_subjects") or []),
        raw_root=data_root_path,
    )
    reasons.extend(governance.get("reasons") or [])
    unique = sorted(set(reasons))
    if unique:
        return {
            "ready": False,
            "status": NOT_EXECUTED,
            "reason": "holdout_governance_not_ready",
            "reasons": unique,
            "holdout_name": FINAL_HOLDOUT_NAME,
            "selected_subjects": list(selection.get("selected_subjects") or []),
            "split_hash": selection.get("split_hash"),
            "subject_count": len(selection.get("selected_subjects") or []),
            "governance": governance,
        }
    return {
        "ready": True,
        "status": PASSED,
        "reason": None,
        "reasons": [],
        "holdout_name": FINAL_HOLDOUT_NAME,
        "selected_subjects": list(selection.get("selected_subjects") or []),
        "split_hash": selection.get("split_hash"),
        "subject_count": len(selection.get("selected_subjects") or []),
        "governance": governance,
    }


class HoldoutUsageRegistry:
    """Persists holdout lock/disclosure state; disclosed holdout cannot be reused."""

    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.dir = self.data_root / "model-trust" / "holdout-usage"
        self._lock = threading.RLock()

    def _path(self, split_hash: str) -> Path:
        if not isinstance(split_hash, str) or not _SHA256_RE.match(split_hash):
            raise _error("INVALID_SPLIT_HASH", "split_hash 必須是 64 位 hex")
        return self.dir / f"{split_hash}.json"

    def _read(self, split_hash: str) -> dict[str, Any] | None:
        path = self._path(split_hash)
        if not path.is_file() or path.is_symlink():
            return None
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise _error("INVALID_HOLDOUT_LOCK", f"holdout 鎖檔無法讀取：{exc}") from exc
        if not isinstance(payload, dict):
            raise _error("INVALID_HOLDOUT_LOCK", "holdout 鎖檔格式無效")
        return payload

    def _write(self, split_hash: str, payload: Mapping[str, Any]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        path = self._path(split_hash)
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        tmp.replace(path)

    def lock_holdout(
        self,
        split: Mapping[str, Any],
        *,
        model: Mapping[str, Any],
        contract_sha256: str,
        protocol_sha256: str,
        locked_at: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(split, Mapping) or not split.get("ready"):
            raise _error(
                "HOLDOUT_NOT_READY",
                "final holdout 尚未通過選取／QC／治理 readiness，不可凍結或執行",
                reason=(split or {}).get("reason") if isinstance(split, Mapping) else None,
            )
        holdout_name = assert_holdout_naming(split.get("holdout_name"))
        split_hash = str(split.get("split_hash") or "")
        with self._lock:
            existing = self._read(split_hash)
            if existing is not None:
                if existing.get("state") == "disclosed":
                    raise _error("HOLDOUT_REUSED_AFTER_DISCLOSURE", "此 final holdout 已揭露，不可再次鎖定或重用")
                raise _error("HOLDOUT_ALREADY_LOCKED", "此 final holdout 已鎖定")
            if not isinstance(model, Mapping) or not model.get("model_id"):
                raise _error("MODEL_FROZEN_REQUIRED", "需要凍結的 model 身分")
            if self._read(split_hash) is not None:
                raise _error("HOLDOUT_ALREADY_LOCKED", "此 final holdout 已鎖定")

            def _hash(value: Any, field: str) -> str:
                if not isinstance(value, str) or not _SHA256_RE.match(value):
                    raise _error("MODEL_FROZEN_REQUIRED", f"{field} 必須是 64 位 hex", field=field)
                return value

            record = {
                "schema_version": 1,
                "split_hash": split_hash,
                "state": "locked",
                "holdout_name": holdout_name,
                "selected_subjects": list(split.get("selected_subjects") or []),
                "selection_rule_version": (split.get("selection_rule") or {}).get("selection_rule_version")
                if isinstance(split.get("selection_rule"), Mapping)
                else HOLDOUT_SELECTION_RULE_VERSION,
                "qc_rule_version": split.get("qc_rule_version", QC_RULE_VERSION),
                "model": copy.deepcopy(dict(model)),
                "contract_sha256": _hash(contract_sha256, "contract_sha256"),
                "protocol_sha256": _hash(protocol_sha256, "protocol_sha256"),
                "locked_at": locked_at or now_iso(),
                "disclosed_at": None,
                "disclosure_report_sha256": None,
                "authorized_evaluations": 0,
            }
            self._write(split_hash, record)
            return copy.deepcopy(record)

    def authorize_evaluation(
        self,
        split_hash: str,
        *,
        model: Mapping[str, Any],
        contract_sha256: str,
        protocol_sha256: str,
    ) -> dict[str, Any]:
        with self._lock:
            record = self._read(split_hash)
            if record is None:
                raise _error("HOLDOUT_LOCK_ORDER_VIOLATION", "final holdout 尚未依序完成選取／治理／凍結鎖定")
            if record.get("state") == "disclosed":
                raise _error("HOLDOUT_REUSED_AFTER_DISCLOSURE", "final holdout 結果已揭露，禁止重用或調參")
            if (
                record.get("model") != dict(model or {})
                or record.get("contract_sha256") != contract_sha256
                or record.get("protocol_sha256") != protocol_sha256
            ):
                raise _error("HOLDOUT_FROZEN_MISMATCH", "評估的 model／contract／protocol 與凍結 holdout 鎖定不符")
            record["authorized_evaluations"] = int(record.get("authorized_evaluations", 0)) + 1
            record["last_authorized_at"] = now_iso()
            self._write(split_hash, record)
            return copy.deepcopy(record)

    def mark_disclosed(
        self,
        split_hash: str,
        *,
        report_sha256: str,
        disclosed_at: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            record = self._read(split_hash)
            if record is None:
                raise _error("HOLDOUT_LOCK_ORDER_VIOLATION", "final holdout 尚未鎖定，不可宣告揭露")
            if record.get("state") == "disclosed":
                raise _error("HOLDOUT_REUSED_AFTER_DISCLOSURE", "final holdout 已揭露")
            if not isinstance(report_sha256, str) or not _SHA256_RE.match(report_sha256):
                raise _error("INVALID_REPORT_HASH", "disclosure report_sha256 必須是 64 位 hex")
            record["state"] = "disclosed"
            record["disclosed_at"] = disclosed_at or now_iso()
            record["disclosure_report_sha256"] = report_sha256
            self._write(split_hash, record)
            return copy.deepcopy(record)


def evaluate_external_dataset_governance(
    dataset_id: str,
    version: str,
    *,
    manifest: Mapping[str, Any] | None,
    approval: Mapping[str, Any] | None,
) -> dict[str, Any]:
    if (
        not isinstance(manifest, Mapping)
        or not isinstance(approval, Mapping)
        or manifest.get("dataset_id") != dataset_id
        or str(manifest.get("version")) != str(version)
    ):
        return {
            "eligible": False,
            "status": NOT_EXECUTED,
            "reason": "external_data_not_approved",
            "dataset_id": dataset_id,
            "version": version,
            "details": "外部資料缺少核准 manifest／approval，拒絕下載或納入 A1",
        }
    approved_for = approval.get("approved_for")
    if not isinstance(approved_for, Mapping) or approved_for.get("download") is not True or approved_for.get("training") is not True:
        return {
            "eligible": False,
            "status": NOT_EXECUTED,
            "reason": "external_data_not_approved",
            "dataset_id": dataset_id,
            "version": version,
            "details": "外部資料未核准 download／training",
        }
    return {
        "eligible": True,
        "status": PASSED,
        "reason": None,
        "dataset_id": dataset_id,
        "version": version,
    }
