from __future__ import annotations

import copy
import hashlib
from pathlib import Path

import numpy as np
import pytest

from backend.model_trust import (
    ModelTrustError,
    apply_stress_preprocessing,
    build_stress_filter_plan,
)
from backend.preprocessing_contract import default_contract, validate_contract
from backend.tests.eeg_fixtures import write_edf

SHA_A = "a" * 64


def _stress_contract(filters=None):
    channels = ["E1", "E2", "E3", "E4"]
    contract = default_contract(channel_names=channels, sampling_rate_hz=160.0)
    contract["filters"] = filters if filters is not None else [
        {
            "kind": "bandpass",
            "family": "fir",
            "phase": "zero_phase",
            "low_hz": 1.0,
            "high_hz": 40.0,
            "order": 4,
        }
    ]
    contract["pipeline_steps"] = [
        {"id": "step-filter", "op": "filter", "op_version": "1"},
        {"id": "step-epoch", "op": "epoch", "op_version": "1"},
        {"id": "step-normalization", "op": "normalization", "op_version": "1"},
    ]
    return validate_contract(contract)


def _tone(freq_hz: float, *, n_samples: int = 1600, sfreq: float = 160.0, amplitude: float = 50.0):
    t = np.arange(n_samples, dtype=np.float64) / sfreq
    signal = amplitude * np.sin(2.0 * np.pi * freq_hz * t)
    return np.stack([signal, signal * 0.5, -signal * 0.25, signal * 0.1], axis=0)


def test_stress_plan_skips_bandpass_and_keeps_60hz_notch_for_high_branch():
    contract = _stress_contract()
    high_plan = build_stress_filter_plan(contract, "high_gt_40hz")
    assert [step["kind"] for step in high_plan["skipped_steps"]] == ["bandpass"]
    assert high_plan["skipped_steps"][0]["low_hz"] == 1.0
    assert high_plan["skipped_steps"][0]["high_hz"] == 40.0
    assert any(item["kind"] == "highpass" and item["low_hz"] == 40.0 for item in high_plan["applied_filters"])
    notch = high_plan["notch"]
    assert notch["frequencies_hz"] == [60.0]
    assert notch["q"] == 30.0
    assert notch["retained"] is True

    low_plan = build_stress_filter_plan(contract, "low_lt_4hz")
    assert [step["kind"] for step in low_plan["skipped_steps"]] == ["bandpass"]
    assert any(item["kind"] == "lowpass" and item["high_hz"] == 4.0 for item in low_plan["applied_filters"])

    with pytest.raises(ModelTrustError) as exc:
        build_stress_filter_plan(contract, "unknown_branch")
    assert exc.value.code == "INVALID_STRESS_BRANCH"


def test_stress_high_branch_from_raw_retains_45hz_and_attenuates_10hz_and_60hz():
    contract = _stress_contract()
    high_10 = apply_stress_preprocessing(_tone(10.0), contract, "high_gt_40hz")
    high_45 = apply_stress_preprocessing(_tone(45.0), contract, "high_gt_40hz")
    high_60 = apply_stress_preprocessing(_tone(60.0), contract, "high_gt_40hz")
    assert high_10["data"].shape == (4, 640)
    assert high_45["data"].shape == (4, 640)
    assert high_60["data"].shape == (4, 640)
    assert high_45["data"].dtype == np.float64

    def _rms(value):
        return float(np.sqrt(np.mean(np.square(value[0, 200:]))))

    raw_rms = _rms(_tone(45.0))
    rms_10 = _rms(high_10["data"])
    rms_45 = _rms(high_45["data"])
    rms_60 = _rms(high_60["data"])
    assert rms_45 > raw_rms * 0.5
    assert rms_10 < raw_rms * 0.05
    assert rms_60 < raw_rms * 0.1

    metadata = high_45["metadata"]
    assert metadata["branch"] == "high_gt_40hz"
    assert metadata["raw_sha256"]
    assert metadata["skipped_steps"][0]["kind"] == "bandpass"
    assert any(item["kind"] == "highpass" and item["low_hz"] == 40.0 for item in metadata["applied_filters"])
    assert metadata["notch"]["frequencies_hz"] == [60.0]
    assert metadata["notch"]["retained"] is True
    assert metadata["output_shape"] == [4, 640]
    assert metadata["contract_sha256"]
    assert metadata["sampling_rate_hz"] == 160.0


