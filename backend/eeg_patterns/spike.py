"""PHASE 1A 2.1 EXPERIMENTAL SPIKE — discardable benchmark scaffolding.

Purpose
-------
Validate the sidecar asynchronous worker architecture *before* implementing
pattern detectors or the shared contract:

* the sidecar main loop must keep serving ``signal`` / ``psd`` / ``ping`` while
  a CPU-bound workload is running;
* ``preload=False`` MNE ``Raw`` objects must never be lazily read concurrently
  by the main loop and a background worker (the worker opens its own raw handle
  from the file path, or a separate process does so);
* cooperative cancellation in thread mode is bounded by checkpoints and the
  largest indivisible NumPy operation, while process mode can terminate/reap;
* snapshot size is capped at 256 MiB of float32 µV before allocation.

The workload in this module is a *synthetic placeholder* (repeated spectral
feature-like FFT scan and an optional heavy SVD stress stage). It is explicitly
NOT an implementation of any pattern detector. This file may be discarded or
rewritten once Phase 1A 2.2+ begins.
"""

from __future__ import annotations

import json
import math
import multiprocessing
import os
import platform
import resource
import sys
import threading
import time
import traceback
from typing import Any, Callable

import numpy as np

SPIKE_SCHEMA_VERSION = "eeg-pattern-spike-2.1"
MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024
SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 * 1024 * 1024
# Conservative per-sample transient estimate while reading/converting a block:
# float64 raw block (8) + scaled temporary (8) + float32 cast (4) = 20 bytes.
SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE = 20
PATTERN_RESPONSE_MAX_BYTES = 4 * 1024 * 1024
DEFAULT_ITERATIONS = 64
MAX_ITERATIONS = 100000
MAX_HEAVY_SVD_SIZE = 2048
MAX_BLOCK_CHANNELS = 64
ALLOWED_MODES = ("thread", "process")
SNAPSHOT_BLOCK_CHANNELS = 2
SPIKE_WORKLOAD_LABEL = "synthetic-spectral-scan-placeholder"

_READER_BY_EXT = {
    ".edf": "read_raw_edf",
    ".bdf": "read_raw_bdf",
    ".vhdr": "read_raw_brainvision",
    ".fif": "read_raw_fif",
    ".fif.gz": "read_raw_fif",
    ".set": "read_raw_eeglab",
}


