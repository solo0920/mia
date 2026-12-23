"""Versioned A1 experiment procedure and threshold policy (provisional -> confirmed)."""

from __future__ import annotations

import copy
import re
from datetime import datetime, timezone
from typing import Any, Mapping

from backend.preprocessing_contract import sha256_canonical

from .errors import ModelTrustError

SCHEMA_VERSION = 1
PROCEDURE_VERSION = "a1-procedure-1"
THRESHOLD_POLICY_VERSION = "a1-threshold-policy-1"
REPORT_VERSION = "a1-report-1"
HOLDOUT_SELECTION_RULE_VERSION = "a1-final-holdout-selection-1"
QC_RULE_VERSION = "a1-qc-1"

REQUIRED_SEEDS = (42, 43, 44, 45, 46)
DEFAULT_BOOTSTRAP_RESAMPLES = 1000
DEFAULT_BOOTSTRAP_SEED = 20261222
DEFAULT_CONFIDENCE = 0.95
MIN_DEVELOPMENT_SUBJECTS = 5
MIN_RECORDINGS_PER_SUBJECT = 2
MIN_TRIALS_PER_CLASS = 10
MIN_SEEDS = 5
MIN_BOOTSTRAP_RESAMPLES = 1000
PILOT_SUBJECT_IDS = tuple(f"S{index:03d}" for index in range(1, 9))
RESERVED_SUBJECT_IDS = ("S009", "S010")
FINAL_HOLDOUT_START_SUBJECT = "S011"
FINAL_HOLDOUT_TARGET_COUNT = 20
FINAL_HOLDOUT_MIN_COUNT = 10
FINAL_HOLDOUT_NAME = "同資料集 subject-independent final holdout"
REQUIRED_ABLATION_ELECTRODES = ("Fp1", "Fp2", "AF3", "AF4", "F7", "F8", "T7", "T8")
STRESS_HIGH_BRANCH = "high_gt_40hz"
STRESS_LOW_BRANCH = "low_lt_4hz"
STRESS_HIGH_CUTOFF_HZ = 40.0
STRESS_LOW_CUTOFF_HZ = 4.0
STRESS_NOTCH_HZ = 60.0
STRESS_NOTCH_Q = 30.0

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _error(code: str, message: str, **details: Any) -> ModelTrustError:
    return ModelTrustError(code, message, details)


def default_procedure() -> dict[str, Any]:
    return {
        "procedure_version": PROCEDURE_VERSION,
        "minimum_development_subjects": MIN_DEVELOPMENT_SUBJECTS,
        "minimum_recordings_per_subject": MIN_RECORDINGS_PER_SUBJECT,
        "minimum_trials_per_class": MIN_TRIALS_PER_CLASS,
        "seeds": list(REQUIRED_SEEDS),
        "minimum_seeds": MIN_SEEDS,
        "bootstrap": {
            "method": "subject_level_bootstrap_percentile",
            "resamples": DEFAULT_BOOTSTRAP_RESAMPLES,
            "seed": DEFAULT_BOOTSTRAP_SEED,
            "confidence": DEFAULT_CONFIDENCE,
            "unit": "subject",
        },
        "pilot_subjects": list(PILOT_SUBJECT_IDS),
        "reserved_subjects": list(RESERVED_SUBJECT_IDS),
        "final_holdout": {
            "start_subject": FINAL_HOLDOUT_START_SUBJECT,
            "order": "ascending_subject",
            "target_count": FINAL_HOLDOUT_TARGET_COUNT,
            "min_count": FINAL_HOLDOUT_MIN_COUNT,
            "selection_rule_version": HOLDOUT_SELECTION_RULE_VERSION,
            "qc_rule_version": QC_RULE_VERSION,
            "name": FINAL_HOLDOUT_NAME,
        },
        "ablation": {
            "required_electrodes": list(REQUIRED_ABLATION_ELECTRODES),
        },
        "stress": {
            "high_branch": {
                "cutoff_hz": STRESS_HIGH_CUTOFF_HZ,
                "notch_hz": STRESS_NOTCH_HZ,
                "notch_q": STRESS_NOTCH_Q,
            },
            "low_branch": {"cutoff_hz": STRESS_LOW_CUTOFF_HZ},
        },
    }


def default_thresholds() -> dict[str, Any]:
    return {
        "primary_performance": {
            "balanced_accuracy_mean_offset": 0.15,
            "macro_f1_mean_offset": 0.10,
            "balanced_accuracy_ci_lower_offset_exclusive": 0.05,
        },
        "channel_ablation": {
            "pass_mean_max": 0.10,
            "pass_ci_upper_max": 0.15,
            "fail_mean_min": 0.20,
            "fail_ci_lower_min_exclusive": 0.15,
        },
        "frequency_stress": {
            "pass_probability_offset_max": 0.10,
            "pass_ci_upper_offset_max": 0.15,
            "fail_probability_offset_min": 0.20,
            "fail_ci_lower_offset_min_exclusive": 0.10,
        },
    }


