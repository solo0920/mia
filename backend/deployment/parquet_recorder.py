"""Lossless Parquet session recording using PyArrow (D)."""

from __future__ import annotations

import hashlib
import math
from pathlib import Path
from typing import Any, Sequence

import numpy as np

from .errors import DeploymentError


def _parquet_modules():
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
    except Exception as exc:  # pragma: no cover
        raise DeploymentError("PARQUET_UNAVAILABLE", f"缺少 PyArrow：{exc}") from exc
    return pa, pq


class ParquetRecorder:
    """Bounded-buffer Parquet recorder for raw/filtered continuous EEG."""

    def __init__(
        self,
        path: Path | str,
        *,
        channel_count: int,
        sampling_rate_hz: float,
        batch_samples: int = 1600,
        max_pending_batches: int = 16,
        compression: str = "zstd",
    ) -> None:
        if channel_count < 1:
            raise DeploymentError("INVALID_RECORDER", "channel_count 必須為正整數")
        if sampling_rate_hz <= 0 or not math.isfinite(float(sampling_rate_hz)):
            raise DeploymentError("INVALID_RECORDER", "sampling_rate_hz 必須為正數")
        self.path = Path(path)
        self.channel_count = int(channel_count)
        self.sampling_rate_hz = float(sampling_rate_hz)
        self.batch_samples = max(1, int(batch_samples))
        self.max_pending_batches = max(1, int(max_pending_batches))
        self.compression = compression
        self._pending: list[dict[str, Any]] = []
        self.pending_samples = 0
        self.written_samples = 0
        self.dropped_samples = 0
        self.batch_count = 0
        self._finalized = False
        self._tmp_path = self.path.with_suffix(self.path.suffix + ".tmp")

    def append(
        self,
        timestamps: Sequence[float],
        *,
        raw: Any,
        filtered: Any,
        marker: Sequence[int] | np.ndarray | None = None,
    ) -> dict[str, Any]:
        if self._finalized:
            raise DeploymentError("RECORDER_FINALIZED", "recorder 已 finalize")
        ts = np.asarray(timestamps, dtype=np.float64)
        raw_array = np.asarray(raw, dtype=np.float32)
        filtered_array = np.asarray(filtered, dtype=np.float32)
        if ts.ndim != 1 or ts.size == 0:
            raise DeploymentError("INVALID_SAMPLE_BATCH", "timestamps 必須是非空一維陣列")
        if not np.all(np.isfinite(ts)):
            raise DeploymentError("INVALID_SAMPLE_BATCH", "timestamps 含非有限數值")
        for name, array in (("raw", raw_array), ("filtered", filtered_array)):
            if array.ndim != 2 or array.shape[0] != self.channel_count or array.shape[1] != ts.size:
                raise DeploymentError("INVALID_SAMPLE_BATCH", f"{name} 形狀必須是 ({self.channel_count}, {ts.size})")
            if not np.all(np.isfinite(array)):
                raise DeploymentError("INVALID_SAMPLE_BATCH", f"{name} 含非有限數值")
        if marker is None:
            marker_array = np.zeros(ts.size, dtype=np.int32)
        else:
            marker_array = np.asarray(marker, dtype=np.int32)
            if marker_array.ndim != 1 or marker_array.size != ts.size:
                raise DeploymentError("INVALID_SAMPLE_BATCH", "marker 長度必須與 timestamps 相同")
        self._pending.append(
            {"timestamp": ts, "marker": marker_array, "raw": raw_array, "filtered": filtered_array}
        )
        self.pending_samples += int(ts.size)
        if len(self._pending) > self.max_pending_batches:
            removed = self._pending.pop(0)
            self.dropped_samples += int(removed["timestamp"].size)
        if self.pending_samples >= self.batch_samples:
            self.flush()
        return {
            "pending_samples": self.pending_samples,
            "dropped_samples": self.dropped_samples,
            "written_samples": self.written_samples,
        }

    def flush(self) -> dict[str, Any]:
        if self._finalized:
            raise DeploymentError("RECORDER_FINALIZED", "recorder 已 finalize")
        if not self._pending:
            return {"written_samples": self.written_samples, "batch_count": self.batch_count}
        pa, pq = _parquet_modules()
        timestamp = np.concatenate([item["timestamp"] for item in self._pending])
        marker = np.concatenate([item["marker"] for item in self._pending])
        raw = np.concatenate([item["raw"] for item in self._pending], axis=1)
        filtered = np.concatenate([item["filtered"] for item in self._pending], axis=1)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fields = [
            pa.field("timestamp", pa.float64()),
            pa.field("marker", pa.int32()),
            pa.field("raw", pa.list_(pa.float32(), self.channel_count)),
            pa.field("filtered", pa.list_(pa.float32(), self.channel_count)),
        ]
        schema = pa.schema(fields)
        table = pa.Table.from_arrays(
            [
                pa.array(timestamp.tolist(), type=pa.float64()),
                pa.array(marker.tolist(), type=pa.int32()),
                pa.array(raw.T.astype(np.float32).tolist(), type=pa.list_(pa.float32(), self.channel_count)),
                pa.array(filtered.T.astype(np.float32).tolist(), type=pa.list_(pa.float32(), self.channel_count)),
            ],
            schema=schema,
        )
        # Use a fresh file on first batch; subsequent batches append a row group.
        if self.batch_count == 0:
            pq.write_table(table, str(self._tmp_path), compression=self.compression)
        else:
            existing = pq.read_table(str(self._tmp_path))
            pq.write_table(pa.concat_tables([existing, table]), str(self._tmp_path), compression=self.compression)
        self.written_samples += int(timestamp.size)
        self.batch_count += 1
        self._pending.clear()
        self.pending_samples = 0
        return {
            "written_samples": self.written_samples,
            "batch_count": self.batch_count,
            "dropped_samples": self.dropped_samples,
        }

    def finalize(self) -> dict[str, Any]:
        if self._finalized:
            raise DeploymentError("RECORDER_FINALIZED", "recorder 已 finalize")
        self.flush()
        if self.batch_count == 0:
            raise DeploymentError("EMPTY_RECORDING", "沒有可寫入的樣本")
        self._tmp_path.replace(self.path)
        self._finalized = True
        digest = hashlib.sha256(self.path.read_bytes()).hexdigest()
        pa, pq = _parquet_modules()
        metadata = pq.read_metadata(str(self.path))
        return {
            "path": self.path.name,
            "sha256": digest,
            "samples": self.written_samples,
            "rows": int(metadata.num_rows),
            "row_groups": int(metadata.num_row_groups),
            "dropped_samples": self.dropped_samples,
            "compression": self.compression,
        }


