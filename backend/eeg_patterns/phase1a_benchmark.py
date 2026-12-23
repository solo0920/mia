"""Phase 1A 2.11 synthetic float32 precision checks and performance benchmark.

Run from the repository root:

  .venv/bin/python backend/eeg_patterns/phase1a_benchmark.py \
      --fixture var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf \
      --json-out /tmp/phase1a-benchmark.json

The script is self-contained and prints JSON with environment, fixture
fingerprint, per-kind timing, memory, signal latency, cancellation latency,
and float32-vs-float64 synthetic precision results.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
import platform
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.contracts import (  # noqa: E402
    PATTERN_KINDS,
)
from backend.eeg_patterns.detectors import (  # noqa: E402
    detect_burst_suppression,
    detect_focal_delta,
    detect_generalized_slow,
    detect_low_voltage_flat,
    detect_spike_wave_3hz,
)
from backend.eeg_patterns.quality import (  # noqa: E402
    build_channel_quality,
    detect_artifact_evidence,
    extract_channel_features,
    low_voltage_support_warnings,
)
from backend.eeg_patterns.ranking import rank_and_dedupe_groups  # noqa: E402
from backend.eeg_patterns.snapshot import acquire_snapshot, ext_of_path  # noqa: E402
from backend.eeg_patterns.spike_sharp import detect_spike_sharp  # noqa: E402

PRECISION_TOLERANCES = {
    "onsetSecAbs": 0.02,
    "durationSecAbs": 0.02,
    "peakTimeSecAbs": 0.02,
    "scoreAbs": 0.05,
    "peakAmplitudeRelative": 0.05,
    "peakAmplitudeAbs": 1e-3,
}

DEFAULT_FIXTURE = "var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf"
SIDECAR_SCRIPT = ROOT / "backend" / "eeg_service.py"


# ---------------------------------------------------------------------------
# Synthetic float32 precision fixtures


def _make_context(
    names: list[str], *, sfreq: float
) -> dict[str, Any]:
    return {
        "sfreq": sfreq,
        "highpassHz": 0.5,
        "lowpassHz": 70.0,
        "notchHz": None,
        "reference": "raw",
        "channels": [
            {
                "name": name,
                "type": "eeg",
                "unit": "µV",
                "scale": 1e6,
                "gainVerified": True,
                "rawUnitCode": 107,
                "calibration": 1.0,
                "range": 1.0,
            }
            for name in names
        ],
    }


def _sine(
    freq: float,
    amp: float,
    samples: int,
    sfreq: float,
    phase: float = 0.0,
) -> np.ndarray:
    t = np.arange(samples, dtype=np.float64) / sfreq
    return amp * np.sin(2.0 * np.pi * freq * t + phase)


def _smooth_noise(
    channels: int,
    samples: int,
    *,
    seed: int,
    scale: float = 4.0,
    kernel_size: int = 7,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    raw = rng.normal(0.0, 1.0, (channels, samples))
    kernel = np.ones(kernel_size) / kernel_size
    return np.stack([np.convolve(row, kernel, mode="same") for row in raw]) * scale


def _add_triangle(
    snapshot: np.ndarray,
    channel: int,
    onset_sec: float,
    width_sec: float,
    amplitude: float,
    sfreq: float,
) -> None:
    start = int(round(onset_sec * sfreq))
    width = max(4, int(round(width_sec * sfreq)))
    up = max(2, width // 2)
    down = width - up
    pulse = np.concatenate(
        [
            np.linspace(0.0, amplitude, up, endpoint=False),
            np.linspace(amplitude, 0.0, down),
        ]
    )
    snapshot[channel, start : start + width] += pulse


def _add_slow_wave(
    snapshot: np.ndarray,
    channel: int,
    onset_sec: float,
    duration_sec: float,
    amplitude: float,
    sfreq: float,
) -> None:
    start = int(round(onset_sec * sfreq))
    stop = min(snapshot.shape[1], int(round((onset_sec + duration_sec) * sfreq)))
    if stop <= start:
        return
    t = np.arange(stop - start, dtype=np.float64) / sfreq
    snapshot[channel, start:stop] += amplitude * np.sin(2.0 * np.pi * 3.0 * t)


def build_precision_fixtures() -> list[dict[str, Any]]:
    """Build deterministic float64 synthetic snapshots for all six detectors."""

    fixtures: list[dict[str, Any]] = []

    sfreq = 160.0
    names = ["C3", "C4", "Cz", "Pz"]
    snapshot = _smooth_noise(4, int(8 * sfreq), seed=11, scale=4.0)
    _add_triangle(snapshot, 0, 2.0 - 0.02, 0.04, 100.0, sfreq)
    _add_triangle(snapshot, 1, 2.0 - 0.02, 0.04, 95.0, sfreq)
    _add_triangle(snapshot, 2, 5.0 - 0.02, 0.04, 100.0, sfreq)
    _add_triangle(snapshot, 3, 6.5 - 0.06, 0.12, 85.0, sfreq)
    fixtures.append(
        {
            "name": "spike_sharp",
            "kind": "spike_sharp",
            "maturity": "priority",
            "context": _make_context(names, sfreq=sfreq),
            "snapshot64": snapshot,
        }
    )

    sfreq = 160.0
    names = ["C3", "C4", "P3", "P4"]
    samples = int(12 * sfreq)
    snapshot = np.stack(
        [_sine(10.0, 15.0, samples, sfreq, phase=i * 0.4) for i in range(4)]
    )
    start, stop = int(2.0 * sfreq), int(6.0 * sfreq)
    t = np.arange(stop - start, dtype=np.float64) / sfreq
    snapshot[0, start:stop] = 30.0 * np.sin(2.0 * np.pi * 2.5 * t)
    fixtures.append(
        {
            "name": "focal_delta",
            "kind": "focal_delta",
            "maturity": "priority",
            "context": _make_context(names, sfreq=sfreq),
            "snapshot64": snapshot,
        }
    )

    sfreq = 160.0
    names = ["F3", "F4", "C3", "C4"]
    samples = int(12 * sfreq)
    snapshot = np.stack(
        [_sine(10.0, 15.0, samples, sfreq, phase=i * 0.4) for i in range(4)]
    )
    for index in range(4):
        t = np.arange(stop - start, dtype=np.float64) / sfreq
        snapshot[index, start:stop] = (30.0 + index) * np.sin(
            2.0 * np.pi * 2.5 * t + index * 0.2
        )
    fixtures.append(
        {
            "name": "generalized_slow",
            "kind": "generalized_slow",
            "maturity": "priority",
            "context": _make_context(names, sfreq=sfreq),
            "snapshot64": snapshot,
        }
    )

    sfreq = 128.0
    names = ["A", "B", "C", "D"]
    samples = int(4 * sfreq)
    snapshot = np.stack(
        [
            _sine(10.0, 2.0, samples, sfreq, phase=0.0),
            _sine(10.0, 2.2, samples, sfreq, phase=0.2),
            _sine(10.0, 20.0, samples, sfreq, phase=0.4),
            _sine(10.0, 20.0, samples, sfreq, phase=0.6),
        ]
    )
    fixtures.append(
        {
            "name": "low_voltage_flat",
            "kind": "low_voltage_flat",
            "maturity": "priority",
            "context": _make_context(names, sfreq=sfreq),
            "snapshot64": snapshot,
        }
    )

    sfreq = 160.0
    names = ["F3", "F4", "C3", "C4"]
    snapshot = _smooth_noise(4, int(8 * sfreq), seed=41, scale=3.0)
    period = 1.0 / 3.0
    peak_times = [2.0, 2.0 + period, 2.0 + 2 * period, 2.0 + 3 * period]
    for peak in peak_times:
        for channel in range(4):
            _add_triangle(snapshot, channel, peak - 0.025, 0.05, 150.0, sfreq)
            _add_slow_wave(snapshot, channel, peak + 0.09, 0.30, 30.0, sfreq)
    fixtures.append(
        {
            "name": "spike_wave_3hz",
            "kind": "spike_wave_3hz",
            "maturity": "experimental",
            "context": _make_context(names, sfreq=sfreq),
            "snapshot64": snapshot,
        }
    )

    sfreq = 128.0
    names = ["F3", "F4", "C3", "C4"]
    samples = int(4 * sfreq)
    snapshot = np.zeros((4, samples), dtype=np.float64)
    segment = int(1.0 * sfreq)
    for channel in range(4):
        for burst_start in (0, 2):
            start = int(burst_start * sfreq)
            snapshot[channel, start : start + segment] = _sine(
                8.0, 40.0, segment, sfreq, phase=channel * 0.2
            )
        for suppression_start in (1, 3):
            start = int(suppression_start * sfreq)
            snapshot[channel, start : start + segment] = _sine(
                8.0, 0.1, segment, sfreq, phase=channel * 0.2
            )
    fixtures.append(
        {
            "name": "burst_suppression",
            "kind": "burst_suppression",
            "maturity": "experimental",
            "context": _make_context(names, sfreq=sfreq),
            "snapshot64": snapshot,
        }
    )
    return fixtures


def _quality_for(
    snapshot: np.ndarray, context: dict[str, Any]
) -> dict[str, Any]:
    features = extract_channel_features(snapshot, context)
    quality = build_channel_quality(context, features)
    quality["warnings"].extend(low_voltage_support_warnings(quality))
    artifact = detect_artifact_evidence(features, context)
    quality["artifactEvidence"] = artifact
    return quality


def run_fixture_detector(
    fixture: dict[str, Any],
    quality: dict[str, Any] | None = None,
) -> dict[str, Any]:
    snapshot = fixture["snapshot"]
    context = fixture["context"]
    if quality is None:
        quality = _quality_for(snapshot, context)
    artifact = quality.get("artifactEvidence", [])
    kind = fixture["kind"]
    if kind == "spike_sharp":
        return detect_spike_sharp(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
    if kind == "focal_delta":
        return detect_focal_delta(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
    if kind == "generalized_slow":
        return detect_generalized_slow(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
    if kind == "low_voltage_flat":
        return detect_low_voltage_flat(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
    if kind == "spike_wave_3hz":
        return detect_spike_wave_3hz(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
    if kind == "burst_suppression":
        return detect_burst_suppression(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
    raise ValueError(f"unknown kind {kind}")


def _group_diff(group32: dict[str, Any], group64: dict[str, Any]) -> dict[str, Any]:
    candidates32 = group32["candidates"]
    candidates64 = group64["candidates"]
    result: dict[str, Any] = {
        "kind": group32["kind"],
        "totalCount32": group32["totalCount"],
        "totalCount64": group64["totalCount"],
        "returnedCount32": group32["returnedCount"],
        "returnedCount64": group64["returnedCount"],
        "countsIdentical": (
            group32["totalCount"] == group64["totalCount"]
            and group32["returnedCount"] == group64["returnedCount"]
            and group32["truncated"] == group64["truncated"]
            and len(candidates32) == len(candidates64)
        ),
        "channelsIdentical": True,
        "peakChannelsIdentical": True,
        "idsIdentical": True,
        "maxOnsetDiffSec": 0.0,
        "maxDurationDiffSec": 0.0,
        "maxPeakTimeDiffSec": 0.0,
        "maxScoreDiff": 0.0,
        "maxPeakAmplitudeRelDiff": 0.0,
        "maxPeakAmplitudeAbsDiff": 0.0,
    }
    for c32, c64 in zip(candidates32, candidates64):
        result["channelsIdentical"] &= c32["channels"] == c64["channels"]
        result["peakChannelsIdentical"] &= c32["peakChannel"] == c64["peakChannel"]
        result["idsIdentical"] &= c32["id"] == c64["id"]
        result["maxOnsetDiffSec"] = max(
            result["maxOnsetDiffSec"],
            abs(float(c32["onsetSec"]) - float(c64["onsetSec"])),
        )
        result["maxDurationDiffSec"] = max(
            result["maxDurationDiffSec"],
            abs(float(c32["durationSec"]) - float(c64["durationSec"])),
        )
        result["maxPeakTimeDiffSec"] = max(
            result["maxPeakTimeDiffSec"],
            abs(float(c32["peakTimeSec"]) - float(c64["peakTimeSec"])),
        )
        result["maxScoreDiff"] = max(
            result["maxScoreDiff"],
            abs(float(c32["score"]) - float(c64["score"])),
        )
        abs_diff = abs(
            float(c32["peakAmplitudeUv"]) - float(c64["peakAmplitudeUv"])
        )
        rel_diff = abs_diff / max(abs(float(c64["peakAmplitudeUv"])), 1e-9)
        result["maxPeakAmplitudeAbsDiff"] = max(
            result["maxPeakAmplitudeAbsDiff"], abs_diff
        )
        result["maxPeakAmplitudeRelDiff"] = max(
            result["maxPeakAmplitudeRelDiff"], rel_diff
        )
    return result


def _with_nms_duplicate(group: dict[str, Any]) -> dict[str, Any]:
    duplicated = copy.deepcopy(group)
    if not duplicated.get("candidates"):
        return duplicated
    original = duplicated["candidates"][0]
    duplicate = copy.deepcopy(original)
    duplicate["id"] = ""
    if duplicated["kind"] == "spike_sharp":
        duplicate["onsetSec"] = round(float(original["onsetSec"]) + 0.03, 6)
        duplicate["peakTimeSec"] = round(float(original["peakTimeSec"]) + 0.03, 6)
    else:
        duration = max(0.2, float(original["durationSec"]))
        shift = min(0.5, duration * 0.25)
        duplicate["onsetSec"] = round(float(original["onsetSec"]) + shift, 6)
        duplicate["peakTimeSec"] = min(
            round(float(original["peakTimeSec"]) + shift, 6),
            round(float(duplicate["onsetSec"]) + float(duplicate["durationSec"]), 6),
        )
    duplicate["score"] = round(max(0.0, float(original["score"]) - 0.05), 4)
    duplicate["qualityWarnings"] = sorted(
        set(original.get("qualityWarnings", [])) | {"precision-duplicate"}
    )
    duplicated["candidates"].append(duplicate)
    return duplicated


def measure_float32_precision() -> dict[str, Any]:
    """Compare float32 snapshot detectors/ranking against float64 reference."""

    fixtures = build_precision_fixtures()
    per_kind: list[dict[str, Any]] = []
    groups32: list[dict[str, Any]] = []
    groups64: list[dict[str, Any]] = []
    quality_identical = True
    for fixture in fixtures:
        context = fixture["context"]
        base64 = fixture["snapshot64"]
        snapshot64 = base64.astype(np.float64)
        snapshot32 = base64.astype(np.float32)
        fixture64 = dict(fixture, snapshot=snapshot64)
        fixture32 = dict(fixture, snapshot=snapshot32)
        quality64 = _quality_for(snapshot64, context)
        quality32 = _quality_for(snapshot32, context)
        statuses64 = [
            (item["channel"], item["status"], item["reasons"])
            for item in quality64["channels"]
        ]
        statuses32 = [
            (item["channel"], item["status"], item["reasons"])
            for item in quality32["channels"]
        ]
        quality_identical &= statuses64 == statuses32
        group64 = run_fixture_detector(fixture64, quality64)
        group32 = run_fixture_detector(fixture32, quality32)
        diff = _group_diff(group32, group64)
        diff["maturity"] = group32["maturity"]
        diff["qualityStatusesIdentical"] = statuses32 == statuses64
        per_kind.append(diff)
        groups32.append(group32)
        groups64.append(group64)

    # Exercise same-kind NMS and Top-N on the float32/float64 detector outputs.
    nms32 = rank_and_dedupe_groups(
        [_with_nms_duplicate(group) for group in groups32], top_n=None
    )
    nms64 = rank_and_dedupe_groups(
        [_with_nms_duplicate(group) for group in groups64], top_n=None
    )
    nms_diffs = [
        _group_diff(group32, group64)
        for group32, group64 in zip(nms32, nms64)
    ]
    top32 = rank_and_dedupe_groups(
        [_with_nms_duplicate(group) for group in groups32], top_n=2
    )
    top64 = rank_and_dedupe_groups(
        [_with_nms_duplicate(group) for group in groups64], top_n=2
    )
    top_diffs = [
        _group_diff(group32, group64)
        for group32, group64 in zip(top32, top64)
    ]

    def max_metric(diffs: list[dict[str, Any]], key: str) -> float:
        return max((float(item[key]) for item in diffs), default=0.0)

    max_onset = max_metric(per_kind + nms_diffs + top_diffs, "maxOnsetDiffSec")
    max_duration = max_metric(per_kind + nms_diffs + top_diffs, "maxDurationDiffSec")
    max_peak_time = max_metric(per_kind + nms_diffs + top_diffs, "maxPeakTimeDiffSec")
    max_score = max_metric(per_kind + nms_diffs + top_diffs, "maxScoreDiff")
    max_amp_rel = max_metric(
        per_kind + nms_diffs + top_diffs, "maxPeakAmplitudeRelDiff"
    )
    max_amp_abs = max_metric(
        per_kind + nms_diffs + top_diffs, "maxPeakAmplitudeAbsDiff"
    )
    counts_identical = all(
        item["countsIdentical"]
        for item in per_kind + nms_diffs + top_diffs
    )
    channel_sets_identical = all(
        item["channelsIdentical"] for item in per_kind + nms_diffs + top_diffs
    )
    peak_channels_identical = all(
        item["peakChannelsIdentical"] for item in per_kind + nms_diffs + top_diffs
    )
    ids_identical = all(
        item["idsIdentical"] for item in per_kind + nms_diffs + top_diffs
    )
    within = (
        counts_identical
        and channel_sets_identical
        and peak_channels_identical
        and ids_identical
        and quality_identical
        and max_onset <= PRECISION_TOLERANCES["onsetSecAbs"]
        and max_duration <= PRECISION_TOLERANCES["durationSecAbs"]
        and max_peak_time <= PRECISION_TOLERANCES["peakTimeSecAbs"]
        and max_score <= PRECISION_TOLERANCES["scoreAbs"]
        and (
            max_amp_rel <= PRECISION_TOLERANCES["peakAmplitudeRelative"]
            or max_amp_abs <= PRECISION_TOLERANCES["peakAmplitudeAbs"]
        )
    )
    return {
        "tolerances": dict(PRECISION_TOLERANCES),
        "perKind": per_kind,
        "nmsDuplicateCounts": {
            item["kind"]: {
                "float32TotalCount": g32["totalCount"],
                "float64TotalCount": g64["totalCount"],
            }
            for item, g32, g64 in zip(per_kind, nms32, nms64)
        },
        "topN2Truncated": {
            item["kind"]: {
                "float32Truncated": g32["truncated"],
                "float64Truncated": g64["truncated"],
                "returnedCount": g32["returnedCount"],
            }
            for item, g32, g64 in zip(per_kind, top32, top64)
        },
        "overall": {
            "qualityStatusesIdentical": quality_identical,
            "countsIdentical": counts_identical,
            "channelsIdentical": channel_sets_identical and peak_channels_identical,
            "channelSetsIdentical": channel_sets_identical,
            "peakChannelsIdentical": peak_channels_identical,
            "idsIdentical": ids_identical,
            "maxOnsetDiffSec": max_onset,
            "maxDurationDiffSec": max_duration,
            "maxPeakTimeDiffSec": max_peak_time,
            "maxScoreDiff": max_score,
            "maxPeakAmplitudeRelDiff": max_amp_rel,
            "maxPeakAmplitudeAbsDiff": max_amp_abs,
            "allWithinTolerance": bool(within),
        },
    }


# ---------------------------------------------------------------------------
# Sidecar benchmark client


class _Pending:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: dict[str, Any] | None = None


class BenchmarkSidecarClient:
    def __init__(self, env: dict[str, str] | None = None) -> None:
        child_env = os.environ.copy()
        if env:
            child_env.update(env)
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(SIDECAR_SCRIPT)],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=child_env,
            text=True,
            bufsize=1,
        )
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self._lock = threading.Lock()
        self._next_id = 0
        self._pending: dict[int, _Pending] = {}
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(message, dict):
                continue
            if message.get("type") == "eeg_pattern_event":
                continue
            req_id = message.get("id")
            if not isinstance(req_id, int):
                continue
            with self._lock:
                pending = self._pending.pop(req_id, None)
            if pending is not None:
                pending.result = message
                pending.event.set()

    def send_async(
        self, command: str, params: dict[str, Any] | None = None
    ) -> tuple[int, _Pending]:
        with self._lock:
            self._next_id += 1
            req_id = self._next_id
            pending = _Pending()
            self._pending[req_id] = pending
        payload = {"id": req_id, "command": command, "params": params or {}}
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        return req_id, pending

    def wait(self, pending: _Pending, timeout: float = 60.0) -> dict[str, Any]:
        assert pending.event.wait(timeout), "sidecar request timed out"
        assert pending.result is not None
        return pending.result

    def request(
        self,
        command: str,
        params: dict[str, Any] | None = None,
        timeout: float = 60.0,
    ) -> dict[str, Any]:
        _, pending = self.send_async(command, params)
        return self.wait(pending, timeout=timeout)

    def close(self) -> None:
        try:
            if self.proc.poll() is None:
                self.send_async("shutdown", {})
                self.proc.wait(timeout=10.0)
        except Exception:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3.0)
            except Exception:
                self.proc.kill()
        finally:
            self._reader.join(timeout=2.0)
            for stream in (self.proc.stdin, self.proc.stdout):
                try:
                    if stream is not None:
                        stream.close()
                except Exception:
                    pass


def _nearest_rank(values: list[float], percentile: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = max(0, math.ceil(percentile * len(ordered)) - 1)
    return ordered[index]


def _latency_summary(values: list[float]) -> dict[str, Any]:
    if not values:
        return {
            "n": 0,
            "p50": None,
            "p95": None,
            "max": None,
            "min": None,
            "mean": None,
        }
    ordered = sorted(values)
    return {
        "n": len(values),
        "p50": round(_nearest_rank(values, 0.50), 3),
        "p95": round(_nearest_rank(values, 0.95), 3),
        "max": round(ordered[-1], 3),
        "min": round(ordered[0], 3),
        "mean": round(sum(ordered) / len(ordered), 3),
    }


def _command_output(args: list[str]) -> str | None:
    try:
        return subprocess.check_output(args, text=True, timeout=2.0).strip()
    except Exception:
        return None


def collect_environment() -> dict[str, Any]:
    import mne
    import scipy

    mem_raw = _command_output(["sysctl", "-n", "hw.memsize"])
    try:
        ram_bytes = int(mem_raw) if mem_raw else None
    except ValueError:
        ram_bytes = None
    batt = _command_output(["pmset", "-g", "batt"]) or ""
    power_line = next(
        (line.strip() for line in batt.splitlines() if "Now drawing from" in line),
        None,
    )
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpuBrand": _command_output(["sysctl", "-n", "machdep.cpu.brand_string"]),
        "hardwareModel": _command_output(["sysctl", "-n", "hw.model"]),
        "ramBytes": ram_bytes,
        "ramGiB": round(ram_bytes / (1024**3), 1) if ram_bytes else None,
        "osProduct": _command_output(["sw_vers", "-productName"]),
        "osVersion": _command_output(["sw_vers", "-productVersion"]),
        "osBuild": _command_output(["sw_vers", "-buildVersion"]),
        "powerMode": power_line,
        "python": platform.python_version(),
        "mne": mne.__version__,
        "numpy": np.__version__,
        "scipy": scipy.__version__,
    }


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fixture_metadata(path: Path, meta: dict[str, Any], sha256: str) -> dict[str, Any]:
    try:
        relative = str(path.resolve().relative_to(ROOT.resolve()))
    except ValueError:
        relative = str(path)
    stat = path.stat()
    return {
        "name": path.name,
        "path": relative,
        "sizeBytes": stat.st_size,
        "sha256": sha256,
        "channels": meta.get("nChannels"),
        "sfreq": meta.get("sfreq"),
        "samples": int(round(float(meta.get("durationSec", 0.0)) * float(meta.get("sfreq", 0.0)))),
        "durationSec": meta.get("durationSec"),
        "format": meta.get("format"),
    }


def _wait_fingerprint_sha(
    client: BenchmarkSidecarClient, file_id: str, timeout: float = 10.0
) -> dict[str, Any]:
    deadline = time.perf_counter() + timeout
    last: dict[str, Any] = {}
    while time.perf_counter() < deadline:
        response = client.request(
            "get_file_fingerprint", {"fileId": file_id}, timeout=5.0
        )
        if response.get("ok") is True:
            last = response["result"]
            fingerprint = last.get("dataFingerprint", {})
            if fingerprint.get("source") == "sha256" and not last.get("pendingHash"):
                return last
        time.sleep(0.02)
    return last


def measure_component_timings(
    path: Path,
    meta: dict[str, Any],
    *,
    passes: int = 3,
) -> dict[str, Any]:
    scales = [
        1.0 if channel.get("type") == "stim" else 1e6
        for channel in meta.get("channels", [])
    ]
    acquired = acquire_snapshot(
        str(path), ext_of_path(str(path)), scales, block_channels=2
    )
    snapshot = acquired.pop("snapshot")
    context = acquired["context"]
    metric_names = [
        "quality",
        "spike_sharp",
        "focal_delta",
        "generalized_slow",
        "low_voltage_flat",
        "spike_wave_3hz",
        "burst_suppression",
        "ranking",
    ]
    samples: dict[str, list[float]] = {name: [] for name in metric_names}
    last_groups: list[dict[str, Any]] = []
    for _ in range(max(1, passes)):
        t0 = time.perf_counter()
        features = extract_channel_features(snapshot, context)
        quality = build_channel_quality(context, features)
        quality["warnings"].extend(low_voltage_support_warnings(quality))
        artifact = detect_artifact_evidence(features, context)
        quality["artifactEvidence"] = artifact
        samples["quality"].append((time.perf_counter() - t0) * 1000.0)

        groups: dict[str, dict[str, Any]] = {}
        timings: dict[str, Any] = {}
        t0 = time.perf_counter()
        spike_group = detect_spike_sharp(
            snapshot,
            context,
            quality,
            artifact_evidence=artifact,
            top_n=None,
        )
        timings["spike_sharp"] = (time.perf_counter() - t0) * 1000.0
        groups["spike_sharp"] = spike_group

        detector_calls = [
            (
                "focal_delta",
                lambda: detect_focal_delta(
                    snapshot,
                    context,
                    quality,
                    artifact_evidence=artifact,
                    top_n=None,
                ),
            ),
            (
                "generalized_slow",
                lambda: detect_generalized_slow(
                    snapshot,
                    context,
                    quality,
                    artifact_evidence=artifact,
                    top_n=None,
                ),
            ),
            (
                "low_voltage_flat",
                lambda: detect_low_voltage_flat(
                    snapshot,
                    context,
                    quality,
                    artifact_evidence=artifact,
                    top_n=None,
                ),
            ),
            (
                "spike_wave_3hz",
                lambda: detect_spike_wave_3hz(
                    snapshot,
                    context,
                    quality,
                    artifact_evidence=artifact,
                    spike_group=spike_group,
                    top_n=None,
                ),
            ),
            (
                "burst_suppression",
                lambda: detect_burst_suppression(
                    snapshot,
                    context,
                    quality,
                    artifact_evidence=artifact,
                    top_n=None,
                ),
            ),
        ]
        for kind, call in detector_calls:
            t0 = time.perf_counter()
            groups[kind] = call()
            timings[kind] = (time.perf_counter() - t0) * 1000.0
        for kind, _ in PATTERN_KINDS:
            samples[kind].append(timings[kind])
        ordered = [groups[kind] for kind, _ in PATTERN_KINDS]
        t0 = time.perf_counter()
        ranked = rank_and_dedupe_groups(ordered, top_n=50)
        samples["ranking"].append((time.perf_counter() - t0) * 1000.0)
        last_groups = ranked

    median_ms = {
        name: round(sorted(values)[len(values) // 2], 3)
        for name, values in samples.items()
    }
    result = {
        "passes": max(1, passes),
        "snapshotAcquireMs": round(acquired["acquireMs"], 3),
        "snapshotBytes": acquired["snapshotBytes"],
        "channels": acquired["channels"],
        "samples": acquired["samples"],
        "blockChannels": acquired["blockChannels"],
        "blockChannelsRequested": acquired["blockChannelsRequested"],
        "estimatedTransientBytes": acquired["estimatedTransientBytes"],
        "transientBudgetBytes": acquired["transientBudgetBytes"],
        "medianMs": median_ms,
        "detectorWorkloadTotalMs": round(
            sum(
                median_ms[name]
                for name in (
                    "quality",
                    "spike_sharp",
                    "focal_delta",
                    "generalized_slow",
                    "low_voltage_flat",
                    "spike_wave_3hz",
                    "burst_suppression",
                    "ranking",
                )
            ),
            3,
        ),
        "groupTotals": {
            group["kind"]: {
                "totalCount": group["totalCount"],
                "returnedCount": group["returnedCount"],
                "truncated": group["truncated"],
            }
            for group in last_groups
        },
        "qualityStatusCounts": {
            "good": sum(
                1 for item in quality["channels"] if item["status"] == "good"
            ),
            "warning": sum(
                1 for item in quality["channels"] if item["status"] == "warning"
            ),
            "bad": sum(
                1 for item in quality["channels"] if item["status"] == "bad"
            ),
        },
    }
    del snapshot
    return result


def run_benchmark(
    fixture_path: Path,
    *,
    idle_samples: int = 50,
    target_signal_samples: int = 50,
    cancel_trials: int = 5,
    per_kind_passes: int = 3,
) -> dict[str, Any]:
    if not fixture_path.is_file():
        raise FileNotFoundError(f"fixture 不存在：{fixture_path}")
    sha256 = _sha256_file(fixture_path)
    env = collect_environment()
    client = BenchmarkSidecarClient()
    try:
        loaded = client.request("load", {"path": str(fixture_path)})
        if loaded.get("ok") is not True:
            raise RuntimeError(f"load failed: {loaded}")
        meta = loaded["result"]
        file_id = meta["fileId"]
        load_generation = meta.get("loadGeneration")
        initial_fingerprint = meta.get("dataFingerprint")
        final_fp = _wait_fingerprint_sha(client, file_id)
        fixture = fixture_metadata(fixture_path, meta, sha256)
        signal_channels = [channel["name"] for channel in meta["channels"][:4]]
        signal_params_template = {
            "fileId": file_id,
            "channels": signal_channels,
            "t0": 0.0,
            "t1": 10.0,
            "widthPx": 800,
        }

        idle_latencies: list[float] = []
        for _ in range(max(0, idle_samples)):
            t0 = time.perf_counter()
            response = client.request("signal", dict(signal_params_template))
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            if response.get("ok") is not True:
                raise RuntimeError(f"idle signal failed: {response}")
            idle_latencies.append(elapsed_ms)

        runs: list[dict[str, Any]] = []
        all_signal_latencies: list[float] = []
        last_result: dict[str, Any] | None = None
        last_run_search_id: str | None = None
        last_file_id = file_id
        run_index = 0
        while len(all_signal_latencies) < target_signal_samples:
            if run_index > 0:
                unload = client.request("unload", {"fileId": last_file_id})
                if unload.get("ok") is not True:
                    raise RuntimeError(f"unload failed: {unload}")
                loaded_again = client.request("load", {"path": str(fixture_path)})
                if loaded_again.get("ok") is not True:
                    raise RuntimeError(f"reload failed: {loaded_again}")
                last_file_id = loaded_again["result"]["fileId"]
                _wait_fingerprint_sha(client, last_file_id)
                signal_params_template["fileId"] = last_file_id
            search_id = f"phase1a-bench-{run_index}"
            run_signal_latencies: list[float] = []
            t_start = time.perf_counter()
            _, pending = client.send_async(
                "detect_patterns",
                {"searchId": search_id, "fileId": last_file_id, "topN": 50},
            )
            while not pending.event.is_set():
                t0 = time.perf_counter()
                response = client.request("signal", dict(signal_params_template))
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                if response.get("ok") is not True:
                    raise RuntimeError(f"search signal failed: {response}")
                run_signal_latencies.append(elapsed_ms)
            response = client.wait(pending, timeout=120.0)
            search_elapsed_ms = (time.perf_counter() - t_start) * 1000.0
            if response.get("ok") is not True:
                raise RuntimeError(f"detect_patterns failed: {response}")
            result = response["result"]
            last_result = result
            last_run_search_id = search_id
            runs.append(
                {
                    "run": run_index,
                    "searchId": search_id,
                    "status": result.get("status"),
                    "cacheHit": result.get("cacheHit"),
                    "searchElapsedMs": round(search_elapsed_ms, 3),
                    "signalSamples": len(run_signal_latencies),
                    "signalLatency": _latency_summary(run_signal_latencies),
                    "timingMs": result.get("timingMs"),
                }
            )
            all_signal_latencies.extend(run_signal_latencies)
            run_index += 1
            if run_index >= 10 and len(all_signal_latencies) < target_signal_samples:
                break

        cache_probe: dict[str, Any] = {}
        if last_result is not None:
            t0 = time.perf_counter()
            cache_response = client.request(
                "detect_patterns",
                {
                    "searchId": "phase1a-cache-probe",
                    "fileId": last_file_id,
                    "topN": 50,
                },
                timeout=30.0,
            )
            cache_probe = {
                "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 3),
                "ok": cache_response.get("ok"),
                "cacheHit": (
                    cache_response.get("result", {}).get("cacheHit")
                    if isinstance(cache_response.get("result"), dict)
                    else None
                ),
                "cachedSearchId": (
                    cache_response.get("result", {}).get("cachedSearchId")
                    if isinstance(cache_response.get("result"), dict)
                    else None
                ),
                "expectedCachedSearchId": last_run_search_id,
            }

        cancel_trials_results: list[dict[str, Any]] = []
        for trial in range(max(0, cancel_trials)):
            unload = client.request("unload", {"fileId": last_file_id})
            if unload.get("ok") is not True:
                raise RuntimeError(f"cancel unload failed: {unload}")
            loaded_trial = client.request("load", {"path": str(fixture_path)})
            if loaded_trial.get("ok") is not True:
                raise RuntimeError(f"cancel reload failed: {loaded_trial}")
            trial_meta = loaded_trial["result"]
            last_file_id = trial_meta["fileId"]
            cancel_search_id = f"phase1a-cancel-{trial}"
            _, detect_pending = client.send_async(
                "detect_patterns",
                {
                    "searchId": cancel_search_id,
                    "fileId": last_file_id,
                    "topN": 50,
                },
            )
            time.sleep(0.01)
            t_cancel = time.perf_counter()
            ack_response = client.request(
                "cancel_search", {"searchId": cancel_search_id}, timeout=10.0
            )
            ack_ms = (time.perf_counter() - t_cancel) * 1000.0
            detect_response = client.wait(detect_pending, timeout=30.0)
            stop_ms = (time.perf_counter() - t_cancel) * 1000.0
            result = detect_response.get("result") if detect_response.get("ok") else None
            cancel_info = result.get("cancel", {}) if isinstance(result, dict) else {}
            cancel_trials_results.append(
                {
                    "trial": trial,
                    "ackOk": ack_response.get("ok"),
                    "ackAccepted": (
                        ack_response.get("result", {}).get("accepted")
                        if isinstance(ack_response.get("result"), dict)
                        else None
                    ),
                    "ackLatencyMs": round(ack_ms, 3),
                    "stopLatencyMs": round(stop_ms, 3),
                    "workerReportedStopMs": cancel_info.get("stopMs"),
                    "observedStage": cancel_info.get("observedStage"),
                    "status": result.get("status") if isinstance(result, dict) else None,
                    "detectOk": detect_response.get("ok"),
                }
            )

        component_timings = measure_component_timings(
            fixture_path, meta, passes=per_kind_passes
        )
    finally:
        client.close()

    precision = measure_float32_precision()
    assert last_result is not None
    result_groups = {
        group["kind"]: group for group in last_result.get("results", [])
    }
    worker_mode = {
        "mode": last_result.get("mode"),
        "persistentUsed": bool(
            str(last_result.get("mode", "")).startswith("persistent")
        ),
        "reason": "per-job process accepted by G1/G4/G14; persistent not needed",
    }
    return {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "environment": env,
        "fixture": fixture,
        "fingerprint": {
            "computedSha256": sha256,
            "initialOnLoad": initial_fingerprint,
            "final": final_fp.get("dataFingerprint"),
            "loadGeneration": final_fp.get("loadGeneration") or load_generation,
            "pendingHash": final_fp.get("pendingHash"),
        },
        "worker": worker_mode,
        "algorithmVersion": last_result.get("algorithmVersion"),
        "detectorVersions": last_result.get("detectorVersions"),
        "parametersHash": last_result.get("parametersHash"),
        "search": {
            "runs": runs,
            "totalSearchElapsedMs": round(
                sum(item["searchElapsedMs"] for item in runs), 3
            ),
            "signalLatencyDuringSearch": _latency_summary(all_signal_latencies),
            "idleSignalLatency": _latency_summary(idle_latencies),
            "lastResult": {
                "status": last_result.get("status"),
                "timingMs": last_result.get("timingMs"),
                "snapshot": last_result.get("snapshot"),
                "memory": last_result.get("memory"),
                "cacheHit": last_result.get("cacheHit"),
                "groups": {
                    kind: {
                        "totalCount": group["totalCount"],
                        "returnedCount": group["returnedCount"],
                        "truncated": group["truncated"],
                    }
                    for kind, group in result_groups.items()
                },
                "quality": {
                    "channels": len(last_result.get("quality", {}).get("channels", [])),
                    "warnings": len(last_result.get("quality", {}).get("warnings", [])),
                    "artifactEvidence": len(
                        last_result.get("quality", {}).get("artifactEvidence", [])
                    ),
                },
            },
            "cacheProbe": cache_probe,
        },
        "cancel": {
            "trials": cancel_trials_results,
            "ackLatencyMs": _latency_summary(
                [item["ackLatencyMs"] for item in cancel_trials_results]
            ),
            "stopLatencyMs": _latency_summary(
                [item["stopLatencyMs"] for item in cancel_trials_results]
            ),
        },
        "components": component_timings,
        "float32Precision": precision,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", default=DEFAULT_FIXTURE)
    parser.add_argument("--json-out", default=None)
    parser.add_argument("--idle-samples", type=int, default=50)
    parser.add_argument("--signal-samples", type=int, default=50)
    parser.add_argument("--cancel-trials", type=int, default=5)
    parser.add_argument("--per-kind-passes", type=int, default=3)
    args = parser.parse_args()
    fixture_path = Path(args.fixture)
    if not fixture_path.is_absolute():
        fixture_path = ROOT / fixture_path
    result = run_benchmark(
        fixture_path,
        idle_samples=args.idle_samples,
        target_signal_samples=args.signal_samples,
        cancel_trials=args.cancel_trials,
        per_kind_passes=args.per_kind_passes,
    )
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
