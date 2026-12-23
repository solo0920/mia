from __future__ import annotations

import numpy as np

from eeg_demo.pipeline import analyze_edf
from eeg_demo.preprocessing import (
    BAND_NAMES,
    CANONICAL_CHANNELS,
    DISPLAY_CHANNELS,
    file_sha256,
)


def test_sample_pipeline_structure_and_invariants(sample_path, sample_result) -> None:
    report = sample_result["report"]
    visuals = sample_result["visuals"]
    assert report["schema_version"] == 1
    assert report["run_id"] == "pytest-sample"
    assert report["input"]["sha256"] == file_sha256(sample_path)
    assert report["input"]["format"] == "EDF"
    assert report["input"]["selected_channels"] == CANONICAL_CHANNELS
    assert report["task"]["runs"] == [4, 8, 12]
    assert report["parameters"]["filter"]["high_pass_hz"] == 1.0
    assert report["parameters"]["filter"]["low_pass_hz"] == 40.0
    assert report["parameters"]["resample_hz"] == 128.0
    assert report["parameters"]["ica"]["mode"] == "flagged"
    assert report["preprocessing"]["epoch_count"] == 15
    assert report["preprocessing"]["epoch_shape"] == [15, 16, 385]
    assert len(report["result_fingerprint"]) == 64

    # Models and artifact hashes are present and successful.
    for role in ("psd_ml", "eegnet"):
        model = report["models"][role]
        assert len(model["artifact_sha256"]) == 64
        assert model["version"] == "0.1.0"
        assert model["metrics"]["cv"]
        assert model["metrics"]["holdout"]
        prediction = visuals["predictions"][role]
        probabilities = prediction["mean_probabilities"]
        assert set(probabilities) == {"T1", "T2"}
        assert abs(sum(probabilities.values()) - 1.0) < 1e-3
        assert prediction["predicted_code"] in {"T1", "T2"}
        assert 0.5 <= prediction["confidence"] <= 1.0
        assert prediction["n_trials"] == 15
        assert len(prediction["per_trial"]) == 15
        for trial in prediction["per_trial"]:
            probs = trial["probabilities"]
            assert abs(probs["T1"] + probs["T2"] - 1.0) < 1e-3
            assert trial["predicted_code"] in {"T1", "T2"}
            assert trial["label_code"] in {"T1", "T2"}

    # Waveform payload is aligned and contains raw/filtered/ICA cleaned series.
    waveforms = visuals["waveforms"]
    assert waveforms["channels"] == DISPLAY_CHANNELS
    times = waveforms["times_sec"]
    assert times and np.all(np.diff(times) > 0)
    for series in ("raw_uv", "filtered_uv", "ica_cleaned_uv"):
        assert set(waveforms[series]) == set(DISPLAY_CHANNELS)
        for channel in DISPLAY_CHANNELS:
            assert len(waveforms[series][channel]) == len(times)
            assert all(np.isfinite(waveforms[series][channel]))
    assert not np.allclose(waveforms["filtered_uv"]["Cz"], waveforms["raw_uv"]["Cz"])
    assert not np.allclose(
        waveforms["filtered_uv"]["Cz"], waveforms["ica_cleaned_uv"]["Cz"]
    )
    assert waveforms["downsampled"]["decimation_step"] >= 1

    # PSD curve and five-band powers.
    psd = visuals["psd"]
    freqs = psd["freqs_hz"]
    power = psd["power_uv2_per_hz"]
    assert len(freqs) == len(power) > 20
    assert freqs[0] == 0.5 and freqs[-1] == 45.0
    assert np.all(np.diff(freqs) > 0)
    assert all(value >= 0 for value in power)
    assert [band for band in BAND_NAMES] == ["delta", "theta", "alpha", "beta", "gamma"]
    relative = psd["band_power_mean"]["relative"]
    assert set(relative) == set(BAND_NAMES)
    assert abs(sum(relative.values()) - 1.0) < 0.05
    assert set(psd["per_channel"]) == set(CANONICAL_CHANNELS)

    # ICA report.
    ica = visuals["ica"]
    assert ica["mode"] == "flagged"
    assert ica["excluded_components"] == ica["flagged_components"]
    assert len(ica["components"]) == 16
    assert len(ica["eog_proxy_channels"]) == 2

    # Research notice is present.
    assert any("Not a clinical" in notice for notice in report["notices"])


def test_ica_mode_none_differs_and_keeps_components(no_ica_result, sample_result) -> None:
    flagged_report = sample_result["report"]
    none_report = no_ica_result["report"]
    assert none_report["ica"]["mode"] == "none"
    assert none_report["ica"]["excluded_components"] == []
    assert none_report["ica"]["components"]
    assert none_report["ica"]["before_rms_uv"] == none_report["ica"]["after_rms_uv"]
    assert len(flagged_report["ica"]["excluded_components"]) > 0
    assert flagged_report["result_fingerprint"] != none_report["result_fingerprint"]
    assert not np.allclose(
        sample_result["visuals"]["waveforms"]["ica_cleaned_uv"]["Cz"],
        no_ica_result["visuals"]["waveforms"]["ica_cleaned_uv"]["Cz"],
    )
    # In none mode ICA cleaned equals filtered.
    assert np.allclose(
        no_ica_result["visuals"]["waveforms"]["ica_cleaned_uv"]["Cz"],
        no_ica_result["visuals"]["waveforms"]["filtered_uv"]["Cz"],
    )


def test_reproducibility_and_input_immutability(sample_path, sample_result, bundle) -> None:
    before_sha = file_sha256(sample_path)
    before_mtime = sample_path.stat().st_mtime_ns
    second = analyze_edf(sample_path, ica_mode="flagged", job_id="pytest-sample", bundle=bundle)
    after_sha = file_sha256(sample_path)
    after_mtime = sample_path.stat().st_mtime_ns
    assert before_sha == after_sha
    assert before_mtime == after_mtime
    first_report = sample_result["report"]
    second_report = second["report"]
    assert second_report["input"]["sha256"] == first_report["input"]["sha256"]
    assert second_report["parameters"] == first_report["parameters"]
    assert second_report["models"] == first_report["models"]
    assert second_report["ica"]["excluded_components"] == first_report["ica"]["excluded_components"]
    assert second_report["ica"]["clean_sha256"] == first_report["ica"]["clean_sha256"]
    assert second_report["predictions"]["psd_ml"]["mean_probabilities"] == first_report["predictions"]["psd_ml"]["mean_probabilities"]
    assert second_report["predictions"]["eegnet"]["mean_probabilities"] == first_report["predictions"]["eegnet"]["mean_probabilities"]
    assert second_report["result_fingerprint"] == first_report["result_fingerprint"]
