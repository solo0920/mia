from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import mne
import numpy as np
import pytest

from backend.eeg_analysis.recipe import OPERATOR_CATALOG_VERSION

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
REAL_EDF = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0" / "S001" / "S001R04.edf"
PYTHON = ROOT / ".venv" / "bin" / "python"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_worker(request: dict, *, timeout: float = 120.0) -> tuple[dict, list[dict], int, str]:
    proc = subprocess.Popen(
        [str(PYTHON), "-u", "-m", "backend.eeg_analysis.worker"],
        cwd=str(ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    proc.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
    proc.stdin.flush()
    messages: list[dict] = []
    final: dict | None = None
    while True:
        line = proc.stdout.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        parsed = json.loads(line)
        messages.append(parsed)
        if parsed.get("type") in ("result", "error"):
            final = parsed
            break
    returncode = proc.wait(timeout=timeout)
    stderr = proc.stderr.read()
    try:
        proc.stdin.close()
    except Exception:
        pass
    assert final is not None, f"worker produced no result/error; stderr={stderr}"
    return final, messages, returncode, stderr


def make_recipe(path: Path, *, excluded: list[str], steps: list[dict]) -> dict:
    return {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": sha256(path), "format": "EDF" if path.suffix.lower() == ".edf" else "FIF"},
        "excluded_channels": excluded,
        "steps": steps,
    }


def filter_and_reference_recipe(path: Path, excluded: list[str]) -> dict:
    return make_recipe(
        path,
        excluded=excluded,
        steps=[
            {
                "id": "filter-1",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []},
            },
            {"id": "avg-1", "op": "average_reference", "op_version": "1", "params": {}},
        ],
    )


def test_integration_fixture_preview_and_run_with_worker(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    original_sha = sha256(source)
    recipe = filter_and_reference_recipe(source, ["Cz"])
    data_root = tmp_path / "data"

    preview_msg, _, preview_rc, preview_stderr = run_worker(
        {
            "kind": "preview",
            "operation_id": "integration-preview-fixture",
            "input_path": str(source),
            "recipe": recipe,
            "target_range": {"t0": 4.0, "t1": 6.0},
            "workspace_root": str(tmp_path),
            "data_root": str(data_root),
        }
    )
    assert preview_msg["type"] == "result", (preview_msg, preview_stderr)
    assert preview_rc == 0
    preview = preview_msg["result"]
    assert preview["formal"] is False
    assert preview["boundary_limited"] is False
    assert preview["padding_before_samples"] > 0
    assert preview["padding_after_samples"] > 0

    staging = data_root / "eeg-analysis" / "staging" / "run-fixture-int"
    run_msg, run_messages, run_rc, run_stderr = run_worker(
        {
            "kind": "run",
            "operation_id": "integration-run-fixture",
            "job_id": "job-fixture-int",
            "run_id": "run-fixture-int",
            "input_path": str(source),
            "recipe": recipe,
            "staging_dir": str(staging),
            "app_version": "0.2.4",
            "workspace_root": str(tmp_path),
            "data_root": str(data_root),
        }
    )
    assert run_msg["type"] == "result", (run_msg, run_stderr)
    assert run_rc == 0
    assert any(m.get("type") == "progress" for m in run_messages)
    manifest = json.loads((staging / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["status"] == "completed"
    assert manifest["recipe_sha256"] == preview["recipe_sha256"]
    assert manifest["channels"]["excluded"] == ["Cz"]
    assert set(manifest["channels"]["participating"]) == {"Fz", "Pz", "Oz"}
    assert manifest["channels"]["ignored"] == []
    assert manifest["environment"]["mne"]
    assert manifest["classification"]["source_trust"] == "source_unverified"
    assert manifest["classification"]["distribution"] == "local_only"
    assert manifest["classification"]["approved_for"] is None
    assert manifest["classification"]["remote_transfer_allowed"] is False
    assert manifest["classification"]["redistribution_allowed"] is False
    assert not (data_root / "eeg-analysis" / "runs").exists()
    assert not (data_root / "audit").exists()
    assert sha256(source) == original_sha

    derived_path = staging / "derived.fif"
    derived = mne.io.read_raw_fif(str(derived_path), preload=True, verbose="ERROR")
    assert derived.orig_format == "double"
    assert list(derived.ch_names) == ["Fz", "Cz", "Pz", "Oz"]
    source_raw = mne.io.read_raw_edf(str(source), preload=True, verbose="ERROR")
    # Excluded Cz preserved (µV convention), annotations and events preserved.
    cz_index = derived.ch_names.index("Cz")
    assert np.allclose(derived.get_data()[cz_index], source_raw.get_data()[cz_index] * 1e6, rtol=0, atol=1e-9)
    assert len(derived.annotations) == len(source_raw.annotations)
    assert list(derived.annotations.description) == list(source_raw.annotations.description)
    assert np.max(np.abs(np.asarray(derived.annotations.onset) - np.asarray(source_raw.annotations.onset))) <= 1e-6
    assert np.max(
        np.abs(np.asarray(derived.annotations.duration) - np.asarray(source_raw.annotations.duration))
    ) <= 1e-6

    # Preview target crop matches formal Run within 1e-4 µV (buffer sufficient).
    sfreq = float(derived.info["sfreq"])
    start = int(round(4.0 * sfreq))
    end = int(round(6.0 * sfreq))
    for index, channel in enumerate(preview["channels"]):
        run_samples = derived.get_data()[index, start:end]
        diff = float(np.max(np.abs(np.asarray(channel["samples"]) - run_samples)))
        assert diff <= 1e-4, f"{channel['name']} preview/run diff={diff}"


@pytest.mark.skipif(not REAL_EDF.is_file(), reason="S001R04.edf 不存在於本機")
def test_integration_real_eegmmidb_preview_and_run(tmp_path: Path):
    source = REAL_EDF
    original_sha = sha256(source)
    recipe = filter_and_reference_recipe(source, ["Fc5."])
    data_root = tmp_path / "data"
    preview_msg, _, preview_rc, preview_stderr = run_worker(
        {
            "kind": "preview",
            "operation_id": "integration-preview-real",
            "input_path": str(source),
            "recipe": recipe,
            "target_range": {"t0": 50.0, "t1": 52.0},
            "workspace_root": str(tmp_path),
            "data_root": str(data_root),
        }
    )
    assert preview_msg["type"] == "result", (preview_msg, preview_stderr)
    assert preview_rc == 0
    preview = preview_msg["result"]
    assert preview["boundary_limited"] is False
    assert len(preview["channels"]) == 64

    staging = data_root / "eeg-analysis" / "staging" / "run-real-int"
    run_msg, _, run_rc, run_stderr = run_worker(
        {
            "kind": "run",
            "operation_id": "integration-run-real",
            "job_id": "job-real-int",
            "run_id": "run-real-int",
            "input_path": str(source),
            "recipe": recipe,
            "staging_dir": str(staging),
            "app_version": "0.2.4",
            "workspace_root": str(tmp_path),
            "data_root": str(data_root),
        }
    )
    assert run_msg["type"] == "result", (run_msg, run_stderr)
    assert run_rc == 0
    manifest = json.loads((staging / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["channels"]["excluded"] == ["Fc5."]
    assert len(manifest["channels"]["participating"]) == 63
    assert manifest["metrics"]["channels"] == 64
    assert manifest["recipe_sha256"] == preview["recipe_sha256"]
    derived = mne.io.read_raw_fif(str(staging / "derived.fif"), preload=True, verbose="ERROR")
    assert derived.orig_format == "double"
    assert len(derived.ch_names) == 64
    sfreq = float(derived.info["sfreq"])
    start = int(round(50.0 * sfreq))
    end = int(round(52.0 * sfreq))
    for index, channel in enumerate(preview["channels"]):
        diff = float(np.max(np.abs(np.asarray(channel["samples"]) - derived.get_data()[index, start:end])))
        assert diff <= 1e-4, f"{channel['name']} diff={diff}"
    assert sha256(source) == original_sha


def test_integration_double_offset_stim_codes_and_annotations(tmp_path: Path):
    source = tmp_path / "offset_stim.fif"
    sfreq = 128.0
    n = int(8 * sfreq)
    t = np.arange(n) / sfreq
    rng = np.random.default_rng(3)
    eeg = []
    for freq in (8.0, 12.0):
        eeg.append(0.1 + 1e-6 * np.sin(2 * np.pi * freq * t) + 2e-7 * rng.normal(size=n))
    stim = np.zeros(n)
    stim[int(1.0 * sfreq)] = 1
    stim[int(2.25 * sfreq)] = 4
    stim[int(5.5 * sfreq)] = 9
    info = mne.create_info(["Fz", "Cz", "STI 014"], sfreq, ["eeg", "eeg", "stim"], verbose="ERROR")
    raw = mne.io.RawArray(np.asarray([*eeg, stim], dtype=np.float64), info, verbose="ERROR")
    raw.set_annotations(
        mne.Annotations(
            onset=[0.5, 3.0],
            duration=[0.1, 0.25],
            description=["blink", "marker"],
            orig_time=None,
        )
    )
    raw.save(str(source), fmt="double", overwrite=True, verbose="ERROR")
    recipe = make_recipe(
        source,
        excluded=["Cz"],
        steps=[
            {
                "id": "lp",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": None, "low_pass_hz": 40.0, "notch_hz": []},
            },
        ],
    )
    staging = tmp_path / "data" / "eeg-analysis" / "staging" / "run-offset"
    final, _, rc, stderr = run_worker(
        {
            "kind": "run",
            "operation_id": "integration-run-offset",
            "job_id": "job-offset",
            "run_id": "run-offset",
            "input_path": str(source),
            "recipe": recipe,
            "staging_dir": str(staging),
            "app_version": "0.2.4",
            "workspace_root": str(tmp_path),
            "data_root": str(tmp_path / "data"),
        }
    )
    assert final["type"] == "result", (final, stderr)
    assert rc == 0
    derived = mne.io.read_raw_fif(str(staging / "derived.fif"), preload=True, verbose="ERROR")
    assert derived.orig_format == "double"
    data = derived.get_data()
    stim_index = derived.ch_names.index("STI 014")
    assert float(np.max(data[0])) > 90000.0  # ~100 mV DC offset retained in µV
    # stim integer event codes and sample indices exact (zero tolerance)
    source_events = mne.find_events(raw, stim_channel=["STI 014"], shortest_event=1, verbose="ERROR")
    derived_events = mne.find_events(derived, stim_channel=["STI 014"], shortest_event=1, verbose="ERROR")
    assert np.array_equal(source_events, derived_events)
    assert np.array_equal(data[stim_index], raw.get_data()[stim_index])
    # annotations preserved
    assert list(derived.annotations.description) == ["blink", "marker"]
    assert np.max(np.abs(np.asarray(derived.annotations.onset) - np.array([0.5, 3.0]))) <= 1e-6
    assert np.max(np.abs(np.asarray(derived.annotations.duration) - np.array([0.1, 0.25]))) <= 1e-6
    manifest = json.loads((staging / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["artifacts"][0]["sha256"] == sha256(staging / "derived.fif")
    assert manifest["classification"]["distribution"] == "local_only"
    assert manifest["annotations_summary"]["count"] == 2
    assert not (staging / "runs").exists()
