"""Phase 2 5.5 montage/reference/spatial grouping, artifact strengthening and triphasic backlog tests."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns import spatial  # noqa: E402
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
    ARTIFACT_SCORE_PENALTIES,
    artifact_score_penalty,
    build_channel_quality,
    detect_artifact_evidence,
    extract_channel_features,
)
from backend.eeg_patterns.spike_sharp import detect_spike_sharp  # noqa: E402

SFREQ = 160.0


def make_context(
    names: list[str],
    *,
    reference: Any = "raw",
    reference_electrode: str | None = None,
    montage: Any = None,
    sfreq: float = SFREQ,
) -> dict[str, Any]:
    return {
        "sfreq": sfreq,
        "highpassHz": 0.5,
        "lowpassHz": 70.0,
        "notchHz": None,
        "reference": reference,
        "referenceElectrode": reference_electrode,
        "montage": montage,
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


def sine(freq: float, amp: float, samples: int, sfreq: float = SFREQ, phase: float = 0.0) -> np.ndarray:
    t = np.arange(samples, dtype=np.float64) / sfreq
    return (amp * np.sin(2.0 * np.pi * freq * t + phase)).astype(np.float32)


def smooth_noise(channels: int, samples: int, *, seed: int = 23, scale: float = 4.0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    raw = rng.normal(0.0, 1.0, (channels, samples))
    kernel = np.ones(7) / 7
    return (np.stack([np.convolve(row, kernel, mode="same") for row in raw]) * scale).astype(np.float32)


def add_triangle(
    snapshot: np.ndarray,
    channel: int,
    onset_sec: float,
    width_sec: float,
    amplitude: float,
    sfreq: float = SFREQ,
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


def test_spatial_grouping_montage_and_reference_resolution() -> None:
    standard = make_context(
        ["Fp1", "Fp2", "F3", "F4", "C3", "C4", "P3", "P4", "O1", "O2", "Cz"],
        reference="average",
        montage={"name": "standard_10_20", "channelCount": 11},
    )
    ctx = spatial.build_spatial_context(standard)
    assert ctx["rulesVersion"] == spatial.SPATIAL_RULES_VERSION
    assert ctx["montage"]["name"] == "standard_10_20"
    assert ctx["montage"]["source"] == "provided"
    assert ctx["reference"]["type"] == "average"
    assert ctx["reference"]["label"] == "average"
    assert ctx["channels"]["Fp1"]["region"] == "frontal_pole"
    assert ctx["channels"]["Fp1"]["hemisphere"] == "left"
    assert ctx["channels"]["Fp2"]["hemisphere"] == "right"
    assert ctx["channels"]["Cz"]["hemisphere"] == "midline"
    assert ctx["channels"]["O1"]["region"] == "occipital"
    assert ctx["channels"]["O1"]["anteriorPosterior"] == "posterior"
    assert "left_frontal" in ctx["groups"]
    assert "right_frontal" in ctx["groups"]
    assert ctx["bilateralPairs"]
    assert spatial.has_bilateral_support(["F3", "F4"], ctx) is True
    assert spatial.has_bilateral_support(["F3", "C3"], ctx) is False

    bipolar = spatial.build_spatial_context(
        make_context(["Fp1-F3", "F3-C3", "C3-P3", "Fp2-F4", "F4-C4"])
    )
    assert bipolar["montage"]["name"] == "bipolar-inferred"
    assert bipolar["montage"]["type"] == "bipolar"
    assert bipolar["montage"]["source"] == "channel-name-inferred"
    assert bipolar["reference"]["type"] == "bipolar"
    assert bipolar["channels"]["Fp1-F3"]["bipolar"] is True
    assert bipolar["channels"]["Fp1-F3"]["electrode"] == "Fp1"
    assert bipolar["channels"]["Fp1-F3"]["referenceElectrode"] == "F3"

    referential = spatial.build_spatial_context(
        make_context(["F3", "F4", "C3", "C4"], reference="Cz")
    )
    assert referential["reference"]["type"] == "referential"
    assert referential["reference"]["electrode"] == "Cz"
    assert referential["reference"]["label"] == "Cz"

    linked = spatial.build_spatial_context(
        make_context(["F3", "F4"], reference="linked-ear")
    )
    assert linked["reference"]["type"] == "linked_reference"

    fallback = spatial.build_spatial_context(make_context(["A", "B", "C", "D"]))
    assert fallback["montage"]["name"] == "unknown"
    assert fallback["reference"]["type"] == "raw"
    assert all(item["electrodeKnown"] is False for item in fallback["channels"].values())
    assert fallback["groups"].get("other") == ["A", "B", "C", "D"]


def test_quality_and_detector_features_record_montage_reference_and_spatial_groups() -> None:
    names = ["F3", "F4", "C3", "C4"]
    context = make_context(
        names,
        reference="average",
        montage={"name": "standard_10_20", "channelCount": 4},
    )
    sfreq = 128.0
    samples = int(4 * sfreq)
    snapshot = np.stack(
        [sine(2.5, 2.0, samples, sfreq, phase=i * 0.2) for i in range(len(names))]
    )
    quality = quality_for(snapshot, context)
    assert quality["settings"]["reference"] == "average"
    assert quality["settings"]["referenceType"] == "average"
    assert quality["settings"]["montage"] == "standard_10_20"
    assert quality["settings"]["montageSource"] == "provided"
    assert quality["settings"]["spatialRulesVersion"] == spatial.SPATIAL_RULES_VERSION
    for item in quality["channels"]:
        assert item["spatial"]["electrodeKnown"] is True
        assert item["spatial"]["region"] in ("frontal", "central")
        assert "electrode" in item["spatial"] and "hemisphere" in item["spatial"]

    low_voltage = detect_low_voltage_flat(snapshot, context, quality)
    assert low_voltage["totalCount"] >= 1
    features = low_voltage["candidates"][0]["features"]
    assert features["reference"] == "average"
    assert features["referenceType"] == "average"
    assert features["montage"] == "standard_10_20"
    assert "left_central" in features["spatialGroups"]
    assert "right_frontal" in features["spatialGroups"]

    burst_context = make_context(
        names,
        reference="linked-ear",
        montage="custom-bipolar-montage",
    )
    segment = int(1.0 * sfreq)
    burst_samples = int(4 * sfreq)
    burst_snapshot = np.zeros((len(names), burst_samples), dtype=np.float32)
    for channel in range(len(names)):
        for start_sec in (0, 2):
            start = int(start_sec * sfreq)
            burst_snapshot[channel, start : start + segment] = sine(
                8.0, 40.0, segment, sfreq, phase=channel * 0.2
            )
        for start_sec in (1, 3):
            start = int(start_sec * sfreq)
            burst_snapshot[channel, start : start + segment] = sine(
                8.0, 0.1, segment, sfreq, phase=channel * 0.2
            )
    burst_quality = quality_for(burst_snapshot, burst_context)
    burst = detect_burst_suppression(burst_snapshot, burst_context, burst_quality)
    assert burst["totalCount"] == 1
    burst_features = burst["candidates"][0]["features"]
    assert burst_features["reference"] == "linked-ear"
    assert burst_features["montage"] == "custom-bipolar-montage"
    assert set(burst_features["spatialGroups"]) == {
        "left_central",
        "right_central",
        "left_frontal",
        "right_frontal",
    }

    params = pattern_parameters({"profile": "balanced"})
    assert params["spatial"]["rulesVersion"] == spatial.SPATIAL_RULES_VERSION
    assert params["spatial"]["reReferenceApplied"] is False
    assert params["spatial"]["triphasicWaveDetector"] == "backlog"
    assert "eye_movement_like" in params["quality"]["artifactScorePenalties"]
    assert params["quality"]["maxArtifactPenalty"] == 0.3
    assert len(pattern_parameters_hash(params)) == 64


def test_artifact_evidence_uses_spatial_preference_and_penalizes_without_deleting() -> None:
    sfreq = 160.0
    samples = int(4 * sfreq)
    names = ["Fp1", "O1"]
    context = make_context(names, sfreq=sfreq)
    snapshot = np.stack(
        [
            (150.0 * np.sin(2.0 * np.pi * 2.0 * np.arange(samples) / sfreq)).astype(np.float32),
            (150.0 * np.sin(2.0 * np.pi * 2.0 * np.arange(samples) / sfreq)).astype(np.float32),
        ]
    )
    features = extract_channel_features(snapshot, context)
    evidence = detect_artifact_evidence(features, context)
    eye = next((item for item in evidence if item["tag"] == "eye_movement_like"), None)
    assert eye is not None
    assert "Fp1" in eye["channels"]
    assert "O1" not in eye["channels"]
    assert eye["evidence"]["spatial"]["regions"] == ["frontal_pole"]
    assert eye["evidence"]["spatial"]["reference"] == "raw"
    assert eye["evidence"]["spatial"]["montage"] == "standard-10-20-labels"

    occipital_context = make_context(["O1", "O2"], sfreq=sfreq)
    occipital_snapshot = np.stack(
        [
            (150.0 * np.sin(2.0 * np.pi * 2.0 * np.arange(samples) / sfreq)).astype(np.float32),
            (150.0 * np.sin(2.0 * np.pi * 2.0 * np.arange(samples) / sfreq)).astype(np.float32),
        ]
    )
    occipital_features = extract_channel_features(occipital_snapshot, occipital_context)
    occipital_evidence = detect_artifact_evidence(occipital_features, occipital_context)
    assert not any(item["tag"] == "eye_movement_like" for item in occipital_evidence)

    # Evidence only lowers candidate score and remains visible; it never deletes the candidate.
    names = ["F3", "F4"]
    context = make_context(names, sfreq=sfreq)
    spike_snapshot = smooth_noise(len(names), int(6 * sfreq), seed=53, scale=3.0)
    add_triangle(spike_snapshot, 0, 2.0, 0.04, 100.0)
    add_triangle(spike_snapshot, 1, 2.0, 0.04, 95.0)
    spike_quality = quality_for(spike_snapshot, context)
    plain = detect_spike_sharp(spike_snapshot, context, spike_quality, top_n=50)
    evidence_input = [
        {
            "tag": "eye_movement_like",
            "channels": ["F3", "F4"],
            "evidence": {"spatial": {"bilateral": True}},
            "note": "僅為樣態證據，非確定偽影分類；需人工判讀",
        }
    ]
    penalized = detect_spike_sharp(
        spike_snapshot,
        context,
        spike_quality,
        artifact_evidence=evidence_input,
        top_n=50,
    )
    assert plain["totalCount"] == penalized["totalCount"] == 1
    plain_candidate = plain["candidates"][0]
    penalized_candidate = penalized["candidates"][0]
    assert penalized_candidate["artifactEvidence"] == ["eye_movement_like"]
    assert penalized_candidate["features"]["artifactPenalty"] == ARTIFACT_SCORE_PENALTIES[
        "eye_movement_like"
    ]
    assert penalized_candidate["score"] < plain_candidate["score"]
    assert artifact_score_penalty(["eye_movement_like", "muscle_like"]) == 0.18
    assert artifact_score_penalty(["eye_movement_like"] * 10) == 0.10
    assert artifact_score_penalty(
        ["eye_movement_like", "muscle_like", "electrode_pop_like", "line_noise_like"]
    ) == 0.3


def test_spike_wave_uses_spatial_bilateral_groups_in_bipolar_montage() -> None:
    names = ["Fp1-F3", "Fp2-F4", "C3-P3", "C4-P4"]
    context = make_context(
        names,
        reference="bipolar",
        montage={"name": "longitudinal_bipolar", "channelCount": 4},
    )
    sfreq = 160.0
    snapshot = smooth_noise(len(names), int(8 * sfreq), seed=61, scale=3.0)
    period = 1.0 / 3.0
    for peak in (2.0, 2.0 + period, 2.0 + 2 * period):
        for channel in range(len(names)):
            add_triangle(snapshot, channel, peak - 0.025, 0.05, 150.0, sfreq)
            start = int(round((peak + 0.09) * sfreq))
            stop = min(snapshot.shape[1], int(round((peak + 0.39) * sfreq)))
            t = np.arange(stop - start, dtype=np.float64) / sfreq
            snapshot[channel, start:stop] += (30.0 * np.sin(2.0 * np.pi * 3.0 * t)).astype(
                np.float32
            )
    quality = quality_for(snapshot, context)
    group = detect_spike_wave_3hz(snapshot, context, quality)
    assert group["totalCount"] >= 1
    candidate = group["candidates"][0]
    assert candidate["features"]["bilateralCandidate"] is True
    assert candidate["features"]["reference"] == "bipolar"
    assert candidate["features"]["montage"] == "longitudinal_bipolar"
    assert candidate["features"]["spatialGroups"]
    assert set(candidate["channels"]) <= set(names)


def test_triphasic_wave_scenario_remains_backlog_and_never_exposed_in_first_version_contract() -> None:
    assert "triphasic_wave" not in [kind for kind, _ in PATTERN_KINDS]
    assert "triphasic_wave" not in DETECTOR_VERSIONS
    assert spatial.spatial_parameters()["triphasicWaveDetector"] == "backlog"

    # Synthetic triphasic-like 1.5 Hz waveform is a synthetic scenario only; the
    # first-version six detectors must not emit a triphasic kind or group.
    names = ["F3", "F4", "C3", "C4"]
    context = make_context(
        names,
        reference="average",
        montage={"name": "standard_10_20", "channelCount": 4},
    )
    sfreq = 128.0
    samples = int(6 * sfreq)
    t = np.arange(samples, dtype=np.float64) / sfreq
    wave = (
        60.0 * np.sin(2.0 * np.pi * 1.5 * t)
        + 25.0 * np.sin(2.0 * np.pi * 3.0 * t + 0.4)
    ).astype(np.float32)
    snapshot = np.stack([wave + smooth_noise(1, samples, seed=71 + i, scale=1.0)[0] for i in range(4)])
    quality = quality_for(snapshot, context)
    artifact = detect_artifact_evidence(extract_channel_features(snapshot, context), context)
    groups = [
        detect_spike_sharp(snapshot, context, quality, artifact_evidence=artifact, top_n=50),
        detect_focal_delta(snapshot, context, quality, artifact_evidence=artifact, top_n=50),
        detect_generalized_slow(snapshot, context, quality, artifact_evidence=artifact, top_n=50),
        detect_low_voltage_flat(snapshot, context, quality, artifact_evidence=artifact, top_n=50),
        detect_spike_wave_3hz(snapshot, context, quality, artifact_evidence=artifact, top_n=50),
        detect_burst_suppression(snapshot, context, quality, artifact_evidence=artifact, top_n=50),
    ]
    kinds = {group["kind"] for group in groups}
    assert kinds == {
        "spike_sharp",
        "focal_delta",
        "generalized_slow",
        "low_voltage_flat",
        "spike_wave_3hz",
        "burst_suppression",
    }
    assert "triphasic_wave" not in kinds
    backlog = (ROOT / "docs" / "eeg-pattern-research-validation-backlog.md").read_text(
        encoding="utf-8"
    )
    assert "三相波" in backlog
    assert "triphasic_wave" in backlog
    assert "未取得" in backlog
