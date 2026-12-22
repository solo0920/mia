"""Phase 1A 2.7 backend quality/features/artifact evidence tests."""

from __future__ import annotations

import math
import sys
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.quality import (  # noqa: E402
    assess_low_voltage_eligibility,
    build_channel_quality,
    detect_artifact_evidence,
    evaluate_candidate_artifact_evidence,
    extract_channel_features,
)


def make_context(
    names: list[str],
    *,
    sfreq: float = 256.0,
    types: list[str] | None = None,
    units: list[str] | None = None,
    gains: list[bool] | None = None,
) -> dict[str, Any]:
    channels = []
    for i, name in enumerate(names):
        channels.append(
            {
                "name": name,
                "type": types[i] if types else "eeg",
                "unit": units[i] if units else "µV",
                "scale": 1e6,
                "gainVerified": gains[i] if gains else True,
                "rawUnitCode": 107,
                "calibration": 1.0,
                "range": 1.0,
            }
        )
    return {
        "path": "/tmp/test.edf",
        "ext": ".edf",
        "sfreq": sfreq,
        "highpassHz": 0.5,
        "lowpassHz": 70.0,
        "notchHz": None,
        "reference": "raw",
        "channels": channels,
    }


def good_signal(n: int = 1024, sfreq: float = 256.0, amp: float = 20.0) -> np.ndarray:
    t = np.arange(n, dtype=np.float64) / sfreq
    return (amp * np.sin(2.0 * np.pi * 10.0 * t)).astype(np.float32)


def test_channel_quality_classifies_lead_off_saturation_warning_and_non_eeg() -> None:
    names = ["Good", "Good2", "LeadOff", "LowVar", "Saturated", "Eog", "BadGain", "BadUnit"]
    context = make_context(
        names,
        types=["eeg", "eeg", "eeg", "eeg", "eeg", "eog", "eeg", "eeg"],
        units=["µV", "µV", "µV", "µV", "µV", "µV", "µV", "a.u."],
        gains=[True, True, True, True, True, True, False, True],
    )
    n = 1024
    sfreq = 256.0
    t = np.arange(n) / sfreq
    snapshot = np.stack(
        [
            good_signal(n, sfreq),
            good_signal(n, sfreq, amp=15.0),
            np.zeros(n, dtype=np.float32),
            (0.05 * np.sin(2 * np.pi * 10 * t)).astype(np.float32),
            np.where(np.arange(n) % 2 == 0, 3000.0, -3000.0).astype(np.float32),
            good_signal(n, sfreq),
            good_signal(n, sfreq),
            good_signal(n, sfreq),
        ]
    )
    features = extract_channel_features(snapshot, context)
    assert len(features) == len(names)
    assert features[0]["peakToPeakUv"] > 30.0
    assert set(["rmsUv", "maxSlopeUvPerSample", "lowFrequencyRatio", "highFrequencyRatio", "lineNoiseRatio"]) <= set(features[0])
    quality = build_channel_quality(context, features)
    assert quality["settings"]["sfreq"] == sfreq
    assert quality["settings"]["reference"] == "raw"
    assert quality["settings"]["unit"] == "µV"
    by_name = {item["channel"]: item for item in quality["channels"]}
    assert by_name["Good"]["status"] == "good"
    assert by_name["Good2"]["status"] == "good"
    assert by_name["LeadOff"]["status"] == "bad"
    assert "lead-off" in by_name["LeadOff"]["reasons"]
    assert by_name["LowVar"]["status"] == "warning"
    assert "low-variance" in by_name["LowVar"]["reasons"]
    assert by_name["Saturated"]["status"] == "bad"
    assert "saturation-or-clipping" in by_name["Saturated"]["reasons"]
    assert by_name["Eog"]["status"] == "bad"
    assert "non-eeg-channel" in by_name["Eog"]["reasons"]
    assert by_name["BadGain"]["status"] == "bad"
    assert "gain-invalid" in by_name["BadGain"]["reasons"]
    assert by_name["BadUnit"]["status"] == "warning"
    assert "unit-unverified" in by_name["BadUnit"]["reasons"]

    low_sfreq_context = make_context(["Good"], sfreq=64.0)
    low_sfreq_snapshot = good_signal(256, sfreq=64.0)[None, :]
    low_features = extract_channel_features(low_sfreq_snapshot, low_sfreq_context)
    low_quality = build_channel_quality(low_sfreq_context, low_features)
    assert low_quality["channels"][0]["status"] == "warning"
    assert "low-sampling-rate" in low_quality["channels"][0]["reasons"]


