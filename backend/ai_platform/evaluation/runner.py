"""Independent evaluation report computation and status decision."""

from __future__ import annotations

from typing import Any, Mapping, Sequence

from ..canonical import record_hash
from ..domain import derive_evaluation_status, validate_evaluation_report, validate_tolerance_policy
from . import EVALUATOR_VERSION, METRIC_AUTHORITY, REPRODUCIBILITY_LEVEL
from .errors import EvaluationError
from .metrics import (
    build_baseline_comparison,
    compute_metrics,
    per_subject_metrics,
)
from .policy import check_within_tolerance


def _contract_error(exc: Exception) -> EvaluationError:
    if isinstance(exc, EvaluationError):
        return exc
    code = getattr(exc, "code", None)
    if code:
        return EvaluationError(str(code), str(getattr(exc, "message", str(exc))))
    return EvaluationError("EVALUATION_INPUT_INVALID", str(exc))


def _normalize_training_labels(
    values: Sequence[Any],
    labels: Sequence[str],
) -> list[int]:
    label_to_index = {str(label): index for index, label in enumerate(labels)}
    resolved: list[int] = []
    for value in values:
        if isinstance(value, str):
            if value not in label_to_index:
                raise EvaluationError("TRAINING_SELF_REPORT_INVALID", "training self report 含未知標籤")
            resolved.append(label_to_index[value])
        else:
            try:
                resolved.append(int(value))
            except (TypeError, ValueError) as exc:
                raise EvaluationError("TRAINING_SELF_REPORT_INVALID", "training self report labels 格式無效") from exc
    return resolved


def compare_training_self_report(
    *,
    independent_metrics: Mapping[str, Any],
    independent_predictions: Sequence[int],
    independent_true: Sequence[int],
    training_self_report: Mapping[str, Any] | None,
    labels: Sequence[str],
    tolerance_policy: Mapping[str, Any],
) -> tuple[str, bool, dict[str, Any]]:
    """Return (training_self_report_status, label_exact_match, comparison)."""
    policy = validate_tolerance_policy(tolerance_policy)
    if not training_self_report:
        return "not_available", True, {"compared": False}
    reported_predictions = None
    if "predictions" in training_self_report:
        reported_predictions = _normalize_training_labels(training_self_report["predictions"], labels)
    elif "predicted_labels" in training_self_report:
        reported_predictions = _normalize_training_labels(training_self_report["predicted_labels"], labels)
    label_exact_match = True
    if reported_predictions is not None:
        if len(reported_predictions) != len(independent_predictions):
            label_exact_match = False
        else:
            label_exact_match = reported_predictions == list(independent_predictions)
        if "true_labels" in training_self_report:
            reported_true = _normalize_training_labels(training_self_report["true_labels"], labels)
            if len(reported_true) != len(independent_true) or reported_true != list(independent_true):
                # Class truth labels changing is also a reproducibility error.
                label_exact_match = False

    reported_metrics = training_self_report.get("metrics", training_self_report)
    metric_keys_present = all(
        name in reported_metrics for name in ("balanced_accuracy", "macro_f1", "cohen_kappa")
    )
    if not metric_keys_present and reported_predictions is None:
        return "not_available", True, {"compared": False}
    within = True
    details: dict[str, Any] = {"compared": True, "metrics": {}}
    if metric_keys_present:
        within, per_metric = check_within_tolerance(reported_metrics, independent_metrics, policy)
        details["metrics"] = per_metric
    details["label_exact_match"] = label_exact_match
    if not within or not label_exact_match:
        return "reproducibility_warning", label_exact_match, details
    return "match", label_exact_match, details


def _environment_matches(
    *,
    manifest_environment: Mapping[str, Any],
    training_manifest: Mapping[str, Any] | None,
    worker_result: Mapping[str, Any],
) -> bool:
    if training_manifest is not None:
        return dict(training_manifest.get("environment") or {}) == dict(manifest_environment)
    worker_environment = worker_result.get("environment")
    if not isinstance(worker_environment, Mapping):
        return True
    compared = 0
    for key, expected in manifest_environment.items():
        if key not in worker_environment:
            continue
        compared += 1
        if worker_environment[key] != expected:
            return False
    return compared >= 0


