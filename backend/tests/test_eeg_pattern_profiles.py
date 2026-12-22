"""Phase 2 5.4 sensitivity profiles, threshold/NMS tuning and traceability tests."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.contracts import (  # noqa: E402
    DETECTOR_VERSIONS,
    pattern_parameters,
    pattern_parameters_hash,
)
from backend.eeg_patterns.profiles import (  # noqa: E402
    DEFAULT_PROFILE,
    DEFAULT_SENSITIVITY,
    MAX_SENSITIVITY,
    MIN_SENSITIVITY,
    PROFILE_DEFINITIONS,
    PROFILE_VERSION,
    effective_nms_parameters,
    normalize_profile,
    normalize_sensitivity,
    profile_catalog,
    resolve_profile,
)
from backend.eeg_patterns.quality import (  # noqa: E402
    build_channel_quality,
    extract_channel_features,
)
from backend.eeg_patterns.ranking import dedupe_and_rank_group  # noqa: E402
from backend.eeg_patterns.spike_sharp import detect_spike_sharp  # noqa: E402

SFREQ = 160.0


def make_context(names: list[str]) -> dict[str, Any]:
    return {
        "sfreq": SFREQ,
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


def smooth_noise(channels: int, samples: int, *, seed: int, scale: float) -> np.ndarray:
    rng = np.random.default_rng(seed)
    raw = rng.normal(0.0, 1.0, (channels, samples))
    kernel = np.ones(7) / 7
    out = np.stack([np.convolve(row, kernel, mode="same") for row in raw]) * scale
    return out.astype(np.float32)


def add_triangle(
    snapshot: np.ndarray,
    channel: int,
    onset_sec: float,
    width_sec: float,
    amplitude: float,
) -> None:
    start = int(round(onset_sec * SFREQ))
    width = max(4, int(round(width_sec * SFREQ)))
    up = max(2, width // 2)
    down = width - up
    pulse = np.concatenate(
        [
            np.linspace(0.0, amplitude, up, endpoint=False),
            np.linspace(amplitude, 0.0, down),
        ]
    )
    snapshot[channel, start : start + width] += pulse.astype(np.float32)


def quality_for(snapshot: np.ndarray, context: dict[str, Any]) -> dict[str, Any]:
    return build_channel_quality(context, extract_channel_features(snapshot, context))


def test_profiles_and_sensitivity_are_normalized_and_documented() -> None:
    assert normalize_profile(None) == DEFAULT_PROFILE == "balanced"
    assert normalize_profile("high_specificity") == "high_specificity"
    assert normalize_profile("high_sensitivity") == "high_sensitivity"
    with pytest.raises(ValueError):
        normalize_profile("ultra")
    assert normalize_sensitivity(None) == DEFAULT_SENSITIVITY == 1.0
    assert normalize_sensitivity(1.25) == 1.25
    assert normalize_sensitivity(MIN_SENSITIVITY) == MIN_SENSITIVITY
    assert normalize_sensitivity(MAX_SENSITIVITY) == MAX_SENSITIVITY
    for bad in (0.49, 1.51, float("nan"), float("inf"), True, "1.0"):
        with pytest.raises(ValueError):
            normalize_sensitivity(bad)

    catalog = profile_catalog()
    assert [item["profile"] for item in catalog] == [
        "high_specificity",
        "balanced",
        "high_sensitivity",
    ]
    assert all(item["label"] and item["description"] for item in catalog)
    assert set(PROFILE_DEFINITIONS) == {"high_specificity", "balanced", "high_sensitivity"}

    balanced = resolve_profile()
    assert balanced["profile"] == "balanced"
    assert balanced["sensitivity"] == 1.0
    assert balanced["profileVersion"] == PROFILE_VERSION
    assert balanced["thresholdScale"] == 1.0
    assert balanced["nms"]["pointLikeMaxOnsetDiffSec"] == 0.1
    assert balanced["nms"]["timeOverlapRatio"] == 0.5
    assert balanced["nms"]["channelOverlapRatio"] == 0.5
    assert balanced["nms"]["pointLikeKinds"] == ["spike_sharp"]
    assert len(balanced["nms"]["intervalLikeKinds"]) == 5

    sensitive = resolve_profile("high_sensitivity")
    assert sensitive["thresholdScale"] == 0.8
    assert sensitive["nms"]["pointLikeMaxOnsetDiffSec"] == 0.08
    assert sensitive["nms"]["timeOverlapRatio"] == 0.55
    assert sensitive["nms"]["channelOverlapRatio"] == 0.55

    specific = resolve_profile("high_specificity")
    assert specific["thresholdScale"] == 1.25
    assert specific["nms"]["pointLikeMaxOnsetDiffSec"] == 0.12
    assert specific["nms"]["timeOverlapRatio"] == 0.45
    assert specific["nms"]["channelOverlapRatio"] == 0.45

    tuned = resolve_profile("balanced", 1.25)
    assert tuned["sensitivity"] == 1.25
    assert tuned["thresholdScale"] == 0.8
    assert tuned["nms"]["pointLikeMaxOnsetDiffSec"] == 0.095
    assert tuned["nms"]["timeOverlapRatio"] == 0.525
    assert tuned["nms"]["channelOverlapRatio"] == 0.525
    assert effective_nms_parameters() == balanced["nms"]


def test_parameters_include_profile_sensitivity_effective_thresholds_and_hash() -> None:
    assert set(DETECTOR_VERSIONS) == {
        "spike_sharp",
        "focal_delta",
        "generalized_slow",
        "low_voltage_flat",
        "spike_wave_3hz",
        "burst_suppression",
    }
    base = pattern_parameters({"topN": 50, "blockChannels": 2})
    assert base["profile"] == "balanced"
    assert base["sensitivity"] == 1.0
    assert base["profileVersion"] == PROFILE_VERSION
    assert base["thresholdScale"] == 1.0
    assert base["detectors"]["spike_sharp"]["minAmplitudeUv"] == 20.0
    assert base["detectors"]["spike_sharp"]["kSigma"] == 6.0
    assert base["detectors"]["focal_delta"]["deltaRatioThreshold"] == 0.45
    assert base["detectors"]["focal_delta"]["peerAsymmetryMargin"] == 0.2
    assert base["detectors"]["generalized_slow"]["deltaRatioThreshold"] == 0.45
    assert base["detectors"]["low_voltage_flat"]["rmsThresholdUv"] == 5.0
    assert base["detectors"]["spike_wave_3hz"]["slowWaveMinUv"] == 15.0
    assert base["detectors"]["burst_suppression"]["burstMinRmsUv"] == 20.0
    assert base["detectors"]["burst_suppression"]["suppressionMaxRmsUv"] == 5.0
    assert base["nms"]["timeOverlapRatio"] == 0.5
    base_hash = pattern_parameters_hash(base)
    assert len(base_hash) == 64

    specific = pattern_parameters(
        {"topN": 50, "blockChannels": 2, "profile": "high_specificity", "sensitivity": 1.0}
    )
    assert specific["profile"] == "high_specificity"
    assert specific["thresholdScale"] == 1.25
    assert specific["detectors"]["spike_sharp"]["minAmplitudeUv"] == 25.0
    assert specific["detectors"]["spike_sharp"]["kSigma"] == 7.5
    assert specific["detectors"]["spike_sharp"]["minSlopeSigmaFactor"] == 1.25
    assert specific["detectors"]["focal_delta"]["deltaRatioThreshold"] == 0.5625
    assert specific["detectors"]["focal_delta"]["peerAsymmetryMargin"] == 0.25
    assert specific["detectors"]["generalized_slow"]["deltaRatioThreshold"] == 0.5625
    assert specific["detectors"]["low_voltage_flat"]["rmsThresholdUv"] == 6.25
    assert specific["detectors"]["spike_wave_3hz"]["slowWaveMinUv"] == 18.75
    assert specific["detectors"]["burst_suppression"]["burstMinRmsUv"] == 25.0
    assert specific["detectors"]["burst_suppression"]["suppressionMaxRmsUv"] == 4.0
    assert specific["nms"]["pointLikeMaxOnsetDiffSec"] == 0.12
    assert specific["nms"]["timeOverlapRatio"] == 0.45
    assert specific["nms"]["channelOverlapRatio"] == 0.45
    specific_hash = pattern_parameters_hash(specific)
    assert specific_hash != base_hash

    sensitive = pattern_parameters(
        {"topN": 50, "blockChannels": 2, "profile": "high_sensitivity", "sensitivity": 1.0}
    )
    assert sensitive["profile"] == "high_sensitivity"
    assert sensitive["thresholdScale"] == 0.8
    assert sensitive["detectors"]["spike_sharp"]["minAmplitudeUv"] == 16.0
    assert sensitive["detectors"]["spike_sharp"]["kSigma"] == 4.8
    assert sensitive["detectors"]["focal_delta"]["deltaRatioThreshold"] == 0.36
    assert sensitive["detectors"]["focal_delta"]["peerAsymmetryMargin"] == 0.16
    assert sensitive["detectors"]["generalized_slow"]["deltaRatioThreshold"] == 0.36
    assert sensitive["detectors"]["low_voltage_flat"]["rmsThresholdUv"] == 4.0
    assert sensitive["detectors"]["spike_wave_3hz"]["slowWaveMinUv"] == 12.0
    assert sensitive["detectors"]["burst_suppression"]["burstMinRmsUv"] == 16.0
    assert sensitive["detectors"]["burst_suppression"]["suppressionMaxRmsUv"] == 6.25
    assert sensitive["nms"]["pointLikeMaxOnsetDiffSec"] == 0.08
    assert sensitive["nms"]["timeOverlapRatio"] == 0.55
    assert sensitive["nms"]["channelOverlapRatio"] == 0.55
    sensitive_hash = pattern_parameters_hash(sensitive)
    assert sensitive_hash != base_hash
    assert sensitive_hash != specific_hash

    tuned = pattern_parameters(
        {"topN": 50, "blockChannels": 2, "profile": "balanced", "sensitivity": 1.25}
    )
    assert tuned["profile"] == "balanced"
    assert tuned["sensitivity"] == 1.25
    assert tuned["thresholdScale"] == 0.8
    assert tuned["detectors"]["spike_sharp"]["minAmplitudeUv"] == 16.0
    assert tuned["nms"]["pointLikeMaxOnsetDiffSec"] == 0.095
    assert tuned["nms"]["timeOverlapRatio"] == 0.525
    assert tuned["nms"]["channelOverlapRatio"] == 0.525
    assert pattern_parameters_hash(tuned) not in {base_hash, specific_hash, sensitive_hash}
    assert pattern_parameters_hash(tuned) == pattern_parameters_hash(tuned)


def test_profile_thresholds_change_detector_candidates() -> None:
    names = ["C3", "C4"]
    context = make_context(names)
    snapshot = smooth_noise(len(names), int(6 * SFREQ), seed=41, scale=0.8)
    add_triangle(snapshot, 0, 2.0, 0.04, 22.0)
    add_triangle(snapshot, 1, 2.0, 0.04, 22.0)
    quality = quality_for(snapshot, context)

    sensitive_params = pattern_parameters(
        {"profile": "high_sensitivity", "sensitivity": 1.0}
    )["detectors"]["spike_sharp"]
    specific_params = pattern_parameters(
        {"profile": "high_specificity", "sensitivity": 1.0}
    )["detectors"]["spike_sharp"]
    assert specific_params["minAmplitudeUv"] > sensitive_params["minAmplitudeUv"]

    sensitive_group = detect_spike_sharp(
        snapshot, context, quality, thresholds=sensitive_params, top_n=50
    )
    specific_group = detect_spike_sharp(
        snapshot, context, quality, thresholds=specific_params, top_n=50
    )
    assert sensitive_group["totalCount"] >= 1
    assert specific_group["totalCount"] < sensitive_group["totalCount"]


def test_profile_nms_parameters_change_spike_merge_behavior() -> None:
    def candidate(
        onset: float, score: float, channels: list[str], peak: str
    ) -> dict[str, Any]:
        return {
            "id": "",
            "kind": "spike_sharp",
            "maturity": "priority",
            "onsetSec": onset,
            "durationSec": 0.05,
            "channels": channels,
            "peakChannel": peak,
            "peakTimeSec": onset + 0.01,
            "peakAmplitudeUv": 50.0,
            "score": score,
            "features": {"subtype": "spike"},
            "qualityWarnings": [],
            "artifactEvidence": [],
        }

    group = {
        "kind": "spike_sharp",
        "maturity": "priority",
        "candidates": [
            candidate(1.0, 0.9, ["F3", "C3"], "F3"),
            # 0.09 s apart (within balanced 0.10/specific 0.12, outside sensitive 0.08)
            # with channel overlap 0.5 (meets balanced 0.5, below sensitive 0.55).
            candidate(1.09, 0.7, ["C3", "P3"], "P3"),
        ],
    }
    balanced_nms = pattern_parameters({"profile": "balanced"})["nms"]
    sensitive_nms = pattern_parameters({"profile": "high_sensitivity"})["nms"]
    specific_nms = pattern_parameters({"profile": "high_specificity"})["nms"]

    balanced = dedupe_and_rank_group(group, top_n=50, nms_params=balanced_nms)
    sensitive = dedupe_and_rank_group(group, top_n=50, nms_params=sensitive_nms)
    specific = dedupe_and_rank_group(group, top_n=50, nms_params=specific_nms)
    assert balanced["totalCount"] == 1
    assert specific["totalCount"] == 1
    assert sensitive["totalCount"] == 2

    # Sensitivity override changes NMS thresholds and therefore dedupe behavior.
    tuned_nms = pattern_parameters({"sensitivity": 1.25})["nms"]
    assert tuned_nms["pointLikeMaxOnsetDiffSec"] == 0.095
    assert tuned_nms["channelOverlapRatio"] == 0.525
    assert dedupe_and_rank_group(group, top_n=50, nms_params=tuned_nms)["totalCount"] == 2
