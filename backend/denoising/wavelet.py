"""Minimal NumPy Haar wavelet denoising and empirical mode decomposition (B2)."""

from __future__ import annotations

from typing import Any

import numpy as np

from .errors import DenoisingError


def _haar_forward(signal: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    n = len(signal)
    if n < 2:
        raise DenoisingError("INVALID_DATA", "wavelet 長度至少為 2")
    if n % 2 != 0:
        signal = np.append(signal, signal[-1])
        n += 1
    average = (signal[0::2] + signal[1::2]) / np.sqrt(2.0)
    detail = (signal[0::2] - signal[1::2]) / np.sqrt(2.0)
    return average, detail


def _haar_inverse(average: np.ndarray, detail: np.ndarray) -> np.ndarray:
    n = len(average)
    output = np.empty(n * 2, dtype=np.float64)
    output[0::2] = (average + detail) / np.sqrt(2.0)
    output[1::2] = (average - detail) / np.sqrt(2.0)
    return output


def wavelet_denoise(
    data: Any,
    *,
    level: int = 3,
    threshold: float | None = None,
    mode: str = "soft",
) -> dict[str, Any]:
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise DenoisingError("INVALID_DATA", f"data 無法轉為 float64：{exc}") from exc
    if array.ndim == 1:
        array = array[None, :]
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 2:
        raise DenoisingError("INVALID_DATA", "data 必須是 (channels, samples)")
    if not np.all(np.isfinite(array)):
        raise DenoisingError("INVALID_DATA", "data 含非有限數值")
    if isinstance(level, bool) or not isinstance(level, int) or level < 1:
        raise DenoisingError("INVALID_PARAMETER", "level 必須是正整數")
    if mode not in {"soft", "hard"}:
        raise DenoisingError("INVALID_PARAMETER", "mode 必須是 soft 或 hard")
    max_level = max(1, int(np.floor(np.log2(array.shape[1]))))
    level = min(level, max_level)
    out_channels = []
    kept_coefficients: list[float] = []
    for row in array:
        approximation = row.copy()
        details: list[np.ndarray] = []
        for _ in range(level):
            if len(approximation) < 2:
                break
            approximation, detail = _haar_forward(approximation)
            details.append(detail)
        all_details = np.concatenate(details) if details else np.zeros(0)
        if threshold is None:
            finest = details[0] if details else all_details
            sigma = float(np.median(np.abs(finest)) / 0.6745) if finest.size else 0.0
            tau = 0.3 * sigma * np.sqrt(2.0 * np.log(max(2, len(row))))
        else:
            if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or float(threshold) < 0:
                raise DenoisingError("INVALID_PARAMETER", "threshold 必須是非負數")
            tau = float(threshold)
        reconstructed_details: list[np.ndarray] = []
        for detail in details:
            magnitude = np.abs(detail)
            if mode == "soft":
                shrunk = np.sign(detail) * np.maximum(magnitude - tau, 0.0)
            else:
                shrunk = np.where(magnitude >= tau, detail, 0.0)
            kept_coefficients.extend(shrunk[np.abs(shrunk) > 0].tolist())
            reconstructed_details.append(shrunk)
        # Approximation layer is not thresholded.
        current = approximation
        for detail in reversed(reconstructed_details):
            current = _haar_inverse(current, detail)
        out_channels.append(current[: array.shape[1]])
    output = np.stack(out_channels, axis=0)
    return {
        "data": output,
        "level": level,
        "threshold": tau,
        "mode": mode,
        "before_rms": float(np.sqrt(np.mean(array**2))),
        "after_rms": float(np.sqrt(np.mean(output**2))),
        "coefficient_count": len(kept_coefficients),
    }


def empirical_mode_decomposition(
    data: Any,
    *,
    max_imfs: int = 4,
    max_sift: int = 8,
    tolerance: float = 0.05,
) -> dict[str, Any]:
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise DenoisingError("INVALID_DATA", f"data 無法轉為 float64：{exc}") from exc
    if array.ndim == 2:
        if array.shape[0] != 1:
            raise DenoisingError("INVALID_DATA", "EMD 目前支援單通道或 (1, T) 資料")
        array = array[0]
    if array.ndim != 1 or array.shape[0] < 8:
        raise DenoisingError("INVALID_DATA", "EMD 需要長度至少 8 的一維訊號")
    if not np.all(np.isfinite(array)):
        raise DenoisingError("INVALID_DATA", "data 含非有限數值")
    residue = array - np.mean(array)
    imfs: list[np.ndarray] = []
    n = len(array)
    index = np.arange(n, dtype=np.float64)
    for _ in range(int(max_imfs)):
        candidate = residue.copy()
        if np.sum(candidate**2) <= 1e-12:
            break
        for _sift in range(int(max_sift)):
            maxima = np.where((candidate[1:-1] > candidate[:-2]) & (candidate[1:-1] >= candidate[2:]))[0] + 1
            minima = np.where((candidate[1:-1] < candidate[:-2]) & (candidate[1:-1] <= candidate[2:]))[0] + 1
            if len(maxima) < 2 or len(minima) < 2:
                break
            max_x = np.concatenate(([0.0], maxima.astype(np.float64), [n - 1.0]))
            max_y = np.concatenate(([candidate[0]], candidate[maxima], [candidate[-1]]))
            min_x = np.concatenate(([0.0], minima.astype(np.float64), [n - 1.0]))
            min_y = np.concatenate(([candidate[0]], candidate[minima], [candidate[-1]]))
            upper = np.interp(index, max_x, max_y)
            lower = np.interp(index, min_x, min_y)
            mean_envelope = (upper + lower) / 2.0
            next_candidate = candidate - mean_envelope
            diff = float(np.sum((next_candidate - candidate) ** 2))
            norm = float(np.sum(candidate**2)) + 1e-12
            candidate = next_candidate
            if diff / norm < float(tolerance):
                break
        imfs.append(candidate)
        residue = residue - candidate
    reconstruction = (np.sum(imfs, axis=0) if imfs else np.zeros_like(array)) + residue
    return {
        "imfs": imfs,
        "residue": residue,
        "imf_count": len(imfs),
        "reconstruction_error": float(np.max(np.abs(reconstruction - (array - np.mean(array))))),
        "input_mean": float(np.mean(array)),
        "research_note": "EMD 僅供研究分析；結果需與其他方法交叉確認，非臨床診斷。",
    }
