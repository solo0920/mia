from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from backend.governance import GovernanceError, load_manifest
from backend.governance.checksum import sha256_file

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "datasets"))
import openneuro_dataset  # noqa: E402


def fake_dataset(*, license_value: str = "CC0", readme: str = "BIDS EEG dataset") -> dict:
    return {
        "id": "ds-test",
        "name": "Fake CC0 EEG",
        "latestSnapshot": {
            "tag": "1.0.0",
            "hexsha": "abc123",
            "created": "2026-01-01T00:00:00Z",
            "size": 10,
            "description": {
                "Name": "Fake CC0 EEG",
                "License": license_value,
                "DatasetDOI": "10.18112/openneuro.ds-test.v1.0.0",
                "Authors": ["Alice", "Bob"],
                "EthicsApprovals": None,
                "ReferencesAndLinks": [],
            },
            "readme": readme,
            "summary": {"size": 10, "totalFiles": 2, "subjects": ["1"], "modalities": ["eeg"], "tasks": ["task"], "sessions": []},
            "files": [
                {"filename": "dataset_description.json", "size": 3, "urls": ["https://example.invalid/a"]},
                {"filename": "sub-1/eeg/sub-1_task-test_eeg.edf", "size": 7, "urls": ["https://example.invalid/b"]},
            ],
        },
    }


def test_openneuro_assess_default_requires_cc0_and_no_dua() -> None:
    ok = openneuro_dataset.assess_snapshot(fake_dataset(), expected_tag="1.0.0", expected_hexsha="abc123")
    assert ok["license_id"] == "CC0-1.0"
    assert ok["dua_required"] is False

    with pytest.raises(GovernanceError) as tag_exc:
        openneuro_dataset.assess_snapshot(fake_dataset(), expected_tag="2.0.0")
    assert tag_exc.value.code == "SNAPSHOT_MISMATCH"

    with pytest.raises(GovernanceError) as hex_exc:
        openneuro_dataset.assess_snapshot(fake_dataset(), expected_hexsha="wrong")
    assert hex_exc.value.code == "SNAPSHOT_MISMATCH"

    for bad in ("CC BY-NC 4.0", "CC BY 4.0", None, "unknown"):
        with pytest.raises(GovernanceError) as license_exc:
            openneuro_dataset.assess_snapshot(fake_dataset(license_value=bad))  # type: ignore[arg-type]
        assert license_exc.value.code == "LICENSE_NOT_ALLOWED"

    with pytest.raises(GovernanceError) as dua_exc:
        openneuro_dataset.assess_snapshot(fake_dataset(readme="This dataset requires a Data Use Agreement (DUA)."))
    assert dua_exc.value.code == "DUA_REVIEW_REQUIRED"


def test_openneuro_builds_manifest_license_snapshot_and_approval(tmp_path: Path) -> None:
    dataset = fake_dataset()
    snapshot = openneuro_dataset.assess_snapshot(dataset, expected_tag="1.0.0", expected_hexsha="abc123")
    workspace = tmp_path / "workspace"
    result = openneuro_dataset.build_manifest_from_snapshot(
        snapshot,
        dataset_id="ds-test",
        version="1.0.0",
        captured_at="2026-12-20T00:00:00Z",
        workspace=workspace,
        dataset_name="Fake CC0 EEG",
    )
    assert result["license_id"] == "CC0-1.0"
    assert result["entries"] == 2
    loaded = load_manifest(workspace, "ds-test", "1.0.0")
    manifest = loaded.manifest
    assert manifest["snapshot"]["id"] == "1.0.0"
    assert manifest["dua"]["required"] is False
    assert manifest["license"]["id"] == "CC0-1.0"
    snapshot_file = workspace / manifest["license"]["snapshot_path"]
    assert snapshot_file.is_file()
    assert sha256_file(snapshot_file) == manifest["license"]["snapshot_sha256"]
    approval = json.loads((workspace / "datasets" / "approvals" / "ds-test" / "1.0.0.json").read_text(encoding="utf-8"))
    assert approval["manifest_sha256"] == loaded.manifest_sha256
    assert approval["approved_for"] == {
        "download": True,
        "training": False,
        "demo": False,
        "redistribution": False,
        "remote_transfer": False,
    }
    preview = openneuro_dataset.license_preview(manifest)
    assert preview["snapshot"]["id"] == "1.0.0"
    assert preview["dua"]["required"] is False
    assert preview["issues"] == []


def test_tracked_openneuro_manifest_records_snapshot_license_and_dua_fact() -> None:
    loaded = load_manifest(ROOT, "ds003805", "1.0.0")
    manifest = loaded.manifest
    assert manifest["tier"] == "T1"
    assert manifest["modality"] == "eeg"
    assert manifest["license"]["id"] == "CC0-1.0"
    assert manifest["license_verified"] is True
    assert manifest["snapshot"]["id"] == "1.0.0"
    assert manifest["snapshot"]["url"] == "https://openneuro.org/datasets/ds003805/versions/1.0.0"
    assert manifest["dua"]["required"] is False
    assert manifest["source"]["doi"] == "10.18112/openneuro.ds003805.v1.0.0"
    assert len(manifest["entries"]) == 12
    paths = {entry["path"] for entry in manifest["entries"]}
    assert "dataset_description.json" in paths
    assert "sub-1/eeg/sub-1_task-MultisensoryGammaEntrainment_eeg.set" in paths
    assert all(entry["license_id"] == "CC0-1.0" for entry in manifest["entries"])
    snapshot = ROOT / manifest["license"]["snapshot_path"]
    assert snapshot.is_file()
    snapshot_text = snapshot.read_text(encoding="utf-8")
    assert "Snapshot hexsha: eeb564fc125a8f3fe658c72a34602991606b9074" in snapshot_text
    assert "License: CC0 -> CC0-1.0" in snapshot_text
    assert "DUA required: False" in snapshot_text
    assert sha256_file(snapshot) == manifest["license"]["snapshot_sha256"]
    approval = json.loads((ROOT / "datasets" / "approvals" / "ds003805" / "1.0.0.json").read_text(encoding="utf-8"))
    assert approval["manifest_sha256"] == loaded.manifest_sha256
    assert approval["approved_for"]["download"] is True
    assert approval["approved_for"]["remote_transfer"] is False