class SpikeError(Exception):
    """Structured error for the experimental sidecar spike commands."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _ext_of(path: str) -> str:
    lower = path.lower()
    if lower.endswith(".fif.gz"):
        return ".fif.gz"
    return os.path.splitext(lower)[1]


def _maxrss_bytes() -> int:
    value = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    # macOS reports bytes; Linux reports KiB.
    return value if sys.platform == "darwin" else value * 1024


def snapshot_byte_size(n_channels: int, n_times: int) -> int:
    return int(n_channels) * int(n_times) * int(np.dtype(np.float32).itemsize)


def ensure_snapshot_fits(
    n_channels: int, n_times: int, max_bytes: int = MAX_SNAPSHOT_BYTES
) -> int:
    if n_channels <= 0 or n_times <= 0:
        raise SpikeError("BAD_REQUEST", "通道數與取樣點數必須大於 0")
    required = snapshot_byte_size(n_channels, n_times)
    if required > max_bytes:
        limit_mib = max_bytes / (1024 * 1024)
        required_mib = required / (1024 * 1024)
        raise SpikeError(
            "PATTERN_INPUT_TOO_LARGE",
            (
                f"檔案超過搜尋上限（{limit_mib:.0f} MiB），目前版本無法搜尋；"
                f"需要約 {required_mib:.1f} MiB 的 float32 快照"
            ),
        )
    return required


def _parse_int(value: Any, name: str, minimum: int, maximum: int, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise SpikeError("BAD_REQUEST", f"{name} 必須是整數")
    parsed = int(value)
    if parsed != value or parsed < minimum or parsed > maximum:
        raise SpikeError("BAD_REQUEST", f"{name} 必須介於 {minimum}–{maximum}")
    return parsed


def estimate_transient_bytes(n_times: int, block_channels: int) -> int:
    return int(n_times) * int(block_channels) * SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE


def resolve_block_channels(
    n_times: int, requested: int = SNAPSHOT_BLOCK_CHANNELS
) -> int:
    """Clamp the requested channel block so transient buffers stay within budget."""

    if n_times <= 0:
        raise SpikeError("BAD_REQUEST", "取樣點數必須大於 0")
    per_channel = int(n_times) * SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE
    max_channels = SNAPSHOT_TRANSIENT_BUDGET_BYTES // max(1, per_channel)
    if max_channels < 1:
        raise SpikeError(
            "PATTERN_INPUT_TOO_LARGE",
            "單一通道讀取暫存超過 SNAPSHOT_TRANSIENT_BUDGET_BYTES（64 MiB）上限",
        )
    return max(1, min(int(requested), max_channels))


def build_spike_job_spec(loaded: Any, params: dict[str, Any]) -> dict[str, Any]:
    search_id = params.get("searchId")
    if not isinstance(search_id, str) or search_id.strip() == "" or len(search_id) > 128:
        raise SpikeError("BAD_REQUEST", "searchId 必須是 1–128 字元的字串")
    mode = params.get("mode", "thread")
    if mode not in ALLOWED_MODES:
        raise SpikeError("BAD_REQUEST", f"mode 必須是 {list(ALLOWED_MODES)} 之一")
    iterations = _parse_int(
        params.get("iterations"), "iterations", 0, MAX_ITERATIONS, DEFAULT_ITERATIONS
    )
    heavy_svd_size = _parse_int(
        params.get("heavySvdSize"), "heavySvdSize", 0, MAX_HEAVY_SVD_SIZE, 0
    )
    requested_block = _parse_int(
        params.get("blockChannels"),
        "blockChannels",
        1,
        MAX_BLOCK_CHANNELS,
        SNAPSHOT_BLOCK_CHANNELS,
    )
    n_channels = len(loaded.meta.get("channels", [])) or len(getattr(loaded.raw, "ch_names", []))
    n_times = int(getattr(loaded.raw, "n_times", 0))
    required_bytes = ensure_snapshot_fits(n_channels, n_times)
    block_channels = resolve_block_channels(n_times, requested_block)
    transient_bytes = estimate_transient_bytes(n_times, block_channels)
    return {
        "spike": True,
        "spikeSchemaVersion": SPIKE_SCHEMA_VERSION,
        "searchId": search_id.strip(),
        "fileId": loaded.file_id,
        "path": loaded.path,
        "ext": _ext_of(loaded.path),
        "scales": [float(v) for v in loaded.scales],
        "nChannels": n_channels,
        "nTimes": n_times,
        "snapshotBytes": required_bytes,
        "blockChannelsRequested": requested_block,
        "blockChannels": block_channels,
        "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
        "estimatedTransientBytes": transient_bytes,
        "mode": mode,
        "iterations": iterations,
        "heavySvdSize": heavy_svd_size,
        "workload": SPIKE_WORKLOAD_LABEL,
    }


def _open_raw_for_snapshot(path: str, ext: str) -> Any:
    import mne

    mne.set_log_level("ERROR")
    try:
        if ext == ".set":
            reader = getattr(mne.io, "read_raw_eeglab", None)
            if reader is None:
                raise SpikeError("UNSUPPORTED_FORMAT", "目前 MNE 版本不支援 read_raw_eeglab")
            return reader(path, preload=True, verbose="ERROR")
        reader_name = _READER_BY_EXT.get(ext)
        if reader_name is None:
            raise SpikeError("UNSUPPORTED_FORMAT", f"不支援的快照格式：{ext or '（無副檔名）'}")
        reader = getattr(mne.io, reader_name, None)
        if reader is None:
            raise SpikeError("UNSUPPORTED_FORMAT", f"目前 MNE 版本不支援 {reader_name}")
        try:
            return reader(path, preload=False, verbose="ERROR")
        except TypeError:
            return reader(path, preload=False)
    except SpikeError:
        raise
    except Exception as exc:
        raise SpikeError("SNAPSHOT_FAILED", f"無法建立快照：{str(exc)[:300]}") from exc


def acquire_snapshot_from_path(
    path: str,
    ext: str,
    scales: list[float],
    *,
    cancel_event: threading.Event | None = None,
    max_bytes: int = MAX_SNAPSHOT_BYTES,
    block_channels: int = SNAPSHOT_BLOCK_CHANNELS,
) -> dict[str, Any]:
    """Read a float32 µV snapshot using an independent MNE raw handle.

    The worker/process never touches the sidecar main loop's lazy
    ``LoadedFile.raw`` object. Cancellation is checked between channel blocks
    and before returning; an in-progress MNE/NumPy block is not interruptible.
    """

    t0 = time.perf_counter()
    raw: Any | None = None
    snapshot: np.ndarray | None = None
    try:
        raw = _open_raw_for_snapshot(path, ext)
        n_channels = len(raw.ch_names)
        n_times = int(raw.n_times)
        required = ensure_snapshot_fits(n_channels, n_times, max_bytes)
        block = resolve_block_channels(n_times, block_channels)
        transient_bytes = estimate_transient_bytes(n_times, block)
        if cancel_event is not None and cancel_event.is_set():
            return {
                "cancelled": True,
                "cancelStage": "snapshot",
                "acquireMs": (time.perf_counter() - t0) * 1000.0,
                "snapshotBytes": 0,
                "channels": n_channels,
                "samples": n_times,
                "blockChannels": block,
                "estimatedTransientBytes": transient_bytes,
                "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
            }
        effective_scales = list(scales)
        if len(effective_scales) != n_channels:
            effective_scales = [
                1.0 if ch_type == "stim" else 1e6 for ch_type in raw.get_channel_types()
            ]
        snapshot = np.empty((n_channels, n_times), dtype=np.float32)
        checks = 0
        for start in range(0, n_channels, max(1, block)):
            if cancel_event is not None and cancel_event.is_set():
                del snapshot
                return {
                    "cancelled": True,
                    "cancelStage": "snapshot",
                    "acquireMs": (time.perf_counter() - t0) * 1000.0,
                    "snapshotBytes": 0,
                    "channels": n_channels,
                    "samples": n_times,
                    "blockChannels": block,
                    "estimatedTransientBytes": transient_bytes,
                    "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
                }
            stop = min(n_channels, start + max(1, block))
            picks = list(range(start, stop))
            data = np.asarray(raw.get_data(picks=picks), dtype=np.float64)
            data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
            scale_slice = np.asarray(effective_scales[start:stop], dtype=np.float64).reshape(-1, 1)
            snapshot[start:stop, :] = (data * scale_slice).astype(np.float32, copy=False)
            checks += 1
            del data
        if cancel_event is not None and cancel_event.is_set():
            del snapshot
            return {
                "cancelled": True,
                "cancelStage": "snapshot",
                "acquireMs": (time.perf_counter() - t0) * 1000.0,
                "snapshotBytes": 0,
                "channels": n_channels,
                "samples": n_times,
                "blockChannels": block,
                "estimatedTransientBytes": transient_bytes,
                "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
            }
        acquire_ms = (time.perf_counter() - t0) * 1000.0
        return {
            "cancelled": False,
            "snapshot": snapshot,
            "acquireMs": acquire_ms,
            "snapshotBytes": int(required),
            "channels": n_channels,
            "samples": n_times,
            "blockChannels": block,
            "estimatedTransientBytes": transient_bytes,
            "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
            "snapshotChecks": checks,
            "maxRssBytes": _maxrss_bytes(),
        }
    finally:
        if raw is not None:
            try:
                raw.close()
            except Exception:
                pass


def acquire_snapshot_from_loaded_raw(
    raw: Any,
    scales: list[float],
    *,
    cancel_event: threading.Event | None = None,
    max_bytes: int = MAX_SNAPSHOT_BYTES,
) -> dict[str, Any]:
    """Reference helper for the rejected 'prepare snapshot on main loop' path.

    This reads the shared lazy MNE raw handle synchronously; callers must not
    use it from a background thread. It is exposed for spike comparison/tests
    and may be discarded.
    """

    t0 = time.perf_counter()
    n_channels = len(raw.ch_names)
    n_times = int(raw.n_times)
    required = ensure_snapshot_fits(n_channels, n_times, max_bytes)
    if cancel_event is not None and cancel_event.is_set():
        return {
            "cancelled": True,
            "cancelStage": "snapshot",
            "acquireMs": (time.perf_counter() - t0) * 1000.0,
            "snapshotBytes": 0,
        }
    data = np.asarray(raw.get_data(), dtype=np.float64)
    data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
    effective_scales = list(scales)
    if len(effective_scales) == n_channels:
        data *= np.asarray(effective_scales, dtype=np.float64).reshape(-1, 1)
    snapshot = data.astype(np.float32, copy=True)
    del data
    return {
        "cancelled": False,
        "snapshot": snapshot,
        "acquireMs": (time.perf_counter() - t0) * 1000.0,
        "snapshotBytes": int(required),
        "channels": n_channels,
        "samples": n_times,
    }


def run_spike_workload(
    snapshot: np.ndarray,
    *,
    cancel_event: threading.Event | None = None,
    iterations: int = DEFAULT_ITERATIONS,
    heavy_svd_size: int = 0,
    stage_callback: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Run a synthetic detector-like CPU workload and report cancellation check data.

    Stage 1 repeats a vectorized spectral feature-like scan similar in shape to
    future feature extraction. Optional stage 2 performs one deliberately large
    indivisible SVD to probe worst-case cooperative cancellation. No pattern
    detection is implemented here.
    """

    if snapshot.ndim != 2 or snapshot.dtype != np.float32:
        raise SpikeError("BAD_REQUEST", "snapshot 必須是二維 float32 陣列")
    if iterations < 0 or heavy_svd_size < 0 or heavy_svd_size > MAX_HEAVY_SVD_SIZE:
        raise SpikeError("BAD_REQUEST", "workload 參數無效")

    total_start = time.perf_counter()
    n_channels = int(snapshot.shape[0])

    def report(stage: str) -> None:
        if stage_callback is not None:
            try:
                stage_callback(stage)
            except Exception:
                pass

    def cancelled_result(stage: str | None, checks: int, completed: int, feature_ms: float, heavy_ms: float) -> dict[str, Any]:
        return {
            "status": "cancelled",
            "workloadLabel": SPIKE_WORKLOAD_LABEL,
            "iterations": iterations,
            "iterationsCompleted": completed,
            "heavySvdSize": heavy_svd_size,
            "cancelObservedStage": stage,
            "cancelCheckpoints": checks,
            "featureScanMs": feature_ms,
            "heavyStageMs": heavy_ms,
            "totalMs": (time.perf_counter() - total_start) * 1000.0,
            "maxRssBytes": _maxrss_bytes(),
        }

    checks = 0
    completed = 0
    feature_ms = 0.0
    heavy_ms = 0.0
    accumulator = 0.0

    if iterations > 0:
        report("feature_scan")
        feature_start = time.perf_counter()
        block = max(1, min(SNAPSHOT_BLOCK_CHANNELS, n_channels))
        for _ in range(iterations):
            for start in range(0, n_channels, block):
                if cancel_event is not None and cancel_event.is_set():
                    feature_ms = (time.perf_counter() - feature_start) * 1000.0
                    return cancelled_result(
                        "feature_scan", checks, completed, feature_ms, heavy_ms
                    )
                chunk = snapshot[start : min(n_channels, start + block), :]
                # Synthetic spectral-like work; intentionally not a detector.
                spectrum = np.fft.rfft(chunk, axis=1)
                power = spectrum.real * spectrum.real + spectrum.imag * spectrum.imag
                if power.shape[1] > 1:
                    accumulator += float(power[:, 1::16].mean())
                else:
                    accumulator += float(power.mean())
                checks += 1
                del spectrum, power
            completed += 1
        feature_ms = (time.perf_counter() - feature_start) * 1000.0

    if cancel_event is not None and cancel_event.is_set():
        return cancelled_result("between_stages", checks, completed, feature_ms, heavy_ms)

    if heavy_svd_size > 0:
        report("heavy_svd")
        heavy_start = time.perf_counter()
        rng = np.random.default_rng(20261222)
        matrix = rng.standard_normal((heavy_svd_size, heavy_svd_size), dtype=np.float32)
        singular = np.linalg.svd(matrix, compute_uv=False)
        accumulator += float(singular[0]) if singular.size else 0.0
        del singular, matrix
        heavy_ms = (time.perf_counter() - heavy_start) * 1000.0
        if cancel_event is not None and cancel_event.is_set():
            return cancelled_result("heavy_svd", checks, completed, feature_ms, heavy_ms)

    if cancel_event is not None and cancel_event.is_set():
        return cancelled_result("end", checks, completed, feature_ms, heavy_ms)

    return {
        "status": "completed",
        "workloadLabel": SPIKE_WORKLOAD_LABEL,
        "iterations": iterations,
        "iterationsCompleted": completed,
        "heavySvdSize": heavy_svd_size,
        "cancelObservedStage": None,
        "cancelCheckpoints": checks,
        "featureScanMs": feature_ms,
        "heavyStageMs": heavy_ms,
        "totalMs": (time.perf_counter() - total_start) * 1000.0,
        "checksum": round(accumulator, 6),
        "maxRssBytes": _maxrss_bytes(),
    }


