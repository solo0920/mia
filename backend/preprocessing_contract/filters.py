"""Causal SOS filter helpers and stateful chunk parity support."""

from __future__ import annotations

import math
from typing import Any

import numpy as np
from scipy.signal import butter, iirnotch, sosfilt, sosfilt_zi, tf2sos

from .errors import PreprocessingContractError


def _error(code: str, message: str, **details: Any) -> PreprocessingContractError:
    return PreprocessingContractError(code, message, details)


def design_causal_sos(
    sampling_rate_hz: float,
    *,
    low_hz: float | None = None,
    high_hz: float | None = None,
    order: int = 4,
    notch_hz: float | None = None,
    notch_q: float = 30.0,
) -> np.ndarray:
    """Design causal IIR SOS sections (notch -> band limiting)."""
    if isinstance(sampling_rate_hz, bool) or not isinstance(sampling_rate_hz, (int, float)) or not math.isfinite(float(sampling_rate_hz)) or sampling_rate_hz <= 0:
        raise _error("INVALID_FILTER", "sampling_rate_hz 必須是正有限數")
    sfreq = float(sampling_rate_hz)
    nyquist = sfreq / 2.0
    if isinstance(order, bool) or not isinstance(order, int) or order < 1:
        raise _error("INVALID_FILTER", "order 必須是正整數")
    if low_hz is None and high_hz is None and notch_hz is None:
        raise _error("INVALID_FILTER", "至少需要 low_hz、high_hz 或 notch_hz")

    sections: list[np.ndarray] = []
    if notch_hz is not None:
        if isinstance(notch_hz, bool) or not isinstance(notch_hz, (int, float)) or not math.isfinite(float(notch_hz)):
            raise _error("INVALID_FILTER", "notch_hz 必須是有限數")
        if not (0.0 < float(notch_hz) < nyquist):
            raise _error("INVALID_FILTER", "notch_hz 必須介於 0 與 Nyquist 之間")
        if isinstance(notch_q, bool) or not isinstance(notch_q, (int, float)) or not math.isfinite(float(notch_q)) or notch_q <= 0:
            raise _error("INVALID_FILTER", "notch_q 必須是正有限數")
        b_notch, a_notch = iirnotch(w0=float(notch_hz), Q=float(notch_q), fs=sfreq)
        sections.append(np.asarray(tf2sos(b_notch, a_notch), dtype=np.float64))

    if low_hz is not None or high_hz is not None:
        low = None if low_hz is None else float(low_hz)
        high = None if high_hz is None else float(high_hz)
        if low is not None and (not math.isfinite(low) or not (0.0 < low < nyquist)):
            raise _error("INVALID_FILTER", "low_hz 必須介於 0 與 Nyquist 之間")
        if high is not None and (not math.isfinite(high) or not (0.0 < high < nyquist)):
            raise _error("INVALID_FILTER", "high_hz 必須介於 0 與 Nyquist 之間")
        if low is not None and high is not None and low >= high:
            raise _error("INVALID_FILTER", "low_hz 必須小於 high_hz")
        if low is not None and high is not None:
            b_band, a_band = butter(order, [low, high], btype="bandpass", fs=sfreq, output="ba")
        elif high is not None:
            b_band, a_band = butter(order, high, btype="lowpass", fs=sfreq, output="ba")
        else:
            b_band, a_band = butter(order, low, btype="highpass", fs=sfreq, output="ba")
        sections.append(np.asarray(tf2sos(b_band, a_band), dtype=np.float64))

    if not sections:
        raise _error("INVALID_FILTER", "沒有可用的濾波器段落")
    return np.concatenate(sections, axis=0)


class StatefulCausalFilter:
    """Apply an SOS filter sequentially across chunks without edge resets."""

    def __init__(self, sos: Any, num_channels: int) -> None:
        try:
            array = np.asarray(sos, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise _error("INVALID_FILTER", f"無效的 SOS：{exc}") from exc
        if array.ndim != 2 or array.shape[1] != 6 or array.shape[0] < 1 or not np.all(np.isfinite(array)):
            raise _error("INVALID_FILTER", "SOS 必須是 (n_sections, 6) 的有限數值")
        if isinstance(num_channels, bool) or not isinstance(num_channels, int) or num_channels < 1:
            raise _error("INVALID_FILTER", "num_channels 必須是正整數")
        self.sos = array.copy()
        self.num_channels = num_channels
        self.zi: np.ndarray | None = None

    def _validate_chunk(self, chunk: Any) -> np.ndarray:
        try:
            array = np.asarray(chunk, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise _error("INVALID_SIGNAL_SHAPE", f"chunk 無法轉為數值陣列：{exc}") from exc
        if array.ndim != 2 or array.shape[0] != self.num_channels or array.shape[1] < 1:
            raise _error(
                "INVALID_SIGNAL_SHAPE",
                f"chunk 形狀必須是 ({self.num_channels}, samples)，實際 {array.shape}",
                expected_channels=self.num_channels,
                actual_shape=list(array.shape),
            )
        if not np.all(np.isfinite(array)):
            raise _error("INVALID_SIGNAL_SHAPE", "chunk 含非有限數值")
        return array

    def process(self, chunk: Any) -> np.ndarray:
        array = self._validate_chunk(chunk)
        if self.zi is None:
            first = array[:, 0:1]
            self.zi = sosfilt_zi(self.sos)[:, None, :] * first[None, :, :]
        output, self.zi = sosfilt(self.sos, array, axis=-1, zi=self.zi)
        return np.asarray(output, dtype=np.float64)


def filter_full_stream_causal(sos: Any, data: Any) -> np.ndarray:
    """Filter a full stream with the same initial state convention as stateful chunks."""
    try:
        sos_array = np.asarray(sos, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("INVALID_FILTER", f"無效的 SOS：{exc}") from exc
    if sos_array.ndim != 2 or sos_array.shape[1] != 6 or sos_array.shape[0] < 1 or not np.all(np.isfinite(sos_array)):
        raise _error("INVALID_FILTER", "SOS 必須是 (n_sections, 6) 的有限數值")
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("INVALID_SIGNAL_SHAPE", f"data 無法轉為 float64：{exc}") from exc
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 1:
        raise _error("INVALID_SIGNAL_SHAPE", "data 形狀必須是 (channels, samples)")
    if not np.all(np.isfinite(array)):
        raise _error("INVALID_SIGNAL_SHAPE", "data 含非有限數值")
    zi = sosfilt_zi(sos_array)[:, None, :] * array[None, :, 0:1]
    output, _ = sosfilt(sos_array, array, axis=-1, zi=zi)
    return np.asarray(output, dtype=np.float64)
