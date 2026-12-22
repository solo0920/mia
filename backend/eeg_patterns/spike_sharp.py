"""First priority detector: spike / sharp-wave candidates (Phase 1A 2.8).

Transparent, memory-bounded per-channel heuristic; it produces review
candidates only and never diagnoses epilepsy or any disease.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from . import spatial
from .quality import artifact_score_penalty

SPIKE_MIN_AMPLITUDE_UV = 20.0
SPIKE_K_SIGMA = 6.0
SPIKE_MIN_DURATION_MS = 20.0
SPIKE_MAX_DURATION_MS = 70.0
SHARP_MAX_DURATION_MS = 200.0
WAVEFORM_EDGE_FRACTION = 0.2
MIN_SLOPE_SIGMA_FACTOR = 1.0
CHANNEL_GROUP_TOLERANCE_SEC = 0.12
SINGLE_CHANNEL_PENALTY = 0.15
WARNING_CHANNEL_PENALTY = 0.1


def _robust_sigma(values: np.ndarray) -> float:
    if values.size == 0:
        return 0.0
    median = float(np.median(values))
    mad = float(np.median(np.abs(values - median)))
    return float(1.4826 * mad)


def _moving_average(values: np.ndarray, window: int) -> np.ndarray:
    n = int(values.size)
    win = max(1, min(n, int(window)))
    if win <= 1:
        return values.copy()
    half = win // 2
    padded = np.empty(n + win - 1, dtype=np.float64)
    padded[:half] = values[0]
    padded[half : half + n] = values
    padded[half + n :] = values[-1]
    cs = np.empty(padded.size + 1, dtype=np.float64)
    cs[0] = 0.0
    np.cumsum(padded, dtype=np.float64, out=cs[1:])
    return (cs[win:] - cs[:-win]) / float(win)


def _resolve_thresholds(thresholds: dict[str, Any] | None) -> dict[str, float]:
    values = thresholds or {}
    spike_duration = values.get(
        "spikeDurationMs", [SPIKE_MIN_DURATION_MS, SPIKE_MAX_DURATION_MS]
    )
    sharp_duration = values.get(
        "sharpDurationMs", [SPIKE_MAX_DURATION_MS, SHARP_MAX_DURATION_MS]
    )
    return {
        "min_amplitude": float(values.get("minAmplitudeUv", SPIKE_MIN_AMPLITUDE_UV)),
        "k_sigma": float(values.get("kSigma", SPIKE_K_SIGMA)),
        "spike_min_ms": float(spike_duration[0]),
        "spike_max_ms": float(spike_duration[1]),
        "sharp_max_ms": float(sharp_duration[1]),
        "edge_fraction": float(
            values.get("waveformEdgeFraction", WAVEFORM_EDGE_FRACTION)
        ),
        "slope_factor": float(
            values.get("minSlopeSigmaFactor", MIN_SLOPE_SIGMA_FACTOR)
        ),
        "group_tolerance": float(
            values.get("channelGroupToleranceSec", CHANNEL_GROUP_TOLERANCE_SEC)
        ),
        "single_penalty": float(
            values.get("singleChannelPenalty", SINGLE_CHANNEL_PENALTY)
        ),
        "warning_penalty": float(
            values.get("warningChannelPenalty", WARNING_CHANNEL_PENALTY)
        ),
    }


def _detect_channel(
    channel: str,
    data: np.ndarray,
    sfreq: float,
    quality_entry: dict[str, Any],
    config: dict[str, float] | None = None,
) -> list[dict[str, Any]]:
    cfg = config or _resolve_thresholds(None)
    n = int(data.size)
    if n < 4 or sfreq <= 0 or not math.isfinite(sfreq):
        return []
    x = np.nan_to_num(np.asarray(data, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
    baseline = _moving_average(x, max(3, int(round(0.5 * sfreq))))
    residual = x - baseline
    sigma = _robust_sigma(residual)
    if sigma <= 0:
        sigma = max(float(np.std(residual)), 1e-6)
    diffs = np.abs(np.diff(x)) if n > 1 else np.zeros(0, dtype=np.float64)
    slope_sigma = _robust_sigma(diffs) if diffs.size > 0 else 0.0
    min_slope = max(0.5, cfg["slope_factor"] * slope_sigma)
    threshold = max(cfg["min_amplitude"], cfg["k_sigma"] * sigma)

    abs_res = np.abs(residual)
    if n < 3:
        return []
    peak_idx = np.where(
        (abs_res[1:-1] >= threshold)
        & (abs_res[1:-1] >= abs_res[:-2])
        & (abs_res[1:-1] >= abs_res[2:])
    )[0] + 1
    if peak_idx.size == 0:
        return []

    detections: list[dict[str, Any]] = []
    accepted_ranges: list[tuple[int, int]] = []
    for raw_idx in peak_idx.tolist():
        idx = int(raw_idx)
        peak_amp = float(abs_res[idx])
        if peak_amp < threshold:
            continue
        partial = peak_amp * cfg["edge_fraction"]
        left = idx
        while left > 0 and abs_res[left - 1] >= partial:
            left -= 1
        right = idx
        while right + 1 < n and abs_res[right + 1] >= partial:
            right += 1
        if any(not (right < a or left > b) for a, b in accepted_ranges):
            continue
        duration_ms = ((right - left + 1) / sfreq) * 1000.0
        if duration_ms < cfg["spike_min_ms"] or duration_ms > cfg["sharp_max_ms"]:
            continue
        subtype = "spike" if duration_ms <= cfg["spike_max_ms"] else "sharp_wave"
        if right > left:
            segment_slope = float(np.max(diffs[left:right])) if right <= diffs.size else 0.0
        else:
            segment_slope = 0.0
        if segment_slope < min_slope:
            continue
        accepted_ranges.append((left, right))
        onset_sec = left / sfreq
        offset_sec = (right + 1) / sfreq
        detections.append(
            {
                "channel": channel,
                "subtype": subtype,
                "onset_sec": onset_sec,
                "offset_sec": offset_sec,
                "duration_sec": offset_sec - onset_sec,
                "duration_ms": duration_ms,
                "peak_time_sec": idx / sfreq,
                "peak_amplitude_uv": float(residual[idx]),
                "peak_abs_uv": peak_amp,
                "max_slope_uv_per_sample": segment_slope,
                "background_sigma_uv": sigma,
                "threshold_uv": threshold,
                "slope_threshold": min_slope,
                "warning_reasons": list(quality_entry.get("reasons", []))
                if quality_entry.get("status") == "warning"
                else [],
                "channel_status": quality_entry.get("status", "good"),
            }
        )
    return detections


def detect_spike_sharp(
    snapshot: np.ndarray,
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    artifact_evidence: list[dict[str, Any]] | None = None,
    top_n: int | None = 50,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Detect candidate spikes (20–70 ms) and sharp waves (70–200 ms)."""

    config = _resolve_thresholds(thresholds)
    spatial_ctx = spatial.build_spatial_context(context)
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    quality_by_channel = {
        str(item.get("channel")): item
        for item in quality_report.get("channels", [])
        if isinstance(item, dict)
    }
    usable_names: list[str] = []
    for channel in context.get("channels", []):
        if not isinstance(channel, dict):
            continue
        name = str(channel.get("name", ""))
        q = quality_by_channel.get(name)
        if not name or q is None:
            continue
        if q.get("status") in ("good", "warning") and channel.get("type") == "eeg":
            usable_names.append(name)

    name_to_index = {
        str(channel.get("name", "")): idx
        for idx, channel in enumerate(context.get("channels", []))
        if isinstance(channel, dict)
    }
    all_detections: list[dict[str, Any]] = []
    for name in usable_names:
        idx = name_to_index.get(name)
        if idx is None or idx >= snapshot.shape[0]:
            continue
        detections = _detect_channel(
            name,
            snapshot[idx],
            sfreq,
            quality_by_channel[name],
            config,
        )
        all_detections.extend(detections)

    # Group near-simultaneous detections across channels into one candidate.
    all_detections.sort(key=lambda d: d["peak_time_sec"])
    grouped: list[list[dict[str, Any]]] = []
    for detection in all_detections:
        if grouped and abs(
            detection["peak_time_sec"] - grouped[-1][-1]["peak_time_sec"]
        ) <= config["group_tolerance"]:
            grouped[-1].append(detection)
        else:
            grouped.append([detection])

    evidence_groups = artifact_evidence or []
    candidates: list[dict[str, Any]] = []
    for group in grouped:
        primary = max(
            group,
            key=lambda d: (d["peak_abs_uv"], d["max_slope_uv_per_sample"]),
        )
        channels = sorted({d["channel"] for d in group})
        onset = min(d["onset_sec"] for d in group)
        offset = max(d["offset_sec"] for d in group)
        duration = max(0.0, offset - onset)
        warning_reasons = sorted(
            {
                f"{d['channel']}: {reason}"
                for d in group
                for reason in d["warning_reasons"]
            }
        )
        has_warning = any(d["channel_status"] == "warning" for d in group)
        single_channel = len(channels) == 1
        if single_channel:
            warning_reasons.append("single-channel-support")
        artifact_tags = sorted(
            {
                str(item.get("tag"))
                for item in evidence_groups
                if isinstance(item, dict)
                and set(item.get("channels", [])) & set(channels)
            }
        )
        artifact_penalty = artifact_score_penalty(artifact_tags)
        noise_sigma = max(primary["background_sigma_uv"], 1e-6)
        amp_score = min(1.0, (primary["peak_abs_uv"] / noise_sigma) / 12.0)
        slope_score = min(
            1.0,
            (primary["max_slope_uv_per_sample"] / max(primary["slope_threshold"], 1e-6)) / 4.0,
        )
        duration_score = 1.0
        support_bonus = min(0.25, 0.1 * max(0, len(channels) - 1))
        base_score = max(
            0.0,
            min(
                1.0,
                0.55 * amp_score
                + 0.30 * slope_score
                + 0.15 * duration_score
                + support_bonus
                - (config["single_penalty"] if single_channel else 0.0)
                - (config["warning_penalty"] if has_warning else 0.0),
            ),
        )
        score = round(max(0.0, min(1.0, base_score - artifact_penalty)), 4)
        candidates.append(
            {
                "id": "",
                "kind": "spike_sharp",
                "maturity": "priority",
                "onsetSec": round(float(onset), 6),
                "durationSec": round(float(duration), 6),
                "channels": channels,
                "peakChannel": primary["channel"],
                "peakTimeSec": round(float(primary["peak_time_sec"]), 6),
                "peakAmplitudeUv": round(float(primary["peak_amplitude_uv"]), 4),
                "score": score,
                "features": {
                    "subtype": primary["subtype"],
                    "channelSupport": len(channels),
                    "peakAbsAmplitudeUv": round(primary["peak_abs_uv"], 4),
                    "backgroundSigmaUv": round(noise_sigma, 4),
                    "maxSlopeUvPerSample": round(primary["max_slope_uv_per_sample"], 4),
                    "durationMs": round(float(duration * 1000.0), 3),
                    "thresholdUv": round(primary["threshold_uv"], 4),
                    "slopeThreshold": round(primary["slope_threshold"], 4),
                    "artifactPenalty": artifact_penalty,
                    "spatialGroups": spatial.groups_for_channels(channels, spatial_ctx),
                    "montage": spatial_ctx["montage"]["name"],
                    "reference": spatial_ctx["reference"]["label"],
                },
                "qualityWarnings": sorted(set(warning_reasons)),
                "artifactEvidence": artifact_tags,
            }
        )

    candidates.sort(key=lambda item: (-item["score"], item["onsetSec"], item["peakChannel"]))
    total_count = len(candidates)
    if top_n is None:
        limited = list(candidates)
    else:
        limited = candidates[: max(0, int(top_n))]
    for index, candidate in enumerate(limited):
        candidate["id"] = f"spike_sharp-{index + 1}"
    return {
        "kind": "spike_sharp",
        "maturity": "priority",
        "totalCount": total_count,
        "returnedCount": len(limited),
        "truncated": total_count > len(limited),
        "candidates": limited,
    }
