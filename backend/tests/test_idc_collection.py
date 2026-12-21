from __future__ import annotations

import json
import sys
from pathlib import Path

import pandas as pd
import pytest

from backend.governance import GovernanceError, GovernanceService, load_manifest
from backend.governance.checksum import sha256_file

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "datasets"))
import idc_collection  # noqa: E402


def sample_index() -> pd.DataFrame:
    return pd.DataFrame(
        [
            {
                "collection_id": "test_collection",
                "SeriesInstanceUID": "1.2.3.1",
                "StudyInstanceUID": "1.2.3",
                "instanceCount": 2,
                "series_size_MB": 1.5,
                "license_short_name": "CC BY 4.0",
                "Modality": "CT",
                "SeriesDescription": "A",
            },
            {
                "collection_id": "test_collection",
                "SeriesInstanceUID": "1.2.3.2",
                "StudyInstanceUID": "1.2.3",
                "instanceCount": 1,
                "series_size_MB": 0.5,
                "license_short_name": "CC BY 3.0",
                "Modality": "MR",
                "SeriesDescription": "B",
            },
            {
                "collection_id": "test_collection",
                "SeriesInstanceUID": "1.2.3.3",
                "StudyInstanceUID": "1.2.3",
                "instanceCount": 1,
                "series_size_MB": 0.1,
                "license_short_name": "CC BY-NC 4.0",
                "Modality": "CT",
                "SeriesDescription": "NC",
            },
            {
                "collection_id": "test_collection",
                "SeriesInstanceUID": "1.2.3.4",
                "StudyInstanceUID": "1.2.3",
                "instanceCount": 1,
                "series_size_MB": 0.1,
                "license_short_name": None,
                "Modality": "CT",
                "SeriesDescription": "Unknown",
            },
            {
                "collection_id": "test_collection",
                "SeriesInstanceUID": "1.2.3.5",
                "StudyInstanceUID": "1.2.3",
                "instanceCount": 1,
                "series_size_MB": 0.1,
                "license_short_name": "National Library of Medicine Terms and Conditions; May 21, 2019",
                "Modality": "CT",
                "SeriesDescription": "Other",
            },
        ]
    )


def test_idc_license_filter_excludes_noncommercial_and_unknown_per_series(tmp_path: Path) -> None:
    result = idc_collection.build_manifest_from_index(
        sample_index(),
        collection_id="test_collection",
        dataset_id="idc-test",
        version="1.0.0",
        idc_index_version="idc-index 0.14.0 / v26",
        captured_at="2026-12-20T00:00:00Z",
        citations=["Example citation"],
        write=False,
        workspace=tmp_path,
    )
    manifest = result["manifest"]
    uids = [entry["series_instance_uid"] for entry in manifest["entries"]]
    assert uids == ["1.2.3.1", "1.2.3.2"]
    assert result["excluded_series"] == 3
    assert all(item["reason"] == "LICENSE_NOT_ALLOWED_OR_UNKNOWN" for item in result["excluded"])
    assert {entry["license_id"] for entry in manifest["entries"]} == {"CC-BY-4.0", "CC-BY-3.0"}
    assert all(entry["idc_index_version"] == "idc-index 0.14.0 / v26" for entry in manifest["entries"])
    assert all(entry["instance_count"] >= 1 and entry["size_bytes"] > 0 for entry in manifest["entries"])
    preview = idc_collection.license_preview(manifest)
    assert any(item.startswith("attribution:") for item in preview["obligations"])
    assert preview["series_count"] == 2


