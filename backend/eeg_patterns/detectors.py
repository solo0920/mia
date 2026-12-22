"""Remaining Phase 1A 2.9 detectors (backend-only, candidate heuristics).

Priority: focal_delta, generalized_slow, low_voltage_flat.
Experimental: spike_wave_3hz, burst_suppression.
All detectors produce review candidates only and use transparent,
per-channel/window memory-bounded processing.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from . import spatial
from .quality import (
    LOW_VOLTAGE_MIN_DURATION_SEC,
    LOW_VOLTAGE_MIN_GOOD_CHANNELS,
    LOW_VOLTAGE_MIN_GOOD_FRACTION,
    artifact_score_penalty,
    assess_low_voltage_eligibility,
)
from .spike_sharp import detect_spike_sharp

# Slow-wave detectors (2 s non-overlapping epochs).
SLOW_EPOCH_SEC = 2.0
FOCAL_DELTA_MIN_DURATION_SEC = 2.0
FOCAL_DELTA_RATIO_THRESHOLD = 0.45
FOCAL_DELTA_ASYMMETRY_MARGIN = 0.20
GENERALIZED_SLOW_RATIO_THRESHOLD = 0.45
GENERALIZED_SLOW_CHANNEL_FRACTION = 0.5
SLOW_BAND_HZ = (0.5, 4.0)

# Low voltage / flat (0.5 s windows).
LOW_VOLTAGE_WINDOW_SEC = 0.5
LOW_VOLTAGE_RMS_THRESHOLD_UV = 5.0

# Spike-wave 3 Hz (experimental).
SPIKE_WAVE_MIN_COMPLEXES = 3
SPIKE_WAVE_MIN_GAP_SEC = 0.20
SPIKE_WAVE_MAX_GAP_SEC = 0.45
SPIKE_WAVE_MIN_HZ = 2.5
SPIKE_WAVE_MAX_HZ = 4.0
SPIKE_WAVE_SLOW_MIN_UV = 15.0
SPIKE_WAVE_SLOW_WINDOW_START_SEC = 0.04
SPIKE_WAVE_SLOW_WINDOW_END_SEC = 0.28

# Burst suppression (experimental, 0.5 s frames).
BURST_SUPPRESSION_FRAME_SEC = 0.5
BURST_MIN_RMS_UV = 20.0
SUPPRESSION_MAX_RMS_UV = 5.0
BURST_SUPPRESSION_MIN_BURSTS = 2
BURST_SUPPRESSION_MIN_SUPPRESSIONS = 2


def _usable_channels(
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    good_only: bool = False,
) -> list[tuple[str, int, dict[str, Any]]]:
    quality_by_name = {
        str(item.get("channel")): item
        for item in quality_report.get("channels", [])
        if isinstance(item, dict)
    }
    usable: list[tuple[str, int, dict[str, Any]]] = []
    for index, channel in enumerate(context.get("channels", [])):
        if not isinstance(channel, dict):
            continue
        name = str(channel.get("name", ""))
        entry = quality_by_name.get(name)
        if not name or entry is None or channel.get("type") != "eeg":
            continue
        status = entry.get("status")
        if good_only:
            if status != "good":
                continue
        elif status not in ("good", "warning"):
            continue
        usable.append((name, index, entry))
    return usable


def _artifact_tags(
    artifact_evidence: list[dict[str, Any]] | None, channels: list[str]
) -> list[str]:
    channel_set = set(channels)
    return sorted(
        {
            str(item.get("tag"))
            for item in (artifact_evidence or [])
            if isinstance(item, dict) and set(item.get("channels", [])) & channel_set
        }
    )


def _warning_reasons_for_channels(
    channel_entries: dict[str, dict[str, Any]], channels: list[str]
) -> list[str]:
    warnings: set[str] = set()
    for channel in channels:
        entry = channel_entries.get(channel)
        if entry and entry.get("status") == "warning":
            for reason in entry.get("reasons", []):
                warnings.add(f"{channel}: {reason}")
    return sorted(warnings)


def _finalize_group(
    kind: str,
    maturity: str,
    candidates: list[dict[str, Any]],
    top_n: int | None,
) -> dict[str, Any]:
    candidates.sort(key=lambda item: (-item["score"], item["onsetSec"], item["peakChannel"]))
    total = len(candidates)
    if top_n is None:
        limited = list(candidates)
    else:
        limited = candidates[: max(0, int(top_n))]
    for index, candidate in enumerate(limited):
        candidate["id"] = f"{kind}-{index + 1}"
        candidate["kind"] = kind
        candidate["maturity"] = maturity
    return {
        "kind": kind,
        "maturity": maturity,
        "totalCount": total,
        "returnedCount": len(limited),
        "truncated": total > len(limited),
        "candidates": limited,
    }


def _empty_group(kind: str, maturity: str) -> dict[str, Any]:
    return {
        "kind": kind,
        "maturity": maturity,
        "totalCount": 0,
        "returnedCount": 0,
        "truncated": False,
        "candidates": [],
    }


def _epoch_band_features(
    snapshot: np.ndarray,
    channel_indices: list[int],
    start: int,
    stop: int,
    sfreq: float,
    band_hz: tuple[float, float] | list[float] = SLOW_BAND_HZ,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return delta band ratios, peak abs amplitude (µV) and sample index."""

    chunk = np.asarray(snapshot[channel_indices, start:stop], dtype=np.float64)
    if chunk.ndim == 1:
        chunk = chunk[None, :]
    chunk = chunk - np.mean(chunk, axis=1, keepdims=True)
    ratio_count = len(channel_indices)
    if chunk.shape[1] < 4 or sfreq <= 0:
        return (
            np.zeros(ratio_count, dtype=np.float64),
            np.zeros(ratio_count, dtype=np.float64),
            np.zeros(ratio_count, dtype=np.int64),
        )
    abs_chunk = np.abs(chunk)
    peak_abs = np.max(abs_chunk, axis=1)
    peak_index = np.argmax(abs_chunk, axis=1)
    spectrum = np.fft.rfft(chunk, axis=1)
    power = (spectrum.real * spectrum.real) + (spectrum.imag * spectrum.imag)
    freqs = np.fft.rfftfreq(chunk.shape[1], d=1.0 / sfreq)
    positive = freqs > 0
    total = np.sum(power[:, positive], axis=1)
    low, high = float(band_hz[0]), float(band_hz[1])
    delta_mask = (freqs >= low) & (freqs < high)
    delta_power = (
        np.sum(power[:, delta_mask], axis=1)
        if np.any(delta_mask)
        else np.zeros(ratio_count, dtype=np.float64)
    )
    ratios = np.zeros(ratio_count, dtype=np.float64)
    valid = total > 0
    ratios[valid] = delta_power[valid] / total[valid]
    ratios = np.clip(
        np.nan_to_num(ratios, nan=0.0, posinf=0.0, neginf=0.0), 0.0, 1.0
    )
    return ratios, peak_abs, peak_index


