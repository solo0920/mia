from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from backend.governance import GovernanceError, GovernanceService, OcrResult, inspect_dicom, load_manifest
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.governance.t0 import generate_content

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "fixtures" / "dicom-privacy"


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def simulated_ocr(_tmp: Path, dataset: object) -> OcrResult:
    pixels = dataset.pixel_array  # type: ignore[attr-defined]
    if int(pixels.min()) != int(pixels.max()):
        return OcrResult(executed=True, text="SIMULATED BURNED-IN TEXT")
    return OcrResult(executed=True, text="")


def make_privacy_workspace(tmp_path: Path, fixture_name: str) -> tuple[Path, Path, str]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "t0-p1-privacy"
    version = "1.0.0"
    content = (FIXTURES / fixture_name).read_bytes()
    snapshot = "P1 privacy fixture license\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / dataset_id / f"{version}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    relative = f"dicom/{fixture_name}"
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "T0 P1 Privacy Fixture",
        "modality": "dicom",
        "tier": "T0",
        "source": {"name": "MIA T0 Privacy Fixture", "url": "https://example.invalid/t0-p1/", "doi": None},
        "license": {
            "id": "CC0-1.0",
            "url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "snapshot_path": f"datasets/license-snapshots/{dataset_id}/{version}.txt",
            "snapshot_sha256": sha256_bytes(snapshot.encode("utf-8")),
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "entries": [
            {
                "path": relative,
                "size_bytes": len(content),
                "source_sha256": sha256_bytes(content),
                "license_id": "CC0-1.0",
            }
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
            "training": True,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "P1 privacy fixture",
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict:
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    service = GovernanceService(workspace, data_root, downloader=fake_downloader)
    service.materialize(dataset_id, version)
    return workspace, data_root, relative


def test_p1_privacy_gate_and_traceability(tmp_path: Path) -> None:
    # T0 fixtures cover identifiers, private tags, burned-in text, SR and clean control.
    assert inspect_dicom(FIXTURES / "privacy_patient_tags.dcm", ocr_engine=simulated_ocr).status == "fail"
    assert inspect_dicom(FIXTURES / "privacy_private_tags.dcm", ocr_engine=simulated_ocr).status == "fail"
    assert inspect_dicom(FIXTURES / "privacy_burned_in_text.dcm", ocr_engine=simulated_ocr).status == "fail"
    clean = inspect_dicom(FIXTURES / "privacy_clean.dcm", ocr_engine=simulated_ocr)
    assert clean.status == "pass"
    assert "非去識別化保證" in clean.privacy_notice
    missing = inspect_dicom(FIXTURES / "privacy_clean.dcm", ocr_engine=missing_ocr)
    assert missing.status == "manual_review"
    assert "OCR_UNAVAILABLE" in missing.finding_codes
    assert inspect_dicom(FIXTURES / "privacy_structured_report.dcm", ocr_engine=simulated_ocr).status == "manual_review"

    workspace, data_root, relative = make_privacy_workspace(tmp_path / "clean", "privacy_clean.dcm")
    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as exc:
        service.verify_dicom_import(
            "t0-p1-privacy", "1.0.0", relative, ocr_engine=missing_ocr
        )
    assert exc.value.code == "PRIVACY_MANUAL_REVIEW_REQUIRED"
    review = service.record_privacy_review(
        "t0-p1-privacy",
        "1.0.0",
        relative,
        review_note="P1 人工審查：無 burned-in text",
        ocr_engine=missing_ocr,
    )
    assert review["ok"] is True
    allowed = service.verify_dicom_import("t0-p1-privacy", "1.0.0", relative, ocr_engine=missing_ocr)
    assert allowed["ok"] is True
    assert allowed["status"] == "manual_review"
    assert "非去識別化保證" in allowed["privacy_notice"]

    # Burned-in text fail is always blocked and cannot be unlocked.
    failed_workspace, failed_data, failed_relative = make_privacy_workspace(
        tmp_path / "burned", "privacy_burned_in_text.dcm"
    )
    failed_service = GovernanceService(failed_workspace, failed_data)
    with pytest.raises(GovernanceError) as failed_exc:
        failed_service.verify_dicom_import(
            "t0-p1-privacy", "1.0.0", failed_relative, ocr_engine=simulated_ocr
        )
    assert failed_exc.value.code == "PRIVACY_INSPECTION_FAILED"
    with pytest.raises(GovernanceError) as record_exc:
        failed_service.record_privacy_review(
            "t0-p1-privacy",
            "1.0.0",
            failed_relative,
            review_note="不得放行",
            ocr_engine=simulated_ocr,
        )
    assert record_exc.value.code == "PRIVACY_INSPECTION_FAILED"

    # Orthanc demo security static guarantees + integration test coverage presence.
    compose = (ROOT / "docker-compose.demo.yml").read_text(encoding="utf-8")
    assert "0.0.0.0" not in compose
    assert "127.0.0.1:" in compose
    assert 'ORTHANC__DICOM_WEB__ENABLE_STOW: "false"' in compose
    assert 'ORTHANC__AUTHENTICATION_ENABLED: "true"' in compose
    integration = (ROOT / "tests" / "integration" / "orthanc-demo.test.ts").read_text(encoding="utf-8")
    assert "expect(anonymous.status).toBe(401)" in integration
    assert "dimseEcho" in integration and "dimseFindStudies" in integration and "dimseGet" in integration

    # Traceability: every tracked dataset has source/version/license snapshot/manifest hash.
    manifests_root = ROOT / "datasets" / "manifests"
    tracked = [
        (dataset_dir.name, file.stem)
        for dataset_dir in sorted(manifests_root.iterdir())
        if dataset_dir.is_dir()
        for file in sorted(dataset_dir.glob("*.json"))
    ]
    assert {dataset_id for dataset_id, _ in tracked} >= {
        "t0-synthetic-demo",
        "eegmmidb",
        "qin-pet-phantom",
        "ds003805",
    }
    catalog_service = GovernanceService(workspace, data_root)
    for dataset_id, version in tracked:
        loaded = load_manifest(ROOT, dataset_id, version)
        manifest = loaded.manifest
        assert manifest["source"]["name"] and manifest["source"]["url"]
        assert manifest["version"] == version
        snapshot_path = ROOT / manifest["license"]["snapshot_path"]
        assert snapshot_path.is_file(), dataset_id
        assert sha256_file(snapshot_path) == manifest["license"]["snapshot_sha256"]
        approval = json.loads(
            (ROOT / "datasets" / "approvals" / dataset_id / f"{version}.json").read_text(encoding="utf-8")
        )
        assert approval["manifest_sha256"] == loaded.manifest_sha256
        assert approval["license_snapshot_sha256"] == manifest["license"]["snapshot_sha256"]
        assert "privacy_notice" in catalog_service._summarize_dataset(dataset_id, version)
        assert "non_clinical_notice" in catalog_service._summarize_dataset(dataset_id, version)

    # Download + usage records for the materialized privacy workspace are traceable in audit/detail.
    service.read_for_use("t0-p1-privacy", "1.0.0", action="training")
    detail = service.dataset_detail("t0-p1-privacy", "1.0.0")
    assert detail["source"]["name"] == "MIA T0 Privacy Fixture"
    assert detail["license"]["snapshot_path"]
    assert detail["manifest_sha256"]
    events = [record["event"] for record in detail["usage_records"]]
    assert "download_completed" in events
    assert "usage_read" in events
    assert "privacy_manual_review_recorded" in events
    audit_entries = [
        json.loads(line)
        for path in sorted((data_root / "audit").glob("audit-*.jsonl"))
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    download_entries = [entry for entry in audit_entries if entry["event"] == "download_completed"]
    assert download_entries and download_entries[-1]["manifest_sha256"] == detail["manifest_sha256"]
    assert download_entries[-1]["files"][0]["actual_sha256"] == sha256_file(
        data_root / "raw" / "t0-p1-privacy" / "1.0.0" / relative
    )
