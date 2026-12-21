"""Deterministic metrics and simple baselines for the Evaluation Center.

All metrics are computed from integer class indices and an explicit ordered
label list. The ordered label list is the single source of truth for
confusion-matrix row/column order. No scikit-learn dependency is used; the
logistic-regression baseline is implemented with PyTorch tensors.
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

import numpy as np

from .errors import EvaluationError


def _as_label_indices(values: Sequence[Any], labels: Sequence[str], *, name: str) -> list[int]:
    """Resolve either string labels or integer indices against ``labels``."""
    if not labels:
        raise EvaluationError("METRICS_LABELS_REQUIRED", "labels 必須為非空清單")
    label_to_index = {str(label): index for index, label in enumerate(labels)}
    resolved: list[int] = []
    for value in values:
        if isinstance(value, str):
            if value not in label_to_index:
                raise EvaluationError("METRICS_UNKNOWN_LABEL", f"{name} 含未定義標籤：{value}")
            resolved.append(label_to_index[value])
        else:
            try:
                index = int(value)
            except (TypeError, ValueError) as exc:
                raise EvaluationError("METRICS_INVALID_VALUE", f"{name} 必須為標籤或類別索引") from exc
            if index < 0 or index >= len(labels):
                raise EvaluationError("METRICS_INVALID_VALUE", f"{name} 類別索引超出範圍：{index}")
            resolved.append(index)
    return resolved


def confusion_matrix(
    y_true: Sequence[Any],
    y_pred: Sequence[Any],
    labels: Sequence[str],
) -> list[list[int]]:
    """Return an N x N integer confusion matrix in ``labels`` order."""
    labels = [str(label) for label in labels]
    if len(y_true) != len(y_pred):
        raise EvaluationError("METRICS_LENGTH_MISMATCH", "y_true 與 y_pred 長度不一致")
    true_indices = _as_label_indices(y_true, labels, name="y_true")
    pred_indices = _as_label_indices(y_pred, labels, name="y_pred")
    matrix = [[0 for _ in labels] for _ in labels]
    for truth, prediction in zip(true_indices, pred_indices):
        matrix[truth][prediction] += 1
    return matrix


def metrics_from_confusion(
    matrix: Sequence[Sequence[int]],
    labels: Sequence[str],
) -> dict[str, Any]:
    """Compute balanced accuracy, macro F1 and Cohen's kappa deterministically."""
    labels = [str(label) for label in labels]
    if not labels:
        raise EvaluationError("METRICS_LABELS_REQUIRED", "labels 必須為非空清單")
    size = len(labels)
    if len(matrix) != size or any(len(row) != size for row in matrix):
        raise EvaluationError("CONFUSION_MATRIX_SHAPE_INVALID", "confusion matrix 必須為 N×N")
    values = [[int(cell) for cell in row] for row in matrix]
    if any(cell < 0 for row in values for cell in row):
        raise EvaluationError("CONFUSION_MATRIX_SHAPE_INVALID", "confusion matrix 不得含負數")
    total = sum(sum(row) for row in values)
    rows = [sum(row) for row in values]
    cols = [sum(values[r][c] for r in range(size)) for c in range(size)]

    recalls: list[float] = []
    precisions: list[float] = []
    f1s: list[float] = []
    for index in range(size):
        recall = values[index][index] / rows[index] if rows[index] else 0.0
        precision = values[index][index] / cols[index] if cols[index] else 0.0
        f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
        recalls.append(recall)
        precisions.append(precision)
        f1s.append(f1)

    balanced_accuracy = sum(recalls) / size
    macro_f1 = sum(f1s) / size
    po = sum(values[i][i] for i in range(size)) / total if total else 0.0
    pe = sum(rows[i] * cols[i] for i in range(size)) / (total * total) if total else 0.0
    kappa = (po - pe) / (1.0 - pe) if pe != 1.0 else 0.0
    return {
        "balanced_accuracy": round(float(balanced_accuracy), 6),
        "macro_f1": round(float(macro_f1), 6),
        "cohen_kappa": round(float(kappa), 6),
        "confusion_matrix": {"labels": labels, "values": values},
    }


def compute_metrics(
    y_true: Sequence[Any],
    y_pred: Sequence[Any],
    labels: Sequence[str],
) -> dict[str, Any]:
    matrix = confusion_matrix(y_true, y_pred, labels)
    return metrics_from_confusion(matrix, labels)


