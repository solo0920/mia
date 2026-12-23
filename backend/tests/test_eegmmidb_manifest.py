from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from backend.governance import GovernanceService, load_manifest
from backend.governance.checksum import is_sha256_hex, sha256_bytes, sha256_file

ROOT = Path(__file__).resolve().parents[2]
DATASET_ID = "eegmmidb"
VERSION = "1.0.0"


def test_eegmmidb_manifest_approval_and_license_snapshot_are_complete() -> None:
    workspace = ROOT
    loaded = load_manifest(workspace, DATASET_ID, VERSION)
    manifest = loaded.manifest
    assert manifest["tier"] == "T1"
    assert manifest["modality"] == "eeg"
    assert manifest["license"]["id"] == "ODC-By-1.0"
    assert manifest["license_verified"] is True
    assert manifest["source"]["doi"] == "10.13026/C28G6P"
    assert manifest["source"]["url"] == "https://physionet.org/files/eegmmidb/1.0.0/"
    subjects = sorted({entry["path"].split("/")[0] for entry in manifest["entries"]})
    assert len(subjects) == 30
    assert subjects == [f"S{index:03d}" for index in range(1, 31)]
    assert len(manifest["entries"]) == 180
    for entry in manifest["entries"]:
        assert entry["license_id"] == "ODC-By-1.0"
        assert is_sha256_hex(entry["source_sha256"]), entry
        assert entry["size_bytes"] > 0
    snapshot_path = workspace / manifest["license"]["snapshot_path"]
    assert snapshot_path.is_file()
    assert sha256_file(snapshot_path) == manifest["license"]["snapshot_sha256"]
    approval_path = workspace / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    assert approval["manifest_sha256"] == loaded.manifest_sha256
    assert approval["license_snapshot_sha256"] == manifest["license"]["snapshot_sha256"]
    assert approval["approved_for"] == {
        "download": True,
        "training": True,
        "demo": True,
        "redistribution": False,
        "remote_transfer": False,
    }
    # Gate decisions use the copied workspace in another test; here just ensure hashes line up.


def test_generic_materialize_downloads_scoped_files_verifies_hashes_and_gate(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    files = {
        "S001/S001R04.edf": b"synthetic-edf-content-deterministic",
        "S001/S001R08.edf": b"second-synthetic-edf-content",
    }
    snapshot = tmp_path / "snapshot.txt"
    snapshot.write_text("synthetic license snapshot\n", encoding="utf-8")
    snapshot_text = snapshot.read_text(encoding="utf-8")
    manifest = {
        "schema_version": 1,
        "dataset_id": "eeg-test",
        "version": "1.0.0",
        "title": "Synthetic T1 EEG Test",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": "Local test source", "url": "https://example.invalid/eeg-test/", "doi": None},
        "license": {
            "id": "ODC-By-1.0",
            "url": "https://opendatacommons.org/licenses/by/1-0/",
            "snapshot_path": "datasets/license-snapshots/eeg-test/1.0.0.txt",
            "snapshot_sha256": sha256_bytes(snapshot_text.encode("utf-8")),
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "entries": [
            {
                "path": name,
                "size_bytes": len(content),
                "source_sha256": sha256_bytes(content),
                "license_id": "ODC-By-1.0",
            }
            for name, content in files.items()
        ],
    }
    manifest_path = workspace / "datasets" / "manifests" / "eeg-test" / "1.0.0.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(manifest_text, encoding="utf-8")
    snapshot_target = workspace / "datasets" / "license-snapshots" / "eeg-test" / "1.0.0.txt"
    snapshot_target.parent.mkdir(parents=True, exist_ok=True)
    snapshot_target.write_text(snapshot_text, encoding="utf-8")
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
        "review_note": "test approval",
    }
    approval_path = workspace / "datasets" / "approvals" / "eeg-test" / "1.0.0.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    calls: list[dict[str, object]] = []

    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict[str, object]:
        calls.append({"url": url, "path": str(destination), "expected_size": expected_size, "resume": resume})
        relative = destination.as_posix().split("/downloads/eeg-test/1.0.0/", 1)[1]
        content = files[relative]
        assert expected_size == len(content)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    service = GovernanceService(workspace, data_root, downloader=fake_downloader)
    result = service.materialize("eeg-test", "1.0.0")
    assert result["ok"] is True
    assert len(calls) == 2
    assert calls[0]["url"] == "https://example.invalid/eeg-test/S001/S001R04.edf"
    assert all(item["source_hash_provided"] for item in result["files"])
    for item in result["files"]:
        raw_path = data_root / "raw" / "eeg-test" / "1.0.0" / item["path"]
        assert raw_path.is_file()
        assert sha256_file(raw_path) == item["actual_sha256"] == item["source_sha256"]
    read = service.read_for_use("eeg-test", "1.0.0", action="training")
    assert read["ok"] is True

    # Hash mismatch rejects and leaves no formal raw files.
    workspace_bad = tmp_path / "workspace-bad"
    shutil.copytree(workspace, workspace_bad)
    bad_manifest_path = workspace_bad / "datasets" / "manifests" / "eeg-test" / "1.0.0.json"
    bad_manifest = json.loads(bad_manifest_path.read_text(encoding="utf-8"))
    bad_manifest["entries"][0]["source_sha256"] = "0" * 64
    bad_text = json.dumps(bad_manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    bad_manifest_path.write_text(bad_text, encoding="utf-8")
    bad_approval_path = workspace_bad / "datasets" / "approvals" / "eeg-test" / "1.0.0.json"
    bad_approval = json.loads(bad_approval_path.read_text(encoding="utf-8"))
    bad_approval["manifest_sha256"] = sha256_bytes(bad_text.encode("utf-8"))
    bad_approval_path.write_text(json.dumps(bad_approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    bad_service = GovernanceService(workspace_bad, tmp_path / "data-bad", downloader=fake_downloader)
    from backend.governance import GovernanceError

    with pytest.raises(GovernanceError) as exc:
        bad_service.materialize("eeg-test", "1.0.0")
    assert exc.value.code == "CHECKSUM_MISMATCH"
    assert not (tmp_path / "data-bad" / "raw" / "eeg-test" / "1.0.0").exists()
    assert not (tmp_path / "data-bad" / "quarantine" / "eeg-test" / "1.0.0").exists()
