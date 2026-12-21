"""Read-only built-in fixture replay source and deterministic chunking."""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import (
    CHUNK_DURATION_SEC,
    FIXTURE_CHANNELS,
    FIXTURE_DATASET_ID,
    FIXTURE_DATASET_VERSION,
    FIXTURE_DURATION_SEC,
    FIXTURE_MEAS_DATE,
    FIXTURE_SAMPLE_COUNT,
    FIXTURE_SAMPLING_RATE,
    FIXTURE_SHA256,
    FIXTURE_UNIT,
    PROCESSING_VERSION,
    SOURCE_NODE_ID,
    SPEED_MAX,
    SPEED_MIN,
)
from .errors import SourceError, SpeedError
from .ring import BoundedChunkRing

MICROVOLT_SCALE = 1e6
_UNIT_MICROVOLT = "µV"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def format_utc_microseconds(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def validate_speed(value: Any) -> float:
    """Validate playback speed (0.25–8.0 finite number)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SpeedError("播放速度必須是 0.25 至 8.0 的有限數值")
    speed = float(value)
    if not math.isfinite(speed) or speed < SPEED_MIN or speed > SPEED_MAX:
        raise SpeedError("播放速度必須是 0.25 至 8.0 的有限數值")
    return speed


def chunk_interval_seconds(speed: float) -> float:
    return CHUNK_DURATION_SEC / validate_speed(speed)


@dataclass(frozen=True)
class FixtureSource:
    path: str
    sha256: str
    channels: tuple[str, ...]
    sampling_rate: float
    samples_uv: np.ndarray  # shape (channels, sample_count), read-only float64 µV
    meas_date: datetime
    unit: str = FIXTURE_UNIT
    dataset_id: str = FIXTURE_DATASET_ID
    dataset_version: str = FIXTURE_DATASET_VERSION
    source_kind: str = "fixture"

    @property
    def channel_count(self) -> int:
        return len(self.channels)

    @property
    def sample_count(self) -> int:
        return int(self.samples_uv.shape[1])

    @property
    def duration_sec(self) -> float:
        return self.sample_count / self.sampling_rate

    @property
    def chunk_size(self) -> int:
        return max(1, round(self.sampling_rate * CHUNK_DURATION_SEC))

    @property
    def total_chunks(self) -> int:
        return math.ceil(self.sample_count / self.chunk_size)

    @property
    def sample_period_ns(self) -> int:
        return round(1e9 / self.sampling_rate)

    def metadata(self) -> dict[str, Any]:
        return {
            "source_kind": self.source_kind,
            "dataset_id": self.dataset_id,
            "dataset_version": self.dataset_version,
            "source_sha256": self.sha256,
            "channels": list(self.channels),
            "channel_count": self.channel_count,
            "sampling_rate": self.sampling_rate,
            "sample_count": self.sample_count,
            "duration_sec": self.duration_sec,
            "chunk_size": self.chunk_size,
            "total_chunks": self.total_chunks,
            "total_samples": self.sample_count,
            "sample_period_ns": self.sample_period_ns,
            "unit": self.unit,
            "meas_date": format_utc_microseconds(self.meas_date),
            "edf_plus_c": True,
            "internal_fixture": True,
            "has_external_manifest": False,
            "remote_transfer_approved": False,
        }


def load_fixture(
    fixture_path: str | Path,
    *,
    expected_sha256: str = FIXTURE_SHA256,
) -> FixtureSource:
    """Load and validate the built-in fixture path supplied by the main process.

    Public APIs never accept a path; only internal code passes the configured
    built-in fixture location here.
    """
    path = Path(fixture_path)
    try:
        if not path.is_file():
            raise SourceError("FIXTURE_MISSING", f"找不到內建 EEG fixture：{path}")
        raw_bytes = path.read_bytes()
    except SourceError:
        raise
    except OSError as exc:
        raise SourceError("FIXTURE_UNREADABLE", f"無法讀取內建 EEG fixture：{exc}") from exc
    if len(raw_bytes) == 0:
        raise SourceError("FIXTURE_UNREADABLE", "內建 EEG fixture 是空檔案")
    actual_sha = hashlib.sha256(raw_bytes).hexdigest()
    if actual_sha != expected_sha256:
        raise SourceError(
            "FIXTURE_CHECKSUM_MISMATCH",
            "內建 EEG fixture 的 SHA-256 與內建版本不符，拒絕載入",
        )

    try:
        import mne

        mne.set_log_level("ERROR")
        raw = mne.io.read_raw_edf(str(path), preload=True, verbose="ERROR")
    except Exception as exc:  # pragma: no cover - depends on file corruption
        raise SourceError("FIXTURE_INVALID", f"無法以 MNE 讀取內建 EEG fixture：{exc}") from exc

    try:
        channels = tuple(raw.ch_names)
        sfreq = float(raw.info["sfreq"])
        n_times = int(raw.n_times)
        meas_date = raw.info.get("meas_date")
        duration = n_times / sfreq if sfreq > 0 else 0.0
        problems: list[str] = []
        if channels != tuple(FIXTURE_CHANNELS):
            problems.append(f"通道不符（{list(channels)}）")
        if not math.isclose(sfreq, FIXTURE_SAMPLING_RATE, rel_tol=0, abs_tol=1e-9):
            problems.append(f"取樣率不符（{sfreq} Hz）")
        if n_times != FIXTURE_SAMPLE_COUNT:
            problems.append(f"樣本數不符（{n_times}）")
        if not math.isclose(duration, FIXTURE_DURATION_SEC, rel_tol=0, abs_tol=1e-6):
            problems.append(f"長度不符（{duration} 秒）")
        if meas_date is None:
            problems.append("缺少錄製起始時間")
        else:
            if meas_date.tzinfo is None:
                meas_date = meas_date.replace(tzinfo=timezone.utc)
            expected_meas = datetime.fromisoformat(FIXTURE_MEAS_DATE)
            if abs((meas_date.astimezone(timezone.utc) - expected_meas).total_seconds()) > 1e-6:
                problems.append(f"錄製起始時間不符（{meas_date.isoformat()}）")
        if problems:
            raise SourceError(
                "FIXTURE_INVALID",
                "內建 EEG fixture 中繼資料不符預期：" + "、".join(problems),
            )
        samples = np.asarray(raw.get_data(), dtype=np.float64) * MICROVOLT_SCALE
        samples = np.array(samples, dtype=np.float64, copy=True)
        samples.setflags(write=False)
    except SourceError:
        raise
    except Exception as exc:
        raise SourceError("FIXTURE_INVALID", f"處理內建 EEG fixture 失敗：{exc}") from exc
    finally:
        try:
            raw.close()
        except Exception:
            pass

    return FixtureSource(
        path=str(path),
        sha256=actual_sha,
        channels=channels,
        sampling_rate=sfreq,
        samples_uv=samples,
        meas_date=meas_date.astimezone(timezone.utc),
        unit=_UNIT_MICROVOLT,
    )


def signal_timestamp_for(source: FixtureSource, first_sample_index: int) -> str:
    return format_utc_microseconds(
        source.meas_date + timedelta(seconds=first_sample_index / source.sampling_rate)
    )


def build_chunk(
    source: FixtureSource,
    sequence: int,
    *,
    received_timestamp: str,
    binding: dict[str, Any],
) -> dict[str, Any]:
    """Build a chunk for a 0-based sequence without any filtering/resampling."""
    if not isinstance(sequence, int) or isinstance(sequence, bool) or sequence < 0:
        raise ValueError("sequence must be a non-negative integer")
    if sequence >= source.total_chunks:
        raise ValueError("sequence out of range")
    chunk_size = source.chunk_size
    first = sequence * chunk_size
    end = min(first + chunk_size, source.sample_count)
    sample_count = end - first
    samples = source.samples_uv[:, first:end]
    flags = ["ok"]
    if sample_count < chunk_size:
        flags.append("partial_chunk")
    if sequence == source.total_chunks - 1:
        flags.append("end_of_stream")
    return {
        "type": "chunk",
        "session_id": binding["session_id"],
        "stream_id": binding["stream_id"],
        "request_id": binding["request_id"],
        "dataset_id": source.dataset_id,
        "dataset_version": source.dataset_version,
        "sequence": sequence,
        "first_sample_index": first,
        "signal_timestamp": signal_timestamp_for(source, first),
        "received_timestamp": received_timestamp,
        "sampling_rate": source.sampling_rate,
        "sample_period_ns": source.sample_period_ns,
        "channels": list(source.channels),
        "sample_count": sample_count,
        "unit": source.unit,
        "source_node_id": SOURCE_NODE_ID,
        "quality_flags": flags,
        "processing_version": PROCESSING_VERSION,
        "samples": samples.tolist(),
    }


def parse_utc_timestamp(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def default_received_timestamp(now: datetime | None = None) -> str:
    return format_utc_microseconds(now or _utc_now())


def replay_into_ring(
    source: FixtureSource,
    ring: BoundedChunkRing,
    *,
    binding: dict[str, Any],
    clock: Callable[[], datetime] | None = None,
    start_sequence: int = 0,
    stop_sequence: int | None = None,
    consumer: Callable[[BoundedChunkRing, dict[str, Any]], None] | None = None,
) -> list[dict[str, Any]]:
    """Deterministically fill a ring from the fixture.

    The optional `consumer` runs after every produce step. Omitting it (or
    passing a paused consumer) simulates a slow consumer and deterministically
    triggers drop-oldest overflow without any real waiting.
    """
    now_fn = clock or _utc_now
    end = source.total_chunks if stop_sequence is None else min(stop_sequence, source.total_chunks)
    received: list[dict[str, Any]] = []
    for sequence in range(start_sequence, end):
        chunk = build_chunk(
            source,
            sequence,
            received_timestamp=format_utc_microseconds(now_fn()),
            binding=binding,
        )
        ring.push(chunk)
        if consumer is not None:
            popped = ring.pop_front()
            if popped is not None:
                received.append(popped)
    return received


def drain_ring(ring: BoundedChunkRing) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    while True:
        chunk = ring.pop_front()
        if chunk is None:
            break
        out.append(chunk)
    return out