def per_subject_metrics(
    subject_ids: Sequence[str],
    y_true: Sequence[Any],
    y_pred: Sequence[Any],
    labels: Sequence[str],
    *,
    allowed_subjects: Sequence[str] | None = None,
) -> list[dict[str, Any]]:
    """Compute per-subject balanced accuracy sorted by subject key.

    If ``allowed_subjects`` is provided (the frozen test split), any subject
    outside that set is rejected with ``PER_SUBJECT_SPLIT_LEAKAGE``.
    """
    labels = [str(label) for label in labels]
    if not (len(subject_ids) == len(y_true) == len(y_pred)):
        raise EvaluationError("METRICS_LENGTH_MISMATCH", "subject_ids/y_true/y_pred 長度不一致")
    true_indices = _as_label_indices(y_true, labels, name="y_true")
    pred_indices = _as_label_indices(y_pred, labels, name="y_pred")
    allowed = set(str(item) for item in allowed_subjects) if allowed_subjects is not None else None
    grouped: dict[str, tuple[list[int], list[int]]] = {}
    for subject, truth, prediction in zip(subject_ids, true_indices, pred_indices):
        subject_key = str(subject)
        if allowed is not None and subject_key not in allowed:
            raise EvaluationError("PER_SUBJECT_SPLIT_LEAKAGE", f"per_subject 包含非 test subject：{subject_key}")
        truths, predictions = grouped.setdefault(subject_key, ([], []))
        truths.append(truth)
        predictions.append(prediction)
    rows: list[dict[str, Any]] = []
    for subject in sorted(grouped):
        truths, predictions = grouped[subject]
        matrix = confusion_matrix(truths, predictions, labels)
        metrics = metrics_from_confusion(matrix, labels)
        rows.append(
            {
                "subject_id": subject,
                "balanced_accuracy": metrics["balanced_accuracy"],
                "n_epochs": len(truths),
            }
        )
    return rows


def majority_class_baseline(
    train_labels: Sequence[Any],
    test_true: Sequence[Any],
    labels: Sequence[str],
) -> dict[str, Any]:
    """Predict the training-split majority class for every test epoch."""
    labels = [str(label) for label in labels]
    train_indices = _as_label_indices(train_labels, labels, name="train_labels")
    if not train_indices:
        raise EvaluationError("BASELINE_TRAIN_EMPTY", "majority-class baseline 需要非空的 train labels")
    test_indices = _as_label_indices(test_true, labels, name="test_true")
    counts = [0 for _ in labels]
    for index in train_indices:
        counts[index] += 1
    # Ties resolve to the earliest label in the task's ordered label list.
    majority_index = max(range(len(labels)), key=lambda i: (counts[i], -i))
    predictions = [majority_index for _ in test_indices]
    metrics = compute_metrics(test_indices, predictions, labels)
    return {
        "label": labels[majority_index],
        "balanced_accuracy": metrics["balanced_accuracy"],
        "macro_f1": metrics["macro_f1"],
        "cohen_kappa": metrics["cohen_kappa"],
        "confusion_matrix": metrics["confusion_matrix"],
    }


def extract_epoch_features(epochs: np.ndarray | Any) -> np.ndarray:
    """Deterministic simple features: per-channel mean and standard deviation.

    Input shape: (n_epochs, channels, samples). Output shape:
    (n_epochs, channels * 2). This is intentionally small and interpretable as
    a research baseline only, not a deployable model.
    """
    array = np.asarray(epochs, dtype=np.float64)
    if array.ndim != 3:
        raise EvaluationError("BASELINE_FEATURE_SHAPE_INVALID", "epochs 必須為 (N, channels, samples)")
    means = array.mean(axis=2)
    stds = array.std(axis=2)
    return np.concatenate([means, stds], axis=1).astype(np.float64)


