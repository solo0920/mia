from __future__ import annotations

import json
import shutil
from collections import Counter
from pathlib import Path

import pydicom
import pytest

from backend.governance import (
    GovernanceError,
    GovernanceService,
    OcrResult,
    inspect_dicom,
    load_approval,
    load_manifest,
)
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.governance.privacy import IDENTIFYING_TAGS
from backend.governance.t0 import (
    LEGACY_T0_SEED,
    PACS_DEMO_BASELINE,
    PACS_DEMO_COLUMNS,
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_GENERATOR_VERSION,
    PACS_DEMO_INSTANCE_COUNT,
    PACS_DEMO_PATHS,
    PACS_DEMO_ROWS,
    PACS_DEMO_SEED,
    PACS_DEMO_SERIES_COUNT,
    PACS_DEMO_SERIES_INSTANCE_UIDS,
    PACS_DEMO_SOP_INSTANCE_UIDS,
    PACS_DEMO_STUDY_COUNT,
    PACS_DEMO_STUDY_INSTANCE_UIDS,
    PACS_DEMO_UID_ROOT,
    PACS_DEMO_VERSION,
    generate_content,
    generate_t0_dataset,
)

ROOT = Path(__file__).resolve().parents[2]
GOLDEN_PATH = ROOT / "backend" / "tests" / "fixtures" / "t0-pacs-demo-golden.json"
EXPECTED_LICENSE_SNAPSHOT_SHA256 = "a32aa2f7da1f880c0f3da99bc22fb3de038119e75e29d02017d54225abfa5eae"
EXPECTED_MANIFEST_SHA256 = "ddcbef906c2d6041a97cdcc9e2d0b23f6e62d742f35f01b60b6e304524a8f0e7"
EXPECTED_APPROVAL_SHA256 = "76052ab19b5613298c6224904dda58c2ec181b52965a912bf8cb4be234f67964"
BASELINE_REVIEWED_AT = "2026-12-20T00:00:00Z"


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def golden() -> dict[str, dict[str, object]]:
    return json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))


def audit_entries(data_root: Path) -> list[dict[str, object]]:
    entries: list[dict[str, object]] = []
    for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
        for line in audit_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
    return entries


def write_json(path: Path, payload: object) -> None:
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def test_pacs_demo_baseline_is_single_sorted_source() -> None:
    assert PACS_DEMO_STUDY_COUNT == 3
    assert PACS_DEMO_SERIES_COUNT == 5
    assert PACS_DEMO_INSTANCE_COUNT == 53
    assert len(PACS_DEMO_BASELINE) == 53
    assert PACS_DEMO_PATHS == tuple(sorted(PACS_DEMO_PATHS))
    assert len(set(PACS_DEMO_PATHS)) == 53
    assert PACS_DEMO_STUDY_INSTANCE_UIDS == (
        f"{PACS_DEMO_UID_ROOT}.1",
        f"{PACS_DEMO_UID_ROOT}.2",
        f"{PACS_DEMO_UID_ROOT}.3",
    )
    assert len(PACS_DEMO_SERIES_INSTANCE_UIDS) == 5
    assert len(set(PACS_DEMO_SOP_INSTANCE_UIDS)) == 53
    for spec in PACS_DEMO_BASELINE:
        assert spec.study_instance_uid == f"{PACS_DEMO_UID_ROOT}.{spec.study_number}"
        assert spec.series_instance_uid == (
            f"{PACS_DEMO_UID_ROOT}.{spec.study_number}.{spec.series_number}"
        )
        assert spec.sop_instance_uid == (
            f"{PACS_DEMO_UID_ROOT}.{spec.study_number}.{spec.series_number}.{spec.instance_number}"
        )

    counts = Counter(spec.modality for spec in PACS_DEMO_BASELINE)
    assert counts == {"CT": 40, "MR": 12, "CR": 1}
    studies = {
        spec.study_description: (spec.study_date, spec.modality)
        for spec in PACS_DEMO_BASELINE
    }
    assert studies == {
        "MIA DEMO CT CHEST": ("20260101", "CT"),
        "MIA DEMO MR BRAIN": ("20260102", "MR"),
        "MIA DEMO CR CHEST": ("20260103", "CR"),
    }
    mr_series = {
        spec.series_description
        for spec in PACS_DEMO_BASELINE
        if spec.modality == "MR"
    }
    assert mr_series == {"MIA DEMO T1", "MIA DEMO T2", "MIA DEMO FLAIR"}

    tracked_golden = golden()
    assert tuple(sorted(tracked_golden)) == PACS_DEMO_PATHS
    for path in PACS_DEMO_PATHS:
        assert path.endswith(".dcm")
        assert path.startswith("dicom/")


