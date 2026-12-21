"""Deterministic Multi-frame Grayscale Byte SC preview renderer."""

from __future__ import annotations

import hashlib
import math
from typing import Any

import numpy as np

PREVIEW_WIDTH = 1600
PREVIEW_HEIGHT = 1200
FRAME_SECONDS = 10.0


def _field(item: Any, name: str) -> Any:
    if isinstance(item, dict):
        return item[name]
    return getattr(item, name)


def _nice_scale(max_abs: float) -> float:
    if max_abs <= 0 or not math.isfinite(max_abs):
        return 1.0
    exponent = math.floor(math.log10(max_abs))
    step = 10.0 ** exponent
    return float(math.ceil(max_abs / step) * step)


def _format_duration_seconds(value: float) -> float:
    return float(value)


def render_preview_frames(
    channels: list[Any],
    sfreq: float,
    *,
    n_frames: int | None = None,
    width: int = PREVIEW_WIDTH,
    height: int = PREVIEW_HEIGHT,
    frame_seconds: float = FRAME_SECONDS,
) -> tuple[bytes, dict[str, Any]]:
    """Render fixed 10-second frames, each with identical scaling and no text."""
    if not channels:
        raise ValueError("channels required")
    n_samples = int(np.asarray(_field(channels[0], "digital")).size)
    duration_sec = n_samples / float(sfreq)
    expected_frames = int(math.ceil(duration_sec / frame_seconds))
    frame_count = expected_frames if n_frames is None else int(n_frames)
    if frame_count != expected_frames:
        raise ValueError("n_frames must equal ceil(duration / frame_seconds)")

    max_abs = 0.0
    for channel in channels:
        digital = np.asarray(_field(channel, "digital"), dtype=np.float64)
        sensitivity = float(_field(channel, "sensitivity"))
        baseline = float(_field(channel, "baseline"))
        physical = digital * sensitivity + baseline
        if physical.size:
            max_abs = max(max_abs, float(np.max(np.abs(physical))))
    amplitude_scale = _nice_scale(max_abs)

    rows = len(channels)
    row_height = height / float(rows)
    half = row_height * 0.45
    span_samples = frame_seconds * float(sfreq)

    frames: list[bytes] = []
    frame_ranges: list[dict[str, Any]] = []
    # Precompute per-column sample bucket boundaries using the same fixed
    # horizontal time scale for every frame (including a partial last frame).
    raw_boundaries = [int(math.floor(x * span_samples / float(width))) for x in range(width + 1)]

    for frame_index in range(frame_count):
        start_sec = frame_index * frame_seconds
        end_sec = min((frame_index + 1) * frame_seconds, duration_sec)
        start_sample = int(round(start_sec * sfreq))
        end_sample = min(n_samples, int(round(end_sec * sfreq)))
        available = max(0, end_sample - start_sample)
        canvas = np.full((height, width), 255, dtype=np.uint8)

        boundaries = np.minimum(np.asarray(raw_boundaries, dtype=np.int64), available)
        starts_mask = boundaries[1:] > boundaries[:-1]
        valid_x = np.nonzero(starts_mask)[0]
        starts = boundaries[:-1][starts_mask]

        if available > 0 and valid_x.size > 0:
            for idx, channel in enumerate(channels):
                digital = np.asarray(_field(channel, "digital"), dtype=np.float64)
                sensitivity = float(_field(channel, "sensitivity"))
                baseline = float(_field(channel, "baseline"))
                segment = digital[start_sample : start_sample + available]
                physical = segment * sensitivity + baseline
                mins = np.minimum.reduceat(physical, starts)
                maxs = np.maximum.reduceat(physical, starts)
                center_y = (idx + 0.5) * row_height
                y_hi = center_y - (maxs / amplitude_scale) * half
                y_lo = center_y - (mins / amplitude_scale) * half
                row_top = idx * row_height + 1.0
                row_bottom = (idx + 1) * row_height - 1.0
                if row_bottom < row_top:
                    row_top = row_bottom = (idx + 0.5) * row_height
                y1 = np.clip(np.floor(y_hi + 0.5), row_top, row_bottom).astype(np.int64)
                y2 = np.clip(np.floor(y_lo + 0.5), row_top, row_bottom).astype(np.int64)
                lo_y = np.minimum(y1, y2)
                hi_y = np.maximum(y1, y2)
                for x, lo, hi in zip(valid_x.tolist(), lo_y.tolist(), hi_y.tolist()):
                    canvas[lo : hi + 1, x] = 0

        frames.append(canvas.tobytes(order="C"))
        frame_ranges.append(
            {
                "index": frame_index,
                "start_sec": float(start_sec),
                "end_sec": float(end_sec),
                "drawn_sec": float(available / sfreq),
            }
        )

    pixel_data = b"".join(frames)
    metadata = {
        "width": int(width),
        "height": int(height),
        "frames": int(frame_count),
        "frame_seconds": float(frame_seconds),
        "duration_sec": float(duration_sec),
        "last_frame_seconds": _format_duration_seconds(duration_sec - (frame_count - 1) * frame_seconds),
        "amplitude_scale_uV": float(amplitude_scale),
        "uV_per_pixel": float(amplitude_scale / half) if half else None,
        "row_height_px": float(row_height),
        "rounding": "floor(y + 0.5), clamped to channel row",
        "background_value": 255,
        "foreground_value": 0,
        "frame_ranges": frame_ranges,
        "pixel_sha256": hashlib.sha256(pixel_data).hexdigest(),
    }
    return pixel_data, metadata
