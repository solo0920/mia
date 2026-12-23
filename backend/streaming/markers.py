"""Clock-domain correction, late markers and multi-event alignment (C)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

import numpy as np

from .errors import StreamError


@dataclass
class MockLSLClock:
    """In-memory LSL remote/local clock model with explicit correction."""

    offset_sec: float = 0.0

    def time_correction(self) -> float:
        return float(self.offset_sec)

    def remote_to_local(self, remote_ts: float) -> float:
        return float(remote_ts) - float(self.offset_sec)

    def local_to_remote(self, local_ts: float) -> float:
        return float(local_ts) + float(self.offset_sec)


def correct_remote_timestamps(
    timestamps: Sequence[float],
    *,
    time_correction_sec: float,
) -> list[float]:
    if isinstance(time_correction_sec, bool) or not isinstance(time_correction_sec, (int, float)) or not math.isfinite(float(time_correction_sec)):
        raise StreamError("INVALID_CLOCK_CORRECTION", "time_correction 必須是有限數值", status_code=400)
    result: list[float] = []
    for timestamp in timestamps:
        if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)) or not math.isfinite(float(timestamp)):
            raise StreamError("INVALID_TIMESTAMP", "時間戳必須是有限數值", status_code=400)
        result.append(float(timestamp) - float(time_correction_sec))
    return result


def align_markers_to_samples(
    sample_timestamps: Sequence[float],
    markers: Sequence[Mapping[str, Any]],
    *,
    tolerance_sec: float = 0.1,
    policy: str = "pending_next_flush",
    pending_markers: Sequence[Mapping[str, Any]] = (),
    event_ids: Mapping[str, int] | None = None,
) -> dict[str, Any]:
    """Align markers to nearest samples; never silently drop late/multi events.

    Returns ``marker_array`` (int32 length N; first event at an index when
    collisions exist), an ``events`` list storing every marker (including
    timestamp, event_id, label, sample_index), ``pending_markers`` for markers
    beyond this flush window, and ``late_events`` for out-of-tolerance markers.
    """
    if policy not in {"pending_next_flush", "late_event_table", "reject_with_error"}:
        raise StreamError("INVALID_MARKER_POLICY", f"不支援的 late marker policy：{policy}", status_code=400)
    ts = np.asarray(sample_timestamps, dtype=np.float64)
    if ts.ndim != 1 or ts.size < 1 or not np.all(np.isfinite(ts)):
        raise StreamError("INVALID_SAMPLE_TIMESTAMPS", "sample_timestamps 必須是非空有限陣列", status_code=400)
    if np.any(np.diff(ts) < 0):
        raise StreamError("INVALID_SAMPLE_TIMESTAMPS", "sample_timestamps 必須遞增", status_code=400)
    combined = [dict(item) for item in pending_markers] + [dict(item) for item in markers]
    marker_array = np.zeros(ts.size, dtype=np.int32)
    events: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    late_events: list[dict[str, Any]] = []
    collisions = 0
    late_count = 0
    unmatched_count = 0
    window_start = float(ts[0])
    window_end = float(ts[-1])
    for raw_marker in combined:
        timestamp = raw_marker.get("timestamp")
        if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)) or not math.isfinite(float(timestamp)):
            raise StreamError("INVALID_MARKER", "marker 需要有限 timestamp", status_code=400)
        marker_ts = float(timestamp)
        event_id = raw_marker.get("event_id", raw_marker.get("value", raw_marker.get("marker")))
        if isinstance(event_id, str) and event_ids:
            event_id = event_ids.get(event_id, event_id)
        if event_id is None:
            raise StreamError("INVALID_MARKER", "marker 需要 event_id", status_code=400)
        try:
            event_id_int = int(event_id)
        except (TypeError, ValueError) as exc:
            raise StreamError("INVALID_MARKER", "marker event_id 必須是整數或可映射字串", status_code=400) from exc
        label = raw_marker.get("label", str(event_id))
        if marker_ts > window_end + tolerance_sec:
            pending.append(dict(raw_marker))
            continue
        if marker_ts < window_start - tolerance_sec:
            late_count += 1
            record = {
                **dict(raw_marker),
                "timestamp": marker_ts,
                "event_id": event_id_int,
                "label": label,
                "reason": "late_beyond_tolerance",
            }
            if policy == "reject_with_error":
                raise StreamError("LATE_MARKER", "marker 超過容忍時間，依契約拒絕", status_code=409)
            late_events.append(record)
            continue
        position = int(np.searchsorted(ts, marker_ts))
        candidates = []
        if position < ts.size:
            candidates.append(int(position))
        if position > 0:
            candidates.append(int(position - 1))
        sample_index = min(candidates, key=lambda idx: (abs(float(ts[idx]) - marker_ts), idx))
        offset_sec = marker_ts - float(ts[sample_index])
        if abs(offset_sec) > tolerance_sec:
            # Slightly beyond tolerance: still record in events with flag.
            late_count += 1
        if marker_array[sample_index] != 0 and int(marker_array[sample_index]) != event_id_int:
            collisions += 1
        elif marker_array[sample_index] != 0:
            collisions += 1
        if marker_array[sample_index] == 0:
            marker_array[sample_index] = event_id_int
        else:
            unmatched_count += 1
        events.append(
            {
                **dict(raw_marker),
                "timestamp": marker_ts,
                "event_id": event_id_int,
                "label": label,
                "sample_index": sample_index,
                "offset_sec": float(offset_sec),
            }
        )
    return {
        "marker_array": marker_array,
        "events": events,
        "pending_markers": pending,
        "late_events": late_events,
        "late_marker_count": late_count,
        "unmatched_marker_count": unmatched_count,
        "collision_count": collisions,
        "policy": policy,
    }