def test_pacs_demo_generator_matches_frozen_golden_in_two_temp_dirs(tmp_path: Path) -> None:
    manifest = {
        "generator": {
            "kind": "t0-synthetic",
            "seed": PACS_DEMO_SEED,
            "version": PACS_DEMO_GENERATOR_VERSION,
        },
        "entries": [{"path": path} for path in PACS_DEMO_PATHS],
    }
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    written_first = generate_t0_dataset(manifest, first)
    written_second = generate_t0_dataset(manifest, second)
    assert tuple(written_first) == PACS_DEMO_PATHS
    assert written_first == written_second

    expected = golden()
    for path in PACS_DEMO_PATHS:
        first_bytes = (first / path).read_bytes()
        second_bytes = (second / path).read_bytes()
        assert first_bytes == second_bytes
        assert len(first_bytes) == expected[path]["size_bytes"]
        assert sha256_bytes(first_bytes) == expected[path]["sha256"]

    first_files = sorted(p.relative_to(first).as_posix() for p in first.rglob("*") if p.is_file())
    second_files = sorted(p.relative_to(second).as_posix() for p in second.rglob("*") if p.is_file())
    assert first_files == list(PACS_DEMO_PATHS)
    assert second_files == list(PACS_DEMO_PATHS)


def test_pacs_demo_dicom_tags_privacy_and_metadata(tmp_path: Path) -> None:
    for spec in PACS_DEMO_BASELINE:
        path = tmp_path / spec.path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(generate_content(spec.path, PACS_DEMO_SEED))
        ds = pydicom.dcmread(str(path), stop_before_pixels=False)

        assert str(ds.get("PatientName", "")) == ""
        assert ds.PatientID == "ANONYMOUS"
        assert ds.PatientSex == "O"
        assert ds.Modality == spec.modality
        assert ds.StudyDate == spec.study_date
        assert ds.StudyDescription == spec.study_description
        assert ds.SeriesDescription == spec.series_description
        assert int(ds.SeriesNumber) == spec.series_number
        assert int(ds.InstanceNumber) == spec.instance_number
        assert ds.StudyInstanceUID == spec.study_instance_uid
        assert ds.SeriesInstanceUID == spec.series_instance_uid
        assert ds.SOPInstanceUID == spec.sop_instance_uid
        assert ds.SOPClassUID == spec.sop_class_uid
        assert ds.file_meta.TransferSyntaxUID == "1.2.840.10008.1.2.1"
        assert ds.file_meta.MediaStorageSOPClassUID == spec.sop_class_uid
        assert ds.file_meta.MediaStorageSOPInstanceUID == spec.sop_instance_uid
        assert ds.Rows == PACS_DEMO_ROWS
        assert ds.Columns == PACS_DEMO_COLUMNS
        assert ds.SamplesPerPixel == 1
        assert ds.PhotometricInterpretation == "MONOCHROME2"
        assert ds.BitsAllocated == 16
        assert ds.BitsStored == 16
        assert ds.HighBit == 15
        assert ds.PixelRepresentation == 0
        assert len(ds.PixelData) == PACS_DEMO_ROWS * PACS_DEMO_COLUMNS * 2
        assert str(ds.get("BurnedInAnnotation", "")).strip().upper() != "YES"

        elements = list(ds.iterall())
        assert not any(elem.tag.is_private for elem in elements)
        identifying_names = {
            IDENTIFYING_TAGS[(int(elem.tag.group), int(elem.tag.element))]
            for elem in elements
            if (int(elem.tag.group), int(elem.tag.element)) in IDENTIFYING_TAGS
        }
        assert identifying_names <= {"PatientName", "PatientID", "PatientSex"}

        result = inspect_dicom(path, ocr_engine=missing_ocr)
        assert result.status == "manual_review"
        assert result.finding_codes == ["OCR_UNAVAILABLE"]
        assert result.file_sha256 == golden()[spec.path]["sha256"]
        if shutil.which("tesseract") is None:
            live = inspect_dicom(path)
            assert live.status == "manual_review"
            assert "OCR_UNAVAILABLE" in live.finding_codes
            assert "PATIENT_IDENTIFYING_TAGS" not in live.finding_codes
            assert "PRIVATE_TAGS" not in live.finding_codes
            assert "BURNED_IN_ANNOTATION_MARKED" not in live.finding_codes


