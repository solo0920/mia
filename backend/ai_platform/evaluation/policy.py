"""Tolerance policy helpers (fixed-before-evaluation, canonical hash)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..canonical import record_hash
from ..domain import validate_tolerance_policy
from .errors import EvaluationError

POLICY_DIR = Path(__file__).resolve().parent / "policies"
METRIC_NAMES = ("balanced_accuracy", "macro_f1", "cohen_kappa")


def compute_policy_hash(policy: Mapping[str, Any]) -> str:
    return record_hash(policy, "policy_hash")


def build_tolerance_policy(
    *,
    policy_id: str,
    metric_abs_tolerance: Mapping[str, float],
    metric_rel_tolerance: Mapping[str, float],
    labels_must_match_exactly: bool = True,
    fixed_before_evaluation: bool = True,
) -> dict[str, Any]:
    policy: dict[str, Any] = {
        "policy_id": str(policy_id),
        "labels_must_match_exactly": bool(labels_must_match_exactly),
        "metric_abs_tolerance": {name: float(metric_abs_tolerance[name]) for name in METRIC_NAMES},
        "metric_rel_tolerance": {name: float(metric_rel_tolerance[name]) for name in METRIC_NAMES},
        "fixed_before_evaluation": bool(fixed_before_evaluation),
    }
    policy["policy_hash"] = compute_policy_hash(policy)
    try:
        return validate_tolerance_policy(policy)
    except Exception as exc:
        code = getattr(exc, "code", "TOLERANCE_POLICY_INVALID")
        message = getattr(exc, "message", str(exc))
        raise EvaluationError(str(code), str(message)) from exc


def load_tolerance_policy(path: Path | str) -> dict[str, Any]:
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    try:
        return validate_tolerance_policy(payload)
    except Exception as exc:
        code = getattr(exc, "code", "TOLERANCE_POLICY_INVALID")
        message = getattr(exc, "message", str(exc))
        raise EvaluationError(str(code), str(message)) from exc


def default_policy_path(policy_id: str = "POLICY-EEGMMIDB-MI-CALIBRATED-1") -> Path:
    return POLICY_DIR / f"{policy_id.lower()}.json"


def check_within_tolerance(
    reported: Mapping[str, Any],
    independent: Mapping[str, Any],
    policy: Mapping[str, Any],
) -> tuple[bool, dict[str, dict[str, Any]]]:
    """Compare reported metrics to independent metrics under a fixed policy.

    A metric passes when ``abs(reported - independent)`` is less than or equal
    to either the absolute tolerance or the relative tolerance applied to the
    independent/reference value (the larger of the two is used). Values are
    rounded to 9 decimals before comparison for deterministic boundary checks.
    """
    validated = validate_tolerance_policy(policy)
    results: dict[str, dict[str, Any]] = {}
    all_within = True
    for name in METRIC_NAMES:
        if name not in reported or name not in independent:
            raise EvaluationError("METRICS_MISSING", f"缺少指標：{name}")
        reported_value = float(reported[name])
        independent_value = float(independent[name])
        abs_diff = abs(reported_value - independent_value)
        abs_tol = float(validated["metric_abs_tolerance"][name])
        rel_tol = float(validated["metric_rel_tolerance"][name])
        allowed = max(abs_tol, rel_tol * abs(independent_value))
        within = abs_diff <= allowed + 1e-12
        results[name] = {
            "reported": reported_value,
            "independent": independent_value,
            "abs_diff": round(abs_diff, 9),
            "allowed": round(allowed, 9),
            "within": within,
        }
        if not within:
            all_within = False
    return all_within, results


def validate_exact_labels(reported_labels: Sequence[Any] | None, independent_labels: Sequence[Any]) -> bool:
    if reported_labels is None:
        return True
    return list(reported_labels) == list(independent_labels)


__all__ = [
    "METRIC_NAMES",
    "POLICY_DIR",
    "build_tolerance_policy",
    "check_within_tolerance",
    "compute_policy_hash",
    "default_policy_path",
    "load_tolerance_policy",
    "validate_exact_labels",
]
