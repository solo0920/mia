from __future__ import annotations

import json
import shutil
from pathlib import Path

import mne
import numpy as np
import pytest

from backend.governance import GovernanceError, GovernanceService
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.training import train_baseline


def make_fif_bytes(seed: int) -> bytes:
    rng = np.random.default_rng(seed)
    sfreq = 128.0
    n_samples = int(sfreq * 20)
    channels = [f"EEG {index}" for index in range(8)]
    data = rng.normal(0.0, 1e-5, size=(len(channels), n_samples))
    info = mne.create_info(channels, sfreq, ch_types="eeg")
    raw = mne.io.RawArray(data, info, verbose="ERROR")
    raw.set_annotations(
        mne.Annotations(
            onset=[1.0, 5.0, 9.0, 13.0],
            duration=[1.0, 1.0, 1.0, 1.0],
            description=["T1", "T2", "T1", "T2"],
        )
    )
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "raw.fif"
        raw.save(str(path), overwrite=True, verbose="ERROR")
        return path.read_bytes()


def make_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    snapshot = "Synthetic training license snapshot\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / "eeg-train-test" / "1.0.0.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    files = {
        "S001/S001R04.fif": make_fif_bytes(1),
        "S002/S002R04.fif": make_fif_bytes(2),
    }
    manifest = {
        "schema_version": 1,
        "dataset_id": "eeg-train-test",
        "version": "1.0.0",
        "title": "Synthetic EEG Training Test",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": "Local test", "url": "https://example.invalid/train/", "doi": None},
        "license": {
            "id": "CC-BY-4.0",
            "url": "https://creativecommons.org/licenses/by/4.0/",
            "snapshot_path": "datasets/license-snapshots/eeg-train-test/1.0.0.txt",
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
    manifest_path = workspace / "datasets" / "manifests" / "eeg-train-test" / "1.0.0.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(manifest_text, encoding="utf-8")
    approval = {
        "schema_version": 1,
        "manifest_sha256": sha256_bytes(manifest_text.encode("utf-8")),
        "license_snapshot_sha256": manifest["license"]["snapshot_sha256"],
        "approved_for": {
            "download": True,
            "training": True,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "training test fixture",
    }
    approval_path = workspace / "datasets" / "approvals" / "eeg-train-test" / "1.0.0.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict:
        relative = destination.as_posix().split("/downloads/eeg-train-test/1.0.0/", 1)[1]
        content = files[relative]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    service = GovernanceService(workspace, data_root, downloader=fake_downloader)
    service.materialize("eeg-train-test", "1.0.0")
    return workspace, data_root


def test_training_gate_revalidates_hash_preprocesses_and_saves_lineage(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)
    config = {
        "epochs": 1,
        "k_folds": 2,
        "batch_size": 4,
        "seed": 123,
        "max_epochs_per_recording": 2,
        "tmin": 0.0,
        "tmax": 1.5,
        "resample": 128.0,
        "kernel_length": 16,
        "device": "cpu",
    }
    result = train_baseline(service, "eeg-train-test", "1.0.0", config=config, run_id="test-run")
    lineage_path = Path(result["lineage_path"])
    assert lineage_path.is_file()
    lineage = json.loads(lineage_path.read_text(encoding="utf-8"))
    assert lineage["dataset_id"] == "eeg-train-test"
    assert lineage["version"] == "1.0.0"
    assert lineage["manifest_sha256"] == result["lineage"]["manifest_sha256"]
    assert lineage["config"]["seed"] == 123
    assert lineage["seed"] == 123
    assert lineage["subjects"] == ["S001", "S002"]
    assert len(lineage["splits"]) == 2
    for split in lineage["splits"]:
        assert set(split["train_subjects"]).isdisjoint(set(split["val_subjects"]))
        assert set(split["train_subjects"]) | set(split["val_subjects"]) == {"S001", "S002"}
    assert lineage["preprocessing"]["n_epochs"] == 4
    assert lineage["preprocessing"]["channels"] == 8
    assert lineage["checkpoints"]
    for checkpoint in lineage["checkpoints"]:
        assert Path(checkpoint["path"]).is_file()
        assert sha256_file(Path(checkpoint["path"])) == checkpoint["sha256"]
    assert lineage["checkpoint_sha256"] == lineage["checkpoints"][-1]["sha256"]
    assert lineage["emotion_recognition_claimed"] is False
    assert "非臨床診斷" in lineage["non_clinical_notice"]
    assert any(item.startswith("attribution:") for item in lineage["obligations"])
    assert all(sha256_file(Path(item["absolute_path"])) == item["sha256"] for item in service.read_for_use("eeg-train-test", "1.0.0", action="training")["files"])
    events = [json.loads(line)["event"] for path in sorted((data_root / "audit").glob("audit-*.jsonl")) for line in path.read_text().splitlines() if line.strip()]
    assert "usage_read" in events
    assert "training_completed" in events


def test_training_rejects_tampered_files_and_unapproved_training(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)
    raw_file = data_root / "raw" / "eeg-train-test" / "1.0.0" / "S001" / "S001R04.fif"
    raw_file.write_bytes(b"tampered-bytes")
    with pytest.raises(GovernanceError) as exc:
        train_baseline(service, "eeg-train-test", "1.0.0", config={"epochs": 1, "k_folds": 2, "device": "cpu"})
    assert exc.value.code == "CHECKSUM_MISMATCH"
    events = [json.loads(line)["event"] for path in sorted((data_root / "audit").glob("audit-*.jsonl")) for line in path.read_text().splitlines() if line.strip()]
    assert "read_checksum_failed" in events
    assert "training_completed" not in events

    # Unapproved training action is denied before reading any file.
    workspace2, data_root2 = make_workspace(tmp_path / "denied")
    approval_path = workspace2 / "datasets" / "approvals" / "eeg-train-test" / "1.0.0.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    approval["approved_for"]["training"] = False
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    service2 = GovernanceService(workspace2, data_root2)
    with pytest.raises(GovernanceError) as denied:
        train_baseline(service2, "eeg-train-test", "1.0.0", config={"epochs": 1, "k_folds": 2, "device": "cpu"})
    assert denied.value.code == "GATE_DENIED"
    assert not (data_root2 / "models").exists()
