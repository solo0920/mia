"""Formal bounded float32 snapshot acquisition for the pattern worker."""

from __future__ import annotations

import math
import os
import resource
import sys
import time
from typing import Any

import numpy as np

from .contracts import (
    PatternError,
    SNAPSHOT_BLOCK_CHANNELS,
    SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE,
    SNAPSHOT_TRANSIENT_BUDGET_BYTES,
    ensure_snapshot_fits,
)

_READER_BY_EXT = {
    ".edf": "read_raw_edf",
    ".bdf": "read_raw_bdf",
    ".vhdr": "read_raw_brainvision",
    ".fif": "read_raw_fif",
    ".fif.gz": "read_raw_fif",
    ".set": "read_raw_eeglab",
}


def maxrss_bytes() -> int:
    value = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return value if sys.platform == "darwin" else value * 1024


def ext_of_path(path: str) -> str:
    lower = path.lower()
    if lower.endswith(".fif.gz"):
        return ".fif.gz"
    return os.path.splitext(lower)[1]


def open_raw_for_snapshot(path: str, ext: str) -> Any:
    import mne

    mne.set_log_level("ERROR")
    try:
        if ext == ".set":
            reader = getattr(mne.io, "read_raw_eeglab", None)
            if reader is None:
                raise PatternError("UNSUPPORTED_FORMAT", "目前 MNE 版本不支援 read_raw_eeglab")
            return reader(path, preload=True, verbose="ERROR")
        reader_name = _READER_BY_EXT.get(ext)
        if reader_name is None:
            raise PatternError("UNSUPPORTED_FORMAT", f"不支援的快照格式：{ext or '（無副檔名）'}")
        reader = getattr(mne.io, reader_name, None)
        if reader is None:
            raise PatternError("UNSUPPORTED_FORMAT", f"目前 MNE 版本不支援 {reader_name}")
        try:
            return reader(path, preload=False, verbose="ERROR")
        except TypeError:
            return reader(path, preload=False)
    except PatternError:
        raise
    except Exception as exc:
        raise PatternError("SNAPSHOT_FAILED", f"無法建立快照：{str(exc)[:300]}") from exc


def acquire_snapshot(
    path: str,
    ext: str,
    scales: list[float],
    *,
    block_channels: int = SNAPSHOT_BLOCK_CHANNELS,
    stage_callback: Any | None = None,
) -> dict[str, Any]:
    """Read a float32 µV snapshot with an independent MNE raw handle.

    Uses bounded channel blocks so temporary buffers stay within the 64 MiB
    transient budget. Raises PatternError for size or snapshot failures.
    """

    if stage_callback is not None:
        stage_callback("snapshot")
    t0 = time.perf_counter()
    raw: Any | None = None
    snapshot: np.ndarray | None = None
    try:
        raw = open_raw_for_snapshot(path, ext)
        n_channels = len(raw.ch_names)
        n_times = int(raw.n_times)
        info = ensure_snapshot_fits(
            n_channels,
            n_times,
            requested_block_channels=block_channels,
        )
        effective_scales = list(scales)
        if len(effective_scales) != n_channels:
            effective_scales = [
                1.0 if ch_type == "stim" else 1e6 for ch_type in raw.get_channel_types()
            ]
        ch_types = list(raw.get_channel_types())
        raw_chs = raw.info.get("chs", []) if isinstance(raw.info, dict) else []
        channel_infos: list[dict[str, Any]] = []
        for index, name in enumerate(raw.ch_names):
            ch_type = ch_types[index] if index < len(ch_types) else "unknown"
            raw_ch = raw_chs[index] if index < len(raw_chs) and isinstance(raw_chs[index], dict) else {}
            scale_value = effective_scales[index] if index < len(effective_scales) else None
            scale_float: float | None
            try:
                scale_float = float(scale_value) if scale_value is not None else None
            except (TypeError, ValueError):
                scale_float = None
            cal_value = raw_ch.get("cal")
            range_value = raw_ch.get("range")
            try:
                cal_float = float(cal_value) if cal_value is not None else None
            except (TypeError, ValueError):
                cal_float = None
            try:
                range_float = float(range_value) if range_value is not None else None
            except (TypeError, ValueError):
                range_float = None
            gain_ok = (
                scale_float is not None
                and math.isfinite(scale_float)
                and scale_float > 0
                and (cal_float is None or (math.isfinite(cal_float) and cal_float > 0))
                and (range_float is None or (math.isfinite(range_float) and range_float > 0))
            )
            channel_infos.append(
                {
                    "name": str(name),
                    "type": str(ch_type),
                    "unit": "a.u." if ch_type == "stim" else "µV",
                    "scale": scale_float,
                    "rawUnitCode": raw_ch.get("unit"),
                    "calibration": cal_float,
                    "range": range_float,
                    "gainVerified": gain_ok,
                }
            )
        try:
            custom_ref = raw.info.get("custom_ref_applied")
        except Exception:
            custom_ref = None
        reference_label = "raw"
        if custom_ref not in (None, False, 0, "0"):
            reference_label = "custom"
        montage_context: dict[str, Any] | None = None
        try:
            montage = raw.get_montage()
            if montage is not None:
                montage_name = (
                    getattr(montage, "kind", None)
                    or getattr(montage, "name", None)
                    or "provided"
                )
                montage_context = {
                    "name": str(montage_name),
                    "channelCount": len(getattr(montage, "ch_names", []) or []),
                }
        except Exception:
            montage_context = None
        context = {
            "path": path,
            "ext": ext,
            "sfreq": float(raw.info.get("sfreq", 0.0) or 0.0),
            "highpassHz": float(raw.info.get("highpass", 0.0) or 0.0),
            "lowpassHz": float(raw.info.get("lowpass", 0.0) or 0.0),
            "notchHz": None,
            "reference": reference_label,
            "referenceElectrode": None,
            "montage": montage_context,
            "channels": channel_infos,
        }
        snapshot = np.empty((n_channels, n_times), dtype=np.float32)
        block = int(info["blockChannels"])
        checks = 0
        for start in range(0, n_channels, max(1, block)):
            stop = min(n_channels, start + max(1, block))
            picks = list(range(start, stop))
            data = np.asarray(raw.get_data(picks=picks), dtype=np.float64)
            data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
            scale_slice = np.asarray(effective_scales[start:stop], dtype=np.float64).reshape(-1, 1)
            snapshot[start:stop, :] = (data * scale_slice).astype(np.float32, copy=False)
            checks += 1
            del data
        acquire_ms = (time.perf_counter() - t0) * 1000.0
        return {
            "snapshot": snapshot,
            "acquireMs": acquire_ms,
            "snapshotBytes": int(info["snapshotBytes"]),
            "channels": n_channels,
            "samples": n_times,
            "blockChannels": block,
            "blockChannelsRequested": int(info["blockChannelsRequested"]),
            "estimatedTransientBytes": int(info["estimatedTransientBytes"]),
            "transientBudgetBytes": int(SNAPSHOT_TRANSIENT_BUDGET_BYTES),
            "snapshotChecks": checks,
            "maxRssBytes": maxrss_bytes(),
            "context": context,
        }
    finally:
        if raw is not None:
            try:
                raw.close()
            except Exception:
                pass