def test_pacs_demo_generator_rejects_unknown_seed_version_and_paths(tmp_path: Path) -> None:
    with pytest.raises(GovernanceError) as seed_exc:
        generate_content(PACS_DEMO_PATHS[0], "unknown-seed")
    assert seed_exc.value.code == "UNSUPPORTED_GENERATOR"

    with pytest.raises(GovernanceError) as path_exc:
        generate_content("dicom/unknown/instance-01.dcm", PACS_DEMO_SEED)
    assert path_exc.value.code == "UNKNOWN_GENERATOR_PATH"

    with pytest.raises(GovernanceError) as legacy_path_exc:
        generate_content(PACS_DEMO_PATHS[0], LEGACY_T0_SEED)
    assert legacy_path_exc.value.code == "UNKNOWN_GENERATOR_PATH"

    base_manifest = {
        "generator": {
            "kind": "t0-synthetic",
            "seed": PACS_DEMO_SEED,
            "version": PACS_DEMO_GENERATOR_VERSION,
        },
        "entries": [{"path": path} for path in PACS_DEMO_PATHS],
    }

    bad_version = json.loads(json.dumps(base_manifest))
    bad_version["generator"]["version"] = 2
    with pytest.raises(GovernanceError) as version_exc:
        generate_t0_dataset(bad_version, tmp_path)
    assert version_exc.value.code == "UNSUPPORTED_GENERATOR"

    missing_version = json.loads(json.dumps(base_manifest))
    del missing_version["generator"]["version"]
    with pytest.raises(GovernanceError) as missing_version_exc:
        generate_t0_dataset(missing_version, tmp_path)
    assert missing_version_exc.value.code == "UNSUPPORTED_GENERATOR"

    missing_entry = json.loads(json.dumps(base_manifest))
    missing_entry["entries"] = missing_entry["entries"][:-1]
    with pytest.raises(GovernanceError) as missing_entry_exc:
        generate_t0_dataset(missing_entry, tmp_path)
    assert missing_entry_exc.value.code == "UNSUPPORTED_GENERATOR"

    unsorted_entry = json.loads(json.dumps(base_manifest))
    unsorted_entry["entries"] = list(reversed(unsorted_entry["entries"]))
    with pytest.raises(GovernanceError) as unsorted_exc:
        generate_t0_dataset(unsorted_entry, tmp_path)
    assert unsorted_exc.value.code == "UNSUPPORTED_GENERATOR"

    unknown_seed_manifest = {
        "generator": {"kind": "t0-synthetic", "seed": "unknown-seed", "version": 1},
        "entries": [{"path": "dicom/synthetic_t0.dcm"}],
    }
    with pytest.raises(GovernanceError) as unknown_seed_exc:
        generate_t0_dataset(unknown_seed_manifest, tmp_path)
    assert unknown_seed_exc.value.code == "UNSUPPORTED_GENERATOR"


def test_legacy_t0_generator_outputs_are_unchanged() -> None:
    expected = {
        "eeg/synthetic_t0.edf": (544, "75fdc6a9486b1ef0503273ed586d8f660737d39b2213eab06c5ab562d02f0823"),
        "dicom/synthetic_t0.dcm": (564, "012f27e38f1a8dfccd30eeaf22fd3e67cd2e2041415187dd5431a58503eeff90"),
        "dicom/synthetic_privacy_t0.dcm": (524, "cc20804982f043f95795d06583eb0b843024e92cef87162d30fb742cb80da712"),
        "metadata/synthetic_metadata.json": (220, "a2a237b9f61ec9c3e9813f5bf5d6fb2810a43b451967cd531a9a566dda47c9e1"),
    }
    for path, (size, digest) in expected.items():
        data = generate_content(path, LEGACY_T0_SEED)
        assert len(data) == size
        assert sha256_bytes(data) == digest


