"""Phase 1A 2.8 first detector (spike / sharp wave) tests."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.quality import (  # noqa: E402
    build_channel_quality,
    extract_channel_features,
)
from backend.eeg_patterns.spike_sharp import detect_spike_sharp  # noqa: E402

SFREQ = 160.0


def make_context(names: list[str], sfreq: float = SFREQ) -> dict[str, Any]:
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


def smooth_noise(
    channels: int,
    samples: int,
    *,
    seed: int = 7,
    scale: float = 4.0,
    kernel_size: int = 7,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    raw = rng.normal(0.0, 1.0, (channels, samples))
    kernel = np.ones(kernel_size) / kernel_size
    out = np.stack([np.convolve(row, kernel, mode="same") for row in raw])
    out = out * scale
    return out.astype(np.float32)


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


def quality_for(snapshot: np.ndarray, context: dict[str, Any]) -> dict[str, Any]:
    features = extract_channel_features(snapshot, context)
    return build_channel_quality(context, features)


def test_spike_detection_groups_channels_and_scores_single_channel_lower() -> None:
    names = ["C3", "C4", "Cz", "Pz"]
    context = make_context(names)
    snapshot = smooth_noise(len(names), int(8 * SFREQ), seed=11)
    add_triangle(snapshot, 0, 2.0, 0.04, 100.0)
    add_triangle(snapshot, 1, 2.0, 0.04, 95.0)
    add_triangle(snapshot, 2, 5.0, 0.04, 100.0)
    quality = quality_for(snapshot, context)
    assert all(ch["status"] in ("good", "warning") for ch in quality["channels"])

    group = detect_spike_sharp(snapshot, context, quality, top_n=50)
    assert group["kind"] == "spike_sharp"
    assert group["maturity"] == "priority"
    assert group["totalCount"] == 2
    assert group["returnedCount"] == 2
    assert group["truncated"] is False
    multi = next(c for c in group["candidates"] if "C3" in c["channels"])
    single = next(c for c in group["candidates"] if c["channels"] == ["Cz"])
    assert set(multi["channels"]) == {"C3", "C4"}
    assert multi["peakChannel"] in ("C3", "C4")
    assert single["channels"] == ["Cz"]
    assert "single-channel-support" in single["qualityWarnings"]
    assert "single-channel-support" not in multi["qualityWarnings"]
    assert multi["score"] > single["score"]
    for candidate in group["candidates"]:
        assert candidate["kind"] == "spike_sharp"
        assert candidate["maturity"] == "priority"
        assert candidate["onsetSec"] <= candidate["peakTimeSec"] <= candidate["onsetSec"] + candidate["durationSec"] + 1e-6
        assert 0.02 <= candidate["durationSec"] <= 0.2
        assert candidate["features"]["subtype"] == "spike"
        assert candidate["features"]["channelSupport"] == len(candidate["channels"])
        assert candidate["features"]["durationMs"] >= 20.0
        assert candidate["score"] >= 0.0
        assert isinstance(candidate["artifactEvidence"], list)

    limited = detect_spike_sharp(snapshot, context, quality, top_n=1)
    assert limited["totalCount"] == 2
    assert limited["returnedCount"] == 1
    assert limited["truncated"] is True


def test_sharp_wave_detection_and_negative_noise() -> None:
    names = ["F3", "F4"]
    context = make_context(names)
    snapshot = smooth_noise(len(names), int(6 * SFREQ), seed=23)
    add_triangle(snapshot, 0, 2.5, 0.12, 85.0)
    quality = quality_for(snapshot, context)
    group = detect_spike_sharp(snapshot, context, quality, top_n=50)
    assert group["totalCount"] == 1
    candidate = group["candidates"][0]
    assert candidate["features"]["subtype"] == "sharp_wave"
    assert 0.07 <= candidate["durationSec"] <= 0.2
    assert candidate["channels"] == ["F3"]
    assert "single-channel-support" in candidate["qualityWarnings"]

    noise_only = smooth_noise(2, int(6 * SFREQ), seed=99)
    quiet_context = make_context(["A", "B"])
    quiet_quality = quality_for(noise_only, quiet_context)
    assert detect_spike_sharp(noise_only, quiet_context, quiet_quality)["totalCount"] == 0


def test_bad_channels_excluded_and_artifact_evidence_attached() -> None:
    names = ["Bad", "Warn", "Good"]
    context = make_context(names)
    snapshot = smooth_noise(len(names), int(6 * SFREQ), seed=31)
    add_triangle(snapshot, 0, 1.5, 0.04, 120.0)
    add_triangle(snapshot, 1, 3.0, 0.04, 100.0)
    add_triangle(snapshot, 2, 4.0, 0.04, 100.0)
    quality = quality_for(snapshot, context)
    by_channel = {ch["channel"]: ch for ch in quality["channels"]}
    by_channel["Bad"]["status"] = "bad"
    by_channel["Bad"]["reasons"] = ["lead-off"]
    by_channel["Warn"]["status"] = "warning"
    by_channel["Warn"]["reasons"] = ["high-frequency-noise"]
    evidence = [{"tag": "electrode_pop_like", "channels": ["Good"], "note": "evidence"}]
    group = detect_spike_sharp(
        snapshot,
        context,
        quality,
        artifact_evidence=evidence,
        top_n=50,
    )
    channels_found = [c["channels"] for c in group["candidates"]]
    assert ["Bad"] not in channels_found
    assert any("Warn" in channels for channels in channels_found)
    assert any("Good" in channels for channels in channels_found)
    warn_candidate = next(c for c in group["candidates"] if c["channels"] == ["Warn"])
    good_candidate = next(c for c in group["candidates"] if c["channels"] == ["Good"])
    assert any("high-frequency-noise" in warning for warning in warn_candidate["qualityWarnings"])
    assert "electrode_pop_like" in good_candidate["artifactEvidence"]
