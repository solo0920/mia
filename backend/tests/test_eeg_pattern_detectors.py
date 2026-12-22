"""Phase 1A 2.9 remaining detector tests (backend-only)."""

from __future__ import annotations

import copy
import sys
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.contracts import (  # noqa: E402
    DETECTOR_VERSIONS,
    PATTERN_KINDS,
    pattern_parameters,
    pattern_parameters_hash,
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
    extract_channel_features,
    low_voltage_support_warnings,
)

REQUIRED_CANDIDATE_KEYS = {
    "id",
    "kind",
    "maturity",
    "onsetSec",
    "durationSec",
    "channels",
    "peakChannel",
    "peakTimeSec",
    "peakAmplitudeUv",
    "score",
    "features",
    "qualityWarnings",
    "artifactEvidence",
}


def make_context(names: list[str], *, sfreq: float = 160.0) -> dict[str, Any]:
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


def quality_for(snapshot: np.ndarray, context: dict[str, Any]) -> dict[str, Any]:
    features = extract_channel_features(snapshot, context)
    return build_channel_quality(context, features)


def sine(freq: float, amp: float, samples: int, sfreq: float, phase: float = 0.0) -> np.ndarray:
    t = np.arange(samples, dtype=np.float64) / sfreq
    return (amp * np.sin(2.0 * np.pi * freq * t + phase)).astype(np.float32)


