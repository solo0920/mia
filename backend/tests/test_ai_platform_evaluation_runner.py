from __future__ import annotations

import copy
from pathlib import Path

import pytest

from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.policy import load_tolerance_policy
from backend.ai_platform.evaluation.runner import build_evaluation_report
from backend.tests.evaluation_fixtures import paper_exercise_records

POLICY_PATH = Path("backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json")


def _fixture():
    records = paper_exercise_records()
    policy = load_tolerance_policy(POLICY_PATH)
    manifest = records["evaluation-manifest.json"]
    labels = records["label-spec.json"]["task_labels"]
    test_subjects = records["dataset-snapshot.json"]["split_manifest"]["test"]
    y_true = [0, 1, 2, 3, 0, 1, 2, 3]
    y_pred = [0, 1, 2, 3, 1, 1, 2, 3]
    subject_ids = [test_subjects[0], test_subjects[1]] * 4
    test_features = [
        [0.1, 0.2, 0.3, 0.4],
        [0.2, 0.1, 0.4, 0.3],
        [0.3, 0.4, 0.1, 0.2],
        [0.4, 0.3, 0.2, 0.1],
        [0.15, 0.25, 0.35, 0.45],
        [0.25, 0.15, 0.45, 0.35],
        [0.35, 0.45, 0.15, 0.25],
        [0.45, 0.35, 0.25, 0.15],
    ]
    worker_result = {
        "labels": labels,
        "true_labels": y_true,
        "predictions": y_pred,
        "subject_ids": subject_ids,
        "test_features": test_features,
        "template_id": manifest["template_id"],
        "template_hash": manifest["template_hash"],
        "preprocessing_state_sha256": manifest["preprocessing_state_sha256"],
        "model_spec_hash": manifest["model_spec_hash"],
        "model_package_manifest_sha256": manifest["model_artifact_sha256"],
    }
    baseline_reference = {
        "train_labels": [0, 0, 1, 1, 2, 2, 3, 3],
        "train_features": test_features,
    }
    common = {
        "evaluation_id": "EVAL-9001",
        "evaluation_manifest": manifest,
        "snapshot": records["dataset-snapshot.json"],
        "snapshot_status": records["dataset-snapshot-status.json"],
        "label_spec": records["label-spec.json"],
        "preprocessing_spec": records["preprocessing-spec.json"],
        "template_approval": records["model-template-approval.json"],
        "tolerance_policy": policy,
        "worker_result": worker_result,
        "purpose": "confirmatory",
        "test_contamination_risk": "none",
        "created_at": "2026-12-21T01:00:00Z",
        "training_manifest": records["execution-manifest.json"],
        "baseline_reference": baseline_reference,
        "model_package": records["model-package-manifest.json"],
    }
    return records, common


def test_independent_report_computes_metrics_per_subject_and_baselines() -> None:
    records, common = _fixture()
    report = build_evaluation_report(**common, training_self_report=None)
    assert report["metric_authority"] == "independent_evaluation_center"
    assert report["status"] == "complete"
    assert report["environment_match"] is True
    assert report["training_self_report_status"] == "not_available"
    assert report["label_exact_match"] is True
    assert report["test_contamination_risk"] == "none"
    assert report["metrics"]["confusion_matrix"]["labels"] == records["label-spec.json"]["task_labels"]
    assert [row["subject_id"] for row in report["metrics"]["per_subject"]] == records["dataset-snapshot.json"]["split_manifest"]["test"]
    assert report["metrics"]["baseline_comparison"]["majority_class"]["label"] in records["label-spec.json"]["task_labels"]
    assert report["metrics"]["baseline_comparison"]["note"] == "baseline 僅供研究對照，不是可部署模型"
    assert report["metrics"]["baseline_comparison"]["logistic_regression"]["feature"] == "per_channel_mean_std"


def test_environment_mismatch_is_forced_not_complete() -> None:
    records, common = _fixture()
    other_training = copy.deepcopy(records["execution-manifest.json"])
    other_training["environment"]["gpu_model"] = "different GPU"
    report = build_evaluation_report(**{**common, "training_manifest": other_training})
    assert report["environment_match"] is False
    assert report["status"] == "environment_mismatch"


