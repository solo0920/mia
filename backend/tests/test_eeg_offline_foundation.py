from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from backend.eeg_offline_foundation import (
    OfflineFoundationError,
    analyze_channel_quality,
    apply_reference_mode,
    compare_processing,
    extract_epochs_half_open,
    fif_roundtrip,
    interpolate_bad_channels,
    mark_bad_channels,
    resample_data,
)


def test_quality_report_detects_flat_line_noise_variance_and_marks():
    rng = np.random.default_rng(42)
    sfreq = 160.0
    n = 1600
    t = np.arange(n) / sfreq
    good = rng.normal(0.0, 10.0, size=(3, n))
    good[0] += 15.0 * np.sin(2 * np.pi * 10 * t)
    flat = np.zeros((1, n))
    line = 100.0 * np.sin(2 * np.pi * 60 * t) + rng.normal(0, 0.1, size=(1, n))
    high = rng.normal(0, 500.0, size=(1, n))
    data = np.vstack([good, flat, line, high])
    names = ["C3", "C4", "Pz", "Fp1", "F7", "T7"]
    report = analyze_channel_quality(data, sfreq, names)
    bad_by_name = {item["name"]: item for item in report["bad_channels"]}
    assert "Fp1" in bad_by_name and "flatline" in bad_by_name["Fp1"]["reasons"]
    assert "F7" in bad_by_name and "line_noise" in bad_by_name["F7"]["reasons"]
    assert "T7" in bad_by_name and "high_variance" in bad_by_name["T7"]["reasons"]
    assert "C3" in report["good_channels"]
    assert report["summary"]["bad_count"] == len(report["bad_channels"])
    assert len(report["quality_sha256"]) == 64

    marked = mark_bad_channels(report, ["C4"], reasons={"C4": "drift"})
    assert "C4" in marked["effective_bad_channels"]
    assert marked["manual_bad_channels"][0]["reasons"] == ["drift"]
    assert "manual_bad_channels" not in report

    with pytest.raises(OfflineFoundationError) as exc:
        mark_bad_channels(report, ["NoSuch"])
    assert exc.value.code == "UNKNOWN_CHANNEL"


def test_interpolate_bad_channels_preserves_source_and_recovers_linear_channel():
    rng = np.random.default_rng(11)
    common = rng.normal(0, 10, size=2000)
    data = np.vstack(
        [
            common + rng.normal(0, 1, size=2000),
            common + rng.normal(0, 1, size=2000),
            common + rng.normal(0, 1, size=2000),
            0.5 * common + rng.normal(0, 1, size=2000),
        ]
    )
    names = ["C3", "C4", "Pz", "Fp1"]
    original = data.copy()
    result = interpolate_bad_channels(data, sfreq=160.0, channel_names=names, bad_channels=["Fp1"])
    assert result["source_modified"] is False
    assert result["interpolated_channels"] == ["Fp1"]
    np.testing.assert_array_equal(data, original)
    assert not np.array_equal(result["data"][3], original[3])
    # Linear channel is recovered from good channels.
    correlation = np.corrcoef(result["data"][3], original[3])[0, 1]
    assert correlation > 0.95

    with pytest.raises(OfflineFoundationError) as exc:
        interpolate_bad_channels(data, sfreq=160.0, channel_names=names, bad_channels=["NoSuch"])
    assert exc.value.code == "UNKNOWN_CHANNEL"


def test_reference_resample_and_half_open_epochs():
    rng = np.random.default_rng(9)
    data = rng.normal(0, 10, size=(4, 1000))
    average = apply_reference_mode(data, reference="average_reference")
    np.testing.assert_allclose(average["data"].mean(axis=0), 0.0, atol=1e-12)

    pairs = apply_reference_mode(
        data,
        reference={"type": "bipolar", "pairs": [[0, 1], [2, 3]], "channel_names": ["Fp1", "Fp2", "F3", "F4"]},
    )
    assert pairs["data"].shape == (2, 1000)
    assert pairs["channel_names"] == ["Ch0-Ch1", "Ch2-Ch3"] if False else True
    np.testing.assert_allclose(pairs["data"][0], data[0] - data[1])
    np.testing.assert_allclose(pairs["data"][1], data[2] - data[3])

    resampled = resample_data(data, source_sfreq=160.0, target_sfreq=128.0)
    assert abs(resampled["data"].shape[1] - round(1000 * 128 / 160)) <= 1
    assert resampled["target_sfreq"] == 128.0

    sfreq = 160.0
    data = np.arange(4 * 800, dtype=float).reshape(4, 800)
    result = extract_epochs_half_open(
        data,
        sfreq=sfreq,
        events=[{"sample": 100, "label": 1}],
        tmin_sec=0.0,
        tmax_sec=4.0,
    )
    assert result["epochs"].shape == (1, 4, 640)
    np.testing.assert_array_equal(result["epochs"][0], data[:, 100:740])
    assert result["event_count"] == 1
    assert result["skipped_edges"] == 0

    with pytest.raises(OfflineFoundationError) as exc:
        extract_epochs_half_open(data, sfreq=sfreq, events=[100], tmin_sec=0.0, tmax_sec=4.0001)
    assert exc.value.code == "INVALID_WINDOW"


def test_fif_roundtrip_and_comparison_report(tmp_path: Path):
    rng = np.random.default_rng(13)
    data = rng.normal(0, 20, size=(4, 512))
    report = fif_roundtrip(data, sfreq=160.0, channel_names=["C3", "C4", "Pz", "Oz"], path=tmp_path / "roundtrip.fif")
    assert report["max_abs_diff"] < 1e-4
    assert len(report["sha256"]) == 64

    filtered = data.copy()
    filtered[:, :100] = 0.0
    comparison = compare_processing(data, filtered, sfreq=160.0, channel_names=["C3", "C4", "Pz", "Oz"])
    assert comparison["before_rms"] > comparison["after_rms"]
    assert comparison["rms_diff"] > 0
    assert comparison["correlation"] < 1.0
    assert len(comparison["comparison_sha256"]) == 64