class _ActiveJob:
    def __init__(self, req_id: Any, spec: dict[str, Any]) -> None:
        self.req_id = req_id
        self.spec = spec
        self.search_id = spec["searchId"]
        self.mode = spec["mode"]
        self.created_perf = time.perf_counter()
        self.cancel_event = threading.Event()
        self.cancel_requested = False
        self.cancel_requested_perf: float | None = None
        self.cancel_stage: str | None = None
        self.current_stage = "queued"
        self.thread: threading.Thread | None = None
        self.thread_started_perf: float | None = None
        self.process: Any = None
        self.conn: Any = None
        self.death_send: Any = None
        self.monitor_thread: threading.Thread | None = None
        self.snapshot_bytes = int(spec.get("snapshotBytes") or 0)


def encode_worker_message(
    payload: dict[str, Any], max_bytes: int = PATTERN_RESPONSE_MAX_BYTES
) -> bytes:
    """Serialize one worker message to UTF-8 JSON with a hard payload limit."""

    data = json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")
    if len(data) > max_bytes:
        raise SpikeError(
            "PATTERN_RESPONSE_TOO_LARGE",
            f"worker 回應 {len(data)} bytes 超過上限 {max_bytes} bytes",
        )
    return data


def _process_entry(result_conn: Any, death_conn: Any, spec: dict[str, Any]) -> None:
    """Child process entry for the experimental per-job process spike.

    Worker→sidecar messages are JSON bytes only (no pickle). A dedicated
    parent-death pipe watcher exits the child if the sidecar disappears
    (including SIGKILL), so no orphan computation survives.
    """

    stage_sent = "queued"

    def watch_parent() -> None:
        try:
            death_conn.recv_bytes()
        except BaseException:
            os._exit(1)
        os._exit(1)

    threading.Thread(target=watch_parent, name="spike-parent-watch", daemon=True).start()

    def send_message(payload: dict[str, Any]) -> None:
        try:
            result_conn.send_bytes(encode_worker_message(payload))
        except SpikeError as exc:
            if payload.get("type") == "result":
                try:
                    fallback = encode_worker_message(
                        {
                            "type": "error",
                            "code": exc.code,
                            "message": exc.message,
                        }
                    )
                    result_conn.send_bytes(fallback)
                except Exception:
                    pass
        except Exception:
            pass

    def stage_callback(stage: str) -> None:
        nonlocal stage_sent
        stage_sent = stage
        send_message({"type": "stage", "stage": stage})

    try:
        stage_callback("snapshot")
        acquired = acquire_snapshot_from_path(
            spec["path"],
            spec["ext"],
            spec.get("scales", []),
            cancel_event=None,
            block_channels=int(spec.get("blockChannels") or SNAPSHOT_BLOCK_CHANNELS),
        )
        snapshot_info = {
            "channels": acquired.get("channels"),
            "samples": acquired.get("samples"),
            "bytes": acquired.get("snapshotBytes", 0),
            "blockChannels": acquired.get("blockChannels"),
            "estimatedTransientBytes": acquired.get("estimatedTransientBytes"),
            "transientBudgetBytes": acquired.get("transientBudgetBytes"),
        }
        if acquired.get("cancelled"):
            send_message(
                {
                    "type": "result",
                    "result": _build_job_result(
                        spec,
                        mode="process",
                        status="cancelled",
                        timing={
                            "snapshotAcquireMs": acquired.get("acquireMs", 0.0),
                            "workloadMs": 0.0,
                            "totalMs": acquired.get("acquireMs", 0.0),
                        },
                        snapshot_info=snapshot_info,
                        workload=None,
                        cancel={"requested": True, "observedStage": "snapshot", "stopMs": None},
                    ),
                }
            )
            return
        snapshot = acquired["snapshot"]
        workload = run_spike_workload(
            snapshot,
            cancel_event=None,
            iterations=spec["iterations"],
            heavy_svd_size=spec["heavySvdSize"],
            stage_callback=stage_callback,
        )
        del snapshot
        result = _build_job_result(
            spec,
            mode="process",
            status=workload["status"],
            timing={
                "snapshotAcquireMs": acquired["acquireMs"],
                "workloadMs": workload["totalMs"],
                "totalMs": acquired["acquireMs"] + workload["totalMs"],
            },
            snapshot_info=snapshot_info,
            workload=workload,
            cancel={
                "requested": workload["status"] == "cancelled",
                "observedStage": workload.get("cancelObservedStage"),
                "stopMs": None,
            },
        )
        worker_rss = max(
            int(acquired.get("maxRssBytes") or 0), int(workload.get("maxRssBytes") or 0)
        )
        result["memory"]["maxRssBytes"] = worker_rss
        result["memory"]["workerMaxRssBytes"] = worker_rss
        send_message({"type": "result", "result": result})
    except SpikeError as exc:
        send_message({"type": "error", "code": exc.code, "message": exc.message})
    except Exception as exc:  # pragma: no cover - defensive
        send_message(
            {
                "type": "error",
                "code": "INTERNAL_ERROR",
                "message": f"spike process 錯誤：{str(exc)[:300]}",
            }
        )
    finally:
        try:
            result_conn.close()
        except Exception:
            pass