def detect_focal_delta(
    snapshot: np.ndarray,
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    artifact_evidence: list[dict[str, Any]] | None = None,
    top_n: int | None = 50,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    kind, maturity = "focal_delta", "priority"
    values = thresholds or {}
    epoch_sec = float(values.get("epochSeconds", SLOW_EPOCH_SEC))
    min_duration = float(
        values.get("minDurationSeconds", FOCAL_DELTA_MIN_DURATION_SEC)
    )
    ratio_threshold = float(
        values.get("deltaRatioThreshold", FOCAL_DELTA_RATIO_THRESHOLD)
    )
    asymmetry_margin = float(
        values.get("peerAsymmetryMargin", FOCAL_DELTA_ASYMMETRY_MARGIN)
    )
    band_hz = values.get("bandHz", list(SLOW_BAND_HZ))
    spatial_ctx = spatial.build_spatial_context(context)
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    usable = _usable_channels(context, quality_report)
    if not usable or sfreq <= 0 or snapshot.ndim != 2:
        return _empty_group(kind, maturity)
    names = [item[0] for item in usable]
    indices = [item[1] for item in usable]
    channel_entries = {item[0]: item[2] for item in usable}
    epoch_samples = max(8, int(round(epoch_sec * sfreq)))
    n_times = int(snapshot.shape[1])
    candidates: list[dict[str, Any]] = []
    active: dict[str, Any] | None = None

    def close_active() -> None:
        nonlocal active
        if active is None:
            return
        duration = active["end_sec"] - active["onsetSec"]
        if duration >= min_duration:
            channels = sorted(active["channels"])
            ratio = active["ratio_sum"] / max(1, active["epoch_count"])
            asymmetry = active["asymmetry_sum"] / max(1, active["epoch_count"])
            warnings = _warning_reasons_for_channels(channel_entries, channels)
            penalty = (
                0.1
                if any(channel_entries[c].get("status") == "warning" for c in channels)
                else 0.0
            )
            artifact_tags = _artifact_tags(artifact_evidence, channels)
            artifact_penalty = artifact_score_penalty(artifact_tags)
            base_score = max(0.0, min(1.0, ratio + 0.5 * asymmetry) - penalty)
            score = max(0.0, base_score - artifact_penalty)
            candidates.append(
                {
                    "id": "",
                    "kind": kind,
                    "maturity": maturity,
                    "onsetSec": round(active["onsetSec"], 6),
                    "durationSec": round(duration, 6),
                    "channels": channels,
                    "peakChannel": active["peak_channel"],
                    "peakTimeSec": round(active["peak_time_sec"], 6),
                    "peakAmplitudeUv": round(active["peak_amplitude_uv"], 4),
                    "score": round(score, 4),
                    "features": {
                        "deltaRatio": round(ratio, 6),
                        "peerAsymmetry": round(asymmetry, 6),
                        "epochCount": active["epoch_count"],
                        "epochSeconds": epoch_sec,
                        "bandHz": [float(band_hz[0]), float(band_hz[1])],
                        "threshold": ratio_threshold,
                        "asymmetryThreshold": asymmetry_margin,
                        "artifactPenalty": artifact_penalty,
                        "spatialGroups": spatial.groups_for_channels(channels, spatial_ctx),
                        "montage": spatial_ctx["montage"]["name"],
                        "reference": spatial_ctx["reference"]["label"],
                    },
                    "qualityWarnings": warnings,
                    "artifactEvidence": artifact_tags,
                }
            )
        active = None

    for start in range(0, n_times, epoch_samples):
        stop = start + epoch_samples
        if stop > n_times:
            break
        ratios, peak_abs, peak_index = _epoch_band_features(
            snapshot, indices, start, stop, sfreq, band_hz
        )
        if ratios.size == 0:
            continue
        peer_median = float(np.median(ratios))
        flagged = [
            i
            for i in range(len(names))
            if ratios[i] >= ratio_threshold
            and float(ratios[i] - peer_median) >= asymmetry_margin
        ]
        if not flagged:
            close_active()
            continue
        onset_sec = start / sfreq
        end_sec = stop / sfreq
        epoch_ratio = float(np.mean(ratios[flagged]))
        epoch_asymmetry = float(np.mean(ratios[flagged] - peer_median))
        best = max(flagged, key=lambda i: float(ratios[i]))
        peak_time_sec = (start + int(peak_index[best])) / sfreq
        peak_amplitude_uv = float(peak_abs[best])
        if active is not None and abs(onset_sec - active["end_sec"]) <= 1e-6:
            active["end_sec"] = end_sec
            active["epoch_count"] += 1
            active["channels"].update(names[i] for i in flagged)
            active["ratio_sum"] += epoch_ratio
            active["asymmetry_sum"] += epoch_asymmetry
            if ratios[best] > active["peak_ratio"]:
                active["peak_ratio"] = float(ratios[best])
                active["peak_channel"] = names[best]
                active["peak_time_sec"] = peak_time_sec
                active["peak_amplitude_uv"] = peak_amplitude_uv
        else:
            close_active()
            active = {
                "onsetSec": onset_sec,
                "end_sec": end_sec,
                "channels": {names[i] for i in flagged},
                "epoch_count": 1,
                "ratio_sum": epoch_ratio,
                "asymmetry_sum": epoch_asymmetry,
                "peak_ratio": float(ratios[best]),
                "peak_channel": names[best],
                "peak_time_sec": peak_time_sec,
                "peak_amplitude_uv": peak_amplitude_uv,
            }
    close_active()
    return _finalize_group(kind, maturity, candidates, top_n)


def detect_generalized_slow(
    snapshot: np.ndarray,
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    artifact_evidence: list[dict[str, Any]] | None = None,
    top_n: int | None = 50,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    kind, maturity = "generalized_slow", "priority"
    values = thresholds or {}
    epoch_sec = float(values.get("epochSeconds", SLOW_EPOCH_SEC))
    ratio_threshold = float(
        values.get("deltaRatioThreshold", GENERALIZED_SLOW_RATIO_THRESHOLD)
    )
    channel_fraction = float(
        values.get("channelFractionThreshold", GENERALIZED_SLOW_CHANNEL_FRACTION)
    )
    band_hz = values.get("bandHz", list(SLOW_BAND_HZ))
    spatial_ctx = spatial.build_spatial_context(context)
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    usable = _usable_channels(context, quality_report)
    if not usable or sfreq <= 0 or snapshot.ndim != 2:
        return _empty_group(kind, maturity)
    names = [item[0] for item in usable]
    indices = [item[1] for item in usable]
    channel_entries = {item[0]: item[2] for item in usable}
    epoch_samples = max(8, int(round(epoch_sec * sfreq)))
    n_times = int(snapshot.shape[1])
    candidates: list[dict[str, Any]] = []
    active: dict[str, Any] | None = None

    def close_active() -> None:
        nonlocal active
        if active is None:
            return
        duration = active["end_sec"] - active["onsetSec"]
        if duration >= epoch_sec:
            channels = sorted(active["channels"])
            ratio = active["ratio_sum"] / max(1, active["epoch_count"])
            coverage = active["coverage_sum"] / max(1, active["epoch_count"])
            warnings = _warning_reasons_for_channels(channel_entries, channels)
            penalty = (
                0.1
                if any(channel_entries[c].get("status") == "warning" for c in channels)
                else 0.0
            )
            artifact_tags = _artifact_tags(artifact_evidence, channels)
            artifact_penalty = artifact_score_penalty(artifact_tags)
            base_score = max(0.0, min(1.0, ratio) - penalty)
            score = max(0.0, base_score - artifact_penalty)
            candidates.append(
                {
                    "id": "",
                    "kind": kind,
                    "maturity": maturity,
                    "onsetSec": round(active["onsetSec"], 6),
                    "durationSec": round(duration, 6),
                    "channels": channels,
                    "peakChannel": active["peak_channel"],
                    "peakTimeSec": round(active["peak_time_sec"], 6),
                    "peakAmplitudeUv": round(active["peak_amplitude_uv"], 4),
                    "score": round(score, 4),
                    "features": {
                        "medianDeltaRatio": round(ratio, 6),
                        "channelCoverage": round(coverage, 6),
                        "epochCount": active["epoch_count"],
                        "epochSeconds": epoch_sec,
                        "bandHz": [float(band_hz[0]), float(band_hz[1])],
                        "threshold": ratio_threshold,
                        "channelFractionThreshold": channel_fraction,
                        "artifactPenalty": artifact_penalty,
                        "spatialGroups": spatial.groups_for_channels(channels, spatial_ctx),
                        "montage": spatial_ctx["montage"]["name"],
                        "reference": spatial_ctx["reference"]["label"],
                    },
                    "qualityWarnings": warnings,
                    "artifactEvidence": artifact_tags,
                }
            )
        active = None

    for start in range(0, n_times, epoch_samples):
        stop = start + epoch_samples
        if stop > n_times:
            break
        ratios, peak_abs, peak_index = _epoch_band_features(
            snapshot, indices, start, stop, sfreq, band_hz
        )
        if ratios.size == 0:
            continue
        flagged = [i for i in range(len(names)) if ratios[i] >= ratio_threshold]
        coverage = len(flagged) / max(1, len(names))
        if coverage < channel_fraction:
            close_active()
            continue
        onset_sec = start / sfreq
        end_sec = stop / sfreq
        med_ratio = float(np.median(ratios))
        peak_index_ch = int(np.argmax(ratios))
        peak_time_sec = (start + int(peak_index[peak_index_ch])) / sfreq
        peak_amplitude_uv = float(peak_abs[peak_index_ch])
        if active is not None and abs(onset_sec - active["end_sec"]) <= 1e-6:
            active["end_sec"] = end_sec
            active["epoch_count"] += 1
            active["channels"].update(names[i] for i in flagged)
            active["ratio_sum"] += med_ratio
            active["coverage_sum"] += coverage
            if ratios[peak_index_ch] > active["peak_ratio"]:
                active["peak_ratio"] = float(ratios[peak_index_ch])
                active["peak_channel"] = names[peak_index_ch]
                active["peak_time_sec"] = peak_time_sec
                active["peak_amplitude_uv"] = peak_amplitude_uv
        else:
            close_active()
            active = {
                "onsetSec": onset_sec,
                "end_sec": end_sec,
                "channels": {names[i] for i in flagged},
                "epoch_count": 1,
                "ratio_sum": med_ratio,
                "coverage_sum": coverage,
                "peak_ratio": float(ratios[peak_index_ch]),
                "peak_channel": names[peak_index_ch],
                "peak_time_sec": peak_time_sec,
                "peak_amplitude_uv": peak_amplitude_uv,
            }
    close_active()
    return _finalize_group(kind, maturity, candidates, top_n)


def detect_low_voltage_flat(
    snapshot: np.ndarray,
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    artifact_evidence: list[dict[str, Any]] | None = None,
    top_n: int | None = 50,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    kind, maturity = "low_voltage_flat", "priority"
    values = thresholds or {}
    window_config = float(values.get("windowSeconds", LOW_VOLTAGE_WINDOW_SEC))
    rms_threshold = float(
        values.get("rmsThresholdUv", LOW_VOLTAGE_RMS_THRESHOLD_UV)
    )
    min_duration = float(
        values.get("minDurationSeconds", LOW_VOLTAGE_MIN_DURATION_SEC)
    )
    min_good_channels = int(
        values.get("minGoodChannels", LOW_VOLTAGE_MIN_GOOD_CHANNELS)
    )
    min_good_fraction = float(
        values.get("minGoodFraction", LOW_VOLTAGE_MIN_GOOD_FRACTION)
    )
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    usable = _usable_channels(context, quality_report, good_only=True)
    if not usable or sfreq <= 0 or snapshot.ndim != 2:
        return _empty_group(kind, maturity)
    window_samples = max(4, int(round(window_config * sfreq)))
    window_sec = window_samples / sfreq
    n_times = int(snapshot.shape[1])
    names = [item[0] for item in usable]
    indices = [item[1] for item in usable]
    index_by_name = {name: i for i, name in enumerate(names)}
    channel_entries = {item[0]: item[2] for item in usable}
    required_channels = max(
        int(np.ceil(len(names) * min_good_fraction)),
        min_good_channels,
    )
    eligibility_options = {
        "min_good_channels": min_good_channels,
        "min_good_fraction": min_good_fraction,
        "min_duration_sec": min_duration,
    }
    spatial_ctx = spatial.build_spatial_context(context)
    candidates: list[dict[str, Any]] = []
    active: dict[str, Any] | None = None

    def close_active() -> None:
        nonlocal active
        if active is None:
            return
        duration = active["end_sec"] - active["onsetSec"]
        channels = sorted(active["channels"])
        if duration >= min_duration and channels:
            eligibility = assess_low_voltage_eligibility(
                quality_report,
                channels,
                duration,
                **eligibility_options,
            )
            if eligibility["eligible"]:
                rms = active["rms_sum"] / max(1, active["window_count"])
                artifact_tags = _artifact_tags(artifact_evidence, channels)
                artifact_penalty = artifact_score_penalty(artifact_tags)
                base_score = max(
                    0.0,
                    min(1.0, 1.0 - rms / max(rms_threshold, 1e-6)),
                )
                score = max(0.0, base_score - artifact_penalty)
                candidates.append(
                    {
                        "id": "",
                        "kind": kind,
                        "maturity": maturity,
                        "onsetSec": round(active["onsetSec"], 6),
                        "durationSec": round(duration, 6),
                        "channels": channels,
                        "peakChannel": active["peak_channel"],
                        "peakTimeSec": round(active["onsetSec"], 6),
                        "peakAmplitudeUv": round(active["peak_rms"], 6),
                        "score": round(score, 4),
                        "features": {
                            "meanRmsUv": round(rms, 6),
                            "minWindowRmsUv": round(active["min_rms"], 6),
                            "rmsThresholdUv": rms_threshold,
                            "windowSeconds": window_sec,
                            "minDurationSeconds": min_duration,
                            "goodChannelCount": len(names),
                            "lowChannelCount": len(channels),
                            "requiredChannelCount": eligibility["requiredChannelCount"],
                            "eligibilityReasons": eligibility["reasons"],
                            "unit": "µV",
                            "highpassHz": context.get("highpassHz"),
                            "lowpassHz": context.get("lowpassHz"),
                            "notchHz": context.get("notchHz"),
                            "reference": spatial_ctx["reference"]["label"],
                            "referenceType": spatial_ctx["reference"]["type"],
                            "montage": spatial_ctx["montage"]["name"],
                            "spatialGroups": spatial.groups_for_channels(channels, spatial_ctx),
                            "artifactPenalty": artifact_penalty,
                        },
                        "qualityWarnings": _warning_reasons_for_channels(
                            channel_entries, channels
                        ),
                        "artifactEvidence": artifact_tags,
                    }
                )
        active = None

    def start_active(
        onset_sec: float,
        end_sec: float,
        channels: set[str],
        rms_by_channel: np.ndarray,
    ) -> dict[str, Any]:
        values = [float(rms_by_channel[index_by_name[c]]) for c in channels]
        peak_channel = min(
            sorted(channels), key=lambda c: float(rms_by_channel[index_by_name[c]])
        )
        return {
            "onsetSec": onset_sec,
            "end_sec": end_sec,
            "channels": set(channels),
            "window_count": 1,
            "rms_sum": float(np.mean(values)),
            "min_rms": float(np.min(values)),
            "peak_rms": float(rms_by_channel[index_by_name[peak_channel]]),
            "peak_channel": peak_channel,
        }

    for start in range(0, n_times, window_samples):
        stop = start + window_samples
        if stop > n_times:
            break
        chunk = np.asarray(snapshot[indices, start:stop], dtype=np.float64)
        if chunk.ndim == 1:
            chunk = chunk[None, :]
        rms_by_channel = np.sqrt(np.mean(np.nan_to_num(chunk) ** 2, axis=1))
        low_names = [
            names[i]
            for i in range(len(names))
            if float(rms_by_channel[i]) < rms_threshold
        ]
        eligibility = assess_low_voltage_eligibility(
            quality_report, low_names, window_sec, **eligibility_options
        )
        if not eligibility["eligible"]:
            close_active()
            continue
        onset_sec = start / sfreq
        end_sec = stop / sfreq
        low_good = set(eligibility["lowGoodChannels"])
        if (
            active is not None
            and abs(onset_sec - active["end_sec"]) <= 1e-6
            and len(active["channels"] & low_good) >= required_channels
        ):
            sustained = set(active["channels"] & low_good)
            active["channels"] = sustained
            active["end_sec"] = end_sec
            active["window_count"] += 1
            values = [float(rms_by_channel[index_by_name[c]]) for c in sustained]
            active["rms_sum"] += float(np.mean(values))
            active["min_rms"] = min(active["min_rms"], float(np.min(values)))
            peak_channel = min(
                sorted(sustained),
                key=lambda c: float(rms_by_channel[index_by_name[c]]),
            )
            peak_value = float(rms_by_channel[index_by_name[peak_channel]])
            if active["peak_channel"] not in sustained or peak_value < active["peak_rms"]:
                active["peak_rms"] = peak_value
                active["peak_channel"] = peak_channel
        else:
            close_active()
            active = start_active(onset_sec, end_sec, low_good, rms_by_channel)
    close_active()
    return _finalize_group(kind, maturity, candidates, top_n)


def _has_slow_wave_after(
    snapshot: np.ndarray,
    channel_index: int,
    peak_sec: float,
    sfreq: float,
    *,
    slow_min_uv: float = SPIKE_WAVE_SLOW_MIN_UV,
    window_start_sec: float = SPIKE_WAVE_SLOW_WINDOW_START_SEC,
    window_end_sec: float = SPIKE_WAVE_SLOW_WINDOW_END_SEC,
) -> bool:
    n_times = int(snapshot.shape[1])
    start = max(0, int(round((peak_sec + window_start_sec) * sfreq)))
    stop = min(n_times, int(round((peak_sec + window_end_sec) * sfreq)))
    if stop - start < 3:
        return False
    segment = np.asarray(snapshot[channel_index, start:stop], dtype=np.float64)
    segment = segment - np.mean(segment)
    smooth_win = max(2, int(round(0.06 * sfreq)))
    kernel = np.ones(smooth_win) / smooth_win
    if segment.size > smooth_win:
        smooth = np.convolve(segment, kernel, mode="same")
    else:
        smooth = segment
    return float(np.max(np.abs(smooth))) >= slow_min_uv


def _bilateral_from_names(channels: list[str]) -> bool:
    left = False
    right = False
    for name in channels:
        digits = "".join(ch for ch in name if ch.isdigit())
        if not digits:
            continue
        if int(digits[-1]) % 2 == 1:
            left = True
        else:
            right = True
    return left and right


def detect_spike_wave_3hz(
    snapshot: np.ndarray,
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    artifact_evidence: list[dict[str, Any]] | None = None,
    spike_group: dict[str, Any] | None = None,
    top_n: int | None = 50,
    thresholds: dict[str, Any] | None = None,
    spike_thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    kind, maturity = "spike_wave_3hz", "experimental"
    values = thresholds or {}
    min_complexes = int(values.get("minComplexes", SPIKE_WAVE_MIN_COMPLEXES))
    gap_range = values.get(
        "gapSeconds", [SPIKE_WAVE_MIN_GAP_SEC, SPIKE_WAVE_MAX_GAP_SEC]
    )
    min_gap = float(gap_range[0])
    max_gap = float(gap_range[1])
    freq_range = values.get(
        "frequencyRangeHz", [SPIKE_WAVE_MIN_HZ, SPIKE_WAVE_MAX_HZ]
    )
    min_hz = float(freq_range[0])
    max_hz = float(freq_range[1])
    slow_min_uv = float(
        values.get("slowWaveMinUv", SPIKE_WAVE_SLOW_MIN_UV)
    )
    slow_window = values.get(
        "slowWaveWindowSeconds",
        [
            SPIKE_WAVE_SLOW_WINDOW_START_SEC,
            SPIKE_WAVE_SLOW_WINDOW_END_SEC,
        ],
    )
    slow_window_start = float(slow_window[0])
    slow_window_end = float(slow_window[1])
    spatial_ctx = spatial.build_spatial_context(context)
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    if sfreq <= 0 or snapshot.ndim != 2:
        return _empty_group(kind, maturity)
    if spike_group is None:
        spike_group = detect_spike_sharp(
            snapshot,
            context,
            quality_report,
            artifact_evidence=artifact_evidence,
            top_n=None,
            thresholds=spike_thresholds,
        )
    usable = _usable_channels(context, quality_report)
    name_to_index = {item[0]: item[1] for item in usable}
    channel_entries = {item[0]: item[2] for item in usable}
    spikes = [
        item
        for item in spike_group.get("candidates", [])
        if isinstance(item, dict)
        and item.get("features", {}).get("subtype") == "spike"
        and len(item.get("channels", [])) >= 2
    ]
    spikes.sort(key=lambda item: float(item.get("peakTimeSec", 0.0)))
    runs: list[list[dict[str, Any]]] = []
    for spike in spikes:
        if runs:
            last = runs[-1][-1]
            gap = float(spike["peakTimeSec"]) - float(last["peakTimeSec"])
            if (
                min_gap <= gap <= max_gap
                and set(spike.get("channels", [])) & set(last.get("channels", []))
            ):
                runs[-1].append(spike)
                continue
        runs.append([spike])

    candidates: list[dict[str, Any]] = []
    for run in runs:
        if len(run) < min_complexes:
            continue
        periods = [
            float(run[i]["peakTimeSec"]) - float(run[i - 1]["peakTimeSec"])
            for i in range(1, len(run))
        ]
        if not periods:
            continue
        avg_period = float(np.mean(periods))
        frequency = 1.0 / avg_period if avg_period > 0 else 0.0
        if not (min_hz <= frequency <= max_hz):
            continue
        channels = sorted({c for spike in run for c in spike.get("channels", [])})
        slow_wave_support = 0
        for spike in run:
            for channel in spike.get("channels", []):
                index = name_to_index.get(channel)
                if index is not None and _has_slow_wave_after(
                    snapshot,
                    index,
                    float(spike["peakTimeSec"]),
                    sfreq,
                    slow_min_uv=slow_min_uv,
                    window_start_sec=slow_window_start,
                    window_end_sec=slow_window_end,
                ):
                    slow_wave_support += 1
                    break
        if slow_wave_support == 0:
            continue
        bilateral = spatial.has_bilateral_support(channels, spatial_ctx)
        if not bilateral:
            continue
        onset = min(float(spike["onsetSec"]) for spike in run)
        offset = max(
            float(spike["onsetSec"]) + float(spike["durationSec"]) for spike in run
        )
        primary = max(run, key=lambda item: float(item.get("score", 0.0)))
        warnings = _warning_reasons_for_channels(channel_entries, channels)
        artifact_tags = _artifact_tags(artifact_evidence, channels)
        artifact_penalty = artifact_score_penalty(artifact_tags)
        score = float(np.mean([float(spike.get("score", 0.0)) for spike in run]))
        base_score = min(1.0, max(0.0, score + 0.05 * slow_wave_support / len(run)))
        if any(channel_entries[c].get("status") == "warning" for c in channels):
            base_score = max(0.0, base_score - 0.1)
        score = max(0.0, base_score - artifact_penalty)
        candidates.append(
            {
                "id": "",
                "kind": kind,
                "maturity": maturity,
                "onsetSec": round(onset, 6),
                "durationSec": round(offset - onset, 6),
                "channels": channels,
                "peakChannel": primary.get("peakChannel"),
                "peakTimeSec": round(float(primary.get("peakTimeSec", onset)), 6),
                "peakAmplitudeUv": primary.get("peakAmplitudeUv"),
                "score": round(score, 4),
                "features": {
                    "complexCount": len(run),
                    "observedFrequencyHz": round(frequency, 4),
                    "averagePeriodSec": round(avg_period, 4),
                    "slowWaveSupportComplexes": slow_wave_support,
                    "bilateralCandidate": bilateral,
                    "channelSupport": len(channels),
                    "frequencyRangeHz": [min_hz, max_hz],
                    "minGapSeconds": min_gap,
                    "maxGapSeconds": max_gap,
                    "slowWaveMinUv": slow_min_uv,
                    "artifactPenalty": artifact_penalty,
                    "spatialGroups": spatial.groups_for_channels(channels, spatial_ctx),
                    "montage": spatial_ctx["montage"]["name"],
                    "reference": spatial_ctx["reference"]["label"],
                },
                "qualityWarnings": warnings,
                "artifactEvidence": artifact_tags,
            }
        )
    return _finalize_group(kind, maturity, candidates, top_n)


def detect_burst_suppression(
    snapshot: np.ndarray,
    context: dict[str, Any],
    quality_report: dict[str, Any],
    *,
    artifact_evidence: list[dict[str, Any]] | None = None,
    top_n: int | None = 50,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    kind, maturity = "burst_suppression", "experimental"
    values = thresholds or {}
    frame_config = float(
        values.get("frameSeconds", BURST_SUPPRESSION_FRAME_SEC)
    )
    burst_min_rms = float(values.get("burstMinRmsUv", BURST_MIN_RMS_UV))
    suppression_max_rms = float(
        values.get("suppressionMaxRmsUv", SUPPRESSION_MAX_RMS_UV)
    )
    min_bursts = int(values.get("minBursts", BURST_SUPPRESSION_MIN_BURSTS))
    min_suppressions = int(
        values.get("minSuppressions", BURST_SUPPRESSION_MIN_SUPPRESSIONS)
    )
    spatial_ctx = spatial.build_spatial_context(context)
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    usable = _usable_channels(context, quality_report)
    if not usable or sfreq <= 0 or snapshot.ndim != 2:
        return _empty_group(kind, maturity)
    frame_samples = max(4, int(round(frame_config * sfreq)))
    frame_sec = frame_samples / sfreq
    n_times = int(snapshot.shape[1])
    indices = [item[1] for item in usable]
    names = [item[0] for item in usable]
    channel_entries = {item[0]: item[2] for item in usable}

    # Stream frames into contiguous burst/suppression segments (bounded memory).
    segments: list[dict[str, Any]] = []
    for start in range(0, n_times, frame_samples):
        stop = start + frame_samples
        if stop > n_times:
            break
        chunk = np.asarray(snapshot[indices, start:stop], dtype=np.float64)
        if chunk.ndim == 1:
            chunk = chunk[None, :]
        rms = np.sqrt(np.mean(np.nan_to_num(chunk) ** 2, axis=1))
        global_rms = float(np.median(rms)) if rms.size else 0.0
        if global_rms >= burst_min_rms:
            state = "burst"
        elif global_rms <= suppression_max_rms:
            state = "suppression"
        else:
            state = "indeterminate"
        if state == "indeterminate":
            continue
        start_sec = start / sfreq
        end_sec = stop / sfreq
        if (
            segments
            and segments[-1]["state"] == state
            and abs(segments[-1]["end_sec"] - start_sec) <= 1e-6
        ):
            segment = segments[-1]
            segment["end_sec"] = end_sec
            segment["rms_sum"] += global_rms
            segment["rms_count"] += 1
            segment["rms_max"] = max(segment["rms_max"], global_rms)
        else:
            segments.append(
                {
                    "state": state,
                    "start_sec": start_sec,
                    "end_sec": end_sec,
                    "rms_sum": global_rms,
                    "rms_count": 1,
                    "rms_max": global_rms,
                }
            )
    if not segments:
        return _empty_group(kind, maturity)

    episodes: list[list[dict[str, Any]]] = []
    index = 0
    while index < len(segments):
        if segments[index]["state"] != "burst":
            index += 1
            continue
        episode = [segments[index]]
        j = index + 1
        while j < len(segments):
            previous = episode[-1]
            segment = segments[j]
            if abs(previous["end_sec"] - segment["start_sec"]) > 1e-6:
                break
            if segment["state"] == previous["state"]:
                break
            episode.append(segment)
            j += 1
        bursts = [item for item in episode if item["state"] == "burst"]
        suppressions = [item for item in episode if item["state"] == "suppression"]
        if (
            len(bursts) >= min_bursts
            and len(suppressions) >= min_suppressions
        ):
            episodes.append(episode)
            index = j
        else:
            index += 1

    candidates: list[dict[str, Any]] = []
    for episode in episodes:
        onset = float(episode[0]["start_sec"])
        offset = float(episode[-1]["end_sec"])
        duration = offset - onset
        if duration <= 0:
            continue
        bursts = [item for item in episode if item["state"] == "burst"]
        suppressions = [item for item in episode if item["state"] == "suppression"]
        suppression_duration = sum(
            float(item["end_sec"]) - float(item["start_sec"]) for item in suppressions
        )
        suppression_ratio = suppression_duration / duration
        burst_peak_rms = max(float(item["rms_max"]) for item in bursts)
        suppression_mean_rms = float(
            np.mean(
                [
                    float(item["rms_sum"]) / max(1, int(item["rms_count"]))
                    for item in suppressions
                ]
            )
        )
        channels = sorted(names)
        warnings = _warning_reasons_for_channels(channel_entries, channels)
        artifact_tags = _artifact_tags(artifact_evidence, channels)
        artifact_penalty = artifact_score_penalty(artifact_tags)
        base_score = max(
            0.0,
            min(
                1.0,
                0.5 * min(1.0, suppression_ratio * 2.0)
                + 0.5 * min(1.0, burst_peak_rms / max(burst_min_rms, 1e-6) / 5.0),
            ),
        )
        if any(channel_entries[c].get("status") == "warning" for c in channels):
            base_score = max(0.0, base_score - 0.1)
        score = max(0.0, base_score - artifact_penalty)
        candidates.append(
            {
                "id": "",
                "kind": kind,
                "maturity": maturity,
                "onsetSec": round(onset, 6),
                "durationSec": round(duration, 6),
                "channels": channels,
                "peakChannel": channels[0] if channels else None,
                "peakTimeSec": round(onset, 6),
                "peakAmplitudeUv": round(burst_peak_rms, 4),
                "score": round(score, 4),
                "features": {
                    "burstCount": len(bursts),
                    "suppressionCount": len(suppressions),
                    "suppressionRatio": round(suppression_ratio, 6),
                    "suppressionDurationSec": round(suppression_duration, 6),
                    "burstPeakRmsUv": round(burst_peak_rms, 4),
                    "suppressionMeanRmsUv": round(suppression_mean_rms, 4),
                    "burstThresholdRmsUv": burst_min_rms,
                    "suppressionThresholdRmsUv": suppression_max_rms,
                    "frameSeconds": frame_sec,
                    "minBursts": min_bursts,
                    "minSuppressions": min_suppressions,
                    "artifactPenalty": artifact_penalty,
                    "spatialGroups": spatial.groups_for_channels(channels, spatial_ctx),
                    "montage": spatial_ctx["montage"]["name"],
                    "reference": spatial_ctx["reference"]["label"],
                },
                "qualityWarnings": warnings,
                "artifactEvidence": artifact_tags,
            }
        )
    return _finalize_group(kind, maturity, candidates, top_n)