def _without_hash(policy: Mapping[str, Any]) -> dict[str, Any]:
    return {key: copy.deepcopy(value) for key, value in policy.items() if key != "threshold_policy_sha256"}


def _policy_hash(policy: Mapping[str, Any]) -> str:
    return sha256_canonical(_without_hash(policy))


def _validate_numbers(value: Any, fields: tuple[str, ...], prefix: str) -> None:
    if not isinstance(value, Mapping):
        raise _error("INVALID_THRESHOLD_POLICY", f"{prefix} 必須是物件", field=prefix)
    for field in fields:
        number = value.get(field)
        if isinstance(number, bool) or not isinstance(number, (int, float)):
            raise _error("INVALID_THRESHOLD_POLICY", f"{prefix}.{field} 必須是數值", field=f"{prefix}.{field}")
        if not (0.0 <= float(number) <= 1.0):
            raise _error("INVALID_THRESHOLD_POLICY", f"{prefix}.{field} 必須介於 0 與 1", field=f"{prefix}.{field}")


def validate_threshold_policy(policy: Any) -> dict[str, Any]:
    if not isinstance(policy, Mapping):
        raise _error("INVALID_THRESHOLD_POLICY", "threshold policy 必須是物件")
    if policy.get("schema_version") != SCHEMA_VERSION:
        raise _error("INVALID_THRESHOLD_POLICY", "threshold policy schema_version 不支援", field="schema_version")
    if policy.get("threshold_policy_version") != THRESHOLD_POLICY_VERSION:
        raise _error("INVALID_THRESHOLD_POLICY", "threshold_policy_version 不支援", field="threshold_policy_version")
    if policy.get("procedure_version") != PROCEDURE_VERSION:
        raise _error("INVALID_THRESHOLD_POLICY", "procedure_version 不支援", field="procedure_version")
    status = policy.get("threshold_status")
    if status not in {"provisional", "confirmed"}:
        raise _error("INVALID_THRESHOLD_POLICY", "threshold_status 無效", field="threshold_status")
    thresholds = policy.get("thresholds")
    _validate_numbers(
        thresholds.get("primary_performance") if isinstance(thresholds, Mapping) else None,
        (
            "balanced_accuracy_mean_offset",
            "macro_f1_mean_offset",
            "balanced_accuracy_ci_lower_offset_exclusive",
        ),
        "thresholds.primary_performance",
    )
    _validate_numbers(
        thresholds.get("channel_ablation") if isinstance(thresholds, Mapping) else None,
        ("pass_mean_max", "pass_ci_upper_max", "fail_mean_min", "fail_ci_lower_min_exclusive"),
        "thresholds.channel_ablation",
    )
    _validate_numbers(
        thresholds.get("frequency_stress") if isinstance(thresholds, Mapping) else None,
        (
            "pass_probability_offset_max",
            "pass_ci_upper_offset_max",
            "fail_probability_offset_min",
            "fail_ci_lower_offset_min_exclusive",
        ),
        "thresholds.frequency_stress",
    )
    procedure = policy.get("procedure")
    if not isinstance(procedure, Mapping):
        raise _error("INVALID_THRESHOLD_POLICY", "procedure 必須是物件", field="procedure")
    if status == "confirmed":
        confirmation = policy.get("confirmation")
        if not isinstance(confirmation, Mapping):
            raise _error("THRESHOLD_CONFIRMATION_REQUIRED", "confirmed policy 需要 confirmation 證據", field="confirmation")
        for key in ("baseline_model_id", "confirmed_by", "confirmed_at"):
            if not isinstance(confirmation.get(key), str) or not str(confirmation.get(key)).strip():
                raise _error("THRESHOLD_CONFIRMATION_REQUIRED", f"confirmation.{key} 必須是非空字串", field=f"confirmation.{key}")
        evidence = confirmation.get("baseline_evidence_sha256")
        if not isinstance(evidence, str) or not _SHA256_RE.match(evidence):
            raise _error(
                "THRESHOLD_CONFIRMATION_REQUIRED",
                "confirmation.baseline_evidence_sha256 必須是 64 位 hex",
                field="confirmation.baseline_evidence_sha256",
            )
    elif policy.get("confirmation") is not None:
        raise _error("INVALID_THRESHOLD_POLICY", "provisional policy 不可含 confirmation", field="confirmation")

    expected_hash = _policy_hash(policy)
    actual_hash = policy.get("threshold_policy_sha256")
    if not isinstance(actual_hash, str) or actual_hash != expected_hash:
        raise _error(
            "THRESHOLD_POLICY_HASH_MISMATCH",
            "threshold_policy_sha256 與 canonical policy 內容不符",
            expected=expected_hash,
            actual=actual_hash,
        )
    return copy.deepcopy(dict(policy))


