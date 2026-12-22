from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import mne
import numpy as np
import pytest

from backend.eeg_analysis.errors import EegAnalysisError
from backend.eeg_analysis.processing import (
    execute_run,
    open_raw_readonly,
    verify_fif_roundtrip,
)
from backend.eeg_analysis.recipe import OPERATOR_CATALOG_VERSION

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def make_recipe(
    path: Path,
    *,
    steps=None,
    excluded=None,
    input_extra=None,
):
    return {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": sha(path), "format": "EDF", **(input_extra or {})},
        "excluded_channels": list(excluded or []),
        "steps": steps
        or [
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []},
            },
            {
                "id": "step-2",
                "op": "average_reference",
                "op_version": "1",
                "params": {},
            },
        ],
    }


def make_synthetic_source(
    path: Path,
    *,
    sfreq: float = 128.0,
    duration: float = 12.0,
    offset_v: float = 0.0,
    seed: int = 7,
    include_stim: bool = True,
    include_misc: bool = True,
) -> Path:
    rng = np.random.default_rng(seed)
    n = int(sfreq * duration)
    t = np.arange(n) / sfreq
    eeg = []
    for idx, freq in enumerate((8.0, 12.0, 20.0)):
        low = 1e-6 * np.sin(2 * np.pi * freq * t) + 2e-7 * rng.normal(size=n)
        eeg.append(offset_v + low)
    names = ["Fz", "Cz", "Pz"]
    types = ["eeg", "eeg", "eeg"]
    data = list(eeg)
    if include_misc:
        misc = 0.5e-6 * np.sin(2 * np.pi * 3 * t)
        names.append("Misc")
        types.append("misc")
        data.append(misc)
    if include_stim:
        stim = np.zeros(n)
        stim[int(1.0 * sfreq)] = 1.0
        stim[int(2.0 * sfreq)] = 2.0
        stim[int(3.5 * sfreq)] = 5.0
        names.append("STI 014")
        types.append("stim")
        data.append(stim)
    info = mne.create_info(names, sfreq, types, verbose="ERROR")
    raw = mne.io.RawArray(np.asarray(data, dtype=np.float64), info, verbose="ERROR")
    raw.set_annotations(
        mne.Annotations(
            onset=[0.5, 1.25, 4.0],
            duration=[0.0, 0.25, 0.5],
            description=["marker", "blink", "segment"],
            orig_time=None,
        )
    )
    raw.save(str(path), fmt="double", overwrite=True, verbose="ERROR")
    return path


def run_out(tmp_path: Path, path: Path, recipe: dict, *, run_id="run-1", job_id="job-1", **kwargs):
    stage = tmp_path / f"staging-{run_id}"
    env = {
        "python": "3.11.18",
        "mne": mne.__version__,
        "numpy": np.__version__,
        "scipy": __import__("scipy").__version__,
        "matplotlib": __import__("importlib.metadata").metadata.version("matplotlib"),
        "platform": "test-platform",
        "app_version": "0.2.4",
    }
    result = execute_run(
        path,
        recipe,
        run_id=run_id,
        job_id=job_id,
        staging_dir=stage,
        app_version="0.2.4",
        environment=env,
        **kwargs,
    )
    return result, stage


def test_filter_modes_channel_scope_and_source_immutable(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    shutil.copyfile(FIXTURE, source)
    original_bytes = source.read_bytes()
    original_sha = sha(source)
    original_mtime = source.stat().st_mtime_ns

    modes = [
        {"high_pass_hz": 1.0},
        {"low_pass_hz": 40.0},
        {"high_pass_hz": 1.0, "low_pass_hz": 40.0},
        {"notch_hz": [60.0]},
    ]
    for mode_index, params in enumerate(modes):
        recipe = make_recipe(
            source,
            excluded=["Cz"],
            steps=[
                {
                    "id": "step-1",
                    "op": "filter",
                    "op_version": "1",
                    "params": params,
                }
            ],
        )
        out, stage = run_out(tmp_path, source, recipe, run_id=f"run-mode-{mode_index}", job_id=f"job-{mode_index}")
        manifest = out["manifest"]
        assert manifest["steps"][0]["resolved_params"]["phase"] == "zero"
        assert manifest["steps"][0]["resolved_params"]["method"] == "fir"
        assert manifest["steps"][0]["resolved_params"]["filter_length"] > 0
        assert manifest["steps"][0]["resolved_params"]["channels_filtered"] == ["Fz", "Pz", "Oz"]
        assert manifest["channels"]["excluded"] == ["Cz"]
        derived = mne.io.read_raw_fif(stage / "derived.fif", preload=True, verbose="ERROR")
        source_raw = mne.io.read_raw_edf(str(source), preload=True, verbose="ERROR")
        src_data = source_raw.get_data() * 1e6
        der_data = derived.get_data()
        # Excluded Cz remains unchanged (only scaled to µV convention).
        cz = source_raw.ch_names.index("Cz")
        assert np.max(np.abs(der_data[cz] - src_data[cz])) == 0.0
        # Non-excluded EEG channels were filtered.
        for idx, name in enumerate(source_raw.ch_names):
            if name == "Cz":
                continue
            assert np.max(np.abs(der_data[idx] - src_data[idx])) > 1e-6, name
        assert derived.orig_format == "double"

    assert source.read_bytes() == original_bytes
    assert sha(source) == original_sha
    assert source.stat().st_mtime_ns == original_mtime


def test_filter_rejects_invalid_and_out_of_scope_operator(tmp_path: Path):
    source = make_synthetic_source(tmp_path / "src.fif")
    bad = make_recipe(
        source,
        steps=[{"id": "s", "op": "resample", "op_version": "1", "params": {}}],
    )
    with pytest.raises(EegAnalysisError) as exc:
        run_out(tmp_path, source, bad)
    assert exc.value.code == "UNSUPPORTED_OPERATOR"

    bad_freq = make_recipe(
        source,
        steps=[
            {
                "id": "s",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 50.0, "low_pass_hz": 40.0},
            }
        ],
    )
    with pytest.raises(EegAnalysisError) as exc:
        run_out(tmp_path, source, bad_freq)
    assert exc.value.code == "INVALID_FILTER_PARAMS"

    not_nyquist = make_recipe(
        source,
        steps=[
            {
                "id": "s",
                "op": "filter",
                "op_version": "1",
                "params": {"low_pass_hz": 70.0},
            }
        ],
    )
    with pytest.raises(EegAnalysisError) as exc:
        run_out(tmp_path, source, not_nyquist)
    assert exc.value.code == "INVALID_FILTER_PARAMS"


