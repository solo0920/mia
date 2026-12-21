from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

from backend.governance import GovernanceError, GovernanceService, OcrResult, inspect_dicom
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.governance.t0 import generate_content

ROOT = Path(__file__).resolve().parents[2]


def write_dicom(path: Path, *, patient: bool = False, private: bool = False, sr: bool = False, populated: bool = True) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.88.11" if sr else "1.2.840.10008.5.1.4.1.1.2"
    meta.MediaStorageSOPInstanceUID = generate_uid()
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = FileDataset(str(path), {}, file_meta=meta, preamble=b"\x00" * 128)
    ds.SOPClassUID = meta.MediaStorageSOPClassUID
    ds.SOPInstanceUID = meta.MediaStorageSOPInstanceUID
    ds.Modality = "SR" if sr else "CT"
    if patient:
        ds.PatientName = "DOE^JOHN"
        ds.PatientID = "P001"
    if private:
        ds.add_new((0x0011, 0x1010), "LO", "PRIVATE^IDENTIFIER")
    if sr:
        ds.add_new((0x0040, 0xA730), "SQ", Sequence([Dataset()]))
        ds.ContentSequence = Sequence([Dataset()])
        ds.ContentSequence[0].TextValue = "Report text"
    else:
        ds.Rows = 4
        ds.Columns = 4
        ds.SamplesPerPixel = 1
        ds.PhotometricInterpretation = "MONOCHROME2"
        ds.BitsAllocated = 16
        ds.BitsStored = 16
        ds.HighBit = 15
        ds.PixelRepresentation = 0
        if populated:
            ds.PixelData = b"\x00\x01" * 16
        else:
            ds.PixelData = b"\x00" * 32
    ds.save_as(str(path), enforce_file_format=True)
    return path


def ok_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=True, text="")


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def text_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=True, text="DOE JOHN")


