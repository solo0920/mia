from __future__ import annotations

import numpy as np
import pytest

from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.metrics import (
    build_baseline_comparison,
    compute_metrics,
    confusion_matrix,
    extract_epoch_features,
    logistic_regression_baseline,
    majority_class_baseline,
    metrics_from_confusion,
    per_subject_metrics,
)


def test_confusion_matrix_and_metrics_known_values_and_label_order() -> None:
    labels = ["left", "right"]
    matrix = confusion_matrix([0, 0, 1, 1], [0, 1, 1, 1], labels)
    assert matrix == [[1, 1], [0, 2]]
    metrics = metrics_from_confusion(matrix, labels)
    assert metrics["balanced_accuracy"] == 0.75
    assert metrics["macro_f1"] == 0.733333
    assert metrics["cohen_kappa"] == 0.5
    assert metrics["confusion_matrix"] == {"labels": ["left", "right"], "values": [[1, 1], [0, 2]]}

    # Permuting the ordered label list permutes rows and columns when using
    # semantic string labels, and keeps the scalar metrics unchanged.
    reversed_labels = ["right", "left"]
    reversed_matrix = confusion_matrix(
        ["left", "left", "right", "right"],
        ["left", "right", "right", "right"],
        reversed_labels,
    )
    assert reversed_matrix == [[2, 0], [1, 1]]
    reversed_metrics = metrics_from_confusion(reversed_matrix, reversed_labels)
    assert reversed_metrics["balanced_accuracy"] == metrics["balanced_accuracy"]
    assert reversed_metrics["macro_f1"] == metrics["macro_f1"]
    assert reversed_metrics["cohen_kappa"] == metrics["cohen_kappa"]

    # String labels are resolved strictly by the ordered label spec.
    string_metrics = compute_metrics(["left", "left", "right", "right"], ["left", "right", "right", "right"], labels)
    assert string_metrics["balanced_accuracy"] == 0.75


def test_confusion_metric_edge_cases_and_validation() -> None:
    labels = ["a", "b", "c"]
    perfect = metrics_from_confusion([[2, 0, 0], [0, 3, 0], [0, 0, 1]], labels)
    assert perfect["balanced_accuracy"] == 1.0
    assert perfect["macro_f1"] == 1.0
    assert perfect["cohen_kappa"] == 1.0
    # Missing class predictions: recall 0, precision 0, deterministic F1 0.
    partial = metrics_from_confusion([[2, 0, 0], [0, 0, 0], [0, 0, 0]], labels)
    assert partial["balanced_accuracy"] == round(1 / 3, 6)
    assert partial["macro_f1"] == round(1 / 3, 6)
    with pytest.raises(EvaluationError) as mismatch:
        confusion_matrix([0, 1], [0], labels)
    assert mismatch.value.code == "METRICS_LENGTH_MISMATCH"
    with pytest.raises(EvaluationError) as shape:
        metrics_from_confusion([[1, 2]], labels)
    assert shape.value.code == "CONFUSION_MATRIX_SHAPE_INVALID"
    with pytest.raises(EvaluationError) as unknown:
        confusion_matrix(["unknown"], ["a"], labels)
    assert unknown.value.code == "METRICS_UNKNOWN_LABEL"


def test_per_subject_metrics_sorted_and_reject_non_test_subject() -> None:
    labels = ["left", "right"]
    rows = per_subject_metrics(
        ["S2", "S1", "S1", "S2"],
        [0, 0, 1, 1],
        [0, 1, 1, 1],
        labels,
        allowed_subjects=["S1", "S2"],
    )
    assert [row["subject_id"] for row in rows] == ["S1", "S2"]
    assert rows[0] == {"subject_id": "S1", "balanced_accuracy": 0.5, "n_epochs": 2}
    assert rows[1] == {"subject_id": "S2", "balanced_accuracy": 1.0, "n_epochs": 2}
    with pytest.raises(EvaluationError) as leakage:
        per_subject_metrics(["S3"], [0], [0], labels, allowed_subjects=["S1", "S2"])
    assert leakage.value.code == "PER_SUBJECT_SPLIT_LEAKAGE"


def test_majority_class_baseline_uses_training_distribution_and_tie_order() -> None:
    labels = ["a", "b", "c"]
    baseline = majority_class_baseline([2, 2, 1, 0], [0, 1, 2, 2], labels)
    assert baseline["label"] == "c"
    assert baseline["confusion_matrix"]["values"] == [[0, 0, 1], [0, 0, 1], [0, 0, 2]]
    assert baseline["balanced_accuracy"] == round(1 / 3, 6)
    assert baseline["macro_f1"] == round(2 / 9, 6)
    # Tie resolves to the earliest label in task_labels.
    tie = majority_class_baseline([0, 1], [0, 1], ["a", "b"])
    assert tie["label"] == "a"
    with pytest.raises(EvaluationError) as empty:
        majority_class_baseline([], [0], labels)
    assert empty.value.code == "BASELINE_TRAIN_EMPTY"


def test_logistic_regression_baseline_is_deterministic_and_learns_linear_data() -> None:
    rng = np.random.default_rng(7)
    train_x = np.concatenate(
        [
            rng.normal(loc=-1.5, scale=0.4, size=(20, 3)),
            rng.normal(loc=1.5, scale=0.4, size=(20, 3)),
        ]
    )
    train_y = [0] * 20 + [1] * 20
    test_x = np.concatenate(
        [
            rng.normal(loc=-1.4, scale=0.4, size=(8, 3)),
            rng.normal(loc=1.4, scale=0.4, size=(8, 3)),
        ]
    )
    test_y = [0] * 8 + [1] * 8
    first = logistic_regression_baseline(train_x, train_y, test_x, test_y, ["left", "right"], seed=42)
    second = logistic_regression_baseline(train_x, train_y, test_x, test_y, ["left", "right"], seed=42)
    assert first == second
    assert first["feature"] == "per_channel_mean_std"
    assert first["seed"] == 42
    assert first["balanced_accuracy"] >= 0.9
    assert first["confusion_matrix"]["labels"] == ["left", "right"]


def test_extract_epoch_features_and_baseline_comparison_shape() -> None:
    epochs = np.zeros((2, 4, 3), dtype=np.float32)
    epochs[0, :, :] = [[1.0, 2.0, 3.0]] * 4
    epochs[1, :, :] = [[-1.0, 0.0, 1.0]] * 4
    features = extract_epoch_features(epochs)
    assert features.shape == (2, 8)
    np.testing.assert_allclose(features[0, :4], [2.0] * 4)
    assert np.all(features[1, :4] == 0.0)
    comparison = build_baseline_comparison(
        train_labels=[0, 1, 1],
        train_features=[
            [-1.0, 0.0],
            [1.0, 0.0],
            [1.2, 0.1],
        ],
        test_true=[0, 1],
        test_features=[[-1.1, 0.0], [1.1, 0.1]],
        labels=["left", "right"],
    )
    assert set(comparison) == {"majority_class", "logistic_regression", "note"}
    assert comparison["note"] == "baseline 僅供研究對照，不是可部署模型"
    assert comparison["majority_class"]["label"] == "right"
    assert comparison["logistic_regression"]["confusion_matrix"]["labels"] == ["left", "right"]


def test_metrics_module_does_not_import_sklearn() -> None:
    import sys

    assert "sklearn" not in sys.modules