def _build_job_result(
    spec: dict[str, Any],
    *,
    mode: str,
    status: str,
    timing: dict[str, float],
    snapshot_info: dict[str, Any],
    workload: dict[str, Any] | None,
    cancel: dict[str, Any] | None,
) -> dict[str, Any]:
    return {
        "spike": True,
        "spikeSchemaVersion": SPIKE_SCHEMA_VERSION,
        "searchId": spec["searchId"],
        "fileId": spec["fileId"],
        "mode": mode,
        "status": status,
        "snapshotStrategy": (
            "worker_thread_independent_raw"
            if mode == "thread"
            else "worker_process_independent_raw"
        ),
        "timingMs": {
            "total": round(float(timing.get("totalMs", 0.0)), 3),
            "snapshotAcquire": round(float(timing.get("snapshotAcquireMs", 0.0)), 3),
            "workload": round(float(timing.get("workloadMs", 0.0)), 3),
        },
        "snapshot": {
            "dtype": "float32",
            "channels": snapshot_info.get("channels"),
            "samples": snapshot_info.get("samples"),
            "bytes": snapshot_info.get("bytes", 0),
            "maxBytes": MAX_SNAPSHOT_BYTES,
            "blockChannels": snapshot_info.get("blockChannels", spec.get("blockChannels")),
            "blockChannelsRequested": snapshot_info.get(
                "blockChannelsRequested", spec.get("blockChannelsRequested")
            ),
            "estimatedTransientBytes": snapshot_info.get(
                "estimatedTransientBytes", spec.get("estimatedTransientBytes")
            ),
            "transientBudgetBytes": snapshot_info.get(
                "transientBudgetBytes", spec.get("transientBudgetBytes")
            ),
        },
        "workload": workload,
        "cancel": cancel or {"requested": False, "observedStage": None, "stopMs": None},
        "memory": {
            "maxRssBytes": int((workload or {}).get("maxRssBytes") or _maxrss_bytes()),
            "workerMaxRssBytes": int((workload or {}).get("maxRssBytes") or _maxrss_bytes()),
            "parentMaxRssBytes": _maxrss_bytes(),
        },
        "environment": {
            "platform": platform.platform(),
            "python": platform.python_version(),
            "numpy": np.__version__,
        },
    }


