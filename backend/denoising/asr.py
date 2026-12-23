"""Calibration-based Artifact Subspace Reconstruction (ASR) style filter (B2)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import DenoisingError


@dataclass
class ASRModel:
    basis: np.ndarray  # (C, C) eigenvectors
    component_std: np.ndarray  # (C,) calibration std per component
    cutoff: float
    window_samples: int
    calibration_sha256: str


class ASRProcessor:
    """Simple, deterministic subspace artifact suppression.

    The calibration segment sets the covariance basis and per-component std.
    Windows with component excursions beyond ``cutoff * std`` are clamped
    only at offending samples, then mixed back to sensor space. This is a
    conservative research implementation; it never edits calibration data.
    """

    def __init__(
        self,
        *,
        sfreq: float = 160.0,
        cutoff: float = 5.0,
        window_sec: float = 0.5,
    ) -> None:
        if isinstance(sfreq, bool) or not isinstance(sfreq, (int, float)) or float(sfreq) <= 0:
            raise DenoisingError("INVALID_SFREQ", "sfreq 必須是正數")
        if isinstance(cutoff, bool) or not isinstance(cutoff, (int, float)) or float(cutoff) <= 1.0:
            raise DenoisingError("INVALID_PARAMETER", "cutoff 必須大於 1.0")
        if isinstance(window_sec, bool) or not isinstance(window_sec, (int, float)) or float(window_sec) <= 0:
            raise DenoisingError("INVALID_PARAMETER", "window_sec 必須是正數")
        self.sfreq = float(sfreq)
        self.cutoff = float(cutoff)
        self.window_samples = max(8, int(round(float(window_sec) * self.sfreq)))
        self.model: ASRModel | None = None

    def fit(self, calibration_data: Any) -> ASRModel:
        try:
            array = np.asarray(calibration_data, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise DenoisingError("INVALID_DATA", f"calibration 無法轉為 float64：{exc}") from exc
        if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 2:
            raise DenoisingError("INVALID_DATA", "calibration 必須是 (channels, samples)")
        if not np.all(np.isfinite(array)):
            raise DenoisingError("INVALID_DATA", "calibration 含非有限數值")
        channels = array.shape[0]
        centered = array - array.mean(axis=1, keepdims=True)
        covariance = (centered @ centered.T) / float(array.shape[1] - 1)
        try:
            eigenvalues, basis = np.linalg.eigh(0.5 * (covariance + covariance.T))
        except np.linalg.LinAlgError as exc:
            raise DenoisingError("ASR_FIT_FAILED", f"ASR 特徵分解失敗：{exc}") from exc
        order = np.argsort(eigenvalues)[::-1]
        eigenvalues = np.maximum(eigenvalues[order], 0.0)
        basis = basis[:, order]
        projection = basis.T @ centered
        component_std = np.maximum(np.std(projection, axis=1), 1e-9)
        self.model = ASRModel(
            basis=basis,
            component_std=component_std,
            cutoff=self.cutoff,
            window_samples=self.window_samples,
            calibration_sha256=sha256_canonical(np.round(covariance, 12).tolist()),
        )
        return self.model

    def _require_model(self) -> ASRModel:
        if self.model is None:
            raise DenoisingError("ASR_NOT_CALIBRATED", "ASR 需要先以 calibration 段 fit")
        return self.model

    def process(self, chunk: Any) -> dict[str, Any]:
        model = self._require_model()
        try:
            array = np.asarray(chunk, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise DenoisingError("INVALID_DATA", f"chunk 無法轉為 float64：{exc}") from exc
        if array.ndim != 2 or array.shape[0] != model.basis.shape[0]:
            raise DenoisingError("SHAPE_MISMATCH", f"chunk 形狀必須是 ({model.basis.shape[0]}, samples)")
        if not np.all(np.isfinite(array)):
            raise DenoisingError("INVALID_DATA", "chunk 含非有限數值")
        projection = model.basis.T @ array
        threshold = model.cutoff * model.component_std[:, None]
        mask = np.abs(projection) > threshold
        cleaned_projection = np.where(mask, 0.0, projection)
        cleaned = model.basis @ cleaned_projection
        if not np.all(np.isfinite(cleaned)):
            raise DenoisingError("ASR_FAILED", "ASR 輸出含非有限數值")
        return {
            "data": cleaned,
            "rejected_component_samples": int(np.sum(mask)),
            "rejected_components": sorted({int(index) for index in np.where(mask.any(axis=1))[0]}),
            "before_rms": float(np.sqrt(np.mean(array**2))),
            "after_rms": float(np.sqrt(np.mean(cleaned**2))),
            "calibration_sha256": model.calibration_sha256,
        }
