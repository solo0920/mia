"""Channel quality, signal features, artifact evidence, and low-voltage eligibility.

Phase 1A 2.7 backend-only implementation. All diagnostics are transparent
heuristics/evidence for research review; artifact evidence is never emitted as
a definitive artifact classification.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from . import spatial

LEAD_OFF_PTP_UV = 0.01
LOW_VARIANCE_PTP_UV = 1.0
SATURATION_PTP_UV = 5000.0
SATURATION_REPEAT_FRACTION = 0.01
MIN_RECOMMENDED_SFREQ_HZ = 100.0
LINE_NOISE_RATIO_THRESHOLD = 0.25
HIGH_FREQ_NOISE_RATIO_THRESHOLD = 0.45

EYE_EVIDENCE_PTP_UV = 100.0
EYE_EVIDENCE_LOW_FREQ_RATIO = 0.4
MUSCLE_EVIDENCE_HIGH_FREQ_RATIO = 0.45
MUSCLE_EVIDENCE_RMS_UV = 5.0
ELECTRODE_POP_SLOPE_UV = 50.0
ELECTRODE_POP_MEDIAN_RATIO = 6.0

LOW_VOLTAGE_MIN_DURATION_SEC = 0.5
LOW_VOLTAGE_MIN_GOOD_CHANNELS = 2
LOW_VOLTAGE_MIN_GOOD_FRACTION = 0.5

ARTIFACT_SCORE_PENALTIES = {
    "eye_movement_like": 0.10,
    "muscle_like": 0.08,
    "electrode_pop_like": 0.12,
    "line_noise_like": 0.06,
}
MAX_ARTIFACT_PENALTY = 0.30

_ARTIFACT_NOTE = "僅為樣態證據，非確定偽影分類；需人工判讀"


def artifact_score_penalty(tags: list[str] | tuple[str, ...] | set[str]) -> float:
    """Bounded ranking penalty for artifact evidence tags (never deletion)."""

    unique = {str(tag) for tag in tags if tag}
    total = sum(float(ARTIFACT_SCORE_PENALTIES.get(tag, 0.0)) for tag in unique)
    return round(min(MAX_ARTIFACT_PENALTY, max(0.0, total)), 6)


def _spectral_ratios(data: np.ndarray, sfreq: float) -> tuple[float, float, float, float | None]:
    if data.size < 4 or sfreq <= 0 or not math.isfinite(sfreq):
        return 0.0, 0.0, 0.0, None
    centered = data.astype(np.float64) - float(np.mean(data, dtype=np.float64))
    spectrum = np.fft.rfft(centered)
    power = (spectrum.real * spectrum.real) + (spectrum.imag * spectrum.imag)
    freqs = np.fft.rfftfreq(centered.size, d=1.0 / sfreq)
    positive = freqs > 0
    total = float(np.sum(power[positive]))
    if total <= 0.0 or not math.isfinite(total):
        return 0.0, 0.0, 0.0, None
    nyquist = sfreq / 2.0
    low_mask = (freqs >= 0.5) & (freqs < 4.0)
    high_mask = (freqs >= 20.0) & (freqs <= min(100.0, nyquist))
    low_ratio = float(np.sum(power[low_mask]) / total)
    high_ratio = float(np.sum(power[high_mask]) / total) if np.any(high_mask) else 0.0
    line_values: list[tuple[float, float]] = []
    for line_freq in (50.0, 60.0):
        if line_freq >= nyquist:
            continue
        mask = (freqs >= line_freq - 0.5) & (freqs <= line_freq + 0.5)
        if np.any(mask):
            line_values.append((float(np.sum(power[mask]) / total), line_freq))
    if line_values:
        line_ratio, line_freq = max(line_values, key=lambda item: item[0])
    else:
        line_ratio, line_freq = 0.0, None
    return low_ratio, high_ratio, line_ratio, line_freq


def _default_channel_info(index: int) -> dict[str, Any]:
    return {
        "name": f"Channel {index}",
        "type": "eeg",
        "unit": "µV",
        "scale": 1e6,
        "rawUnitCode": None,
        "calibration": None,
        "range": None,
        "gainVerified": True,
    }


def extract_channel_features(
    snapshot: np.ndarray,
    context: dict[str, Any],
) -> list[dict[str, Any]]:
    """Extract per-channel amplitude, shape and spectral features."""

    if snapshot.ndim != 2:
        raise ValueError("snapshot 必須是二維陣列")
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    infos = list(context.get("channels", []))
    features: list[dict[str, Any]] = []
    for index in range(int(snapshot.shape[0])):
        info = dict(infos[index]) if index < len(infos) and isinstance(infos[index], dict) else _default_channel_info(index)
        data = np.asarray(snapshot[index], dtype=np.float64)
        samples = int(data.size)
        if samples > 0:
            finite = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
            mean_uv = float(np.mean(finite))
            std_uv = float(np.std(finite))
            rms_uv = float(np.sqrt(np.mean(finite * finite)))
            min_uv = float(np.min(finite))
            max_uv = float(np.max(finite))
            ptp = max_uv - min_uv
            abs_max = float(np.max(np.abs(finite)))
            if samples > 1:
                slopes = np.abs(np.diff(finite))
                max_slope = float(np.max(slopes)) if slopes.size else 0.0
            else:
                max_slope = 0.0
            zero_fraction = float(np.count_nonzero(finite == 0.0) / samples)
            if ptp > 0:
                extremes = (finite == min_uv) | (finite == max_uv)
                extreme_fraction = float(np.count_nonzero(extremes) / samples)
            else:
                extreme_fraction = 1.0
            low_ratio, high_ratio, line_ratio, line_freq = _spectral_ratios(finite, sfreq)
        else:
            mean_uv = std_uv = rms_uv = min_uv = max_uv = ptp = abs_max = 0.0
            max_slope = zero_fraction = extreme_fraction = 0.0
            low_ratio = high_ratio = line_ratio = 0.0
            line_freq = None
        features.append(
            {
                "channel": str(info.get("name", f"Channel {index}")),
                "type": str(info.get("type", "unknown")),
                "unit": str(info.get("unit", "")),
                "scale": info.get("scale"),
                "gainVerified": info.get("gainVerified"),
                "rawUnitCode": info.get("rawUnitCode"),
                "calibration": info.get("calibration"),
                "range": info.get("range"),
                "samples": samples,
                "sfreq": sfreq,
                "meanUv": round(mean_uv, 6),
                "stdUv": round(std_uv, 6),
                "rmsUv": round(rms_uv, 6),
                "minUv": round(min_uv, 6),
                "maxUv": round(max_uv, 6),
                "peakToPeakUv": round(ptp, 6),
                "absMaxUv": round(abs_max, 6),
                "maxSlopeUvPerSample": round(max_slope, 6),
                "zeroFraction": round(zero_fraction, 6),
                "extremeFraction": round(extreme_fraction, 6),
                "lowFrequencyRatio": round(low_ratio, 6),
                "highFrequencyRatio": round(high_ratio, 6),
                "lineNoiseRatio": round(line_ratio, 6),
                "lineNoiseFrequencyHz": line_freq,
            }
        )
    return features


def build_channel_quality(
    context: dict[str, Any],
    features: list[dict[str, Any]],
    *,
    spatial_context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Classify channels into good/warning/bad with attributable reasons."""

    spatial_ctx = spatial_context or spatial.build_spatial_context(context)
    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    channels: list[dict[str, Any]] = []
    warnings: list[str] = []
    settings = {
        "sfreq": sfreq,
        "highpassHz": context.get("highpassHz"),
        "lowpassHz": context.get("lowpassHz"),
        "notchHz": context.get("notchHz"),
        "reference": spatial_ctx["reference"]["label"],
        "referenceType": spatial_ctx["reference"]["type"],
        "referenceElectrode": spatial_ctx["reference"]["electrode"],
        "montage": spatial_ctx["montage"]["name"],
        "montageSource": spatial_ctx["montage"]["source"],
        "spatialRulesVersion": spatial_ctx["rulesVersion"],
        "unit": "µV",
    }
    if sfreq <= 0 or sfreq < MIN_RECOMMENDED_SFREQ_HZ:
        warnings.append(f"low-sampling-rate: {sfreq} Hz < {MIN_RECOMMENDED_SFREQ_HZ} Hz")
    for item in features:
        name = item["channel"]
        status = "good"
        reasons: list[str] = []
        bad_reasons: set[str] = set()
        warning_reasons: set[str] = set()
        ch_type = item.get("type", "unknown")
        if ch_type != "eeg":
            bad_reasons.add("non-eeg-channel")
        if item.get("gainVerified") is not True:
            bad_reasons.add("gain-invalid")
        if ch_type == "eeg":
            if (
                item["peakToPeakUv"] <= LEAD_OFF_PTP_UV
                or item["zeroFraction"] >= 0.9999
            ):
                bad_reasons.add("lead-off")
            elif item["peakToPeakUv"] < LOW_VARIANCE_PTP_UV:
                warning_reasons.add("low-variance")
            if (
                item["peakToPeakUv"] >= SATURATION_PTP_UV
                or (
                    item["peakToPeakUv"] >= 500.0
                    and item["extremeFraction"] >= SATURATION_REPEAT_FRACTION
                )
            ):
                bad_reasons.add("saturation-or-clipping")
            if item.get("unit") != "µV":
                warning_reasons.add("unit-unverified")
            if item["lineNoiseRatio"] >= LINE_NOISE_RATIO_THRESHOLD:
                warning_reasons.add("line-noise")
            if item["highFrequencyRatio"] >= HIGH_FREQ_NOISE_RATIO_THRESHOLD:
                warning_reasons.add("high-frequency-noise")
            if sfreq <= 0 or sfreq < MIN_RECOMMENDED_SFREQ_HZ:
                warning_reasons.add("low-sampling-rate")
        reasons = sorted(bad_reasons | warning_reasons)
        if bad_reasons:
            status = "bad"
        elif warning_reasons:
            status = "warning"
        else:
            reasons = []
        channels.append(
            {
                "channel": name,
                "status": status,
                "reasons": reasons,
                "spatial": spatial.channel_spatial_info(name, spatial_ctx),
                "features": item,
            }
        )
        if status != "good":
            warnings.append(f"{name}: {', '.join(reasons)}")
    return {
        "channels": channels,
        "warnings": warnings,
        "settings": settings,
    }