def test_label_mismatch_and_tolerance_exceeded_become_reproducibility_warning() -> None:
    records, common = _fixture()
    independent_predictions = list(common["worker_result"]["predictions"])
    mismatched = list(independent_predictions)
    mismatched[0] = (mismatched[0] + 1) % 4
    report = build_evaluation_report(
        **common,
        training_self_report={"predictions": mismatched},
    )
    assert report["label_exact_match"] is False
    assert report["training_self_report_status"] == "reproducibility_warning"
    assert report["status"] == "reproducibility_warning"
    # Official metrics remain the independent recomputation from independent
    # worker predictions, not the mismatched self report.
    assert report["metrics"]["confusion_matrix"]["labels"] == records["label-spec.json"]["task_labels"]
    assert report["metrics"]["balanced_accuracy"] > 0

    over = build_evaluation_report(
        **common,
        training_self_report={
            "predictions": independent_predictions,
            "metrics": {
                "balanced_accuracy": report["metrics"]["balanced_accuracy"] + 0.01,
                "macro_f1": report["metrics"]["macro_f1"],
                "cohen_kappa": report["metrics"]["cohen_kappa"],
            },
        },
    )
    assert over["training_self_report_status"] == "reproducibility_warning"
    assert over["status"] == "reproducibility_warning"
    assert over["label_exact_match"] is True

    matched = build_evaluation_report(
        **common,
        training_self_report={
            "predictions": independent_predictions,
            "metrics": {
                "balanced_accuracy": report["metrics"]["balanced_accuracy"],
                "macro_f1": report["metrics"]["macro_f1"],
                "cohen_kappa": report["metrics"]["cohen_kappa"],
            },
        },
    )
    assert matched["training_self_report_status"] == "match"
    assert matched["status"] == "complete"


def test_policy_not_fixed_hash_mismatch_and_bitwise_claim_rejected() -> None:
    records, common = _fixture()
    unfixed = copy.deepcopy(common["tolerance_policy"])
    unfixed["fixed_before_evaluation"] = False
    with pytest.raises(EvaluationError) as fixed_exc:
        build_evaluation_report(**{**common, "tolerance_policy": unfixed})
    assert fixed_exc.value.code == "TOLERANCE_POLICY_NOT_FIXED"

    tampered = copy.deepcopy(common["tolerance_policy"])
    tampered["metric_abs_tolerance"]["balanced_accuracy"] = 0.5
    with pytest.raises(EvaluationError) as hash_exc:
        build_evaluation_report(**{**common, "tolerance_policy": tampered})
    assert hash_exc.value.code == "TOLERANCE_POLICY_HASH_MISMATCH"

    with pytest.raises(EvaluationError) as bitwise_exc:
        build_evaluation_report(**common, reproducibility_level="bitwise")
    assert bitwise_exc.value.code == "BITWISE_REPRODUCIBILITY_NOT_CLAIMED"


def test_worker_label_order_hash_mismatch_and_failed_worker_are_rejected() -> None:
    records, common = _fixture()
    wrong_order = copy.deepcopy(common["worker_result"])
    wrong_order["labels"] = list(reversed(wrong_order["labels"]))
    with pytest.raises(EvaluationError) as order_exc:
        build_evaluation_report(**{**common, "worker_result": wrong_order})
    assert order_exc.value.code == "LABEL_ORDER_MISMATCH"

    bad_hash = copy.deepcopy(common["worker_result"])
    bad_hash["preprocessing_state_sha256"] = "0" * 64
    with pytest.raises(EvaluationError) as hash_exc:
        build_evaluation_report(**{**common, "worker_result": bad_hash})
    assert hash_exc.value.code == "ARTIFACT_HASH_MISMATCH"

    bad_template = copy.deepcopy(common["worker_result"])
    bad_template["template_hash"] = "0" * 64
    with pytest.raises(EvaluationError) as template_exc:
        build_evaluation_report(**{**common, "worker_result": bad_template})
    assert template_exc.value.code == "TEMPLATE_MISMATCH"

    failed = copy.deepcopy(common["worker_result"])
    failed["failed"] = True
    failed["error_code"] = "EVALUATION_NO_EPOCHS"
    with pytest.raises(EvaluationError) as failed_exc:
        build_evaluation_report(**{**common, "worker_result": failed})
    assert failed_exc.value.code == "EVALUATION_FAILED"


def test_contamination_risk_possible_is_preserved() -> None:
    records, common = _fixture()
    report = build_evaluation_report(**{**common, "test_contamination_risk": "possible"})
    assert report["test_contamination_risk"] == "possible"
    assert report["status"] == "complete"
