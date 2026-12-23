"""Stateful causal streaming DSP pipeline for online EEG windows (C)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

import numpy as np

from backend.preprocessing_contract import (
    PreprocessingContractError,
    StatefulCausalFilter,
    design_causal_sos,
    validate_contract,
)

from .errors import StreamError


def _error(code: str, message: str, **details: Any) -> StreamError:
    return StreamError(code, message, status_code=400)


class RingBuffer:
    """Fixed-capacity chronological sample ring."""

    def __init__(self, channels: int, capacity: int) -> None:
        if channels < 1 or capacity < 1:
            raise _error("INVALID_RING", "ring channels/capacity 必須為正整數")
        self.channels = int(channels)
        self.capacity = int(capacity)
        self._data = np.zeros((self.channels, self.capacity), dtype=np.float64)
        self._write = 0
        self._count = 0
        self.dropped_samples = 0

    @property
    def count(self) -> int:
        return self._count

    @property
    def is_full(self) -> bool:
        return self._count >= self.capacity

    def clear(self) -> None:
        self._data[:] = 0.0
        self._write = 0
        self._count = 0

    def push(self, block: Any) -> None:
        array = np.asarray(block, dtype=np.float64)
        if array.ndim != 2 or array.shape[0] != self.channels:
            raise _error("INVALID_SIGNAL_SHAPE", f"ring push 形狀必須是 ({self.channels}, T)")
        n = int(array.shape[1])
        if n == 0:
            return
        if n >= self.capacity:
            self.dropped_samples += self._count + (n - self.capacity)
            self._data[:] = array[:, -self.capacity :]
            self._write = 0
            self._count = self.capacity
            return
        overflow = max(0, self._count + n - self.capacity)
        if overflow:
            self.dropped_samples += overflow
        for index in range(n):
            column = (self._write + index) % self.capacity
            self._data[:, column] = array[:, index]
        self._write = (self._write + n) % self.capacity
        self._count = min(self.capacity, self._count + n)

    def latest(self, n: int) -> np.ndarray:
        if n < 1 or n > self.capacity or self._count < n:
            raise _error("RING_NOT_READY", "ring 尚未累積足夠樣本")
        start = (self._write - n) % self.capacity
        indices = (start + np.arange(n)) % self.capacity
        return self._data[:, indices].copy()


class RealtimeCausalPipeline:
    """Stateful causal filter -> reference/EA -> normalization -> ring window.

    A contract's non-causal (zero-phase) filters are rejected; only causal IIR
    filters are accepted on this online path.
    """

    def __init__(
        self,
        contract: Mapping[str, Any],
        *,
        ea_matrix: Any | None = None,
        normalization_stats: Mapping[str, Any] | None = None,
        max_gap_sec: float = 0.5,
    ) -> None:
        try:
            self.contract = validate_contract(contract)
        except PreprocessingContractError as exc:
            raise _error(exc.code, exc.message, **exc.details) from exc
        self.channels = int(self.contract["channel_count"])
        self.sfreq = float(self.contract["sampling_rate_hz"])
        self.n_times = int(self.contract["epoch"]["n_times"])
        self.max_gap_sec = float(max_gap_sec)
        self._ea_matrix = None
        if ea_matrix is not None:
            matrix = np.asarray(ea_matrix, dtype=np.float64)
            if matrix.shape != (self.channels, self.channels) or not np.all(np.isfinite(matrix)):
                raise _error("INVALID_EA_MATRIX", "EA transform 必須是有限的 (C, C) 矩陣")
            self._ea_matrix = matrix.copy()
        self._norm_means: np.ndarray | None = None
        self._norm_stds: np.ndarray | None = None
        profile = self.contract["normalization"]["profile"]
        if profile in {"frozen_train_zscore", "robust_scaler"}:
            if not isinstance(normalization_stats, Mapping):
                raise _error("STATS_REQUIRED", "此 normalization profile 需要 frozen stats")
            means = np.asarray(
                normalization_stats.get("channel_means", normalization_stats.get("channel_medians")),
                dtype=np.float64,
            )
            stds = np.asarray(
                normalization_stats.get("channel_stds", normalization_stats.get("channel_iqrs")),
                dtype=np.float64,
            )
            if means.shape != (self.channels,) or stds.shape != (self.channels,) or not (
                np.all(np.isfinite(means)) and np.all(np.isfinite(stds))
            ):
                raise _error("INVALID_NORMALIZATION_STATS", "normalization stats 長度或數值無效")
            self._norm_means = means
            self._norm_stds = np.where(np.abs(stds) < 1e-12, 1.0, stds)
        self.ring = RingBuffer(self.channels, self.n_times)
        self._build_filters()
        self.last_timestamp: float | None = None
        self.reset_count = 0
        self.processed_samples = 0

    def _build_filters(self) -> None:
        filters: list[StatefulCausalFilter] = []
        try:
            for item in self.contract["filters"]:
                if item["family"] != "iir" or item["phase"] != "causal":
                    raise _error("CONTRACT_MISMATCH", "即時路徑只接受 causal IIR 濾波器")
                order = int(item.get("order", 4))
                if item["kind"] == "notch":
                    for frequency in item.get("frequencies_hz") or []:
                        sos = design_causal_sos(
                            self.sfreq,
                            notch_hz=float(frequency),
                            notch_q=float(item.get("q", 30.0)),
                            order=order,
                        )
                        filters.append(StatefulCausalFilter(sos, self.channels))
                elif item["kind"] == "bandpass":
                    sos = design_causal_sos(
                        self.sfreq,
                        low_hz=float(item["low_hz"]),
                        high_hz=float(item["high_hz"]),
                        order=order,
                    )
                    filters.append(StatefulCausalFilter(sos, self.channels))
                elif item["kind"] == "highpass":
                    sos = design_causal_sos(self.sfreq, low_hz=float(item["low_hz"]), order=order)
                    filters.append(StatefulCausalFilter(sos, self.channels))
                elif item["kind"] == "lowpass":
                    sos = design_causal_sos(self.sfreq, high_hz=float(item["high_hz"]), order=order)
                    filters.append(StatefulCausalFilter(sos, self.channels))
        except PreprocessingContractError as exc:
            raise _error(exc.code, exc.message, **exc.details) from exc
        self._filters = filters

    def reset(self) -> None:
        self._build_filters()
        self.ring.clear()
        self.last_timestamp = None
        self.reset_count += 1

    def process_chunk(self, chunk: Any, *, timestamp: float | None = None) -> dict[str, Any]:
        try:
            array = np.asarray(chunk, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise _error("INVALID_SIGNAL_SHAPE", f"chunk 無法轉為 float64：{exc}") from exc
        if array.ndim != 2 or array.shape[0] != self.channels or array.shape[1] < 1:
            raise _error("INVALID_SIGNAL_SHAPE", f"chunk 形狀必須是 ({self.channels}, T)")
        if not np.all(np.isfinite(array)):
            raise _error("INVALID_SIGNAL_SHAPE", "chunk 含非有限數值")
        reset_for_gap = False
        if timestamp is not None and not isinstance(timestamp, bool) and isinstance(timestamp, (int, float)):
            if self.last_timestamp is not None and float(timestamp) - self.last_timestamp > self.max_gap_sec:
                self.reset()
                reset_for_gap = True
            self.last_timestamp = float(timestamp)
        data = array.copy()
        for stateful_filter in self._filters:
            data = stateful_filter.process(data)
        reference = self.contract["reference"]["type"]
        order = self.contract["spatial_alignment"]["order"]
        if reference == "average_reference" and order != "ea_before_reference_experimental":
            data = data - data.mean(axis=0, keepdims=True)
        if self._ea_matrix is not None:
            data = self._ea_matrix @ data
        if reference == "average_reference" and order == "ea_before_reference_experimental":
            data = data - data.mean(axis=0, keepdims=True)
        profile = self.contract["normalization"]["profile"]
        if profile == "per_trial_zscore":
            mean = data.mean(axis=1, keepdims=True)
            std = data.std(axis=1, keepdims=True)
            data = (data - mean) / np.where(std < 1e-12, 1.0, std)
        elif self._norm_means is not None and self._norm_stds is not None:
            data = (data - self._norm_means[:, None]) / self._norm_stds[:, None]
        if not np.all(np.isfinite(data)):
            raise _error("STREAM_DSP_INVALID", "DSP 輸出含非有限數值")
        self.ring.push(data)
        self.processed_samples += int(data.shape[1])
        window = None
        model_input = None
        if self.ring.is_full:
            window = self.ring.latest(self.n_times)
            model_input = window[None, None, :, :]
        return {
            "data": data,
            "window": window,
            "model_input": model_input,
            "ready": window is not None,
            "samples_processed": int(data.shape[1]),
            "total_samples": self.processed_samples,
            "reset_for_gap": reset_for_gap,
            "reset_count": self.reset_count,
        }