def _artifact_spatial_summary(
    channels: list[str], spatial_context: dict[str, Any]
) -> dict[str, Any]:
    infos = [spatial.channel_spatial_info(channel, spatial_context) for channel in channels]
    return {
        "regions": sorted({str(info["region"]) for info in infos}),
        "hemispheres": sorted({str(info["hemisphere"]) for info in infos}),
        "groups": sorted({str(info["group"]) for info in infos}),
        "bilateral": spatial.has_bilateral_support(channels, spatial_context),
        "montage": spatial_context["montage"]["name"],
        "reference": spatial_context["reference"]["label"],
        "referenceType": spatial_context["reference"]["type"],
    }


def detect_artifact_evidence(
    features: list[dict[str, Any]],
    context: dict[str, Any],
    *,
    spatial_context: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Return candidate/window-level artifact-like evidence, never hard labels."""

    spatial_ctx = spatial_context or spatial.build_spatial_context(context)
    evidence: list[dict[str, Any]] = []
    eeg_features = [item for item in features if item.get("type") == "eeg"]
    slopes = [float(item.get("maxSlopeUvPerSample", 0.0)) for item in eeg_features]
    median_slope = float(np.median(slopes)) if slopes else 0.0

    def allows_eye_spatial(channel: str) -> bool:
        info = spatial.channel_spatial_info(channel, spatial_ctx)
        if not info.get("electrodeKnown"):
            return True
        return str(info.get("region")) in spatial.FRONTAL_REGIONS

    eye_channels = [
        item["channel"]
        for item in eeg_features
        if item.get("peakToPeakUv", 0.0) >= EYE_EVIDENCE_PTP_UV
        and item.get("lowFrequencyRatio", 0.0) >= EYE_EVIDENCE_LOW_FREQ_RATIO
        and allows_eye_spatial(str(item["channel"]))
    ]
    if eye_channels:
        evidence.append(
            {
                "tag": "eye_movement_like",
                "channels": eye_channels,
                "evidence": {
                    "peakToPeakUvThreshold": EYE_EVIDENCE_PTP_UV,
                    "lowFrequencyRatioThreshold": EYE_EVIDENCE_LOW_FREQ_RATIO,
                    "spatialPreference": "frontal/anterior or unknown electrode labels",
                    "spatial": _artifact_spatial_summary(eye_channels, spatial_ctx),
                    "channels": [
                        {
                            "channel": item["channel"],
                            "peakToPeakUv": item["peakToPeakUv"],
                            "lowFrequencyRatio": item["lowFrequencyRatio"],
                        }
                        for item in eeg_features
                        if item["channel"] in eye_channels
                    ],
                },
                "note": _ARTIFACT_NOTE,
            }
        )

    muscle_channels = [
        item["channel"]
        for item in eeg_features
        if item.get("highFrequencyRatio", 0.0) >= MUSCLE_EVIDENCE_HIGH_FREQ_RATIO
        and item.get("rmsUv", 0.0) >= MUSCLE_EVIDENCE_RMS_UV
    ]
    if muscle_channels:
        evidence.append(
            {
                "tag": "muscle_like",
                "channels": muscle_channels,
                "evidence": {
                    "highFrequencyRatioThreshold": MUSCLE_EVIDENCE_HIGH_FREQ_RATIO,
                    "rmsUvThreshold": MUSCLE_EVIDENCE_RMS_UV,
                    "spatial": _artifact_spatial_summary(muscle_channels, spatial_ctx),
                    "channels": [
                        {
                            "channel": item["channel"],
                            "highFrequencyRatio": item["highFrequencyRatio"],
                            "rmsUv": item["rmsUv"],
                        }
                        for item in eeg_features
                        if item["channel"] in muscle_channels
                    ],
                },
                "note": _ARTIFACT_NOTE,
            }
        )

    pop_channels = [
        item["channel"]
        for item in eeg_features
        if item.get("maxSlopeUvPerSample", 0.0) >= ELECTRODE_POP_SLOPE_UV
        and (
            median_slope <= 0.0
            or item.get("maxSlopeUvPerSample", 0.0)
            >= median_slope * ELECTRODE_POP_MEDIAN_RATIO
        )
    ]
    if pop_channels:
        evidence.append(
            {
                "tag": "electrode_pop_like",
                "channels": pop_channels,
                "evidence": {
                    "maxSlopeUvThreshold": ELECTRODE_POP_SLOPE_UV,
                    "medianRatioThreshold": ELECTRODE_POP_MEDIAN_RATIO,
                    "medianSlopeUv": median_slope,
                    "spatial": _artifact_spatial_summary(pop_channels, spatial_ctx),
                    "channels": [
                        {
                            "channel": item["channel"],
                            "maxSlopeUvPerSample": item["maxSlopeUvPerSample"],
                        }
                        for item in eeg_features
                        if item["channel"] in pop_channels
                    ],
                },
                "note": _ARTIFACT_NOTE,
            }
        )

    line_channels = [
        item["channel"]
        for item in eeg_features
        if item.get("lineNoiseRatio", 0.0) >= LINE_NOISE_RATIO_THRESHOLD
    ]
    if line_channels:
        line_freq = next(
            (
                item.get("lineNoiseFrequencyHz")
                for item in eeg_features
                if item["channel"] in line_channels
                and item.get("lineNoiseFrequencyHz") is not None
            ),
            None,
        )
        evidence.append(
            {
                "tag": "line_noise_like",
                "channels": line_channels,
                "evidence": {
                    "lineNoiseRatioThreshold": LINE_NOISE_RATIO_THRESHOLD,
                    "lineNoiseFrequencyHz": line_freq,
                    "spatial": _artifact_spatial_summary(line_channels, spatial_ctx),
                    "channels": [
                        {
                            "channel": item["channel"],
                            "lineNoiseRatio": item["lineNoiseRatio"],
                        }
                        for item in eeg_features
                        if item["channel"] in line_channels
                    ],
                },
                "note": _ARTIFACT_NOTE,
            }
        )
    return evidence


def evaluate_candidate_artifact_evidence(
    snapshot: np.ndarray,
    context: dict[str, Any],
    onset_sec: float,
    duration_sec: float,
) -> dict[str, Any]:
    """Evaluate artifact evidence on a candidate time window only."""

    sfreq = float(context.get("sfreq", 0.0) or 0.0)
    n_times = int(snapshot.shape[1]) if snapshot.ndim == 2 else 0
    start = max(0, int(round(float(onset_sec) * sfreq))) if sfreq > 0 else 0
    stop = (
        min(n_times, int(round((float(onset_sec) + float(duration_sec)) * sfreq)))
        if sfreq > 0
        else 0
    )
    if stop <= start:
        return {
            "onsetSec": onset_sec,
            "durationSec": duration_sec,
            "evidence": [],
            "features": [],
        }
    window = snapshot[:, start:stop]
    features = extract_channel_features(window, context)
    return {
        "onsetSec": float(onset_sec),
        "durationSec": float(duration_sec),
        "evidence": detect_artifact_evidence(features, context),
        "features": features,
    }


def assess_low_voltage_eligibility(
    quality: dict[str, Any],
    low_channels: list[str],
    duration_sec: float,
    *,
    min_good_channels: int = LOW_VOLTAGE_MIN_GOOD_CHANNELS,
    min_good_fraction: float = LOW_VOLTAGE_MIN_GOOD_FRACTION,
    min_duration_sec: float = LOW_VOLTAGE_MIN_DURATION_SEC,
) -> dict[str, Any]:
    """Strict multi-channel quality gate for low-voltage/flat candidates."""

    channels = quality.get("channels", [])
    good_eeg = [
        item["channel"]
        for item in channels
        if item.get("status") == "good" and item.get("channel")
    ]
    low_requested = list(dict.fromkeys(str(name) for name in low_channels))
    usable = set(good_eeg)
    low_good = [name for name in good_eeg if name in set(low_requested)]
    excluded = [name for name in low_requested if name not in usable]
    reasons: list[str] = []
    if not good_eeg:
        reasons.append("no-good-channels")
    elif len(good_eeg) < min_good_channels:
        reasons.append("insufficient-good-channels")
    required = max(
        int(min_good_channels),
        int(math.ceil(len(good_eeg) * float(min_good_fraction))),
    )
    if len(low_good) < required:
        reasons.append("insufficient-low-voltage-channels")
    if float(duration_sec) < float(min_duration_sec):
        reasons.append("insufficient-duration")
    if excluded:
        reasons.append("non-good-channels-excluded")
    fatal = {
        "no-good-channels",
        "insufficient-good-channels",
        "insufficient-low-voltage-channels",
        "insufficient-duration",
    }
    return {
        "eligible": not any(reason in fatal for reason in reasons),
        "reasons": reasons,
        "usableChannels": good_eeg,
        "lowGoodChannels": low_good,
        "excludedChannels": excluded,
        "requiredChannelCount": required,
    }


def low_voltage_support_warnings(
    quality: dict[str, Any],
    *,
    min_good_channels: int = LOW_VOLTAGE_MIN_GOOD_CHANNELS,
) -> list[str]:
    """Report result-level quality warnings when low-voltage cannot be evaluated."""

    good_count = sum(
        1
        for item in quality.get("channels", [])
        if isinstance(item, dict) and item.get("status") == "good"
    )
    if good_count == 0:
        return ["low-voltage-flat: no good EEG channels"]
    if good_count < int(min_good_channels):
        return [
            f"low-voltage-flat: only {good_count} good EEG channel "
            f"(need at least {int(min_good_channels)})"
        ]
    return []
