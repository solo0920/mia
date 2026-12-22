from __future__ import annotations

import hashlib
from pathlib import Path

import mne
import numpy as np
import pytest

from backend.eeg_analysis.errors import EegAnalysisError
from backend.eeg_analysis.processing import (
    execute_preview,
    execute_run,
    filter_padding_samples,
    resolve_filter_params,
)
from backend.eeg_analysis.recipe import OPERATOR_CATALOG_VERSION, canonicalize_recipe

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def make_recipe(path: Path, params=None, excluded=None, steps=None):
    return {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": sha(path), "format": "EDF"},
        "excluded_channels": list(excluded or ["Cz"]),
        "steps": steps
        or [
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": params or {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []},
            },
            {
                "id": "step-2",
                "op": "average_reference",
                "op_version": "1",
                "params": {},
            },
        ],
    }


def test_preview_returns_envelope_fields_and_no_formal_output(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    recipe = make_recipe(source)
    data_root = tmp_path / "data-root"
    preview = execute_preview(
        source,
        recipe,
        target_range={"t0": 4.0, "t1": 6.0},
        workspace_root=tmp_path,
        data_root=data_root,
    )
    for key in (
        "target_range",
        "read_range",
        "padding_before_samples",
        "padding_after_samples",
        "boundary_limited",
        "recipe_sha256",
        "input_sha256",
    ):
        assert key in preview
    assert preview["formal"] is False
    assert preview["is_formal"] is False
    assert preview["kind"] == "preview"
    assert preview["target_range"] == {"t0": 4.0, "t1": 6.0}
    assert preview["input_sha256"] == sha(source)
    assert len(preview["recipe_sha256"]) == 64
    assert preview["boundary_limited"] is False
    assert preview["padding_required_samples"] > 0
    assert preview["padding_before_samples"] == preview["padding_required_samples"]
    assert preview["padding_after_samples"] == preview["padding_required_samples"]
    assert preview["read_range"]["t0"] < preview["target_range"]["t0"]
    assert preview["read_range"]["t1"] > preview["target_range"]["t1"]
    assert len(preview["channels"]) == 4
    assert len(preview["channels"][0]["samples"]) == int(round(2.0 * preview["sfreq"]))
    # Preview does not create formal store/staging/history/audit directories.
    assert not (data_root / "eeg-analysis").exists()
    assert not (data_root / "audit").exists()
    assert list(tmp_path.glob("runs")) == []


def test_preview_buffer_padding_derived_from_resolved_filter(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    sfreq = 256.0
    pad_1_40 = filter_padding_samples(
        canonicalize_recipe(make_recipe(source, {"high_pass_hz": 1.0, "low_pass_hz": 40.0})),
        sfreq,
    )
    pad_5_40 = filter_padding_samples(
        canonicalize_recipe(make_recipe(source, {"high_pass_hz": 5.0, "low_pass_hz": 40.0})),
        sfreq,
    )
    pad_notch = filter_padding_samples(
        canonicalize_recipe(make_recipe(source, {"notch_hz": [60.0]})),
        sfreq,
    )
    assert pad_1_40 > 0
    assert pad_5_40 != pad_1_40
    assert pad_notch > 0
    resolved = resolve_filter_params({"high_pass_hz": 1.0, "low_pass_hz": 40.0}, sfreq)
    assert resolved["filter_length"] > 0
    assert pad_1_40 >= resolved["filter_length"]
    # Scaling sampling frequency changes the sample padding (not a fixed second count).
    pad_128 = filter_padding_samples(
        canonicalize_recipe(make_recipe(source, {"high_pass_hz": 1.0, "low_pass_hz": 40.0}), sfreq=128.0),
        128.0,
    )
    assert pad_128 != pad_1_40


def test_preview_crop_matches_formal_run(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    recipe = make_recipe(source)
    preview = execute_preview(source, recipe, t0=4.0, t1=6.0)
    assert preview["boundary_limited"] is False
    stage = tmp_path / "stage"
    env = {
        "python": "3.11.18",
        "mne": mne.__version__,
        "numpy": np.__version__,
        "scipy": __import__("scipy").__version__,
        "matplotlib": __import__("importlib.metadata").metadata.version("matplotlib"),
        "platform": "test-platform",
        "app_version": "0.2.4",
    }
    execute_run(
        source,
        recipe,
        run_id="r1",
        job_id="j1",
        staging_dir=stage,
        app_version="0.2.4",
        environment=env,
    )
    derived = mne.io.read_raw_fif(stage / "derived.fif", preload=True, verbose="ERROR")
    sfreq = float(derived.info["sfreq"])
    start = int(round(4.0 * sfreq))
    end = int(round(6.0 * sfreq))
    for index, channel in enumerate(preview["channels"]):
        run_values = derived.get_data()[index, start:end]
        diff = np.max(np.abs(np.asarray(channel["samples"]) - run_values))
        assert diff <= 1e-4, f"{channel['name']} diff={diff}"


def test_preview_boundary_limited_flags_start_and_end(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    recipe = make_recipe(source)
    start_preview = execute_preview(source, recipe, t0=0.1, t1=1.0)
    assert start_preview["boundary_limited"] is True
    assert "start" in start_preview["boundary_sides"]
    assert start_preview["padding_before_samples"] < start_preview["padding_required_samples"]

    end_preview = execute_preview(source, recipe, t0=9.0, t1=9.9)
    assert end_preview["boundary_limited"] is True
    assert "end" in end_preview["boundary_sides"]
    assert end_preview["padding_after_samples"] < end_preview["padding_required_samples"]


def test_preview_invalid_recipe_and_range_rejected(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    recipe = make_recipe(source)
    with pytest.raises(EegAnalysisError) as exc:
        execute_preview(source, recipe, t0=2.0, t1=2.0)
    assert exc.value.code == "INVALID_PREVIEW_RANGE"
    with pytest.raises(EegAnalysisError) as exc:
        execute_preview(source, recipe, t0=11.0, t1=12.0)
    assert exc.value.code == "INVALID_PREVIEW_RANGE"
    bad = make_recipe(source, excluded=["Stim"])
    with pytest.raises(EegAnalysisError) as exc:
        execute_preview(source, bad, t0=1.0, t1=2.0)
    assert exc.value.code == "INVALID_EXCLUDED_CHANNEL"