def read_parquet_recording(path: Path | str) -> dict[str, Any]:
    _, pq = _parquet_modules()
    try:
        table = pq.read_table(str(path))
    except Exception as exc:
        raise DeploymentError("PARQUET_READ_FAILED", f"無法讀取 Parquet：{exc}") from exc
    timestamp = np.asarray(table.column("timestamp").to_numpy(), dtype=np.float64)
    marker = np.asarray(table.column("marker").to_numpy(), dtype=np.int32)
    raw_rows = table.column("raw").to_pylist()
    filtered_rows = table.column("filtered").to_pylist()
    raw = np.asarray(raw_rows, dtype=np.float32).T if raw_rows else np.zeros((0, 0), dtype=np.float32)
    filtered = np.asarray(filtered_rows, dtype=np.float32).T if filtered_rows else np.zeros((0, 0), dtype=np.float32)
    return {
        "timestamp": timestamp,
        "marker": marker,
        "raw": raw,
        "filtered": filtered,
        "sample_count": int(timestamp.size),
        "channel_count": int(raw.shape[0]),
    }


def reconstruct_epochs_from_parquet(
    path: Path | str,
    *,
    markers: Sequence[int] | None = None,
    tmin_sec: float = 0.0,
    tmax_sec: float = 4.0,
    sampling_rate_hz: float | None = None,
    field: str = "filtered",
    event_labels: dict[int, str] | None = None,
) -> dict[str, Any]:
    loaded = read_parquet_recording(path)
    timestamps = loaded["timestamp"]
    if timestamps.size == 0:
        raise DeploymentError("EMPTY_RECORDING", "recording 沒有樣本")
    rate = float(sampling_rate_hz) if sampling_rate_hz is not None else float(
        round(1.0 / float(np.median(np.diff(timestamps)))) if timestamps.size > 1 else 0.0
    )
    if rate <= 0:
        raise DeploymentError("INVALID_SFREQ", "無法判定 sampling_rate_hz")
    product = (float(tmax_sec) - float(tmin_sec)) * rate
    n_times = int(round(product))
    if abs(product - n_times) > 1e-6 or n_times < 1:
        raise DeploymentError("INVALID_WINDOW", "epoch 視窗必須是整數樣本")
    event_ids = loaded["marker"] if markers is None else np.asarray(markers, dtype=np.int32)
    if event_ids.shape != (timestamps.size,):
        raise DeploymentError("INVALID_MARKERS", "markers 長度必須等於 recording 樣本數")
    wanted = [index for index in range(timestamps.size) if int(event_ids[index]) != 0]
    data = loaded[field]
    if data.ndim != 2:
        raise DeploymentError("INVALID_FIELD", f"field {field} 不存在")
    offset = int(round(float(tmin_sec) * rate))
    epochs = []
    labels = []
    skipped = 0
    for index in wanted:
        start = index + offset
        end = start + n_times
        if start < 0 or end > data.shape[1]:
            skipped += 1
            continue
        epochs.append(data[:, start:end].copy())
        labels.append(int(event_ids[index]))
    tensor = np.stack(epochs, axis=0) if epochs else np.zeros((0, data.shape[0], n_times), dtype=np.float32)
    return {
        "epochs": tensor,
        "labels": np.asarray(labels, dtype=np.int64),
        "epoch_count": len(labels),
        "skipped_edges": skipped,
        "n_times": n_times,
        "sampling_rate_hz": rate,
        "field": field,
        "event_labels": dict(event_labels or {}),
    }
