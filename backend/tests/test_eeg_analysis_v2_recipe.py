from __future__ import annotations

import numpy as np
import mne

from backend.eeg_analysis.processing import process_raw
from backend.eeg_analysis.recipe import validate_recipe


def _raw():
    sfreq = 128.0
    t = np.arange(256) / sfreq
    names = ["Fz", "Cz", "Pz"]
    data = np.stack([
        10 * np.sin(2 * np.pi * 8 * t),
        8 * np.sin(2 * np.pi * 12 * t),
        6 * np.sin(2 * np.pi * 16 * t),
    ])
    info = mne.create_info(names, sfreq, ["eeg", "eeg", "eeg"], verbose="ERROR")
    return mne.io.RawArray(data, info, verbose="ERROR")


def _recipe(steps, catalog="eeg-analysis-foundation-2"):
    return validate_recipe(
        {
            "schema_version": 1,
            "operator_catalog_version": catalog,
            "input": {"sha256": "a" * 64, "format": "FIF"},
            "excluded_channels": [],
            "steps": steps,
        }
    )


def test_v2_recipe_accepts_b1_b2_operators_and_processes_signal():
    recipe = _recipe(
        [
            {"id": "s1", "op": "filter", "op_version": "1", "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []}},
            {"id": "s2", "op": "resample", "op_version": "1", "params": {"target_sfreq_hz": 64.0}},
            {"id": "s3", "op": "wavelet_denoise", "op_version": "1", "params": {"level": 2, "threshold": None}},
            {"id": "s4", "op": "reference", "op_version": "1", "params": {"type": "bipolar", "channels": [], "pairs": [["Fz", "Cz"]]}},
        ]
    )
    result = process_raw(_raw(), recipe)
    assert [step["op"] for step in result["steps"]] == ["filter", "resample", "wavelet_denoise", "reference"]
    assert list(result["raw"].ch_names) == ["Fz-Cz"]
    assert result["raw"].info["sfreq"] == 64.0
    assert result["steps"][1]["resolved_params"]["target_sfreq_hz"] == 64.0


def test_v1_catalog_still_rejects_v2_operators():
    import pytest
    from backend.eeg_analysis.errors import EegAnalysisError

    with pytest.raises(EegAnalysisError) as exc:
        _recipe(
            [{"id": "s1", "op": "resample", "op_version": "1", "params": {"target_sfreq_hz": 64.0}}],
            catalog="eeg-analysis-foundation-1",
        )
    assert exc.value.code == "UNSUPPORTED_OPERATOR"
