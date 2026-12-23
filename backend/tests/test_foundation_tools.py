from __future__ import annotations

from pathlib import Path

import mne
import numpy as np
import pytest

from backend.eeg_analysis.tools import execute_foundation_tool
from backend.eeg_analysis.worker import ProtocolError, validate_request


def _write_source(tmp_path: Path) -> Path:
    sfreq = 256.0
    t = np.arange(int(sfreq * 15)) / sfreq
    names = ["Fz", "Cz", "Pz", "Oz"]
    data = np.stack(
        [
            30e-6 * np.sin(2 * np.pi * 8 * t),
            20e-6 * np.sin(2 * np.pi * 10 * t) + 5e-6 * np.sin(2 * np.pi * 3 * t),
            15e-6 * np.sin(2 * np.pi * 12 * t),
            np.zeros_like(t),
        ]
    )
    info = mne.create_info(names, sfreq, ["eeg"] * 4, verbose="ERROR")
    raw = mne.io.RawArray(data, info, verbose="ERROR")
    raw.set_annotations(
        mne.Annotations(
            onset=[3.0, 5.0, 7.0],
            duration=[0.0, 0.0, 0.0],
            description=["T1", "T2", "T1"],
            orig_time=None,
        )
    )
    path = tmp_path / "foundation.fif"
    raw.save(path, overwrite=True, verbose="ERROR")
    return path


def test_foundation_tools_quality_epochs_ica_asr_and_emd(tmp_path: Path):
    path = _write_source(tmp_path)
    quality = execute_foundation_tool(path, "quality")
    assert quality["operation"] == "quality"
    assert quality["research_only"] is True
    assert quality["channel_count"] == 4
    result = quality["result"]
    assert result["summary"]["bad_count"] >= 1
    assert any(item["name"] == "Oz" for item in result["bad_channels"])

    epochs = execute_foundation_tool(path, "epochs", {"tminSec": 0.0, "tmaxSec": 1.0, "maxEvents": 3})
    assert epochs["result"]["event_count"] == 3
    assert epochs["result"]["n_times"] == 256
    assert epochs["result"]["label_counts"] == {"T1": 2, "T2": 1}

    ica = execute_foundation_tool(path, "ica", {"maxSeconds": 4, "nComponents": 2, "seed": 42})
    review = ica["result"]["review"]
    assert ica["result"]["n_components"] == 2
    assert len(review["components"]) == 2
    assert review["review_sha256"]

    asr = execute_foundation_tool(
        path,
        "asr",
        {"calibrationSeconds": 4, "windowSec": 0.5, "cutoff": 5, "maxSeconds": 4},
    )
    assert asr["result"]["calibration_samples"] == 1024
    assert asr["result"]["evaluation_samples"] == 1024
    assert asr["result"]["rejected_component_samples"] >= 0
    assert asr["result"]["calibration_sha256"]

    emd = execute_foundation_tool(path, "emd", {"channel": "Fz", "maxSamples": 128, "maxImfs": 2})
    assert emd["result"]["channel"] == "Fz"
    assert emd["result"]["samples"] == 128
    assert emd["result"]["imf_count"] >= 1
    assert emd["result"]["reconstruction_error"] < 1e-6

    montage = execute_foundation_tool(path, "montage", {"montage": "standard_1005"})
    assert montage["result"]["montage"] == "standard_1005"
    assert montage["result"]["missing_channels"] == []
    assert set(montage["result"]["available_channels"]) == {"Fz", "Cz", "Pz", "Oz"}
    assert len(montage["result"]["positions_2d"]["Fz"]) == 2
    assert montage["result"]["coordinate_sha256"]


def test_foundation_tool_errors_and_worker_request_validation(tmp_path: Path):
    path = _write_source(tmp_path)
    with pytest.raises(Exception) as exc:
        execute_foundation_tool(path, "unknown")
    assert getattr(exc.value, "code", None) == "UNSUPPORTED_TOOL"
    with pytest.raises(Exception) as exc:
        execute_foundation_tool(path, "quality", {"unexpected": 1})
    assert getattr(exc.value, "code", None) == "INVALID_TOOL_PARAMS"
    with pytest.raises(Exception) as exc:
        execute_foundation_tool(path, "asr", {"calibrationSeconds": 14.9})
    assert getattr(exc.value, "code", None) == "INSUFFICIENT_DATA"

    request = validate_request(
        {
            "kind": "foundation",
            "operation_id": "op-1",
            "input_path": str(path),
            "operation": "quality",
            "params": {},
        }
    )
    assert request["kind"] == "foundation"
    assert request["operation"] == "quality"
    with pytest.raises(ProtocolError) as exc:
        validate_request(
            {
                "kind": "foundation",
                "operation_id": "op-1",
                "input_path": str(path),
                "operation": "bogus",
            }
        )
    assert exc.value.code == "UNSUPPORTED_TOOL"
    with pytest.raises(ProtocolError) as exc:
        validate_request(
            {
                "kind": "preview",
                "operation_id": "op-1",
                "input_path": str(path),
            }
        )
    assert exc.value.code == "INVALID_REQUEST"