def make_clean_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "t0-privacy-test"
    version = "1.0.0"
    snapshot = "T0 synthetic privacy fixture license\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / dataset_id / f"{version}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    content = generate_content("dicom/synthetic_privacy_t0.dcm", "mia-t0-v1")
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "T0 Privacy Test",
        "modality": "dicom",
        "tier": "T0",
        "source": {"name": "MIA T0 Synthetic Generator", "url": "synthetic://t0-privacy-test", "doi": None},
        "license": {
            "id": "CC0-1.0",
            "url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "snapshot_path": f"datasets/license-snapshots/{dataset_id}/{version}.txt",
            "snapshot_sha256": sha256_bytes(snapshot.encode("utf-8")),
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "generator": {"kind": "t0-synthetic", "seed": "mia-t0-v1"},
        "entries": [
            {
                "path": "dicom/synthetic_privacy_t0.dcm",
                "size_bytes": len(content),
                "source_sha256": None,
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
        "review_note": "test fixture",
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return workspace, data_root


def test_inspection_classifies_tags_private_sr_burned_in_and_ocr(tmp_path: Path) -> None:
    clean = write_dicom(tmp_path / "clean.dcm")
    passed = inspect_dicom(clean, ocr_engine=ok_ocr)
    assert passed.status == "pass"
    assert passed.privacy_notice == "通過指定自動檢查，非去識別化保證。此檢查僅為輔助過濾，T1 公開資料重點是異常偵測。"

    unavailable = inspect_dicom(clean, ocr_engine=missing_ocr)
    assert unavailable.status == "manual_review"
    assert "OCR_UNAVAILABLE" in unavailable.finding_codes
    assert unavailable.ocr_executed is False

    ident = write_dicom(tmp_path / "ident.dcm", patient=True)
    result = inspect_dicom(ident, ocr_engine=ok_ocr)
    assert result.status == "fail"
    assert "PATIENT_IDENTIFYING_TAGS" in result.finding_codes
    tags = next(f for f in result.findings if f.code == "PATIENT_IDENTIFYING_TAGS").tags
    assert any("PatientName" in tag for tag in tags)
    assert any("PatientID" in tag for tag in tags)

    private = write_dicom(tmp_path / "private.dcm", private=True)
    private_result = inspect_dicom(private, ocr_engine=ok_ocr)
    assert private_result.status == "fail"
    assert "PRIVATE_TAGS" in private_result.finding_codes

    sr = write_dicom(tmp_path / "sr.dcm", sr=True)
    sr_result = inspect_dicom(sr, ocr_engine=ok_ocr)
    assert sr_result.status == "manual_review"
    assert "STRUCTURED_REPORT_REQUIRES_REVIEW" in sr_result.finding_codes

    burned = inspect_dicom(clean, ocr_engine=text_ocr)
    assert burned.status == "fail"
    assert "BURNED_IN_TEXT_DETECTED" in burned.finding_codes


def test_t0_privacy_fixtures_are_deterministic_and_detect_expected_findings(tmp_path: Path) -> None:
    fixtures = ROOT / "tests" / "fixtures" / "dicom-privacy"

    # Re-generating the tracked fixtures must be bit-for-bit reproducible.
    regenerated = tmp_path / "regenerated"
    completed = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "generate_dicom_privacy_fixtures.py"), str(regenerated)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    for original in sorted(fixtures.glob("*.dcm")):
        assert (regenerated / original.name).read_bytes() == original.read_bytes()

    patient = inspect_dicom(fixtures / "privacy_patient_tags.dcm", ocr_engine=ok_ocr)
    assert patient.status == "fail"
    assert "PATIENT_IDENTIFYING_TAGS" in patient.finding_codes
    tags = next(f for f in patient.findings if f.code == "PATIENT_IDENTIFYING_TAGS").tags
    assert any("PatientName" in tag for tag in tags)
    assert any("PatientID" in tag for tag in tags)

    private = inspect_dicom(fixtures / "privacy_private_tags.dcm", ocr_engine=ok_ocr)
    assert private.status == "fail"
    assert "PRIVATE_TAGS" in private.finding_codes

    def simulated_ocr(_tmp: Path, dataset: object) -> OcrResult:
        pixels = dataset.pixel_array  # type: ignore[attr-defined]
        if int(pixels.min()) != int(pixels.max()):
            return OcrResult(executed=True, text="SIMULATED BURNED-IN TEXT")
        return OcrResult(executed=True, text="")

    burned_missing = inspect_dicom(fixtures / "privacy_burned_in_text.dcm", ocr_engine=missing_ocr)
    assert burned_missing.status == "manual_review"
    assert "OCR_UNAVAILABLE" in burned_missing.finding_codes
    burned = inspect_dicom(fixtures / "privacy_burned_in_text.dcm", ocr_engine=simulated_ocr)
    assert burned.status == "fail"
    assert "BURNED_IN_TEXT_DETECTED" in burned.finding_codes

    clean = inspect_dicom(fixtures / "privacy_clean.dcm", ocr_engine=simulated_ocr)
    assert clean.status == "pass"
    assert clean.privacy_notice == "通過指定自動檢查，非去識別化保證。此檢查僅為輔助過濾，T1 公開資料重點是異常偵測。"
    clean_missing = inspect_dicom(fixtures / "privacy_clean.dcm", ocr_engine=missing_ocr)
    assert clean_missing.status == "manual_review"

    sr = inspect_dicom(fixtures / "privacy_structured_report.dcm", ocr_engine=ok_ocr)
    assert sr.status == "manual_review"
    assert "STRUCTURED_REPORT_REQUIRES_REVIEW" in sr.finding_codes


def test_gate_blocks_manual_review_until_review_record_and_always_blocks_fail(tmp_path: Path) -> None:
    workspace, data_root = make_clean_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)
    service.materialize("t0-privacy-test", "1.0.0")
    raw_file = data_root / "raw" / "t0-privacy-test" / "1.0.0" / "dicom" / "synthetic_privacy_t0.dcm"

    with pytest.raises(GovernanceError) as exc:
        service.verify_dicom_import(
            "t0-privacy-test", "1.0.0", "dicom/synthetic_privacy_t0.dcm", ocr_engine=missing_ocr
        )
    assert exc.value.code == "PRIVACY_MANUAL_REVIEW_REQUIRED"

    review = service.record_privacy_review(
        "t0-privacy-test",
        "1.0.0",
        "dicom/synthetic_privacy_t0.dcm",
        review_note="已人工檢視，無 burned-in text",
        ocr_engine=missing_ocr,
    )
    assert review["ok"] is True
    allowed = service.verify_dicom_import(
        "t0-privacy-test", "1.0.0", "dicom/synthetic_privacy_t0.dcm", ocr_engine=missing_ocr
    )
    assert allowed["ok"] is True
    assert allowed["status"] == "manual_review"
    assert raw_file.is_file()

    # A fail result (OCR finds burned-in text) is always rejected even after manual review.
    with pytest.raises(GovernanceError) as failed_exc:
        service.verify_dicom_import(
            "t0-privacy-test", "1.0.0", "dicom/synthetic_privacy_t0.dcm", ocr_engine=text_ocr
        )
    assert failed_exc.value.code == "PRIVACY_INSPECTION_FAILED"


def test_gate_rejects_fail_inspection_and_invalid_action(tmp_path: Path) -> None:
    workspace, data_root = make_clean_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)
    service.materialize("t0-privacy-test", "1.0.0")
    with pytest.raises(GovernanceError) as exc:
        service.verify_dicom_import(
            "t0-privacy-test",
            "1.0.0",
            "dicom/synthetic_privacy_t0.dcm",
            ocr_engine=text_ocr,
        )
    assert exc.value.code == "PRIVACY_INSPECTION_FAILED"

    # A fail file cannot be unlocked by record_privacy_review either.
    workspace2, data_root2 = make_clean_workspace(tmp_path / "fail")
    service2 = GovernanceService(workspace2, data_root2)
    # Replace the generated file via a dirty fixture while keeping manifest/lockfile valid.
    service2.materialize("t0-privacy-test", "1.0.0")
    raw = data_root2 / "raw" / "t0-privacy-test" / "1.0.0" / "dicom" / "synthetic_privacy_t0.dcm"
    dirty = write_dicom(tmp_path / "dirty.dcm", patient=True)
    raw.write_bytes(dirty.read_bytes())
    lock_path = data_root2 / "lockfiles" / "t0-privacy-test" / "1.0.0.json"
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    lock["files"][0]["size_bytes"] = raw.stat().st_size
    lock["files"][0]["actual_sha256"] = sha256_file(raw)
    lock_path.write_text(json.dumps(lock, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    manifest_path = workspace2 / "datasets" / "manifests" / "t0-privacy-test" / "1.0.0.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["entries"][0]["size_bytes"] = raw.stat().st_size
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    approval_path = workspace2 / "datasets" / "approvals" / "t0-privacy-test" / "1.0.0.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    approval["manifest_sha256"] = sha256_file(manifest_path)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    lock["manifest_sha256"] = sha256_file(manifest_path)
    lock["approval_sha256"] = sha256_file(approval_path)
    lock_path.write_text(json.dumps(lock, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    with pytest.raises(GovernanceError) as exc2:
        service2.record_privacy_review(
            "t0-privacy-test", "1.0.0", "dicom/synthetic_privacy_t0.dcm", review_note="nope", ocr_engine=ok_ocr
        )
    assert exc2.value.code == "PRIVACY_INSPECTION_FAILED"
