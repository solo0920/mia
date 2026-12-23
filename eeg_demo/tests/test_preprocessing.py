from __future__ import annotations

import mne
import numpy as np
import pytest

from eeg_demo.errors import PipelineError
from eeg_demo.preprocessing import (
    CANONICAL_CHANNELS,
    CLASS_CODES,
    EPOCH_SAMPLES,
    canonical_channel_name,
    effective_rank_from_covariance,
    extract_epochs,
    prepare_file,
    prepare_raw,
    resolve_channel_plan,
    resolve_eog_proxy_channels,
)


def test_canonical_channel_names_and_missing_channels() -> None:
    assert canonical_channel_name("C3..") == "C3"
    assert canonical_channel_name("Fcz.") == "Fcz"
    assert canonical_channel_name("FC3.") == "Fc3"
    assert canonical_channel_name("NotAChannel") is None

    ordered, missing = resolve_channel_plan(["Cz..", "C3..", "Fp1."])
    assert ordered == ["Fp1.", "C3..", "Cz.."]
    assert missing == [name for name in CANONICAL_CHANNELS if name not in {"Fp1", "C3", "Cz"}]


def test_prepare_file_ica_flagged_and_none(sample_path) -> None:
    flagged = prepare_file(sample_path, ica_mode="flagged")
    none = prepare_file(sample_path, ica_mode="none")
    assert flagged.channels == CANONICAL_CHANNELS
    assert flagged.raw_uv.shape == flagged.filtered_uv.shape == flagged.cleaned_uv.shape == (16, 15872)
    assert flagged.sfreq == 128.0
    assert flagged.ica["mode"] == "flagged"
    assert flagged.ica["n_components"] == 15
    assert flagged.ica["effective_rank"] == 15
    assert flagged.ica["rank"]["effective_rank"] == 15
    assert len(flagged.ica["rank"]["eigenvalues_uv2"]) == 16
    assert flagged.ica["rank"]["relative_eigenvalues"][-1] < 1e-9
    assert flagged.ica["component_policy"] == "effective_rank"
    assert len(flagged.ica["excluded_components"]) > 0
    assert flagged.ica["excluded_components"] == flagged.ica["flagged_components"]
    assert all(index < 15 for index in flagged.ica["excluded_components"])
    assert flagged.ica["before_rms_uv"] != flagged.ica["after_rms_uv"]
    assert not np.allclose(flagged.filtered_uv, flagged.cleaned_uv)
    assert flagged.ica["auto_exclusion_policy"] == "research_demo_rule_unreviewed"
    assert "auto_exclusion_note" in flagged.ica
    assert flagged.ica["eog_proxy_channels"] == ["Fp1", "Fp2"]
    assert flagged.ica["eog_proxy_available"] is True

    assert none.ica["mode"] == "none"
    assert none.ica["excluded_components"] == []
    assert np.allclose(none.filtered_uv, none.cleaned_uv)
    assert flagged.ica["flagged_components"] == none.ica["flagged_components"]

    # Component diagnostics exist for all effective-rank components and include exclusion state.
    assert len(flagged.ica["components"]) == 15
    for component in flagged.ica["components"]:
        assert 0.0 <= component["mixing_energy_share"] <= 1.0
        assert component["excluded"] == (component["component"] in flagged.ica["excluded_components"])


def test_effective_rank_and_eog_proxy_resolution(sample_path) -> None:
    prepared = prepare_file(sample_path, ica_mode="none")
    rank = effective_rank_from_covariance(prepared.filtered_uv, tolerance_relative=1e-9)
    assert rank["n_channels"] == 16
    assert rank["effective_rank"] == 15
    assert rank["max_eigenvalue_uv2"] > rank["threshold_uv2"] > 0
    assert rank["relative_eigenvalues"][-1] < 1e-9

    indices, names = resolve_eog_proxy_channels(CANONICAL_CHANNELS)
    assert indices == [0, 1] and names == ["Fp1", "Fp2"]
    # Subset groups without Fp1/Fp2 must not silently slice the first two channels.
    central = ["Fc3", "Fc1", "Fcz", "Fc2", "Fc4", "C3", "Cz", "C4", "Cp3", "Cpz", "Cp4"]
    assert resolve_eog_proxy_channels(central) == ([], [])
    assert resolve_eog_proxy_channels(["Fp1", "Fc3", "Fp2", "C3"]) == ([0, 2], ["Fp1", "Fp2"])


def test_extract_epochs_shape_labels_and_onsets(sample_result) -> None:
    parsed = sample_result["report"]
    assert parsed["preprocessing"]["epoch_shape"] == [15, 16, EPOCH_SAMPLES]
    assert parsed["preprocessing"]["trial_counts"] == {"T1": 8, "T2": 7}
    assert parsed["task"]["classes"][0]["code"] == CLASS_CODES[0]
    assert parsed["task"]["classes"][1]["code"] == CLASS_CODES[1]
    assert parsed["parameters"]["epoch"]["event_map"]["T1"] == "left_fist_motor_imagery"


def test_missing_channels_error_before_ica(sample_path) -> None:
    raw = mne.io.read_raw_edf(str(sample_path), preload=True, verbose="ERROR")
    raw.pick(raw.ch_names[:8])
    with pytest.raises(PipelineError) as excinfo:
        prepare_raw(raw, ica_mode="flagged")
    assert excinfo.value.code == "MISSING_CHANNELS"
    assert "C3" in excinfo.value.details["missing_channels"]


def test_missing_events_error(sample_path) -> None:
    raw = mne.io.read_raw_edf(str(sample_path), preload=True, verbose="ERROR")
    raw.set_annotations(mne.Annotations([], [], []))
    prepared = prepare_raw(raw, ica_mode="flagged")
    with pytest.raises(PipelineError) as excinfo:
        extract_epochs(prepared)
    assert excinfo.value.code == "MISSING_EVENTS"


def test_invalid_ica_mode_and_unsupported_extension(sample_path, tmp_path) -> None:
    with pytest.raises(PipelineError) as excinfo:
        prepare_file(sample_path, ica_mode="wat")
    assert excinfo.value.code == "INVALID_ICA_MODE"

    txt = tmp_path / "not-edf.txt"
    txt.write_text("hello", encoding="utf-8")
    with pytest.raises(PipelineError) as excinfo:
        prepare_file(txt, ica_mode="flagged")
    assert excinfo.value.code == "UNSUPPORTED_FORMAT"

    missing = tmp_path / "missing.edf"
    with pytest.raises(PipelineError) as excinfo:
        prepare_file(missing, ica_mode="flagged")
    assert excinfo.value.code == "FILE_NOT_FOUND"


def test_epoch_labels_match_annotation_counts(sample_path) -> None:
    prepared = prepare_file(sample_path, ica_mode="none")
    epochs = extract_epochs(prepared)
    assert epochs.data_volts.shape == (15, 16, EPOCH_SAMPLES)
    assert epochs.labels.shape == (15,)
    assert set(epochs.labels.tolist()) == {0, 1}
    assert len(epochs.codes) == 15
    assert np.all(np.diff(epochs.onsets_sec) > 0)
    assert np.all(np.isfinite(epochs.data_volts))