class SpikeJobManager:
    """Coordinates at most one experimental spike job per sidecar."""

    def __init__(self, send_callback: Callable[[dict[str, Any]], None]) -> None:
        self._send = send_callback
        self._lock = threading.Lock()
        self._active: _ActiveJob | None = None
        self._shutdown = False

    def start(self, req_id: Any, spec: dict[str, Any]) -> None:
        with self._lock:
            if self._shutdown:
                raise SpikeError("ENGINE_SHUTDOWN", "EEG 引擎正在關閉")
            if self._active is not None:
                raise SpikeError(
                    "PATTERN_SEARCH_BUSY",
                    f"已有 spike 搜尋進行中：{self._active.search_id}",
                )
            job = _ActiveJob(req_id, spec)
            self._active = job
            try:
                if spec["mode"] == "process":
                    self._start_process_job_locked(job)
                else:
                    job.thread = threading.Thread(
                        target=self._run_thread_job,
                        args=(job,),
                        name=f"pattern-spike-{job.search_id}",
                        daemon=True,
                    )
                    job.thread_started_perf = time.perf_counter()
                    job.thread.start()
            except Exception:
                if self._active is job:
                    self._active = None
                raise

    def _start_process_job_locked(self, job: _ActiveJob) -> None:
        ctx = multiprocessing.get_context("spawn")
        result_recv, result_send = ctx.Pipe(duplex=False)
        death_recv, death_send = ctx.Pipe(duplex=False)
        process = ctx.Process(
            target=_process_entry,
            args=(result_send, death_recv, job.spec),
            name=f"pattern-spike-{job.search_id}",
            daemon=True,
        )
        process.start()
        for conn in (result_send, death_recv):
            try:
                conn.close()
            except Exception:
                pass
        job.process = process
        job.conn = result_recv
        job.death_send = death_send
        job.thread_started_perf = time.perf_counter()
        job.monitor_thread = threading.Thread(
            target=self._monitor_process_job,
            args=(job,),
            name=f"pattern-spike-monitor-{job.search_id}",
            daemon=True,
        )
        job.monitor_thread.start()

    def _set_stage(self, job: _ActiveJob, stage: str) -> None:
        with self._lock:
            if self._active is job:
                job.current_stage = stage

    def _finish_job(self, job: _ActiveJob, response: dict[str, Any]) -> None:
        if response.get("ok") is True and isinstance(response.get("result"), dict):
            memory = response["result"].setdefault("memory", {})
            parent_rss = _maxrss_bytes()
            memory["parentMaxRssBytes"] = parent_rss
            worker_rss = int(
                memory.get("workerMaxRssBytes") or memory.get("maxRssBytes") or 0
            )
            if worker_rss <= 0:
                worker_rss = parent_rss
            memory["workerMaxRssBytes"] = worker_rss
            memory["maxRssBytes"] = worker_rss
        with self._lock:
            if self._active is job:
                self._active = None
        try:
            self._send(response)
        except Exception:
            traceback.print_exc(file=sys.stderr)

    def _run_thread_job(self, job: _ActiveJob) -> None:
        snapshot: np.ndarray | None = None
        try:
            self._set_stage(job, "snapshot")
            acquired = acquire_snapshot_from_path(
                job.spec["path"],
                job.spec["ext"],
                job.spec.get("scales", []),
                cancel_event=job.cancel_event,
                block_channels=int(job.spec.get("blockChannels") or SNAPSHOT_BLOCK_CHANNELS),
            )
            if acquired.get("cancelled"):
                stop_ms = (
                    (time.perf_counter() - job.cancel_requested_perf) * 1000.0
                    if job.cancel_requested_perf is not None
                    else None
                )
                result = _build_job_result(
                    job.spec,
                    mode="thread",
                    status="cancelled",
                    timing={
                        "snapshotAcquireMs": acquired.get("acquireMs", 0.0),
                        "workloadMs": 0.0,
                        "totalMs": acquired.get("acquireMs", 0.0),
                    },
                    snapshot_info={
                        "channels": acquired.get("channels"),
                        "samples": acquired.get("samples"),
                        "bytes": 0,
                    },
                    workload=None,
                    cancel={
                        "requested": True,
                        "observedStage": "snapshot",
                        "stopMs": round(stop_ms, 3) if stop_ms is not None else None,
                    },
                )
                self._finish_job(job, {"id": job.req_id, "ok": True, "result": result})
                return
            snapshot = acquired["snapshot"]
            workload = run_spike_workload(
                snapshot,
                cancel_event=job.cancel_event,
                iterations=job.spec["iterations"],
                heavy_svd_size=job.spec["heavySvdSize"],
                stage_callback=lambda stage: self._set_stage(job, stage),
            )
            del snapshot
            snapshot = None
            stop_ms = (
                (time.perf_counter() - job.cancel_requested_perf) * 1000.0
                if job.cancel_requested_perf is not None
                else None
            )
            result = _build_job_result(
                job.spec,
                mode="thread",
                status=workload["status"],
                timing={
                    "snapshotAcquireMs": acquired["acquireMs"],
                    "workloadMs": workload["totalMs"],
                    "totalMs": acquired["acquireMs"] + workload["totalMs"],
                },
                snapshot_info={
                    "channels": acquired["channels"],
                    "samples": acquired["samples"],
                    "bytes": acquired["snapshotBytes"],
                },
                workload=workload,
                cancel={
                    "requested": job.cancel_requested,
                    "observedStage": workload.get("cancelObservedStage"),
                    "stopMs": round(stop_ms, 3) if stop_ms is not None else None,
                },
            )
            result["memory"]["maxRssBytes"] = max(
                int(acquired.get("maxRssBytes") or 0),
                int((workload or {}).get("maxRssBytes") or 0),
            )
            self._finish_job(job, {"id": job.req_id, "ok": True, "result": result})
        except SpikeError as exc:
            self._finish_job(
                job,
                {
                    "id": job.req_id,
                    "ok": False,
                    "error": {"code": exc.code, "message": exc.message},
                },
            )
        except Exception as exc:  # pragma: no cover - defensive
            traceback.print_exc(file=sys.stderr)
            self._finish_job(
                job,
                {
                    "id": job.req_id,
                    "ok": False,
                    "error": {
                        "code": "INTERNAL_ERROR",
                        "message": f"spike 搜尋錯誤：{str(exc)[:300]}",
                    },
                },
            )
        finally:
            # Drop the worker's reference promptly even if an exception occurred.
            snapshot = None
            del snapshot

    def _terminate_process(self, process: Any, timeout: float = 2.0) -> None:
        if process is None:
            return
        try:
            if process.is_alive():
                process.terminate()
            process.join(timeout=timeout)
            if process.is_alive():
                process.kill()
                process.join(timeout=1.0)
        except Exception:
            pass

    def _monitor_process_job(self, job: _ActiveJob) -> None:
        conn = job.conn
        process = job.process
        result: dict[str, Any] | None = None
        error: dict[str, Any] | None = None
        try:
            while True:
                if conn is not None and conn.poll(0.02):
                    try:
                        raw = conn.recv_bytes(PATTERN_RESPONSE_MAX_BYTES + 4096)
                        message = json.loads(raw.decode("utf-8"))
                    except EOFError:
                        # Child exited/crashed without sending a final message.
                        break
                    except SpikeError:
                        message = None
                    except Exception:
                        message = None
                    if message is None:
                        error = {
                            "code": "PATTERN_RESPONSE_TOO_LARGE",
                            "message": "worker 訊息無法解析或超過 payload 上限",
                        }
                        break
                    if message.get("type") == "stage":
                        self._set_stage(job, str(message.get("stage") or "unknown"))
                        continue
                    if message.get("type") == "result":
                        result = message.get("result")
                        break
                    if message.get("type") == "error":
                        error = {
                            "code": message.get("code") or "INTERNAL_ERROR",
                            "message": message.get("message") or "spike process 失敗",
                        }
                        break
                if job.cancel_event.is_set() and result is None:
                    job.cancel_stage = job.current_stage
                    stop_start = job.cancel_requested_perf or time.perf_counter()
                    self._terminate_process(process)
                    stop_ms = (time.perf_counter() - stop_start) * 1000.0
                    result = _build_job_result(
                        job.spec,
                        mode="process",
                        status="cancelled",
                        timing={
                            "snapshotAcquireMs": 0.0,
                            "workloadMs": 0.0,
                            "totalMs": (time.perf_counter() - job.created_perf) * 1000.0,
                        },
                        snapshot_info={
                            "channels": job.spec.get("nChannels"),
                            "samples": job.spec.get("nTimes"),
                            "bytes": 0,
                        },
                        workload=None,
                        cancel={
                            "requested": True,
                            "observedStage": job.cancel_stage,
                            "stopMs": round(stop_ms, 3),
                        },
                    )
                    break
                if process is not None and not process.is_alive() and (conn is None or not conn.poll(0.0)):
                    break
            if result is None and error is None:
                # Process exited unexpectedly or closed pipe without a result.
                if process is not None and process.exitcode not in (None, 0):
                    error = {
                        "code": "PATTERN_WORKER_CRASHED",
                        "message": f"spike worker process 異常結束（exit={process.exitcode}）",
                    }
                else:
                    error = {
                        "code": "INTERNAL_ERROR",
                        "message": "spike worker process 未回傳結果",
                    }
            if error is not None:
                self._finish_job(
                    job,
                    {"id": job.req_id, "ok": False, "error": error},
                )
            elif result is not None:
                if process is not None:
                    try:
                        process.join(timeout=1.0)
                    except Exception:
                        pass
                self._finish_job(job, {"id": job.req_id, "ok": True, "result": result})
        except Exception as exc:  # pragma: no cover - defensive
            self._terminate_process(process)
            self._finish_job(
                job,
                {
                    "id": job.req_id,
                    "ok": False,
                    "error": {
                        "code": "INTERNAL_ERROR",
                        "message": f"spike 監控錯誤：{str(exc)[:300]}",
                    },
                },
            )
        finally:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            try:
                if job.death_send is not None:
                    job.death_send.close()
                    job.death_send = None
            except Exception:
                pass
            self._terminate_process(process)

    def cancel(self, search_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._active
            if job is None or job.search_id != search_id:
                return {"searchId": search_id, "accepted": False, "reason": "not_found"}
            already = job.cancel_requested
            if not already:
                job.cancel_requested = True
                job.cancel_requested_perf = time.perf_counter()
                job.cancel_event.set()
            else:
                job.cancel_event.set()
            return {
                "searchId": search_id,
                "accepted": True,
                "alreadyRequested": already,
            }

    def shutdown(self) -> None:
        with self._lock:
            self._shutdown = True
            job = self._active
            if job is not None and not job.cancel_requested:
                job.cancel_requested = True
                job.cancel_requested_perf = time.perf_counter()
                job.cancel_event.set()
        if job is not None:
            if job.process is not None:
                self._terminate_process(job.process)
            if job.thread is not None and job.thread.is_alive():
                job.thread.join(timeout=2.0)
            if job.monitor_thread is not None and job.monitor_thread.is_alive():
                job.monitor_thread.join(timeout=2.0)


def dispatch_spike_message(
    service: Any,
    manager: SpikeJobManager,
    message: Any,
) -> tuple[dict[str, Any] | None, bool]:
    """Handle experimental spike commands without blocking the main loop."""

    if not isinstance(message, dict):
        return None, False
    req_id = message.get("id")
    command = message.get("command")
    params = message.get("params", {})
    if not isinstance(params, dict):
        params = {}
    if command == "spike_cancel":
        search_id = params.get("searchId")
        if not isinstance(search_id, str) or search_id.strip() == "":
            return {
                "id": req_id,
                "ok": False,
                "error": {"code": "BAD_REQUEST", "message": "缺少 searchId"},
            }, False
        return {
            "id": req_id,
            "ok": True,
            "result": manager.cancel(search_id.strip()),
        }, False
    if command == "spike_detect":
        try:
            file_id = params.get("fileId")
            if not isinstance(file_id, str) or file_id == "":
                raise SpikeError("BAD_REQUEST", "缺少 fileId")
            loaded = service._get_loaded(file_id)  # noqa: SLF001 - spike shares sidecar cache
            spec = build_spike_job_spec(loaded, params)
            manager.start(req_id, spec)
            return None, False
        except SpikeError as exc:
            return {
                "id": req_id,
                "ok": False,
                "error": {"code": exc.code, "message": exc.message},
            }, False
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            return {
                "id": req_id,
                "ok": False,
                "error": {
                    "code": "INTERNAL_ERROR",
                    "message": f"spike 請求錯誤：{str(exc)[:300]}",
                },
            }, False
    return None, False