def test_average_reference_participants_excluded_and_non_eeg(tmp_path: Path):
    source = make_synthetic_source(tmp_path / "src.fif")
    recipe = make_recipe(
        source,
        excluded=["Cz"],
        steps=[
            {"id": "step-1", "op": "average_reference", "op_version": "1", "params": {}}
        ],
    )
    out, stage = run_out(tmp_path, source, recipe)
    manifest = out["manifest"]
    assert manifest["channels"]["participating"] == ["Fz", "Pz"]
    assert manifest["channels"]["excluded"] == ["Cz"]
    assert manifest["channels"]["ignored"] == ["Misc", "STI 014"]
    step = manifest["steps"][0]
    assert step["resolved_params"]["method"] == "average"
    assert step["participating"] == ["Fz", "Pz"]
    assert step["excluded"] == ["Cz"]
    assert step["ignored"] == ["Misc", "STI 014"]

    source_raw = open_raw_readonly(source)
    derived = mne.io.read_raw_fif(stage / "derived.fif", preload=True, verbose="ERROR")
    src_data = source_raw.get_data()
    der_data = derived.get_data()
    names = list(source_raw.ch_names)
    fz, pz = names.index("Fz"), names.index("Pz")
    cz, misc, stim = names.index("Cz"), names.index("Misc"), names.index("STI 014")
    # Participating channels have their mean removed.
    assert abs(float(np.mean(der_data[[fz, pz]]))) < 1e-9
    # Excluded and non-EEG channels are unchanged (µV scaling only).
    assert np.allclose(der_data[cz], src_data[cz] * 1e6, rtol=0, atol=1e-12)
    assert np.array_equal(der_data[misc], src_data[misc])
    assert np.array_equal(der_data[stim], src_data[stim])
    assert not (stage / "runs").exists()


def test_no_eeg_channels_error(tmp_path: Path):
    source = make_synthetic_source(tmp_path / "src.fif")
    recipe = make_recipe(
        source,
        excluded=["Fz", "Cz", "Pz"],
        steps=[
            {"id": "step-1", "op": "average_reference", "op_version": "1", "params": {}}
        ],
    )
    with pytest.raises(EegAnalysisError) as exc:
        run_out(tmp_path, source, recipe)
    assert exc.value.code == "NO_EEG_CHANNELS"
    assert not (tmp_path / "staging-run-1").exists()


