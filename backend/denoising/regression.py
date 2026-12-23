"""Reference-artifact regression (OLS and LMS) for EOG/ECG style streams."""

from __future__ import annotations

from typing import Any

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import DenoisingError


def _array(value: Any, name: str, ndim: int = 2) -> np.ndarray:
    try:
        array = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise DenoisingError("INVALID_DATA", f"{name} 無法轉為 float64：{exc}") from exc
    if ndim == 2 and array.ndim == 1:
        array = array[None, :]
    if array.ndim != ndim:
        raise DenoisingError("INVALID_DATA", f"{name} 必須是 {ndim} 維陣列")
    if not np.all(np.isfinite(array)):
        raise DenoisingError("INVALID_DATA", f"{name} 含非有限數值")
    if array.size == 0:
        raise DenoisingError("INVALID_DATA", f"{name} 不可為空")
    return array


def regress_reference(
    data: Any,
    references: Any,
    *,
    method: str = "ols",
    learning_rate: float = 1e-3,
    iterations: int = 2000,
) -> dict[str, Any]:
    """Remove artifact components regressed on reference channels.

    Data shape is (channels, samples); references shape is (refs, samples).
    OLS solves beta = X_ref X_data^T (X_ref X_ref^T)^-1 per channel in closed
    form; LMS uses a deterministic normalised LMS iteration.
    """
    cleaned_source = _array(data, "data")
    ref = _array(references, "references")
    if ref.shape[1] != cleaned_source.shape[1]:
        raise DenoisingError("SHAPE_MISMATCH", "references 與 data 樣本長度不一致")
    if method not in {"ols", "lms"}:
        raise DenoisingError("INVALID_METHOD", f"不支援的 regression method：{method}")
    channels, samples = cleaned_source.shape
    n_refs = ref.shape[0]
    if method == "ols":
        gram = ref @ ref.T
        betas = np.zeros((channels, n_refs), dtype=np.float64)
        for index in range(channels):
            rhs = ref @ cleaned_source[index]
            try:
                betas[index] = np.linalg.solve(gram, rhs)
            except np.linalg.LinAlgError:
                betas[index] = np.linalg.lstsq(ref.T, cleaned_source[index], rcond=None)[0]
        estimate = betas @ ref
    else:
        if isinstance(learning_rate, bool) or not isinstance(learning_rate, (int, float)) or not (0 < float(learning_rate) < 1):
            raise DenoisingError("INVALID_PARAMETER", "learning_rate 必須介於 0 與 1")
        if isinstance(iterations, bool) or not isinstance(iterations, int) or iterations < 1:
            raise DenoisingError("INVALID_PARAMETER", "iterations 必須是正整數")
        betas = np.zeros((channels, n_refs), dtype=np.float64)
        # Normalised LMS per sample; deterministic order.
        for _ in range(iterations):
            for sample_index in range(samples):
                x_ref = ref[:, sample_index : sample_index + 1]  # (R,1)
                residual = (cleaned_source[:, sample_index : sample_index + 1] - betas @ x_ref)
                denom = float(np.sum(x_ref**2)) + 1e-12
                betas += float(learning_rate) * (residual @ x_ref.T) / denom
        estimate = betas @ ref
    cleaned = cleaned_source - estimate
    if not np.all(np.isfinite(cleaned)):
        raise DenoisingError("REGRESSION_FAILED", "regression 結果含非有限數值")
    return {
        "data": cleaned,
        "betas": betas,
        "method": method,
        "reference_count": n_refs,
        "artifact_removed_rms": float(np.sqrt(np.mean(estimate**2))),
        "before_rms": float(np.sqrt(np.mean(cleaned_source**2))),
        "after_rms": float(np.sqrt(np.mean(cleaned**2))),
        "regression_sha256": sha256_canonical(
            {"betas": np.round(betas, 12).tolist(), "method": method}
        ),
    }