def build_evaluation_report(
    *,
    evaluation_id: str,
    evaluation_manifest: Mapping[str, Any],
    snapshot: Mapping[str, Any],
    snapshot_status: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    template_approval: Mapping[str, Any],
    tolerance_policy: Mapping[str, Any],
    worker_result: Mapping[str, Any],
    purpose: str,
    test_contamination_risk: str,
    created_at: str,
    training_manifest: Mapping[str, Any] | None = None,
    training_self_report: Mapping[str, Any] | None = None,
    baseline_reference: Mapping[str, Any] | None = None,
    model_package: Mapping[str, Any] | None = None,
    reproducibility_level: str = REPRODUCIBILITY_LEVEL,
    operator: str = "evaluation-center",
    evaluator_version: str = EVALUATOR_VERSION,
) -> dict[str, Any]:
    """Compute official metrics/baselines and a validated EvaluationReport."""
    try:
        policy = validate_tolerance_policy(tolerance_policy)
    except Exception as exc:
        raise _contract_error(exc) from exc
    if reproducibility_level == "bitwise":
        raise EvaluationError("BITWISE_REPRODUCIBILITY_NOT_CLAIMED", "第一版不承諾 bitwise reproducibility")
    if reproducibility_level not in {"environment", "computational"}:
        raise EvaluationError("BITWISE_REPRODUCIBILITY_NOT_CLAIMED", "reproducibility_level 無效")
    if purpose not in {"exploratory", "confirmatory"}:
        raise EvaluationError("EVALUATION_PURPOSE_INVALID", "purpose 必須為 exploratory 或 confirmatory")
    if test_contamination_risk not in {"none", "possible", "detected"}:
        raise EvaluationError("TEST_CONTAMINATION_RISK_INVALID", "test_contamination_risk 無效")

    if worker_result.get("failed") is True or worker_result.get("status") == "failed":
        raise EvaluationError(
            "EVALUATION_FAILED",
            str(worker_result.get("error_code") or "evaluation worker 回報失敗"),
        )

    labels = [str(item) for item in label_spec["task_labels"]]
    if list(worker_result.get("labels", labels)) != labels:
        raise EvaluationError("LABEL_ORDER_MISMATCH", "worker result labels 與 label spec task_labels 不一致")
    true_labels = [int(item) for item in worker_result.get("true_labels", [])]
    predictions = [int(item) for item in worker_result.get("predictions", [])]
    if not predictions or len(true_labels) != len(predictions):
        raise EvaluationError("EVALUATION_RESULT_INCOMPLETE", "worker result 缺少 predictions/true_labels")
    subject_ids = [str(item) for item in worker_result.get("subject_ids", [])]
    if len(subject_ids) != len(predictions):
        raise EvaluationError("EVALUATION_RESULT_INCOMPLETE", "worker result subject_ids 數量不符")
    if any(index < 0 or index >= len(labels) for index in true_labels + predictions):
        raise EvaluationError("EVALUATION_RESULT_INCOMPLETE", "worker result 類別索引超出範圍")

    # Verify report provenance fields when the worker reports them.
    template_id = str(evaluation_manifest["template_id"])
    template_hash = str(evaluation_manifest["template_hash"])
    if template_approval is not None:
        if evaluation_manifest["template_id"] != template_approval.get("template_id"):
            raise EvaluationError("TEMPLATE_NOT_APPROVED", "manifest template_id 與核准模板不一致")
        if evaluation_manifest["template_hash"] != template_approval.get("template_sha256"):
            raise EvaluationError("TEMPLATE_MISMATCH", "manifest template_hash 與核准模板不一致")
    if "template_id" in worker_result and worker_result["template_id"] != template_id:
        raise EvaluationError("TEMPLATE_MISMATCH", "worker template_id 與 manifest 不一致")
    if "template_hash" in worker_result and worker_result["template_hash"] != template_hash:
        raise EvaluationError("TEMPLATE_MISMATCH", "worker template_hash 與 manifest 不一致")
    if "preprocessing_state_sha256" in worker_result and worker_result["preprocessing_state_sha256"] != evaluation_manifest["preprocessing_state_sha256"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "worker preprocessing state hash 與 manifest 不符")
    if "model_package_manifest_sha256" in worker_result and worker_result["model_package_manifest_sha256"] != evaluation_manifest["model_artifact_sha256"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "worker model package manifest hash 與 manifest 不符")
    if "model_spec_hash" in worker_result and worker_result["model_spec_hash"] != evaluation_manifest["model_spec_hash"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "worker model spec hash 與 manifest 不符")

    independent_metrics = compute_metrics(true_labels, predictions, labels)
    allowed_subjects = list(snapshot["split_manifest"]["test"])
    per_subject = per_subject_metrics(
        subject_ids,
        true_labels,
        predictions,
        labels,
        allowed_subjects=allowed_subjects,
    )

    # Baseline comparison: prefer a supplied train-split baseline reference;
    # fall back to deterministic test-split research comparison when absent.
    test_features = worker_result.get("test_features")
    if test_features is None:
        raise EvaluationError("EVALUATION_RESULT_INCOMPLETE", "worker result 缺少 test_features（baseline 計算需要）")
    reference: Mapping[str, Any] = baseline_reference or {}
    if reference.get("train_labels") is not None and reference.get("train_features") is not None:
        train_labels_for_baseline = reference["train_labels"]
        train_features_for_baseline = reference["train_features"]
    else:
        train_labels_for_baseline = true_labels
        train_features_for_baseline = test_features
    baseline_comparison = build_baseline_comparison(
        train_labels=train_labels_for_baseline,
        train_features=train_features_for_baseline,
        test_true=true_labels,
        test_features=test_features,
        labels=labels,
        seed=int((evaluation_manifest.get("environment") or {}).get("random_seed", 42)),
    )

    environment = dict(evaluation_manifest["environment"])
    environment_match = _environment_matches(
        manifest_environment=environment,
        training_manifest=training_manifest,
        worker_result=worker_result,
    )
    self_report_status, label_exact_match, comparison = compare_training_self_report(
        independent_metrics=independent_metrics,
        independent_predictions=predictions,
        independent_true=true_labels,
        training_self_report=training_self_report,
        labels=labels,
        tolerance_policy=policy,
    )
    try:
        status = derive_evaluation_status(
            environment_match=environment_match,
            training_self_report_status=self_report_status,
            label_exact_match=label_exact_match,
        )
    except Exception as exc:
        raise _contract_error(exc) from exc

    metrics: dict[str, Any] = {
        "balanced_accuracy": independent_metrics["balanced_accuracy"],
        "macro_f1": independent_metrics["macro_f1"],
        "cohen_kappa": independent_metrics["cohen_kappa"],
        "confusion_matrix": independent_metrics["confusion_matrix"],
        "per_subject": per_subject,
        "baseline_comparison": baseline_comparison,
    }
    report: dict[str, Any] = {
        "schema_version": 1,
        "evaluation_id": evaluation_id,
        "evaluation_manifest_id": evaluation_manifest["evaluation_manifest_id"],
        "dataset_snapshot_id": evaluation_manifest["dataset_snapshot_id"],
        "test_split_hash": evaluation_manifest["test_split_hash"],
        "model_version_id": evaluation_manifest["model_version_id"],
        "model_spec_hash": evaluation_manifest["model_spec_hash"],
        "model_artifact_sha256": evaluation_manifest["model_artifact_sha256"],
        "preprocessing_state_sha256": evaluation_manifest["preprocessing_state_sha256"],
        "template_id": evaluation_manifest["template_id"],
        "template_hash": evaluation_manifest["template_hash"],
        "metric_authority": METRIC_AUTHORITY,
        "purpose": purpose,
        "training_self_report_status": self_report_status,
        "label_exact_match": label_exact_match,
        "tolerance_policy": dict(policy),
        "environment": environment,
        "environment_match": environment_match,
        "status": status,
        "reproducibility_level": reproducibility_level,
        "metrics": metrics,
        "test_contamination_risk": test_contamination_risk,
        "created_at": created_at,
        "updated_at": created_at,
    }
    report["evaluation_report_hash"] = record_hash(report, "evaluation_report_hash")
    try:
        validate_evaluation_report(
            report,
            evaluation_manifest=evaluation_manifest,
            snapshot=snapshot,
            status=snapshot_status,
            label_spec=label_spec,
            preprocessing_spec=preprocessing_spec,
            template_approval=template_approval,
            training_manifest=training_manifest,
            model_package=model_package,
        )
    except Exception as exc:
        raise _contract_error(exc) from exc
    return report


def strip_internal_fields(report: Mapping[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in report.items() if not str(key).startswith("_")}


__all__ = [
    "build_evaluation_report",
    "compare_training_self_report",
    "strip_internal_fields",
]