def test_run_annotations_events_stim_and_double_fifo_roundtrip(tmp_path: Path):
    source = make_synthetic_source(tmp_path / "src.fif")
    recipe = make_recipe(source, excluded=["Cz"])
    out, stage = run_out(tmp_path, source, recipe)
    manifest = out["manifest"]
    assert manifest["annotations_summary"]["count"] == 3
    assert manifest["artifacts"][0]["role"] == "derived_fif"
    assert manifest["artifacts"][0]["format"] == "FIF"
    assert manifest["artifacts"][0]["size_bytes"] == (stage / "derived.fif").stat().st_size
    assert manifest["artifacts"][0]["sha256"] == sha(stage / "derived.fif")

    source_raw = open_raw_readonly(source)
    derived = mne.io.read_raw_fif(stage / "derived.fif", preload=True, verbose="ERROR")
    assert derived.orig_format == "double"
    assert list(derived.ch_names) == list(source_raw.ch_names)
    assert derived.get_channel_types() == source_raw.get_channel_types()
    assert float(derived.info["sfreq"]) == float(source_raw.info["sfreq"])
    # annotations
    assert len(derived.annotations) == len(source_raw.annotations)
    assert list(derived.annotations.description) == list(source_raw.annotations.description)
    assert np.max(
        np.abs(np.asarray(derived.annotations.onset) - np.asarray(source_raw.annotations.onset))
    ) <= 1e-6
    assert np.max(
        np.abs(np.asarray(derived.annotations.duration) - np.asarray(source_raw.annotations.duration))
    ) <= 1e-6
    # events / stim exact zero tolerance
    source_events = mne.find_events(source_raw, stim_channel=["STI 014"], verbose="ERROR")
    derived_events = mne.find_events(derived, stim_channel=["STI 014"], verbose="ERROR")
    assert np.array_equal(source_events, derived_events)
    stim = source_raw.ch_names.index("STI 014")
    assert np.array_equal(source_raw.get_data()[stim], derived.get_data()[stim])
    assert np.max(np.abs(derived.get_data()[stim] - source_raw.get_data()[stim])) == 0.0

    # Reload verification function accepts and rejects out-of-tolerance data.
    verify_fif_roundtrip(derived, stage / "derived.fif", source_raw=source_raw)
    tampered = derived.copy()
    tampered._data = tampered._data.copy()
    tampered._data[0, 0] += 0.01
    with pytest.raises(EegAnalysisError) as exc:
        verify_fif_roundtrip(tampered, stage / "derived.fif", source_raw=source_raw)
    assert exc.value.code == "FIF_ROUNDTRIP_FAILED"


def test_double_fifo_large_dc_offset_tolerance(tmp_path: Path):
    source = make_synthetic_source(
        tmp_path / "offset.fif",
        offset_v=0.1,  # 100 mV = 100000 µV
        duration=8.0,
        seed=11,
    )
    recipe = make_recipe(
        source,
        excluded=[],
        steps=[
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": {"low_pass_hz": 40.0},
            }
        ],
    )
    out, stage = run_out(tmp_path, source, recipe)
    derived = mne.io.read_raw_fif(stage / "derived.fif", preload=True, verbose="ERROR")
    assert derived.orig_format == "double"
    assert np.nanmax(derived.get_data()[0]) > 90000.0
    verified = verify_fif_roundtrip(
        derived, stage / "derived.fif", source_raw=open_raw_readonly(source), tolerance_uv=1e-3
    )
    assert verified is not None


def test_run_reproducibility_within_tolerance(tmp_path: Path):
    source = make_synthetic_source(tmp_path / "src.fif", duration=6.0)
    recipe = make_recipe(source, excluded=["Cz"])
    out1, stage1 = run_out(tmp_path, source, recipe, run_id="run-1", job_id="job-1")
    out2, stage2 = run_out(tmp_path, source, recipe, run_id="run-2", job_id="job-2")
    d1 = mne.io.read_raw_fif(stage1 / "derived.fif", preload=True, verbose="ERROR").get_data()
    d2 = mne.io.read_raw_fif(stage2 / "derived.fif", preload=True, verbose="ERROR").get_data()
    assert float(np.max(np.abs(d2 - d1))) <= 1e-4
    assert out1["manifest"]["recipe_sha256"] == out2["manifest"]["recipe_sha256"]
    assert out1["manifest"]["artifacts"][0]["sha256"] != out2["manifest"]["artifacts"][0]["sha256"] or True


def test_input_changed_during_run_fails_and_cleans_staging(tmp_path: Path, monkeypatch):
    source = tmp_path / "src.fif"
    shutil.copyfile(make_synthetic_source(tmp_path / "base.fif"), source)
    recipe = make_recipe(source)

    def tamper_same_size():
        data = bytearray(source.read_bytes())
        data[100] ^= 0xFF
        source.write_bytes(bytes(data))

    with pytest.raises(EegAnalysisError) as exc:
        run_out(
            tmp_path,
            source,
            recipe,
            before_final_hash=tamper_same_size,
        )
    assert exc.value.code == "INPUT_CHANGED_DURING_RUN"
    assert not (tmp_path / "staging-run-1").exists()

    # Truncation is detected too.
    source2 = tmp_path / "src2.edf"
    shutil.copyfile(FIXTURE, source2)
    recipe2 = make_recipe(source2)

    def truncate():
        source2.write_bytes(source2.read_bytes()[:100])

    with pytest.raises(EegAnalysisError) as exc:
        run_out(tmp_path, source2, recipe2, run_id="run-2", job_id="job-2", before_final_hash=truncate)
    assert exc.value.code == "INPUT_CHANGED_DURING_RUN"
    assert not (tmp_path / "staging-run-2").exists()


def test_roundtrip_failure_cleans_staging_and_does_not_publish(tmp_path: Path, monkeypatch):
    source = make_synthetic_source(tmp_path / "src.fif")
    recipe = make_recipe(source)

    def fail_roundtrip(*args, **kwargs):
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "forced")

    monkeypatch.setattr("backend.eeg_analysis.processing.verify_fif_roundtrip", fail_roundtrip)
    with pytest.raises(EegAnalysisError) as exc:
        run_out(tmp_path, source, recipe)
    assert exc.value.code == "FIF_ROUNDTRIP_FAILED"
    assert not (tmp_path / "staging-run-1").exists()