def build_threshold_policy(
    *,
    status: str = "provisional",
    thresholds: Mapping[str, Any] | None = None,
    procedure: Mapping[str, Any] | None = None,
    confirmation: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "threshold_policy_version": THRESHOLD_POLICY_VERSION,
        "procedure_version": PROCEDURE_VERSION,
        "threshold_status": status,
        "thresholds": copy.deepcopy(dict(thresholds)) if thresholds is not None else default_thresholds(),
        "procedure": copy.deepcopy(dict(procedure)) if procedure is not None else default_procedure(),
        "confirmation": copy.deepcopy(dict(confirmation)) if confirmation is not None else None,
    }
    payload["threshold_policy_sha256"] = _policy_hash(payload)
    return validate_threshold_policy(payload)


def confirm_threshold_policy(
    policy: Mapping[str, Any],
    *,
    baseline_model_id: str,
    baseline_evidence_sha256: str,
    confirmed_by: str,
    confirmed_at: str,
) -> dict[str, Any]:
    if isinstance(policy, Mapping) and policy.get("thresholds") != default_thresholds():
        raise _error("THRESHOLD_OVERRIDE_FORBIDDEN", "不得在確認時事後調整 provisional 門檻")
    current = validate_threshold_policy(policy)
    if current["threshold_status"] == "confirmed":
        raise _error("THRESHOLD_POLICY_IMMUTABLE", "門檻政策已 confirmed，不可再次覆寫")
    if current["thresholds"] != default_thresholds():
        raise _error("THRESHOLD_OVERRIDE_FORBIDDEN", "不得在確認時事後調整 provisional 門檻")
    if not isinstance(baseline_model_id, str) or not baseline_model_id.strip():
        raise _error("BASELINE_REQUIRED", "需要 baseline_model_id 才能凍結門檻", field="baseline_model_id")
    if not isinstance(baseline_evidence_sha256, str) or not _SHA256_RE.match(baseline_evidence_sha256):
        raise _error(
            "BASELINE_REQUIRED",
            "baseline_evidence_sha256 必須是 64 位 hex",
            field="baseline_evidence_sha256",
        )
    if not isinstance(confirmed_by, str) or not confirmed_by.strip():
        raise _error("BASELINE_REQUIRED", "需要 confirmed_by 才能凍結門檻", field="confirmed_by")
    if not isinstance(confirmed_at, str) or not confirmed_at.strip():
        raise _error("BASELINE_REQUIRED", "需要 confirmed_at 才能凍結門檻", field="confirmed_at")
    confirmation = {
        "baseline_model_id": baseline_model_id.strip(),
        "baseline_evidence_sha256": baseline_evidence_sha256,
        "confirmed_by": confirmed_by.strip(),
        "confirmed_at": confirmed_at.strip(),
    }
    return build_threshold_policy(
        status="confirmed",
        thresholds=current["thresholds"],
        procedure=current["procedure"],
        confirmation=confirmation,
    )


def absolute_thresholds(policy: Mapping[str, Any], n_classes: int) -> dict[str, Any]:
    if isinstance(n_classes, bool) or not isinstance(n_classes, int) or n_classes < 2:
        raise _error("INVALID_THRESHOLD_POLICY", "n_classes 必須是 >=2 的整數")
    validated = validate_threshold_policy(policy)
    chance = 1.0 / float(n_classes)
    thresholds = validated["thresholds"]
    primary = thresholds["primary_performance"]
    stress = thresholds["frequency_stress"]
    return {
        "n_classes": n_classes,
        "chance": chance,
        "primary_performance": {
            "balanced_accuracy_mean_min": chance + float(primary["balanced_accuracy_mean_offset"]),
            "macro_f1_mean_min": chance + float(primary["macro_f1_mean_offset"]),
            "balanced_accuracy_ci_lower_exclusive": chance
            + float(primary["balanced_accuracy_ci_lower_offset_exclusive"]),
        },
        "channel_ablation": copy.deepcopy(thresholds["channel_ablation"]),
        "frequency_stress": {
            "pass_probability_max": chance + float(stress["pass_probability_offset_max"]),
            "pass_ci_upper_max": chance + float(stress["pass_ci_upper_offset_max"]),
            "fail_probability_min": chance + float(stress["fail_probability_offset_min"]),
            "fail_ci_lower_exclusive": chance + float(stress["fail_ci_lower_offset_min_exclusive"]),
        },
    }


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