def test_stress_low_branch_keeps_1hz_and_attenuates_10hz_and_45hz():
    contract = _stress_contract()
    low_1 = apply_stress_preprocessing(_tone(1.0), contract, "low_lt_4hz")
    low_10 = apply_stress_preprocessing(_tone(10.0), contract, "low_lt_4hz")
    low_45 = apply_stress_preprocessing(_tone(45.0), contract, "low_lt_4hz")

    def _rms(value):
        return float(np.sqrt(np.mean(np.square(value[0, 200:]))))

    raw_1 = _rms(_tone(1.0))
    assert _rms(low_1["data"]) > raw_1 * 0.5
    assert _rms(low_10["data"]) < raw_1 * 0.2
    assert _rms(low_45["data"]) < raw_1 * 0.1
    assert low_1["metadata"]["skipped_steps"][0]["kind"] == "bandpass"
    assert any(item["kind"] == "lowpass" and item["high_hz"] == 4.0 for item in low_1["metadata"]["applied_filters"])


def test_stress_preprocessing_reads_raw_file_records_hash_steps_and_contract_rest(tmp_path: Path):
    contract = _stress_contract()
    rng = np.random.default_rng(123)
    n_samples = 960
    signal = rng.normal(0.0, 50.0, size=(4, n_samples))
    signal[0] += 30.0 * np.sin(2.0 * np.pi * 10.0 * np.arange(n_samples) / 160.0)
    channels = []
    for index in range(4):
        digital = np.clip(np.round(signal[index]), -32768, 32767).astype(np.int64)
        channels.append(
            {
                "label": f"E{index + 1}",
                "digital": digital.tolist(),
                "sfreq": 160.0,
                "physical_min": -100.0,
                "physical_max": 100.0,
                "digital_min": -32768,
                "digital_max": 32767,
            }
        )
    path = write_edf(tmp_path / "raw.edf", channels=channels, annotations=[(0.5, 0.2, "T1")])
    result = apply_stress_preprocessing(path, contract, "high_gt_40hz")
    assert result["data"].shape == (4, 640)
    assert result["metadata"]["raw_sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    assert result["metadata"]["raw_source"] == "file"
    assert result["metadata"]["skipped_steps"]
    assert result["metadata"]["notch"]["frequencies_hz"] == [60.0]
    assert "reference" not in result["metadata"]["applied_filters"]


def test_stress_applies_reference_and_normalization_stats_after_branch():
    contract = _stress_contract()
    changed = copy.deepcopy(contract)
    changed["reference"] = {"type": "average_reference", "channels": []}
    changed["normalization"] = {
        "profile": "frozen_train_zscore",
        "fit_scope": "train_only",
        "stats_sha256": SHA_A,
    }
    changed = validate_contract(changed)
    stats = {
        "channel_means": [0.0, 0.0, 0.0, 0.0],
        "channel_stds": [25.0, 25.0, 25.0, 25.0],
    }
    result = apply_stress_preprocessing(_tone(45.0), changed, "high_gt_40hz", normalization_stats=stats)
    output = result["data"]
    assert np.all(np.isfinite(output))
    np.testing.assert_allclose(output.mean(axis=0), 0.0, atol=1e-9)
    assert result["metadata"]["normalization_profile"] == "frozen_train_zscore"
    assert "reference" in result["metadata"]["applied_steps"]

    with pytest.raises(ModelTrustError) as exc:
        apply_stress_preprocessing(_tone(45.0), changed, "high_gt_40hz", normalization_stats=None)
    assert exc.value.code in {"STATS_REQUIRED", "INVALID_NORMALIZATION_STATS"}
