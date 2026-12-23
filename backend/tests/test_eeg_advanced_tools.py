from __future__ import annotations

import base64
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
            25e-6 * np.sin(2 * np.pi * 10 * t) + 4e-6 * np.sin(2 * np.pi * 3 * t),
            20e-6 * np.sin(2 * np.pi * 12 * t),
            15e-6 * np.sin(2 * np.pi * 9 * t),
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
    path = tmp_path / "advanced.fif"
    raw.save(path, overwrite=True, verbose="ERROR")
    return path


def test_montage_editor_plan_and_errors(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    bipolar = execute_foundation_tool(
        path,
        "montage",
        {"mode": "bipolar", "pairs": [["Fz", "Cz"], ["Pz", "Oz"]]},
    )
    result = bipolar["result"]
    assert result["available_channels"] == ["Fz", "Cz", "Pz", "Oz"]
    assert result["reference_plan"]["op"] == "reference"
    assert result["reference_plan"]["params"] == {
        "type": "bipolar",
        "channels": [],
        "pairs": [["Fz", "Cz"], ["Pz", "Oz"]],
    }
    assert len(result["reference_plan_sha256"]) == 64
    assert result["missing_channels"] == []
    channels_plan = execute_foundation_tool(path, "montage", {"mode": "channels", "referenceChannels": ["Cz"]})
    assert channels_plan["result"]["reference_plan"]["params"]["channels"] == ["Cz"]
    average_plan = execute_foundation_tool(path, "montage", {"mode": "average"})
    assert average_plan["result"]["reference_plan"]["params"]["type"] == "average"
    with pytest.raises(Exception) as exc:
        execute_foundation_tool(path, "montage", {"mode": "bipolar", "pairs": [["Fz", "Cz"], ["Fz", "Cz"]]})
    assert getattr(exc.value, "code", None) == "INVALID_TOOL_PARAMS"
    with pytest.raises(Exception) as exc2:
        execute_foundation_tool(path, "montage", {"mode": "channels", "referenceChannels": ["Unknown"]})
    assert getattr(exc2.value, "code", None) == "UNKNOWN_CHANNEL"


def test_erp_tfr_topomap_ica_source_causal_tools(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    erp = execute_foundation_tool(path, "erp", {"tminSec": 0.0, "tmaxSec": 1.0, "labels": ["T1"]})
    erp_result = erp["result"]
    assert erp_result["n_times"] == 256
    assert [item["label"] for item in erp_result["labels"]] == ["T1"]
    assert erp_result["labels"][0]["trialCount"] == 2
    assert len(erp_result["labels"][0]["channels"][0]["mean"]) <= 160

    tfr = execute_foundation_tool(
        path,
        "tfr",
        {"channel": "Fz", "tminSec": 0.0, "tmaxSec": 8.0, "fminHz": 1.0, "fmaxHz": 30.0, "maxPoints": 24, "maxFreqs": 12},
    )["result"]
    assert tfr["channel"] == "Fz"
    assert 1 <= len(tfr["freqs_hz"]) <= 12
    assert 1 <= len(tfr["times_sec"]) <= 24
    assert len(tfr["power_db"]) == len(tfr["freqs_hz"])
    assert all(len(row) == len(tfr["times_sec"]) for row in tfr["power_db"])
    assert tfr["tfr_sha256"]

    topo = execute_foundation_tool(path, "topomap", {"band": "alpha", "gridResolution": 12})["result"]
    assert topo["band"] == "alpha"
    assert set(topo["available_channels"]) == {"Fz", "Cz", "Pz", "Oz"}
    assert topo["peak_channel"] in {"Fz", "Cz", "Pz", "Oz"}
    assert len(topo["grid_values"]) == 12
    assert topo["coordinate_sha256"]

    review = execute_foundation_tool(path, "ica", {"maxSeconds": 8, "nComponents": 2, "seed": 42})["result"]
    assert review["n_components"] == 2
    assert len(review["review"]["components"]) == 2
    cleaned = execute_foundation_tool(
        path, "ica_apply", {"maxSeconds": 8, "nComponents": 2, "seed": 42, "exclude": [0]}
    )["result"]
    assert cleaned["excluded_components"] == [0]
    assert cleaned["clean_sha256"]
    assert len(cleaned["before"]) == min(4, 4)
    assert len(cleaned["before"][0]) <= 120

    loc = execute_foundation_tool(
        path,
        "source_localization",
        {"band": "alpha", "gridResolution": 3, "lambdaReg": 0.1},
    )["result"]
    assert loc["dipole_count"] >= 1
    assert loc["peak"]["activation"] <= 1.0
    assert len(loc["sources"]) <= 24
    assert loc["leadfield_sha256"]
    assert "非臨床" in loc["research_note"] or "不可" in loc["research_note"]

    causal = execute_foundation_tool(
        path,
        "causal",
        {"lowHz": 1.0, "highHz": 40.0, "chunkSamples": 64, "maxSeconds": 4, "resetAtSec": 2.0},
    )["result"]
    assert causal["filter"]["family"] == "iir"
    assert causal["filter"]["phase"] == "causal"
    assert causal["reset_count"] == 1
    assert causal["max_chunk_parity_diff"] is None
    assert causal["causal_sha256"]
    chunked = execute_foundation_tool(
        path,
        "causal",
        {"lowHz": 1.0, "highHz": 40.0, "chunkSamples": 32, "maxSeconds": 3},
    )["result"]
    assert chunked["max_chunk_parity_diff"] is not None
    assert chunked["max_chunk_parity_diff"] < 1e-6
    with pytest.raises(Exception) as exc:
        execute_foundation_tool(path, "causal", {"chunkSamples": 32})
    assert getattr(exc.value, "code", None) == "INVALID_TOOL_PARAMS"


def test_snirf_export_and_fnirs_summary(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    exported = execute_foundation_tool(path, "snirf", {"maxSeconds": 2})["result"]
    assert exported["format"] == "SNIRF"
    assert exported["channel_count"] == 8
    assert exported["source_channel_count"] == 4
    assert exported["sha256"]
    snirf_path = tmp_path / "research.snirf"
    content = base64.b64decode(exported["base64"])
    snirf_path.write_bytes(content)
    raw = mne.io.read_raw_snirf(str(snirf_path), preload=True, verbose="ERROR")
    assert len(raw.ch_names) == 8
    assert raw.n_times == 512
    assert set(raw.get_channel_types()) == {"fnirs_cw_amplitude"}
    raw.close()

    fnirs = execute_foundation_tool(snirf_path, "fnirs", {"maxSeconds": 1})["result"]
    assert fnirs["channel_count"] == 8
    assert fnirs["sfreq"] == 256.0
    assert len(fnirs["channels"]) == 8
    assert "hb_summary" in fnirs
    # JSON-safe: no NaN/Inf values anywhere.
    import json

    json.dumps(fnirs, allow_nan=False)

    with pytest.raises(Exception) as exc:
        execute_foundation_tool(path, "fnirs", {})
    assert getattr(exc.value, "code", None) == "NO_FNIRS_CHANNELS"


def test_worker_request_validation_accepts_extended_foundation_operations(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    for operation in ("erp", "tfr", "topomap", "ica_apply", "source_localization", "causal", "snirf", "fnirs"):
        request = validate_request(
            {
                "kind": "foundation",
                "operation_id": "op-1",
                "input_path": str(path),
                "operation": operation,
                "params": {},
            }
        )
        assert request["operation"] == operation
    with pytest.raises(ProtocolError) as exc:
        validate_request(
            {"kind": "foundation", "operation_id": "op-1", "input_path": str(path), "operation": "bogus"}
        )
    assert exc.value.code == "UNSUPPORTED_TOOL"
