"""ICA decomposition and artifact-component review helpers (B2, offline only)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping, Sequence

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import DenoisingError


@dataclass
class IcaModel:
    components: np.ndarray  # (K, C) unmixing matrix
    mixing: np.ndarray  # (C, K)
    channel_names: list[str]
    seed: int
    n_components: int


def _data(data: Any) -> np.ndarray:
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise DenoisingError("INVALID_DATA", f"data 無法轉為 float64：{exc}") from exc
    if array.ndim != 2 or array.shape[0] < 2 or array.shape[1] < 2:
        raise DenoisingError("INVALID_DATA", "data 形狀必須是 (channels, samples)，channels>=2")
    if not np.all(np.isfinite(array)):
        raise DenoisingError("INVALID_DATA", "data 含非有限數值")
    return array


def fit_ica(
    data: Any,
    *,
    channel_names: Sequence[str] | None = None,
    n_components: int | None = None,
    seed: int = 42,
    max_iter: int = 500,
) -> IcaModel:
    array = _data(data)
    channels, samples = array.shape
    k = int(n_components) if n_components is not None else channels
    if isinstance(k, bool) or not (1 <= k <= channels):
        raise DenoisingError("INVALID_COMPONENTS", "n_components 必須介於 1 與通道數之間")
    names = [str(name) for name in channel_names] if channel_names is not None else [f"Ch{index + 1}" for index in range(channels)]
    if len(names) != channels:
        raise DenoisingError("INVALID_CHANNELS", "channel_names 長度不符")
    if isinstance(max_iter, bool) or not isinstance(max_iter, int) or max_iter < 1:
        raise DenoisingError("INVALID_PARAMETER", "max_iter 必須是正整數")
    rng = np.random.default_rng(int(seed))
    centered = array - array.mean(axis=1, keepdims=True)
    covariance = (centered @ centered.T) / float(samples - 1)
    try:
        eigenvalues, eigenvectors = np.linalg.eigh(0.5 * (covariance + covariance.T))
    except np.linalg.LinAlgError as exc:
        raise DenoisingError("ICA_FIT_FAILED", f"white covariance 失敗：{exc}") from exc
    order = np.argsort(eigenvalues)[::-1]
    top_values = np.maximum(eigenvalues[order[:k]], 1e-12)
    top_vectors = eigenvectors[:, order[:k]]
    whitening = (top_vectors / np.sqrt(top_values)[None, :]).T  # (k, C)
    whitened = whitening @ centered  # (k, T)
    # Deterministic symmetric FastICA with cubic nonlinearity g(u)=u^3.
    weights = rng.normal(size=(k, k))
    weights, _ = np.linalg.qr(weights)
    for _ in range(int(max_iter)):
        projected = weights @ whitened
        cubed = projected**3
        updated = (cubed @ whitened.T) / float(samples) - 3.0 * weights
        # Symmetric decorrelation via eigenvectors of updated @ updated.T.
        try:
            sym_vals, sym_vecs = np.linalg.eigh(updated @ updated.T)
        except np.linalg.LinAlgError as exc:
            raise DenoisingError("ICA_FIT_FAILED", f"FastICA 不收斂：{exc}") from exc
        weights = sym_vecs.T @ updated
        weights /= np.maximum(np.linalg.norm(weights, axis=1, keepdims=True), 1e-12)
        if float(np.max(np.abs(np.abs(np.sum(weights * sym_vecs.T, axis=1)) - 1.0))) < 1e-5:
            break
    components = weights @ whitening
    mixing = np.linalg.pinv(components)
    if not (np.all(np.isfinite(components)) and np.all(np.isfinite(mixing))):
        raise DenoisingError("ICA_FIT_FAILED", "ICA 產生非有限數值")
    return IcaModel(
        components=components,
        mixing=mixing,
        channel_names=names,
        seed=int(seed),
        n_components=k,
    )


def ica_sources(model: IcaModel, data: Any) -> np.ndarray:
    array = _data(data)
    if array.shape[0] != model.components.shape[1]:
        raise DenoisingError("SHAPE_MISMATCH", "data 通道數與 ICA 模型不符")
    return model.components @ array


def find_artifact_components(
    model: IcaModel,
    data: Any,
    *,
    eog_data: Any | None = None,
    correlation_threshold: float = 0.7,
    kurtosis_threshold: float = 3.0,
) -> dict[str, Any]:
    array = _data(data)
    sources = ica_sources(model, array)
    k = sources.shape[0]
    from scipy.stats import kurtosis

    metrics: list[dict[str, Any]] = []
    flagged: set[int] = set()
    eog = None
    if eog_data is not None:
        eog = np.asarray(eog_data, dtype=np.float64)
        if eog.ndim == 1:
            eog = eog[None, :]
        if eog.ndim != 2 or not np.all(np.isfinite(eog)):
            raise DenoisingError("INVALID_EOG", "eog_data 必須是有限的 (R, T) 陣列")
        if eog.shape[1] != sources.shape[1]:
            raise DenoisingError("SHAPE_MISMATCH", "eog_data 長度與 data 不符")
    for index in range(k):
        source = sources[index]
        variance = float(np.var(source))
        kurt = float(kurtosis(source, fisher=False, bias=False)) if np.std(source) > 1e-12 else 0.0
        max_corr = 0.0
        if eog is not None:
            for ref in eog:
                if np.std(source) > 1e-12 and np.std(ref) > 1e-12:
                    corr = abs(float(np.corrcoef(source, ref)[0, 1]))
                    if np.isfinite(corr):
                        max_corr = max(max_corr, corr)
        reasons = []
        if eog is not None and max_corr >= float(correlation_threshold):
            reasons.append("eog_correlation")
        if kurt >= float(kurtosis_threshold):
            reasons.append("high_kurtosis")
        if reasons:
            flagged.add(index)
        metrics.append(
            {
                "component": index,
                "variance": variance,
                "kurtosis": kurt,
                "max_eog_correlation": max_corr,
                "flagged": bool(reasons),
                "reasons": reasons,
            }
        )
    return {
        "components": metrics,
        "flagged_components": sorted(flagged),
        "method": "ica_artifact_review",
        "review_sha256": sha256_canonical(metrics),
        "note": "規則僅標記候選元件，必須人工檢視後再決定是否排除；不可自動刪除所有高振幅成分。",
    }


def apply_ica_clean(
    model: IcaModel,
    data: Any,
    *,
    exclude: Sequence[int],
    include: Sequence[int] | None = None,
) -> dict[str, Any]:
    array = _data(data)
    excluded = [int(index) for index in exclude]
    if any(index < 0 or index >= model.n_components for index in excluded):
        raise DenoisingError("INVALID_COMPONENT", "exclude 含超出範圍的 component index")
    sources = ica_sources(model, array).copy()
    for index in excluded:
        sources[index] = 0.0
    cleaned = model.mixing @ sources
    if not np.all(np.isfinite(cleaned)):
        raise DenoisingError("ICA_APPLY_FAILED", "ICA 重建結果含非有限數值")
    return {
        "data": cleaned,
        "excluded_components": excluded,
        "before_rms": float(np.sqrt(np.mean(array**2))),
        "after_rms": float(np.sqrt(np.mean(cleaned**2))),
        "clean_sha256": sha256_canonical(np.round(cleaned, 12).tolist()),
    }