def logistic_regression_baseline(
    train_features: np.ndarray | Sequence[Sequence[float]],
    train_labels: Sequence[Any],
    test_features: np.ndarray | Sequence[Sequence[float]],
    test_true: Sequence[Any],
    labels: Sequence[str],
    *,
    seed: int = 42,
    iterations: int = 200,
    learning_rate: float = 0.1,
    l2: float = 1e-3,
) -> dict[str, Any]:
    """Train a deterministic simple softmax logistic regression with PyTorch.

    This is a research-only baseline using full-batch gradient descent. It
    does not import scikit-learn and does not touch global RNG state
    permanently (``torch.random.fork_rng`` is used).
    """
    import torch

    labels = [str(label) for label in labels]
    x_train = np.asarray(train_features, dtype=np.float64)
    x_test = np.asarray(test_features, dtype=np.float64)
    if x_train.ndim != 2 or x_test.ndim != 2 or x_train.shape[1] != x_test.shape[1]:
        raise EvaluationError("BASELINE_FEATURE_SHAPE_INVALID", "train/test features 必須為相同維度的二維矩陣")
    if len(x_train) != len(train_labels) or len(x_test) != len(test_true):
        raise EvaluationError("BASELINE_LENGTH_MISMATCH", "features 與 labels 長度不一致")
    if len(x_train) == 0 or len(x_test) == 0:
        raise EvaluationError("BASELINE_EMPTY", "baseline 需要非空的 train/test 資料")
    train_indices = _as_label_indices(train_labels, labels, name="train_labels")
    test_indices = _as_label_indices(test_true, labels, name="test_true")

    if not np.all(np.isfinite(x_train)) or not np.all(np.isfinite(x_test)):
        raise EvaluationError("BASELINE_FEATURE_INVALID", "features 不得含 NaN/Inf")

    with torch.random.fork_rng(devices=[]):
        torch.manual_seed(int(seed))
        torch.use_deterministic_algorithms(True)
        x_train_t = torch.tensor(x_train, dtype=torch.float64)
        y_train_t = torch.tensor(train_indices, dtype=torch.long)
        x_test_t = torch.tensor(x_test, dtype=torch.float64)
        model = torch.nn.Linear(x_train.shape[1], len(labels), dtype=torch.float64)
        torch.nn.init.zeros_(model.weight)
        torch.nn.init.zeros_(model.bias)
        optimizer = torch.optim.SGD(model.parameters(), lr=float(learning_rate), weight_decay=float(l2))
        loss_fn = torch.nn.CrossEntropyLoss()
        model.train()
        for _ in range(int(iterations)):
            optimizer.zero_grad()
            logits = model(x_train_t)
            loss = loss_fn(logits, y_train_t)
            loss.backward()
            optimizer.step()
        model.eval()
        with torch.no_grad():
            predictions = model(x_test_t).argmax(dim=1).tolist()

    metrics = compute_metrics(test_indices, predictions, labels)
    return {
        "feature": "per_channel_mean_std",
        "seed": int(seed),
        "balanced_accuracy": metrics["balanced_accuracy"],
        "macro_f1": metrics["macro_f1"],
        "cohen_kappa": metrics["cohen_kappa"],
        "confusion_matrix": metrics["confusion_matrix"],
    }


def build_baseline_comparison(
    *,
    train_labels: Sequence[Any],
    train_features: np.ndarray | Sequence[Sequence[float]],
    test_true: Sequence[Any],
    test_features: np.ndarray | Sequence[Sequence[float]],
    labels: Sequence[str],
    seed: int = 42,
) -> dict[str, Any]:
    return {
        "majority_class": majority_class_baseline(train_labels, test_true, labels),
        "logistic_regression": logistic_regression_baseline(
            train_features,
            train_labels,
            test_features,
            test_true,
            labels,
            seed=seed,
        ),
        "note": "baseline 僅供研究對照，不是可部署模型",
    }


def metric_differences(
    reported: Mapping[str, Any],
    independent: Mapping[str, Any],
    *,
    metrics: Sequence[str] = ("balanced_accuracy", "macro_f1", "cohen_kappa"),
) -> dict[str, float]:
    diffs: dict[str, float] = {}
    for name in metrics:
        if name not in reported or name not in independent:
            raise EvaluationError("METRICS_MISSING", f"缺少指標：{name}")
        diffs[name] = round(float(reported[name]) - float(independent[name]), 9)
    return diffs


__all__ = [
    "build_baseline_comparison",
    "compute_metrics",
    "confusion_matrix",
    "extract_epoch_features",
    "logistic_regression_baseline",
    "majority_class_baseline",
    "metric_differences",
    "metrics_from_confusion",
    "per_subject_metrics",
]
