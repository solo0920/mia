"""Numpy/scipy baseline ladder: Dummy -> CSP+LDA / Riemann MDM -> Champion -> Challenger.

No sklearn dependency is required. All baselines fit only on training epochs
and are evaluated on the same locked golden holdout features as the champion.
Degenerate or unsupported inputs return ``available: false`` with a reason
instead of fabricated metrics.
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

import numpy as np

from ..metrics import compute_classification_metrics


def _unavailable(name: str, reason: str) -> dict[str, Any]:
    return {"name": name, "available": False, "reason": reason, "metrics": None}


def _train_zscore(train: np.ndarray, test: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mean = train.mean(axis=(0, 2), keepdims=True)
    std = train.std(axis=(0, 2), keepdims=True)
    std = np.where(std < 1e-8, 1.0, std)
    return (train - mean) / std, (test - mean) / std


def _metrics(y_true: np.ndarray, probs: np.ndarray, class_names: Sequence[str]) -> dict[str, Any]:
    pred = np.argmax(probs, axis=1).astype(np.int64)
    result = compute_classification_metrics(y_true, pred, class_names, probabilities=probs)
    return {
        "accuracy": result["accuracy"],
        "balancedAccuracy": result["balancedAccuracy"],
        "macroF1": result["macroF1"],
        "cohenKappa": result["cohenKappa"],
        "logLoss": result.get("logLoss"),
        "epochCount": result["epochCount"],
    }


def _validate_inputs(train: np.ndarray, train_labels: np.ndarray, test: np.ndarray, test_labels: np.ndarray) -> str | None:
    if train.ndim != 3 or test.ndim != 3:
        return "epochs_shape_invalid"
    if train.shape[1:] != test.shape[1:]:
        return "train_test_shape_mismatch"
    if train.shape[0] < 1 or test.shape[0] < 1:
        return "empty_split"
    if len(train_labels) != len(train) or len(test_labels) != len(test):
        return "label_length_mismatch"
    if not (np.all(np.isfinite(train)) and np.all(np.isfinite(test))):
        return "non_finite_values"
    return None


# ---------------------------------------------------------------------------
# Dummy (class priors)
# ---------------------------------------------------------------------------


def evaluate_dummy(
    train_labels: np.ndarray,
    test_labels: np.ndarray,
    class_names: Sequence[str],
) -> dict[str, Any]:
    n_classes = len(class_names)
    if len(train_labels) == 0:
        return _unavailable("dummy", "empty_train")
    counts = np.bincount(train_labels.astype(np.int64), minlength=n_classes).astype(np.float64)
    priors = counts / max(1.0, float(counts.sum()))
    probs = np.tile(priors[None, :], (len(test_labels), 1))
    return {
        "name": "dummy",
        "available": True,
        "reason": None,
        "method": "majority_class_prior",
        "priors": [round(float(value), 6) for value in priors],
        "metrics": _metrics(np.asarray(test_labels, dtype=np.int64), probs, class_names),
    }


# ---------------------------------------------------------------------------
# CSP + LDA (binary only)
# ---------------------------------------------------------------------------


def _trial_covariances(epochs: np.ndarray, reg: float = 1e-3) -> np.ndarray:
    centered = epochs - epochs.mean(axis=2, keepdims=True)
    covs = np.einsum("nct,ndt->ncd", centered, centered) / float(epochs.shape[2])
    traces = np.trace(covs, axis1=1, axis2=2) / float(epochs.shape[1])
    traces = np.where(traces < 1e-12, 1.0, traces)
    covs = covs / traces[:, None, None]
    identity = np.eye(epochs.shape[1], dtype=np.float64)
    return covs + float(reg) * identity[None, :, :]


def _csp_filters(cov_class_0: np.ndarray, cov_class_1: np.ndarray, n_components: int) -> np.ndarray | None:
    channels = cov_class_0.shape[0]
    if channels < 2:
        return None
    m = max(1, min(int(n_components), channels // 2))
    composite = 0.5 * ((cov_class_0 + cov_class_1) + (cov_class_0 + cov_class_1).T)
    symmetric_0 = 0.5 * (cov_class_0 + cov_class_0.T)
    try:
        try:
            from scipy.linalg import eigh as generalized_eigh

            eigenvalues, eigenvectors = generalized_eigh(symmetric_0, composite)
        except ImportError:
            values, vectors = np.linalg.eigh(composite)
            values = np.clip(values, 1e-12, None)
            whiten = (vectors / np.sqrt(values)[None, :]) @ vectors.T
            eigenvalues, reduced = np.linalg.eigh(whiten @ symmetric_0 @ whiten)
            eigenvectors = whiten @ reduced
    except np.linalg.LinAlgError:
        return None
    except Exception:
        return None
    if not np.all(np.isfinite(eigenvalues)) or not np.all(np.isfinite(eigenvectors)):
        return None
    order = np.argsort(eigenvalues)
    selected = list(order[:m]) + list(order[-m:][::-1])
    filters = eigenvectors[:, selected].T
    if not np.all(np.isfinite(filters)):
        return None
    return filters


def _csp_features(epochs: np.ndarray, filters: np.ndarray) -> np.ndarray:
    # epochs [N, C, T]; filters [K, C] -> projected [N, K, T]
    projected = np.einsum("kc,nct->nkt", filters, epochs)
    variances = np.var(projected, axis=2)
    return np.log(variances + 1e-12)


def evaluate_csp_lda(
    train_epochs: np.ndarray,
    train_labels: np.ndarray,
    test_epochs: np.ndarray,
    test_labels: np.ndarray,
    class_names: Sequence[str],
) -> dict[str, Any]:
    if len(class_names) != 2:
        return _unavailable("csp_lda", "binary_classes_required")
    if set(np.unique(train_labels).tolist()) != {0, 1}:
        return _unavailable("csp_lda", "train_requires_both_classes")
    train_norm, test_norm = _train_zscore(
        np.asarray(train_epochs, dtype=np.float64), np.asarray(test_epochs, dtype=np.float64)
    )
    covs = _trial_covariances(train_norm)
    cov0 = covs[train_labels == 0].mean(axis=0)
    cov1 = covs[train_labels == 1].mean(axis=0)
    filters = _csp_filters(cov0, cov1, n_components=2)
    if filters is None:
        return _unavailable("csp_lda", "csp_filter_failed")
    train_features = _csp_features(train_norm, filters)
    test_features = _csp_features(test_norm, filters)
    if not (np.all(np.isfinite(train_features)) and np.all(np.isfinite(test_features))):
        return _unavailable("csp_lda", "non_finite_features")
    features0 = train_features[train_labels == 0]
    features1 = train_features[train_labels == 1]
    if len(features0) < 1 or len(features1) < 1:
        return _unavailable("csp_lda", "train_requires_both_classes")
    mean0 = features0.mean(axis=0)
    mean1 = features1.mean(axis=0)
    # Pooled covariance with shrinkage; use pinv for small sample stability.
    cov_within = np.zeros((features0.shape[1], features0.shape[1]), dtype=np.float64)
    if len(features0) > 1:
        cov_within += (len(features0) - 1) * np.cov(features0, rowvar=False, ddof=1)
    if len(features1) > 1:
        cov_within += (len(features1) - 1) * np.cov(features1, rowvar=False, ddof=1)
    dof = max(1, len(features0) + len(features1) - 2)
    cov_within = np.atleast_2d(cov_within) / float(dof)
    cov_within += 1e-3 * np.eye(cov_within.shape[0])
    try:
        weights = np.linalg.solve(cov_within, mean1 - mean0)
    except np.linalg.LinAlgError:
        weights = np.linalg.pinv(cov_within) @ (mean1 - mean0)
    if not np.all(np.isfinite(weights)):
        return _unavailable("csp_lda", "lda_failed")
    bias = -0.5 * float((mean1 + mean0) @ weights) + float(np.log(len(features1) / len(features0)))
    scores = test_features @ weights + bias
    prob1 = 1.0 / (1.0 + np.exp(-np.clip(scores, -50.0, 50.0)))
    probs = np.stack([1.0 - prob1, prob1], axis=1)
    return {
        "name": "csp_lda",
        "available": True,
        "reason": None,
        "method": "csp_log_variance+lda_shrinkage",
        "components": int(filters.shape[0]),
        "metrics": _metrics(np.asarray(test_labels, dtype=np.int64), probs, class_names),
    }


# ---------------------------------------------------------------------------
# Riemann MDM (log-Euclidean minimum distance to mean)
# ---------------------------------------------------------------------------


def _sym_log(cov: np.ndarray) -> np.ndarray:
    values, vectors = np.linalg.eigh(0.5 * (cov + cov.T))
    values = np.clip(values, 1e-12, None)
    return (vectors * np.log(values)[None, :]) @ vectors.T


def evaluate_riemann_mdm(
    train_epochs: np.ndarray,
    train_labels: np.ndarray,
    test_epochs: np.ndarray,
    test_labels: np.ndarray,
    class_names: Sequence[str],
) -> dict[str, Any]:
    train_norm, test_norm = _train_zscore(
        np.asarray(train_epochs, dtype=np.float64), np.asarray(test_epochs, dtype=np.float64)
    )
    if train_norm.shape[1] < 2:
        return _unavailable("riemann_mdm", "channels_lt_2")
    n_classes = len(class_names)
    labels = np.asarray(train_labels, dtype=np.int64)
    present = sorted(set(labels.tolist()))
    if any(index < 0 or index >= n_classes for index in present) or len(present) < 2:
        return _unavailable("riemann_mdm", "train_requires_two_classes")

    def log_covariances(epochs: np.ndarray) -> np.ndarray:
        centered = epochs - epochs.mean(axis=2, keepdims=True)
        covs = np.einsum("nct,ndt->ncd", centered, centered) / float(epochs.shape[2])
        identity = np.eye(epochs.shape[1], dtype=np.float64)
        covs = covs + 1e-2 * identity[None, :, :]
        return np.stack([_sym_log(cov) for cov in covs], axis=0)

    try:
        train_logs = log_covariances(train_norm)
        test_logs = log_covariances(test_norm)
    except np.linalg.LinAlgError:
        return _unavailable("riemann_mdm", "matrix_log_failed")
    if not (np.all(np.isfinite(train_logs)) and np.all(np.isfinite(test_logs))):
        return _unavailable("riemann_mdm", "non_finite_covariance")
    class_means: list[np.ndarray] = []
    for class_index in range(n_classes):
        subset = train_logs[labels == class_index]
        if len(subset) == 0:
            return _unavailable("riemann_mdm", "missing_train_class")
        class_means.append(subset.mean(axis=0))
    distances = np.stack(
        [np.linalg.norm(test_logs - mean[None, :, :], axis=(1, 2)) for mean in class_means],
        axis=1,
    )
    if not np.all(np.isfinite(distances)):
        return _unavailable("riemann_mdm", "non_finite_distance")
    scale = float(np.median(distances.min(axis=1)))
    scale = max(scale, 1e-6)
    logits = -distances / scale
    logits = logits - logits.max(axis=1, keepdims=True)
    probs = np.exp(logits)
    probs = probs / probs.sum(axis=1, keepdims=True)
    return {
        "name": "riemann_mdm",
        "available": True,
        "reason": None,
        "method": "log_euclidean_mdm",
        "metrics": _metrics(np.asarray(test_labels, dtype=np.int64), probs, class_names),
    }


def _champion_entry(name: str, metrics: Mapping[str, Any] | None) -> dict[str, Any]:
    if not isinstance(metrics, Mapping) or metrics.get("balancedAccuracy") is None:
        return {"name": name, "available": False, "reason": "metrics_unavailable", "metrics": None}
    allowed = ("accuracy", "balancedAccuracy", "macroF1", "cohenKappa", "logLoss")
    return {
        "name": name,
        "available": True,
        "reason": None,
        "metrics": {key: metrics.get(key) for key in allowed if key in metrics},
    }


def build_baseline_ladder(
    *,
    train_epochs: Any,
    train_labels: Any,
    test_epochs: Any,
    test_labels: Any,
    class_names: Sequence[str],
    champion_metrics: Mapping[str, Any] | None,
    challenger_metrics: Mapping[str, Any] | None = None,
    min_improvement: float = 0.0,
) -> dict[str, Any]:
    train_x = np.asarray(train_epochs, dtype=np.float64)
    test_x = np.asarray(test_epochs, dtype=np.float64)
    train_y = np.asarray(train_labels, dtype=np.int64)
    test_y = np.asarray(test_labels, dtype=np.int64)
    names = [str(name) for name in class_names]
    invalid = _validate_inputs(train_x, train_y, test_x, test_y)
    if invalid:
        dummy = _unavailable("dummy", invalid)
        csp = _unavailable("csp_lda", invalid)
        riemann = _unavailable("riemann_mdm", invalid)
    else:
        dummy = evaluate_dummy(train_y, test_y, names)
        csp = evaluate_csp_lda(train_x, train_y, test_x, test_y, names)
        riemann = evaluate_riemann_mdm(train_x, train_y, test_x, test_y, names)
    champion = _champion_entry("champion", champion_metrics)
    challenger = _champion_entry("challenger", challenger_metrics) if challenger_metrics is not None else {
        "name": "challenger",
        "available": False,
        "reason": "not_provided",
        "metrics": None,
    }
    traditional = [entry for entry in (csp, riemann) if entry["available"]]
    best_traditional = (
        max(traditional, key=lambda item: float(item["metrics"]["balancedAccuracy"]))
        if traditional
        else None
    )
    champion_score = float(champion["metrics"]["balancedAccuracy"]) if champion["available"] else None
    dummy_score = float(dummy["metrics"]["balancedAccuracy"]) if dummy["available"] else None
    traditional_score = (
        float(best_traditional["metrics"]["balancedAccuracy"]) if best_traditional is not None else None
    )
    margin = float(min_improvement)
    comparisons = {
        "championBalancedAccuracy": champion_score,
        "dummyBalancedAccuracy": dummy_score,
        "bestTraditionalBalancedAccuracy": traditional_score,
        "bestTraditionalName": best_traditional["name"] if best_traditional is not None else None,
        "traditionalAvailable": best_traditional is not None,
        "championBeatsDummy": bool(
            champion_score is not None and dummy_score is not None and champion_score > dummy_score + margin
        ),
        "championBeatsTraditional": bool(
            champion_score is not None
            and traditional_score is not None
            and champion_score > traditional_score + margin
        ),
    }
    if challenger["available"] and champion_score is not None:
        challenger_score = float(challenger["metrics"]["balancedAccuracy"])
        comparisons["challengerBalancedAccuracy"] = challenger_score
        comparisons["challengerBeatsChampion"] = bool(challenger_score > champion_score + margin)
    else:
        comparisons["challengerBalancedAccuracy"] = None
        comparisons["challengerBeatsChampion"] = False
    return {
        "order": ["dummy", "csp_lda", "riemann_mdm", "champion", "challenger"],
        "entries": [dummy, csp, riemann, champion, challenger],
        "comparisons": comparisons,
        "interpretation": "Baseline ladder 僅供研究比較；Dummy 與傳統 baseline 不使用 holdout 調參，全數以 train 擬合並在相同 holdout 評測。",
        "researchOnly": True,
        "nonClinicalDisclaimer": "研究用途，非臨床診斷；baseline 指標不代表臨床準確度。",
    }


__all__ = [
    "build_baseline_ladder",
    "evaluate_csp_lda",
    "evaluate_dummy",
    "evaluate_riemann_mdm",
]