def smooth_noise(
    channels: int,
    samples: int,
    *,
    seed: int = 17,
    scale: float = 4.0,
    kernel_size: int = 7,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    raw = rng.normal(0.0, 1.0, (channels, samples))
    kernel = np.ones(kernel_size) / kernel_size
    out = np.stack([np.convolve(row, kernel, mode="same") for row in raw]) * scale
    return out.astype(np.float32)


def add_triangle(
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
    snapshot[channel, start : start + width] += pulse.astype(np.float32)


def add_slow_wave(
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
    wave = amplitude * np.sin(2.0 * np.pi * 3.0 * t)
    snapshot[channel, start:stop] += wave.astype(np.float32)


def assert_group_contract(group: dict[str, Any], kind: str, maturity: str) -> None:
    assert group["kind"] == kind
    assert group["maturity"] == maturity
    assert set(group) == {
        "kind",
        "maturity",
        "totalCount",
        "returnedCount",
        "truncated",
        "candidates",
    }
    assert group["returnedCount"] == len(group["candidates"])
    assert group["truncated"] == (group["totalCount"] > group["returnedCount"])
    for candidate in group["candidates"]:
        assert REQUIRED_CANDIDATE_KEYS <= set(candidate)
        assert candidate["kind"] == kind
        assert candidate["maturity"] == maturity
        assert isinstance(candidate["id"], str) and candidate["id"].startswith(f"{kind}-")
        assert isinstance(candidate["channels"], list) and candidate["channels"]
        assert candidate["peakChannel"] in candidate["channels"]
        assert 0.0 <= candidate["score"] <= 1.0
        assert candidate["onsetSec"] >= 0.0
        assert candidate["durationSec"] >= 0.0
        assert (
            candidate["onsetSec"] - 1e-6
            <= candidate["peakTimeSec"]
            <= candidate["onsetSec"] + candidate["durationSec"] + 1e-6
        )
        assert isinstance(candidate["peakAmplitudeUv"], (int, float))
        assert isinstance(candidate["features"], dict)
        assert isinstance(candidate["qualityWarnings"], list)
        assert isinstance(candidate["artifactEvidence"], list)


def _focal_snapshot() -> tuple[np.ndarray, dict[str, Any], list[str]]:
    sfreq = 160.0
    names = ["C3", "C4", "P3", "P4"]
    context = make_context(names, sfreq=sfreq)
    samples = int(12 * sfreq)
    snapshot = np.stack(
        [sine(10.0, 15.0, samples, sfreq, phase=i * 0.4) for i in range(len(names))]
    )
    start = int(2.0 * sfreq)
    stop = int(6.0 * sfreq)
    t = np.arange(stop - start, dtype=np.float64) / sfreq
    snapshot[0, start:stop] = (30.0 * np.sin(2.0 * np.pi * 2.5 * t)).astype(np.float32)
    return snapshot, context, names


def test_focal_delta_positive_negative_and_channel_exclusions() -> None:
    snapshot, context, names = _focal_snapshot()
    quality = quality_for(snapshot, context)
    assert all(item["status"] == "good" for item in quality["channels"])

    group = detect_focal_delta(snapshot, context, quality)
    assert_group_contract(group, "focal_delta", "priority")
    assert group["totalCount"] >= 1
    assert group["returnedCount"] == 1
    assert group["truncated"] is False
    candidate = group["candidates"][0]
    assert candidate["channels"] == ["C3"]
    assert candidate["peakChannel"] == "C3"
    assert abs(candidate["onsetSec"] - 2.0) < 1e-6
    assert abs(candidate["durationSec"] - 4.0) < 1e-6
    assert candidate["features"]["deltaRatio"] >= 0.45
    assert candidate["features"]["peerAsymmetry"] >= 0.2
    assert candidate["features"]["epochCount"] == 2
    assert candidate["peakAmplitudeUv"] > 20.0

    # Generalized detector must not fire when only one of four channels is slow.
    generalized = detect_generalized_slow(snapshot, context, quality)
    assert_group_contract(generalized, "generalized_slow", "priority")
    assert generalized["totalCount"] == 0

    # Uniform background: no focal delta candidate.
    sfreq = 160.0
    samples = int(8 * sfreq)
    background = np.stack(
        [sine(10.0, 15.0, samples, sfreq, phase=i * 0.3) for i in range(len(names))]
    )
    background_quality = quality_for(background, context)
    assert detect_focal_delta(background, context, background_quality)["totalCount"] == 0

    # Bad channel excluded even though it contains delta activity.
    bad_quality = copy.deepcopy(quality)
    for item in bad_quality["channels"]:
        if item["channel"] == "C3":
            item["status"] = "bad"
            item["reasons"] = ["lead-off"]
    assert detect_focal_delta(snapshot, context, bad_quality)["totalCount"] == 0

    # Warning channel participates but is penalized and reported.
    warning_quality = copy.deepcopy(quality)
    for item in warning_quality["channels"]:
        if item["channel"] == "C3":
            item["status"] = "warning"
            item["reasons"] = ["high-frequency-noise"]
    warning_group = detect_focal_delta(snapshot, context, warning_quality)
    assert warning_group["returnedCount"] == 1
    warning_candidate = warning_group["candidates"][0]
    assert any("C3" in warning and "high-frequency-noise" in warning for warning in warning_candidate["qualityWarnings"])
    assert warning_candidate["score"] < candidate["score"]
    assert candidate["channels"] == ["C3"]


def test_generalized_slow_positive_negative_and_separation() -> None:
    sfreq = 160.0
    names = ["F3", "F4", "C3", "C4"]
    context = make_context(names, sfreq=sfreq)
    samples = int(12 * sfreq)
    snapshot = np.stack(
        [sine(10.0, 15.0, samples, sfreq, phase=i * 0.4) for i in range(len(names))]
    )
    start = int(2.0 * sfreq)
    stop = int(6.0 * sfreq)
    for index in range(len(names)):
        t = np.arange(stop - start, dtype=np.float64) / sfreq
        snapshot[index, start:stop] = (
            30.0 * np.sin(2.0 * np.pi * 2.5 * t + index * 0.2)
        ).astype(np.float32)
    quality = quality_for(snapshot, context)
    assert all(item["status"] == "good" for item in quality["channels"])

    group = detect_generalized_slow(snapshot, context, quality)
    assert_group_contract(group, "generalized_slow", "priority")
    assert group["totalCount"] >= 1
    candidate = group["candidates"][0]
    assert set(candidate["channels"]) == set(names)
    assert abs(candidate["onsetSec"] - 2.0) < 1e-6
    assert abs(candidate["durationSec"] - 4.0) < 1e-6
    assert candidate["features"]["channelCoverage"] == 1.0
    assert candidate["features"]["medianDeltaRatio"] >= 0.45
    assert candidate["peakAmplitudeUv"] > 20.0

    # All-channel slow activity is not also emitted as focal delta.
    focal = detect_focal_delta(snapshot, context, quality)
    assert focal["totalCount"] == 0

    # Uniform background does not trigger generalized slowing.
    uniform = np.stack(
        [sine(10.0, 15.0, samples, sfreq, phase=i * 0.4) for i in range(len(names))]
    )
    uniform_quality = quality_for(uniform, context)
    assert detect_generalized_slow(uniform, context, uniform_quality)["totalCount"] == 0


def test_low_voltage_flat_positive_negative_and_good_channel_gate() -> None:
    sfreq = 128.0
    names = ["A", "B", "C", "D"]
    context = make_context(names, sfreq=sfreq)
    samples = int(4 * sfreq)
    snapshot = np.stack(
        [
            sine(10.0, 2.0, samples, sfreq, phase=0.0),
            sine(10.0, 2.0, samples, sfreq, phase=0.2),
            sine(10.0, 20.0, samples, sfreq, phase=0.4),
            sine(10.0, 20.0, samples, sfreq, phase=0.6),
        ]
    )
    quality = quality_for(snapshot, context)
    assert all(item["status"] == "good" for item in quality["channels"])

    group = detect_low_voltage_flat(snapshot, context, quality)
    assert_group_contract(group, "low_voltage_flat", "priority")
    assert group["totalCount"] == 1
    candidate = group["candidates"][0]
    assert candidate["channels"] == ["A", "B"]
    assert candidate["onsetSec"] == 0.0
    assert abs(candidate["durationSec"] - 4.0) < 1e-6
    features = candidate["features"]
    assert features["meanRmsUv"] < 5.0
    assert features["rmsThresholdUv"] == 5.0
    assert features["windowSeconds"] == 0.5
    assert features["goodChannelCount"] == 4
    assert features["lowChannelCount"] == 2
    assert features["requiredChannelCount"] == 2
    assert features["unit"] == "µV"
    assert features["reference"] == "raw"
    assert features["highpassHz"] == 0.5
    assert features["lowpassHz"] == 70.0
    assert 0.0 < candidate["score"] <= 1.0

    # A bad lead-off channel pair cannot trigger low-voltage candidates.
    lead_off = np.stack(
        [
            np.zeros(samples, dtype=np.float32),
            np.zeros(samples, dtype=np.float32),
            sine(10.0, 20.0, samples, sfreq, phase=0.4),
            sine(10.0, 20.0, samples, sfreq, phase=0.6),
        ]
    )
    lead_off_quality = quality_for(lead_off, context)
    by_name = {item["channel"]: item for item in lead_off_quality["channels"]}
    assert by_name["A"]["status"] == "bad" and "lead-off" in by_name["A"]["reasons"]
    assert by_name["B"]["status"] == "bad" and "lead-off" in by_name["B"]["reasons"]
    assert detect_low_voltage_flat(lead_off, context, lead_off_quality)["totalCount"] == 0
    assert any("lead-off" in warning for warning in lead_off_quality["warnings"])

    # Only one good low-voltage channel is insufficient (requires multiple channels).
    one_low = np.stack(
        [
            sine(10.0, 2.0, samples, sfreq, phase=0.0),
            sine(10.0, 20.0, samples, sfreq, phase=0.2),
            sine(10.0, 20.0, samples, sfreq, phase=0.4),
            sine(10.0, 20.0, samples, sfreq, phase=0.6),
        ]
    )
    one_low_quality = quality_for(one_low, context)
    assert all(item["status"] == "good" for item in one_low_quality["channels"])
    assert detect_low_voltage_flat(one_low, context, one_low_quality)["totalCount"] == 0

    # Warning channels never count as low-voltage support even if low amplitude.
    warning_quality = copy.deepcopy(quality)
    for item in warning_quality["channels"]:
        if item["channel"] in ("A", "B"):
            item["status"] = "warning"
            item["reasons"] = ["low-variance"]
    assert detect_low_voltage_flat(snapshot, context, warning_quality)["totalCount"] == 0

    # No good channels produces result-level quality warnings.
    no_good = {
        "channels": [
            {"channel": "A", "status": "bad", "reasons": ["lead-off"]},
            {"channel": "B", "status": "warning", "reasons": ["line-noise"]},
        ]
    }
    assert low_voltage_support_warnings(no_good) == [
        "low-voltage-flat: no good EEG channels"
    ]
    single_good = {
        "channels": [
            {"channel": "A", "status": "good", "reasons": []},
            {"channel": "B", "status": "bad", "reasons": ["lead-off"]},
        ]
    }
    single_warnings = low_voltage_support_warnings(single_good)
    assert len(single_warnings) == 1
    assert "only 1 good EEG channel" in single_warnings[0]
    assert low_voltage_support_warnings(quality) == []


def _spike_wave_snapshot(
    *,
    channels: list[int],
    peak_times: list[float],
    with_slow_wave: bool = True,
    seed: int = 41,
) -> tuple[np.ndarray, dict[str, Any]]:
    names = ["F3", "F4", "C3", "C4"]
    sfreq = 160.0
    context = make_context(names, sfreq=sfreq)
    snapshot = smooth_noise(len(names), int(8 * sfreq), seed=seed, scale=3.0)
    for peak in peak_times:
        for channel in channels:
            add_triangle(snapshot, channel, peak - 0.025, 0.05, 150.0, sfreq)
            if with_slow_wave:
                add_slow_wave(snapshot, channel, peak + 0.09, 0.30, 30.0, sfreq)
    return snapshot, context


def test_spike_wave_3hz_positive_and_negative_structures() -> None:
    period = 1.0 / 3.0
    peak_times = [2.0, 2.0 + period, 2.0 + 2 * period, 2.0 + 3 * period]
    snapshot, context = _spike_wave_snapshot(
        channels=[0, 1, 2, 3], peak_times=peak_times
    )
    quality = quality_for(snapshot, context)
    group = detect_spike_wave_3hz(snapshot, context, quality)
    assert_group_contract(group, "spike_wave_3hz", "experimental")
    assert group["totalCount"] >= 1
    candidate = group["candidates"][0]
    assert candidate["maturity"] == "experimental"
    assert candidate["features"]["complexCount"] >= 3
    assert 2.5 <= candidate["features"]["observedFrequencyHz"] <= 4.0
    assert candidate["features"]["bilateralCandidate"] is True
    assert candidate["features"]["slowWaveSupportComplexes"] >= 1
    assert candidate["features"]["channelSupport"] >= 2
    assert {"F3", "F4"} <= set(candidate["channels"])
    assert abs(candidate["onsetSec"] - 2.0) < 0.2
    assert candidate["score"] >= 0.0

    # No slow wave after the spikes: not a spike-wave complex.
    no_slow_snapshot, no_slow_context = _spike_wave_snapshot(
        channels=[0, 1, 2, 3], peak_times=peak_times, with_slow_wave=False, seed=43
    )
    no_slow_quality = quality_for(no_slow_snapshot, no_slow_context)
    assert detect_spike_wave_3hz(no_slow_snapshot, no_slow_context, no_slow_quality)["totalCount"] == 0

    # Unilateral channels (odd last digit only) fail bilateral approximation.
    unilateral_snapshot, unilateral_context = _spike_wave_snapshot(
        channels=[0, 2], peak_times=peak_times, seed=45
    )
    unilateral_quality = quality_for(unilateral_snapshot, unilateral_context)
    assert (
        detect_spike_wave_3hz(
            unilateral_snapshot, unilateral_context, unilateral_quality
        )["totalCount"]
        == 0
    )

    # 2 Hz complexes are outside the 2.5–4 Hz repetition range/gap limits.
    two_hz = [2.0, 2.5, 3.0, 3.5]
    slow_snapshot, slow_context = _spike_wave_snapshot(
        channels=[0, 1, 2, 3], peak_times=two_hz, seed=47
    )
    slow_quality = quality_for(slow_snapshot, slow_context)
    assert detect_spike_wave_3hz(slow_snapshot, slow_context, slow_quality)["totalCount"] == 0


def test_burst_suppression_positive_and_negative_alternation() -> None:
    sfreq = 128.0
    names = ["F3", "F4", "C3", "C4"]
    context = make_context(names, sfreq=sfreq)
    samples = int(4 * sfreq)
    snapshot = np.zeros((len(names), samples), dtype=np.float32)
    segment = int(1.0 * sfreq)
    for channel in range(len(names)):
        for burst_start in (0, 2):
            start = int(burst_start * sfreq)
            stop = start + segment
            snapshot[channel, start:stop] = sine(
                8.0, 40.0, stop - start, sfreq, phase=channel * 0.2
            )
        for suppression_start in (1, 3):
            start = int(suppression_start * sfreq)
            stop = start + segment
            snapshot[channel, start:stop] = sine(
                8.0, 0.1, stop - start, sfreq, phase=channel * 0.2
            )
    quality = quality_for(snapshot, context)
    assert all(item["status"] == "good" for item in quality["channels"])

    group = detect_burst_suppression(snapshot, context, quality)
    assert_group_contract(group, "burst_suppression", "experimental")
    assert group["totalCount"] == 1
    candidate = group["candidates"][0]
    assert candidate["maturity"] == "experimental"
    assert abs(candidate["onsetSec"] - 0.0) < 1e-6
    assert abs(candidate["durationSec"] - 4.0) < 1e-6
    assert set(candidate["channels"]) == set(names)
    features = candidate["features"]
    assert features["burstCount"] == 2
    assert features["suppressionCount"] == 2
    assert abs(features["suppressionRatio"] - 0.5) < 1e-6
    assert features["burstPeakRmsUv"] >= 20.0
    assert features["suppressionMeanRmsUv"] <= 5.0
    assert features["burstThresholdRmsUv"] == 20.0
    assert features["suppressionThresholdRmsUv"] == 5.0
    assert features["frameSeconds"] == 0.5
    assert 0.0 < candidate["score"] <= 1.0

    # Continuous low-amplitude activity has no bursts.
    low_only = np.stack(
        [sine(8.0, 0.2, int(2 * sfreq), sfreq, phase=i * 0.2) for i in range(len(names))]
    )
    low_quality = quality_for(low_only, context)
    assert detect_burst_suppression(low_only, context, low_quality)["totalCount"] == 0

    # Continuous high-amplitude activity has no suppressions.
    high_only = np.stack(
        [sine(8.0, 40.0, int(2 * sfreq), sfreq, phase=i * 0.2) for i in range(len(names))]
    )
    high_quality = quality_for(high_only, context)
    assert detect_burst_suppression(high_only, context, high_quality)["totalCount"] == 0

    # A single burst followed by suppression is not an alternating episode.
    one_burst = np.zeros((len(names), int(2 * sfreq)), dtype=np.float32)
    for channel in range(len(names)):
        one_burst[channel, :segment] = sine(
            8.0, 40.0, segment, sfreq, phase=channel * 0.2
        )
        one_burst[channel, segment:] = sine(
            8.0, 0.1, segment, sfreq, phase=channel * 0.2
        )
    one_burst_quality = quality_for(one_burst, context)
    assert detect_burst_suppression(one_burst, context, one_burst_quality)["totalCount"] == 0


def test_detector_versions_and_parameters_are_exposed() -> None:
    assert set(DETECTOR_VERSIONS) == {kind for kind, _ in PATTERN_KINDS}
    assert all(version != "0.0.0-placeholder" for version in DETECTOR_VERSIONS.values())
    parameters = pattern_parameters({"topN": 50, "blockChannels": 2})
    assert parameters["topN"] == 50
    assert set(parameters["detectors"]) == {kind for kind, _ in PATTERN_KINDS}
    assert parameters["detectors"]["spike_sharp"]["spikeDurationMs"] == [20.0, 70.0]
    assert parameters["detectors"]["focal_delta"]["bandHz"] == [0.5, 4.0]
    assert parameters["detectors"]["generalized_slow"]["channelFractionThreshold"] == 0.5
    assert parameters["detectors"]["low_voltage_flat"]["rmsThresholdUv"] == 5.0
    assert parameters["detectors"]["spike_wave_3hz"]["frequencyRangeHz"] == [2.5, 4.0]
    assert parameters["detectors"]["burst_suppression"]["burstMinRmsUv"] == 20.0
    assert parameters["detectors"]["burst_suppression"]["suppressionMaxRmsUv"] == 5.0
    assert parameters["quality"]["lowVoltageMinGoodChannels"] == 2
    assert len(pattern_parameters_hash(parameters)) == 64