def test_tracked_idc_manifest_is_series_level_cc_by_and_approved_for_download_only() -> None:
    loaded = load_manifest(ROOT, "qin-pet-phantom", "1.0.0")
    manifest = loaded.manifest
    assert manifest["tier"] == "T1"
    assert manifest["modality"] == "dicom"
    assert manifest["collection"] == "qin_pet_phantom"
    assert manifest["license"]["id"] == "CC-BY-3.0"
    assert manifest["license_verified"] is True
    assert len(manifest["entries"]) == 44
    for entry in manifest["entries"]:
        assert entry["license_id"] in {"CC-BY-3.0", "CC-BY-4.0"}
        assert "CC BY-NC" not in str(entry.get("license_short_name", ""))
        assert "idc_index_version" in entry and entry["idc_index_version"].startswith("idc-index ")
        assert entry["instance_count"] > 0
        assert entry["size_bytes"] > 0
    snapshot = ROOT / manifest["license"]["snapshot_path"]
    assert snapshot.is_file()
    assert sha256_file(snapshot) == manifest["license"]["snapshot_sha256"]
    approval = json.loads((ROOT / "datasets" / "approvals" / "qin-pet-phantom" / "1.0.0.json").read_text(encoding="utf-8"))
    assert approval["manifest_sha256"] == loaded.manifest_sha256
    assert approval["approved_for"] == {
        "download": True,
        "training": False,
        "demo": False,
        "redistribution": False,
        "remote_transfer": False,
    }


def test_idc_materialize_requires_confirmation_and_verifies_series_files(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    result = idc_collection.build_manifest_from_index(
        sample_index(),
        collection_id="test_collection",
        dataset_id="idc-test",
        version="1.0.0",
        idc_index_version="idc-index 0.14.0 / v26",
        captured_at="2026-12-20T00:00:00Z",
        citations=["Example citation"],
        write=True,
        workspace=workspace,
    )
    manifest = load_manifest(workspace, "idc-test", "1.0.0").manifest
    files_written: list[str] = []

    class FakeClient:
        def download_dicom_series(self, uids: list[str], target: str, **_kwargs: object) -> None:
            files_written.extend(uids)
            for uid in uids:
                count = 2 if uid == "1.2.3.1" else 1
                series_dir = Path(target) / uid
                series_dir.mkdir(parents=True, exist_ok=True)
                for index in range(count):
                    (series_dir / f"instance-{index}.dcm").write_bytes(f"synthetic-{uid}-{index}".encode())

    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as exc:
        idc_collection.materialize_idc(
            service, "idc-test", "1.0.0", confirmed=False, client_factory=FakeClient
        )
    assert exc.value.code == "DOWNLOAD_NOT_CONFIRMED"
    assert files_written == []
    materialized = idc_collection.materialize_idc(
        service, "idc-test", "1.0.0", confirmed=True, client_factory=FakeClient
    )
    assert materialized["ok"] is True
    assert materialized["series_count"] == 2
    assert materialized["file_count"] == 3
    assert "obligations" in materialized["license_preview"]
    lock = json.loads((data_root / "lockfiles" / "idc-test" / "1.0.0.json").read_text(encoding="utf-8"))
    assert len(lock["series"]) == 2
    assert lock["manifest_sha256"] == load_manifest(workspace, "idc-test", "1.0.0").manifest_sha256
    read = service.read_for_use("idc-test", "1.0.0", action="download")
    assert len(read["files"]) == 3

    # Wrong file count is rejected and quarantine cleanup leaves no formal raw data.
    workspace2 = tmp_path / "workspace2"
    data_root2 = tmp_path / "data2"
    idc_collection.build_manifest_from_index(
        sample_index(),
        collection_id="test_collection",
        dataset_id="idc-test",
        version="1.0.0",
        idc_index_version="idc-index 0.14.0 / v26",
        captured_at="2026-12-20T00:00:00Z",
        citations=["Example citation"],
        write=True,
        workspace=workspace2,
    )

    class BadClient:
        def download_dicom_series(self, uids: list[str], target: str, **_kwargs: object) -> None:
            for uid in uids:
                series_dir = Path(target) / uid
                series_dir.mkdir(parents=True, exist_ok=True)
                (series_dir / "only-one.dcm").write_bytes(b"one")

    service2 = GovernanceService(workspace2, data_root2)
    with pytest.raises(GovernanceError) as bad:
        idc_collection.materialize_idc(
            service2, "idc-test", "1.0.0", confirmed=True, client_factory=BadClient
        )
    assert bad.value.code == "CHECKSUM_MISMATCH"
    assert not (data_root2 / "raw" / "idc-test" / "1.0.0").exists()
    assert not (data_root2 / "quarantine" / "idc-test" / "1.0.0").exists()
    assert "idc_index_version" in manifest["notes"] or result["idc_index_version"].startswith("idc-index")