def test_artifact_evidence_keeps_evidence_separate_from_classification() -> None:
    sfreq = 256.0
    n = 1024
    t = np.arange(n) / sfreq
    rng = np.random.default_rng(123)
    names = ["Fp1", "Muscle", "Pop", "Line", "Normal"]
    context = make_context(names, sfreq=sfreq)
    pop = good_signal(n, sfreq, amp=1.0).astype(np.float32)
    pop[200] = 500.0
    snapshot = np.stack(
        [
            (150.0 * np.sin(2 * np.pi * 2.0 * t)).astype(np.float32),
            (rng.normal(0.0, 20.0, n)).astype(np.float32),
            pop,
            (50.0 * np.sin(2 * np.pi * 50.0 * t)).astype(np.float32),
            good_signal(n, sfreq, amp=20.0),
        ]
    )
    features = extract_channel_features(snapshot, context)
    evidence = detect_artifact_evidence(features, context)
    by_tag = {item["tag"]: item for item in evidence}
    assert "eye_movement_like" in by_tag
    assert "Fp1" in by_tag["eye_movement_like"]["channels"]
    assert "muscle_like" in by_tag
    assert "Muscle" in by_tag["muscle_like"]["channels"]
    assert "electrode_pop_like" in by_tag
    assert "Pop" in by_tag["electrode_pop_like"]["channels"]
    assert "line_noise_like" in by_tag
    assert "Line" in by_tag["line_noise_like"]["channels"]
    for item in evidence:
        assert "非確定偽影分類" in item["note"]
        assert item["evidence"]["channels"]
    quality = build_channel_quality(context, features)
    quality_by_name = {item["channel"]: item for item in quality["channels"]}
    # Evidence does not silently become a definitive artifact classification.
    assert not any("artifact" in reason for reason in quality_by_name["Fp1"]["reasons"])
    assert "line-noise" in quality_by_name["Line"]["reasons"]
    assert "high-frequency-noise" in quality_by_name["Muscle"]["reasons"]

    # Candidate-window evidence: eye-like only in the first second window.
    eye_only = np.stack([good_signal(n, sfreq, amp=20.0) for _ in range(2)])
    eye_only[0, :256] = (150.0 * np.sin(2 * np.pi * 2.0 * np.arange(256) / sfreq)).astype(np.float32)
    ctx2 = make_context(["Fp1", "Cz"], sfreq=sfreq)
    first = evaluate_candidate_artifact_evidence(eye_only, ctx2, 0.0, 1.0)
    later = evaluate_candidate_artifact_evidence(eye_only, ctx2, 2.0, 1.0)
    assert any(item["tag"] == "eye_movement_like" for item in first["evidence"])
    assert not any(item["tag"] == "eye_movement_like" for item in later["evidence"])


def test_low_voltage_eligibility_requires_multiple_good_channels_and_duration() -> None:
    def quality_with(statuses: dict[str, str]) -> dict[str, Any]:
        return {
            "channels": [
                {
                    "channel": name,
                    "status": status,
                    "reasons": [] if status == "good" else ["lead-off" if status == "bad" else "low-variance"],
                }
                for name, status in statuses.items()
            ]
        }

    no_good = assess_low_voltage_eligibility(
        quality_with({"A": "bad", "B": "warning"}), ["A", "B"], 1.0
    )
    assert no_good["eligible"] is False
    assert "no-good-channels" in no_good["reasons"]

    only_one_good = assess_low_voltage_eligibility(
        quality_with({"A": "good", "B": "bad"}), ["A"], 1.0
    )
    assert only_one_good["eligible"] is False
    assert "insufficient-good-channels" in only_one_good["reasons"]

    multi_good = quality_with({"A": "good", "B": "good", "C": "warning", "D": "bad"})
    ok = assess_low_voltage_eligibility(multi_good, ["A", "B"], 1.0)
    assert ok["eligible"] is True
    assert ok["lowGoodChannels"] == ["A", "B"]
    assert ok["usableChannels"] == ["A", "B"]
    assert ok["requiredChannelCount"] == 2

    non_good_excluded = assess_low_voltage_eligibility(multi_good, ["A", "C", "D"], 1.0)
    assert non_good_excluded["eligible"] is False
    assert non_good_excluded["excludedChannels"] == ["C", "D"]
    assert "insufficient-low-voltage-channels" in non_good_excluded["reasons"]
    assert "non-good-channels-excluded" in non_good_excluded["reasons"]

    too_short = assess_low_voltage_eligibility(multi_good, ["A", "B"], 0.25)
    assert too_short["eligible"] is False
    assert "insufficient-duration" in too_short["reasons"]

    four_good = quality_with({"A": "good", "B": "good", "C": "good", "D": "good"})
    two_of_four = assess_low_voltage_eligibility(four_good, ["A", "B"], 1.0)
    assert two_of_four["eligible"] is True
    assert two_of_four["requiredChannelCount"] == 2
    one_of_four = assess_low_voltage_eligibility(four_good, ["A"], 1.0)
    assert one_of_four["eligible"] is False
