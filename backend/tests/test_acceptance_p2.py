from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import mne
import numpy as np

from backend.governance import GovernanceService, load_manifest
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.training import train_baseline

ROOT = Path(__file__).resolve().parents[2]
T0_DATASET = "t0-synthetic-demo"
T0_VERSION = "1.0.0"


def run_materialize_cli(workspace: Path, data_root: Path, dataset_id: str, version: str) -> dict:
    completed = subprocess.run(
        [
            sys.executable,
            "-m",
            "backend.governance",
            "--workspace-root",
            str(workspace),
            "--data-root",
            str(data_root),
            "materialize",
            dataset_id,
            "--version",
            version,
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    return json.loads(completed.stdout)


def make_t1_workspace(tmp_path: Path) -> tuple[Path, Path, dict[str, bytes]]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "eeg-rebuild-test"
    version = "1.0.0"
    snapshot = "T1 rebuild license snapshot\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / dataset_id / f"{version}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    files = {
        "S001/S001R04.edf": b"deterministic-edf-s001-r04",
        "S002/S002R04.edf": b"deterministic-edf-s002-r04",
    }
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "T1 Rebuild Test",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": "Local test source", "url": "https://example.invalid/t1/", "doi": None},
        "license": {
            "id": "ODC-By-1.0",
            "url": "https://opendatacommons.org/licenses/by/1-0/",
            "snapshot_path": f"datasets/license-snapshots/{dataset_id}/{version}.txt",
            "snapshot_sha256": sha256_bytes(snapshot.encode("utf-8")),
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
            for path, content in files.items()
        ],
    }
    manifest_path = workspace / "datasets" / "manifests" / dataset_id / f"{version}.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(text, encoding="utf-8")
    approval = {
        "schema_version": 1,
        "manifest_sha256": sha256_bytes(text.encode("utf-8")),
        "license_snapshot_sha256": manifest["license"]["snapshot_sha256"],
        "approved_for": {
            "download": True,
            "training": True,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "P2 rebuild test",
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return workspace, data_root, files


def fake_downloader_for(files: dict[str, bytes]):
    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict:
        relative = destination.as_posix().split("/downloads/eeg-rebuild-test/1.0.0/", 1)[1]
        content = files[relative]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    return fake_downloader


def test_p2_t0_rebuild_after_deleting_data_root_is_bit_reproducible(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    data_root = tmp_path / "data"
    first = run_materialize_cli(workspace, data_root, T0_DATASET, T0_VERSION)
    first_hashes = {item["path"]: item["actual_sha256"] for item in first["files"]}
    lockfile_rel = "lockfiles/t0-synthetic-demo/1.0.0.json"
    first_lock = json.loads((data_root / lockfile_rel).read_text(encoding="utf-8"))
    manifest = load_manifest(workspace, T0_DATASET, T0_VERSION).manifest
    manifest_sizes = {entry["path"]: entry["size_bytes"] for entry in manifest["entries"]}
    assert {item["path"]: item["size_bytes"] for item in first["files"]} == manifest_sizes

    shutil.rmtree(data_root)
    assert not data_root.exists()
    second = run_materialize_cli(workspace, data_root, T0_DATASET, T0_VERSION)
    second_hashes = {item["path"]: item["actual_sha256"] for item in second["files"]}
    assert second_hashes == first_hashes
    second_lock = json.loads((data_root / lockfile_rel).read_text(encoding="utf-8"))
    assert second_lock["files"] == first_lock["files"]
    assert second_lock["manifest_sha256"] == load_manifest(workspace, T0_DATASET, T0_VERSION).manifest_sha256
    for relative, expected in second_hashes.items():
        raw = data_root / "raw" / T0_DATASET / T0_VERSION / relative
        assert sha256_file(raw) == expected
    service = GovernanceService(workspace, data_root)
    read = service.read_for_use(T0_DATASET, T0_VERSION, action="training")
    assert read["ok"] is True
    events = [
        json.loads(line)["event"]
        for path in sorted((data_root / "audit").glob("audit-*.jsonl"))
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert "download_completed" in events and "usage_read" in events


def test_p2_t1_rebuild_matches_manifest_checksums(tmp_path: Path) -> None:
    workspace, data_root, files = make_t1_workspace(tmp_path)
    service = GovernanceService(workspace, data_root, downloader=fake_downloader_for(files))
    first = service.materialize("eeg-rebuild-test", "1.0.0")
    first_lock = json.loads(Path(first["lockfile_path"]).read_text(encoding="utf-8"))
    manifest = load_manifest(workspace, "eeg-rebuild-test", "1.0.0").manifest
    manifest_by_path = {entry["path"]: entry for entry in manifest["entries"]}
    for item in first["files"]:
        assert item["actual_sha256"] == item["source_sha256"] == manifest_by_path[item["path"]]["source_sha256"]
        assert item["size_bytes"] == manifest_by_path[item["path"]]["size_bytes"]
    shutil.rmtree(data_root)
    service2 = GovernanceService(workspace, data_root, downloader=fake_downloader_for(files))
    second = service2.materialize("eeg-rebuild-test", "1.0.0")
    second_lock = json.loads(Path(second["lockfile_path"]).read_text(encoding="utf-8"))
    assert second_lock["files"] == first_lock["files"]
    assert {item["path"]: item["actual_sha256"] for item in second["files"]} == {
        path: entry["source_sha256"] for path, entry in manifest_by_path.items()
    }


def _fif_bytes(seed: int) -> bytes:
    rng = np.random.default_rng(seed)
    sfreq = 128.0
    data = rng.normal(0.0, 1e-5, size=(8, int(sfreq * 20)))
    info = mne.create_info([f"EEG {index}" for index in range(8)], sfreq, ch_types="eeg")
    raw = mne.io.RawArray(data, info, verbose="ERROR")
    raw.set_annotations(
        mne.Annotations(
            onset=[1.0, 5.0, 9.0, 13.0],
            duration=[1.0, 1.0, 1.0, 1.0],
            description=["T1", "T2", "T1", "T2"],
        )
    )
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "raw.fif"
        raw.save(str(path), overwrite=True, verbose="ERROR")
        return path.read_bytes()


def test_p2_model_lineage_is_traceable_to_dataset_manifest_seed_and_checkpoint(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    snapshot = "Model lineage license snapshot\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / "eeg-lineage" / "1.0.0.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    files = {"S001/S001R04.fif": _fif_bytes(1), "S002/S002R04.fif": _fif_bytes(2)}
    manifest = {
        "schema_version": 1,
        "dataset_id": "eeg-lineage",
        "version": "1.0.0",
        "title": "EEG Lineage Test",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": "Local lineage test", "url": "https://example.invalid/lineage/", "doi": None},
        "license": {
            "id": "CC-BY-4.0",
            "url": "https://creativecommons.org/licenses/by/4.0/",
            "snapshot_path": "datasets/license-snapshots/eeg-lineage/1.0.0.txt",
            "snapshot_sha256": sha256_bytes(snapshot.encode("utf-8")),
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "entries": [
            {
                "path": path,
                "size_bytes": len(content),
                "source_sha256": sha256_bytes(content),
                "license_id": "CC-BY-4.0",
            }
            for path, content in files.items()
        ],
    }
    manifest_path = workspace / "datasets" / "manifests" / "eeg-lineage" / "1.0.0.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(text, encoding="utf-8")
    approval = {
        "schema_version": 1,
        "manifest_sha256": sha256_bytes(text.encode("utf-8")),
        "license_snapshot_sha256": manifest["license"]["snapshot_sha256"],
        "approved_for": {
            "download": True,
            "training": True,
            "demo": False,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "P2 lineage test",
    }
    approval_path = workspace / "datasets" / "approvals" / "eeg-lineage" / "1.0.0.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict:
        relative = destination.as_posix().split("/downloads/eeg-lineage/1.0.0/", 1)[1]
        content = files[relative]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    service = GovernanceService(workspace, data_root, downloader=fake_downloader)
    service.materialize("eeg-lineage", "1.0.0")
    loaded = load_manifest(workspace, "eeg-lineage", "1.0.0")
    result = train_baseline(
        service,
        "eeg-lineage",
        "1.0.0",
        config={
            "epochs": 1,
            "k_folds": 2,
            "batch_size": 4,
            "seed": 77,
            "max_epochs_per_recording": 2,
            "tmin": 0.0,
            "tmax": 1.5,
            "kernel_length": 16,
            "device": "cpu",
        },
        run_id="lineage-check",
    )
    lineage = json.loads(Path(result["lineage_path"]).read_text(encoding="utf-8"))
    assert lineage["dataset_id"] == "eeg-lineage"
    assert lineage["version"] == "1.0.0"
    assert lineage["manifest_sha256"] == loaded.manifest_sha256
    assert lineage["seed"] == 77
    assert lineage["config"]["seed"] == 77
    assert lineage["config"]["k_folds"] == 2
    assert lineage["config"]["epochs"] == 1
    assert lineage["preprocessing"]["l_freq"] == 1.0
    assert lineage["preprocessing"]["h_freq"] == 40.0
    assert lineage["preprocessing"]["resample"] == 128.0
    assert all(set(split["train_subjects"]).isdisjoint(set(split["val_subjects"])) for split in lineage["splits"])
    assert any(item.startswith("attribution:") for item in lineage["obligations"])
    assert lineage["emotion_recognition_claimed"] is False
    lockfile = json.loads((data_root / "lockfiles" / "eeg-lineage" / "1.0.0.json").read_text(encoding="utf-8"))
    lock_by_path = {item["path"]: item for item in lockfile["files"]}
    for item in lineage["input_files"]:
        assert item["sha256"] == lock_by_path[item["path"]]["actual_sha256"]
        assert sha256_file(data_root / "raw" / "eeg-lineage" / "1.0.0" / item["path"]) == item["sha256"]
    assert lineage["checkpoint_sha256"] == lineage["checkpoints"][-1]["sha256"]
    assert sha256_file(Path(lineage["checkpoints"][-1]["path"])) == lineage["checkpoint_sha256"]
