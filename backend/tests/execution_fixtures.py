"""Small deterministic governance/snapshot/training fixtures for execution tests."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any, Iterable, Mapping

import mne
import numpy as np

from backend.ai_platform.canonical import canonical_hash, sha256_file
from backend.governance import GovernanceService
from backend.governance.checksum import sha256_bytes

from .eeg_fixtures import write_edf


def make_fixture_channels(seed: int = 0, *, sfreq: float = 128.0, n_samples: int = 512) -> list[dict[str, Any]]:
    rng = np.random.default_rng(seed)
    channels: list[dict[str, Any]] = []
    for index in range(2):
        values = rng.integers(-200, 200, size=n_samples, dtype=np.int64)
        values[0] = 0
        values[1] = 100
        values[2] = -100
        channels.append(
            {
                "label": f"EEG{index + 1}",
                "digital": values.tolist(),
                "sfreq": sfreq,
                "physical_min": -100.0,
                "physical_max": 100.0,
                "digital_min": -32768,
                "digital_max": 32767,
            }
        )
    return channels


def make_fixture_edf_bytes(seed: int, *, annotations: list[tuple[float, float, str]] | None = None) -> bytes:
    if annotations is None:
        annotations = [
            (0.5, 0.2, "T0"),
            (1.0, 0.2, "T1"),
            (1.5, 0.2, "T2"),
            (2.0, 0.2, "T1"),
            (2.5, 0.2, "T2"),
        ]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "fixture.edf"
        write_edf(
            path,
            channels=make_fixture_channels(seed),
            annotations=annotations,
            patient="X X X X",
            recording="Startdate 01-JAN-2026 X X X mia-fixture",
        )
        return path.read_bytes()


def make_fixture_files(
    subjects: Iterable[str] = ("S001", "S002", "S003", "S004"),
    runs: Iterable[str] = ("04",),
) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    for subject_index, subject in enumerate(subjects):
        for run_index, run in enumerate(runs):
            seed = 1000 * subject_index + int(run) + 17
            files[f"{subject}/{subject}R{run}.edf"] = make_fixture_edf_bytes(seed)
    return files


def build_governance_workspace(
    tmp_path: Path,
    *,
    dataset_id: str = "eeg-fixture",
    version: str = "1.0.0",
    files: Mapping[str, bytes] | None = None,
    approve_training: bool = True,
    materialize: bool = True,
) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    workspace.mkdir(parents=True, exist_ok=True)
    data_root.mkdir(parents=True, exist_ok=True)
    resolved_files = dict(files or make_fixture_files())
    snapshot_text = f"synthetic license snapshot {dataset_id}@{version}\n"
    snapshot_rel = f"datasets/license-snapshots/{dataset_id}/{version}.txt"
    snapshot_path = workspace / snapshot_rel
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot_text, encoding="utf-8")
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": f"Synthetic execution fixture {dataset_id}",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": "Local fixture", "url": "https://example.invalid/fixture/", "doi": None},
        "license": {
            "id": "ODC-By-1.0",
            "url": "https://opendatacommons.org/licenses/by/1-0/",
            "snapshot_path": snapshot_rel,
            "snapshot_sha256": sha256_bytes(snapshot_text.encode("utf-8")),
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "entries": [
            {
                "path": path,
                "size_bytes": len(content),
                "source_sha256": sha256_bytes(content),
                "license_id": "ODC-By-1.0",
            }
            for path, content in resolved_files.items()
        ],
    }
    manifest_path = workspace / "datasets" / "manifests" / dataset_id / f"{version}.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(manifest_text, encoding="utf-8")
    approval = {
        "schema_version": 1,
        "manifest_sha256": sha256_bytes(manifest_text.encode("utf-8")),
        "license_snapshot_sha256": manifest["license"]["snapshot_sha256"],
        "approved_for": {
            "download": True,
            "training": approve_training,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "execution fixture",
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict[str, Any]:
        marker = f"/downloads/{dataset_id}/{version}/"
        relative = destination.as_posix().split(marker, 1)[1]
        content = resolved_files[relative]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    service = GovernanceService(workspace, data_root, downloader=fake_downloader)
    if materialize:
        service.materialize(dataset_id, version)
    return workspace, data_root


def label_spec_2class(task_labels: list[str] | None = None) -> dict[str, Any]:
    labels = task_labels or ["imagine_left_fist", "imagine_right_fist"]
    return {
        "schema_version": 1,
        "spec_id": "LABEL-FIXTURE-1",
        "task_name": "fixture_run_conditioned",
        "task_labels": labels,
        "unmapped_policy": "reject",
        "rules": [
            {
                "rule_id": "R01",
                "run_numbers": ["04", "08", "12"],
                "annotation_code": "T1",
                "label": labels[0],
            },
            {
                "rule_id": "R02",
                "run_numbers": ["04", "08", "12"],
                "annotation_code": "T2",
                "label": labels[1],
            },
            {
                "rule_id": "R03",
                "run_numbers": ["04", "06", "08", "10", "12", "14"],
                "annotation_code": "T0",
                "label": "rest",
            },
        ],
    }


def label_spec_4class_run_conditioned() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "spec_id": "LABEL-FIXTURE-4C",
        "task_name": "fixture_run_conditioned_4c",
        "task_labels": [
            "imagine_left_fist",
            "imagine_right_fist",
            "imagine_both_fists",
            "imagine_both_feet",
        ],
        "unmapped_policy": "reject",
        "rules": [
            {
                "rule_id": "R01",
                "run_numbers": ["04", "08", "12"],
                "annotation_code": "T1",
                "label": "imagine_left_fist",
            },
            {
                "rule_id": "R02",
                "run_numbers": ["04", "08", "12"],
                "annotation_code": "T2",
                "label": "imagine_right_fist",
            },
            {
                "rule_id": "R03",
                "run_numbers": ["06", "10", "14"],
                "annotation_code": "T1",
                "label": "imagine_both_fists",
            },
            {
                "rule_id": "R04",
                "run_numbers": ["06", "10", "14"],
                "annotation_code": "T2",
                "label": "imagine_both_feet",
            },
            {
                "rule_id": "R05",
                "run_numbers": ["04", "06", "08", "10", "12", "14"],
                "annotation_code": "T0",
                "label": "rest",
            },
        ],
    }


def preprocessing_spec_fixture(*, mne_version: str | None = None, tmax_s: float = 0.5) -> dict[str, Any]:
    version = mne_version or str(mne.__version__)
    return {
        "schema_version": 1,
        "spec_id": "PREP-FIXTURE-1",
        "operators": [
            {
                "operator": "bandpass",
                "implementation": "mne.io.Raw.filter",
                "implementation_version": version,
                "l_freq_hz": 1.0,
                "h_freq_hz": 30.0,
                "method": "fir",
                "phase": "zero",
                "fir_design": "firwin",
                "fir_window": "hamming",
                "padding": "reflect_limited",
            },
            {
                "operator": "resample",
                "implementation": "mne.io.Raw.resample",
                "implementation_version": version,
                "sampling_rate_hz": 128.0,
                "method": "fft",
            },
            {
                "operator": "epoch",
                "implementation": "mne.Epochs",
                "implementation_version": version,
                "tmin_s": 0.0,
                "tmax_s": tmax_s,
                "reject_by_annotation": True,
            },
            {
                "operator": "normalization",
                "implementation": "mia.preprocess.channel_zscore",
                "implementation_version": "1.0.0",
                "normalization_method": "zscore_per_channel_train_fit",
                "fit_scope": "train_only",
                "apply_to": ["train", "validation", "test"],
                "frozen_state_path": "preprocessing_state.json",
            },
        ],
    }


def fixture_environment(
    *,
    mne_version: str | None = None,
    container_digest: str | None = None,
    environment_lock_hash: str | None = None,
    pytorch_version: str | None = None,
) -> dict[str, Any]:
    import torch

    return {
        "container_digest": container_digest or ("sha256:" + "1" * 64),
        "container_platform": "linux/amd64",
        "environment_lock_hash": environment_lock_hash or canonical_hash({"fixture": "lock"}),
        "gpu_model": "test-gpu",
        "gpu_compute_capability": "8.9",
        "nvidia_driver_version": "550.54.15",
        "cuda_runtime_version": str(torch.version.cuda) if torch.version.cuda else "cpu",
        "cudnn_version": "9",
        "pytorch_version": pytorch_version or str(torch.__version__),
        "mne_version": mne_version or str(mne.__version__),
        "deterministic_algorithms": True,
        "cudnn_deterministic": True,
        "cudnn_benchmark": False,
        "random_seed": 42,
    }


def model_spec_fixture(
    *,
    channels: int = 2,
    samples: int = 65,
    n_classes: int = 2,
    epochs: int = 1,
    batch_size: int = 4,
    learning_rate: float = 0.001,
    seed: int = 42,
    max_epochs_per_recording: int | None = None,
    model_spec_id: str = "EEGNET-FIXTURE-1",
) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "model_spec_id": model_spec_id,
        "architecture": "EEGNet",
        "source_file": "backend/training/eegnet.py",
        "n_classes": int(n_classes),
        "input": {"channels": int(channels), "samples": int(samples)},
        "params": {"F1": 4, "D": 2, "F2": 8, "kernel_length": 15, "dropout": 0.25},
        "training": {
            "epochs": int(epochs),
            "batch_size": int(batch_size),
            "learning_rate": float(learning_rate),
            "seed": int(seed),
            "max_epochs_per_recording": max_epochs_per_recording,
        },
    }


def make_tree_writable(path: Path) -> None:
    if not path.exists():
        return
    for root, dirs, files in os.walk(path):
        try:
            os.chmod(root, 0o755)
        except OSError:
            pass
        for name in dirs:
            try:
                os.chmod(Path(root) / name, 0o755)
            except OSError:
                pass
        for name in files:
            try:
                os.chmod(Path(root) / name, 0o644)
            except OSError:
                pass


def cleanup_readonly_tree(path: Path) -> None:
    make_tree_writable(path)
    shutil.rmtree(path, ignore_errors=True)


__all__ = [
    "build_governance_workspace",
    "cleanup_readonly_tree",
    "fixture_environment",
    "label_spec_2class",
    "label_spec_4class_run_conditioned",
    "make_fixture_edf_bytes",
    "make_fixture_files",
    "make_tree_writable",
    "model_spec_fixture",
    "preprocessing_spec_fixture",
]