def test_pacs_demo_tracked_metadata_golden_and_single_source() -> None:
    manifest_path = ROOT / "datasets" / "manifests" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    approval_path = ROOT / "datasets" / "approvals" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    snapshot_path = (
        ROOT / "datasets" / "license-snapshots" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.txt"
    )
    assert sha256_file(snapshot_path) == EXPECTED_LICENSE_SNAPSHOT_SHA256
    assert sha256_file(manifest_path) == EXPECTED_MANIFEST_SHA256
    assert sha256_file(approval_path) == EXPECTED_APPROVAL_SHA256

    loaded_manifest = load_manifest(ROOT, PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    loaded_approval = load_approval(ROOT, PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    manifest = loaded_manifest.manifest
    approval = loaded_approval.approval
    expected = golden()

    assert manifest["dataset_id"] == PACS_DEMO_DATASET_ID
    assert manifest["version"] == PACS_DEMO_VERSION
    assert manifest["tier"] == "T0"
    assert manifest["modality"] == "dicom"
    assert manifest["generator"] == {
        "kind": "t0-synthetic",
        "seed": PACS_DEMO_SEED,
        "version": PACS_DEMO_GENERATOR_VERSION,
    }
    assert tuple(entry["path"] for entry in manifest["entries"]) == PACS_DEMO_PATHS
    assert len(manifest["entries"]) == PACS_DEMO_INSTANCE_COUNT == 53
    for spec, entry in zip(PACS_DEMO_BASELINE, manifest["entries"]):
        assert entry["license_id"] == "CC0-1.0"
        assert entry["source_sha256"] is None
        assert entry["size_bytes"] == expected[spec.path]["size_bytes"]

    assert approval["manifest_sha256"] == EXPECTED_MANIFEST_SHA256
    assert approval["license_snapshot_sha256"] == EXPECTED_LICENSE_SNAPSHOT_SHA256
    assert approval["approved_for"] == {
        "download": True,
        "training": True,
        "demo": True,
        "redistribution": False,
        "remote_transfer": False,
    }
    reviews = approval["privacy_reviews"]
    assert len(reviews) == 53
    assert [review["file_sha256"] for review in reviews] == [
        expected[path]["sha256"] for path in PACS_DEMO_PATHS
    ]
    assert len({review["file_sha256"] for review in reviews}) == 53
    for review in reviews:
        assert set(review) == {"file_sha256", "reviewed_at", "review_note", "result"}
        assert review["result"] == "manual_review_accepted"
        assert review["reviewed_at"] == BASELINE_REVIEWED_AT
        assert review["review_note"].strip()

    service = GovernanceService(ROOT, Path("/nonexistent-mia-data-root"))
    summary = service._summarize_dataset(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    assert summary["entries_count"] == 53
    assert summary["privacy_reviews_count"] == 53
    assert summary["manifest_hash_matches"] is True
    assert summary["snapshot_hash_matches"] is True
    assert summary["approved_for"]["demo"] is True
    assert summary["issues"] == []


def test_pacs_demo_materialize_reproducible_and_preserves_approval(tmp_path: Path) -> None:
    manifest_path = ROOT / "datasets" / "manifests" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    approval_path = ROOT / "datasets" / "approvals" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    approval_bytes_before = approval_path.read_bytes()
    expected = golden()

    data_one = tmp_path / "data-one"
    service_one = GovernanceService(ROOT, data_one)
    decision = service_one.verify_and_gate(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION, "demo")
    assert decision.allowed is True
    assert decision.reason_codes == []
    result = service_one.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    assert result["ok"] is True
    assert len(result["files"]) == 53
    assert tuple(item["path"] for item in result["files"]) == PACS_DEMO_PATHS
    raw_dir = data_one / "raw" / PACS_DEMO_DATASET_ID / PACS_DEMO_VERSION
    for spec, item in zip(PACS_DEMO_BASELINE, result["files"]):
        raw_bytes = (raw_dir / spec.path).read_bytes()
        assert raw_bytes == generate_content(spec.path, PACS_DEMO_SEED)
        assert len(raw_bytes) == expected[spec.path]["size_bytes"]
        assert item["actual_sha256"] == expected[spec.path]["sha256"]
        assert sha256_file(raw_dir / spec.path) == expected[spec.path]["sha256"]

    lockfile_path = data_one / "lockfiles" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    lock = json.loads(lockfile_path.read_text(encoding="utf-8"))
    assert lock["manifest_sha256"] == EXPECTED_MANIFEST_SHA256
    assert lock["approval_sha256"] == EXPECTED_APPROVAL_SHA256
    assert len(lock["files"]) == 53
    assert [item["path"] for item in lock["files"]] == list(PACS_DEMO_PATHS)

    data_two = tmp_path / "data-two"
    service_two = GovernanceService(ROOT, data_two)
    service_two.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    for path in PACS_DEMO_PATHS:
        assert (data_one / "raw" / PACS_DEMO_DATASET_ID / PACS_DEMO_VERSION / path).read_bytes() == (
            data_two / "raw" / PACS_DEMO_DATASET_ID / PACS_DEMO_VERSION / path
        ).read_bytes()

    assert approval_path.read_bytes() == approval_bytes_before
    assert sha256_bytes(approval_bytes_before) == EXPECTED_APPROVAL_SHA256

    read = service_one.read_for_use(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION, action="demo")
    assert read["ok"] is True
    assert len(read["files"]) == 53
    import_result = service_one.verify_dicom_import(
        PACS_DEMO_DATASET_ID,
        PACS_DEMO_VERSION,
        PACS_DEMO_PATHS[0],
        action="demo",
        ocr_engine=missing_ocr,
    )
    assert import_result["ok"] is True
    assert import_result["status"] == "manual_review"
    assert "OCR_UNAVAILABLE" in [
        finding["code"] for finding in import_result["inspection"]["findings"]
    ]

    entries = audit_entries(data_one)
    events = [entry["event"] for entry in entries]
    assert "download_started" in events
    assert "download_completed" in events
    assert "usage_read" in events
    assert "privacy_inspection_manual_review_accepted" in events
    assert "privacy_inspection_passed" not in events
    assert "privacy_inspection_manual_review_required" not in events
    accepted = [entry for entry in entries if entry["event"] == "privacy_inspection_manual_review_accepted"]
    assert accepted and accepted[0]["dataset_id"] == PACS_DEMO_DATASET_ID
    assert accepted[0]["file_sha256"] == expected[PACS_DEMO_PATHS[0]]["sha256"]
    assert accepted[0]["privacy_status"] == "manual_review"
    assert "OCR_UNAVAILABLE" in accepted[0]["finding_codes"]
    assert approval_path.read_bytes() == approval_bytes_before


def test_pacs_demo_tampering_gate_checksum_and_review_mismatch_fail(tmp_path: Path) -> None:
    # Raw file tampering after materialize must fail checksum revalidation.
    data_root = tmp_path / "raw-tamper-data"
    service = GovernanceService(ROOT, data_root)
    service.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    raw_file = (
        data_root
        / "raw"
        / PACS_DEMO_DATASET_ID
        / PACS_DEMO_VERSION
        / PACS_DEMO_PATHS[0]
    )
    original = raw_file.read_bytes()
    tampered = bytearray(original)
    tampered[-1] ^= 0xFF
    raw_file.write_bytes(bytes(tampered))
    with pytest.raises(GovernanceError) as checksum_exc:
        service.read_for_use(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION, action="demo")
    assert checksum_exc.value.code == "CHECKSUM_MISMATCH"
    assert "read_checksum_failed" in [entry["event"] for entry in audit_entries(data_root)]

    # Manifest tampering after approval must fail the gate before materialize.
    workspace_manifest = tmp_path / "manifest-tamper-workspace"
    shutil.copytree(ROOT / "datasets", workspace_manifest / "datasets")
    manifest_path = (
        workspace_manifest
        / "datasets"
        / "manifests"
        / PACS_DEMO_DATASET_ID
        / f"{PACS_DEMO_VERSION}.json"
    )
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["entries"][0]["size_bytes"] += 1
    write_json(manifest_path, manifest)
    manifest_service = GovernanceService(workspace_manifest, tmp_path / "manifest-tamper-data")
    denied = manifest_service.verify_and_gate(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION, "demo")
    assert denied.allowed is False
    assert "MANIFEST_HASH_MISMATCH" in denied.reason_codes
    with pytest.raises(GovernanceError) as gate_exc:
        manifest_service.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    assert gate_exc.value.code == "GATE_DENIED"

    # Replacing the recorded file hash must prevent manual-review acceptance.
    workspace_review = tmp_path / "review-mismatch-workspace"
    shutil.copytree(ROOT / "datasets", workspace_review / "datasets")
    approval_path = (
        workspace_review
        / "datasets"
        / "approvals"
        / PACS_DEMO_DATASET_ID
        / f"{PACS_DEMO_VERSION}.json"
    )
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    approval["privacy_reviews"][0]["file_sha256"] = "0" * 64
    write_json(approval_path, approval)
    review_data = tmp_path / "review-mismatch-data"
    review_service = GovernanceService(workspace_review, review_data)
    review_service.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    approval_before = approval_path.read_bytes()
    with pytest.raises(GovernanceError) as review_exc:
        review_service.verify_dicom_import(
            PACS_DEMO_DATASET_ID,
            PACS_DEMO_VERSION,
            PACS_DEMO_PATHS[0],
            action="demo",
            ocr_engine=missing_ocr,
        )
    assert review_exc.value.code == "PRIVACY_MANUAL_REVIEW_REQUIRED"
    review_events = [entry["event"] for entry in audit_entries(review_data)]
    assert "privacy_inspection_manual_review_required" in review_events
    assert "privacy_inspection_passed" not in review_events
    assert approval_path.read_bytes() == approval_before

