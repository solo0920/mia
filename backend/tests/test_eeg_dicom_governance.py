from __future__ import annotations

import copy
import json
import os
import shutil
import subprocess
import sys
import urllib.error
from pathlib import Path
from typing import Any

import pydicom
import pytest
from pydicom.sequence import Sequence

from backend.eeg_dicom import (
    CONVERTER_NAME,
    CONVERTER_VERSION,
    SC_SOP_CLASS_UID,
    WAVEFORM_SOP_CLASS_UID,
    convert_edf_to_dicom,
    inspect_edf_privacy,
)
from backend.governance import (
    GovernanceError,
    GovernanceService,
    OcrResult,
    inspect_dicom,
    load_approval,
    load_manifest,
    validate_manifest,
)
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.governance.t0 import (
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_SOP_INSTANCE_UIDS,
    PACS_DEMO_VERSION,
)

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DATASETS = ROOT / "scripts" / "datasets"
SCRIPTS_DEMO = ROOT / "scripts" / "demo"
for entry in (SCRIPTS_DATASETS, SCRIPTS_DEMO, Path(__file__).resolve().parent):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from eeg_fixtures import small_channels, write_edf  # noqa: E402
from fake_orthanc import FakeOrthanc, FakeOrthancHTTPServer  # noqa: E402
from seed_orthanc import cleanup_orthanc, seed_orthanc  # noqa: E402
from verify_demo import VerifyError, check_audit, check_qido  # noqa: E402
from orthanc_support import auth_header, dataset_identity, find_instance_ids  # noqa: E402

DERIVED_ID = "test-derived-eeg"
DERIVED_VERSION = "1.0.0"
REAL_DERIVED_ID = "eegmmidb-s001r04-dicom"
REAL_DERIVED_VERSION = "1.0.0"


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def ok_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=True, text="")


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def make_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    return workspace, tmp_path / "data"


def audit_entries(data_root: Path) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
        for line in audit_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
    return entries


def make_derived_fixture(
    workspace: Path,
    data_root: Path,
    tmp_path: Path,
    *,
    dataset_id: str = DERIVED_ID,
    version: str = DERIVED_VERSION,
    source_dataset: str = "t0-synthetic-demo",
    source_version: str = "1.0.0",
    source_path: str = "eeg/synthetic_t0.edf",
) -> dict[str, Any]:
    service = GovernanceService(workspace, data_root)
    service.materialize(source_dataset, source_version)
    source_file = service.storage.raw_dir(source_dataset, source_version) / source_path
    source_sha = sha256_file(source_file)
    staging = tmp_path / f"{dataset_id}-conversion"
    conversion = convert_edf_to_dicom(source_file, staging_dir=staging)
    outputs = {item["role"]: item for item in conversion["outputs"]}

    snapshot_rel = f"datasets/license-snapshots/{dataset_id}/{version}.txt"
    snapshot_path = workspace / snapshot_rel
    snapshot_text = (
        f"Derived test fixture license snapshot for {dataset_id}@{version}\n"
        "Inherited test fixture license; deterministic conversion outputs.\n"
    )
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot_text, encoding="utf-8")
    snapshot_sha = sha256_bytes(snapshot_text.encode("utf-8"))

    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "Derived EEG DICOM Test Fixture",
        "modality": "dicom",
        "tier": "T1",
        "source": {"name": "MIA Test Derived Source", "url": "synthetic://derived-test", "doi": None},
        "license": {
            "id": "CC0-1.0",
            "url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "snapshot_path": snapshot_rel,
            "snapshot_sha256": snapshot_sha,
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "citation": "MIA derived EEG DICOM test fixture",
        "attribution": "MIA derived EEG DICOM test fixture",
        "entries": [
            {
                "path": outputs[role]["relative_path"],
                "size_bytes": outputs[role]["size_bytes"],
                "source_sha256": outputs[role]["sha256"],
                "license_id": "CC0-1.0",
            }
            for role in ("waveform", "preview")
        ],
        "derivation": {
            "source": {
                "dataset_id": source_dataset,
                "version": source_version,
                "path": source_path,
                "sha256": source_sha,
                "license_id": "CC0-1.0",
            },
            "converter": {
                "name": conversion["converter"]["name"],
                "version": conversion["converter"]["version"],
                "options": conversion["converter"]["options"],
            },
            "uid_derivation": conversion["uid_derivation"],
            "outputs": [
                {
                    "role": role,
                    "path": outputs[role]["relative_path"],
                    "sop_class_uid": outputs[role]["sop_class_uid"],
                    "study_instance_uid": outputs[role]["study_instance_uid"],
                    "series_instance_uid": outputs[role]["series_instance_uid"],
                    "sop_instance_uid": outputs[role]["sop_instance_uid"],
                }
                for role in ("waveform", "preview")
            ],
        },
    }
    manifest_path = workspace / "datasets" / "manifests" / dataset_id / f"{version}.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(manifest_text, encoding="utf-8")
    approval = {
        "schema_version": 1,
        "manifest_sha256": sha256_bytes(manifest_text.encode("utf-8")),
        "license_snapshot_sha256": snapshot_sha,
        "approved_for": {
            "download": True,
            "training": True,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "Derived test fixture approval",
        "privacy_reviews": [
            {
                "file_sha256": outputs[role]["sha256"],
                "reviewed_at": "2026-12-20T00:00:00Z",
                "review_note": f"derived test fixture privacy review for {role}",
                "result": "manual_review_accepted",
            }
            for role in ("waveform", "preview")
        ],
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    write_json(approval_path, approval)
    return {
        "dataset_id": dataset_id,
        "version": version,
        "manifest": manifest,
        "manifest_path": manifest_path,
        "approval_path": approval_path,
        "conversion": conversion,
        "outputs": outputs,
        "source_sha256": source_sha,
        "snapshot_path": snapshot_path,
    }


def test_manifest_derivation_validation_accepts_valid_and_rejects_invalid(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    fixture = make_derived_fixture(workspace, data_root, tmp_path)
    manifest = fixture["manifest"]
    validate_manifest(manifest)

    missing = copy.deepcopy(manifest)
    del missing["derivation"]
    with pytest.raises(GovernanceError) as exc:
        validate_manifest(missing)
    assert exc.value.code == "INVALID_MANIFEST"
    assert "derivation" in exc.value.message

    hash_mismatch = copy.deepcopy(manifest)
    hash_mismatch["derivation"]["uid_derivation"]["source_sha256"] = "0" * 64
    with pytest.raises(GovernanceError) as exc:
        validate_manifest(hash_mismatch)
    assert "source_sha256" in exc.value.message

    source_hash_mismatch = copy.deepcopy(manifest)
    source_hash_mismatch["derivation"]["source"]["sha256"] = "1" * 64
    with pytest.raises(GovernanceError) as exc:
        validate_manifest(source_hash_mismatch)
    assert exc.value.code == "INVALID_MANIFEST"

    sop_mismatch = copy.deepcopy(manifest)
    sop_mismatch["derivation"]["outputs"][1]["sop_class_uid"] = WAVEFORM_SOP_CLASS_UID
    with pytest.raises(GovernanceError) as exc:
        validate_manifest(sop_mismatch)
    assert "sop_class_uid" in exc.value.message

    incomplete = copy.deepcopy(manifest)
    del incomplete["derivation"]["outputs"][0]["series_instance_uid"]
    with pytest.raises(GovernanceError) as exc:
        validate_manifest(incomplete)
    assert "series_instance_uid" in exc.value.message

    missing_sop = copy.deepcopy(manifest)
    del missing_sop["derivation"]["outputs"][0]["sop_class_uid"]
    with pytest.raises(GovernanceError) as exc:
        validate_manifest(missing_sop)
    assert exc.value.code == "INVALID_MANIFEST"

    # Existing t0-pacs-demo manifest stays valid and unchanged.
    t0_path = ROOT / "datasets" / "manifests" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    assert sha256_file(t0_path) == "ddcbef906c2d6041a97cdcc9e2d0b23f6e62d742f35f01b60b6e304524a8f0e7"
    t0_manifest = load_manifest(ROOT, PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION).manifest
    assert "derivation" not in t0_manifest


def test_edf_privacy_clean_passes_and_header_phi_blocked(tmp_path: Path) -> None:
    clean = write_edf(tmp_path / "clean.edf", channels=small_channels(), annotations=[(0.0, 0.5, "T0")])
    result = inspect_edf_privacy(clean)
    assert result.status == "pass"
    assert result.finding_codes == []
    assert result.source_sha256 == sha256_file(clean)
    assert result.checked_sections and "patient_field" in result.checked_sections
    assert result.redaction["edf_header_identifiers_copied_to_dicom"] is False

    phi_header = write_edf(
        tmp_path / "phi-header.edf",
        channels=small_channels(),
        patient="Jane Doe 99887766",
        recording="Startdate 01-JAN-1980 Hospital Ward 9",
        start_date="01.01.1980",
    )
    blocked = inspect_edf_privacy(phi_header)
    assert blocked.status in {"fail", "manual_review"}
    serialized = json.dumps(blocked.to_dict(), ensure_ascii=False)
    for secret in ("Jane", "99887766", "Hospital", "Ward"):
        assert secret not in serialized
    assert any(code.startswith("EDF_PATIENT") for code in blocked.finding_codes) or "EDF_RECORDING_FREE_TEXT" in blocked.finding_codes

    bad_date = write_edf(
        tmp_path / "bad-date.edf",
        channels=small_channels(),
        start_date="DOB 01/01/1980",
    )
    date_result = inspect_edf_privacy(bad_date)
    assert date_result.status == "manual_review"
    assert "EDF_START_DATE_INVALID" in date_result.finding_codes


def test_edf_privacy_annotation_phi_requires_review(tmp_path: Path) -> None:
    phi_annotation = write_edf(
        tmp_path / "phi-annotation.edf",
        channels=small_channels(),
        annotations=[
            (0.0, 0.25, "T0"),
            (0.5, 0.25, "MRN 12345678 phone 555-123-4567"),
        ],
    )
    result = inspect_edf_privacy(phi_annotation)
    assert result.status in {"fail", "manual_review"}
    assert "EDF_ANNOTATION_PHI" in result.finding_codes
    serialized = json.dumps(result.to_dict(), ensure_ascii=False)
    for secret in ("12345678", "555-123-4567", "MRN"):
        assert secret not in serialized
    assert any(
        finding["annotation_index"] == 1
        for finding in result.to_dict()["findings"]
        if "annotation_index" in finding
    )


def test_waveform_privacy_inspection_and_sc_rules(tmp_path: Path) -> None:
    channels = small_channels()
    source = write_edf(
        tmp_path / "source.edf",
        channels=channels,
        annotations=[(0.0, 0.5, "T0")],
    )
    conversion = convert_edf_to_dicom(source, staging_dir=tmp_path / "out")
    outputs = {item["role"]: item for item in conversion["outputs"]}
    wf_path = tmp_path / "out" / outputs["waveform"]["relative_path"]
    sc_path = tmp_path / "out" / outputs["preview"]["relative_path"]

    clean_waveform = inspect_dicom(wf_path, ocr_engine=missing_ocr)
    assert clean_waveform.status == "pass"
    assert clean_waveform.finding_codes == []
    assert clean_waveform.ocr_executed is False
    assert clean_waveform.ocr_reason == "not_applicable_waveform"
    assert clean_waveform.waveform_annotation_count == 1
    assert clean_waveform.sop_class_uid == WAVEFORM_SOP_CLASS_UID

    # SC preview keeps existing BurnedInAnnotation + OCR rules.
    sc_missing = inspect_dicom(sc_path, ocr_engine=missing_ocr)
    assert sc_missing.status == "manual_review"
    assert "OCR_UNAVAILABLE" in sc_missing.finding_codes
    sc_ok = inspect_dicom(sc_path, ocr_engine=ok_ocr)
    assert sc_ok.status == "pass"

    burned_path = tmp_path / "burned_sc.dcm"
    sc_ds = pydicom.dcmread(str(sc_path))
    sc_ds.BurnedInAnnotation = "YES"
    pydicom.dcmwrite(str(burned_path), sc_ds, enforce_file_format=True)
    burned = inspect_dicom(burned_path, ocr_engine=ok_ocr)
    assert burned.status == "fail"
    assert "BURNED_IN_ANNOTATION_MARKED" in burned.finding_codes

    free_text_path = tmp_path / "free_text_waveform.dcm"
    wf_ds = pydicom.dcmread(str(wf_path))
    wf_ds.WaveformAnnotationSequence[0].UnformattedTextValue = "Movement onset left hand"
    pydicom.dcmwrite(str(free_text_path), wf_ds, enforce_file_format=True)
    free_text = inspect_dicom(free_text_path, ocr_engine=missing_ocr)
    assert free_text.status == "manual_review"
    assert "WAVEFORM_ANNOTATION_FREE_TEXT" in free_text.finding_codes

    phi_text_path = tmp_path / "phi_waveform.dcm"
    wf_ds2 = pydicom.dcmread(str(wf_path))
    wf_ds2.WaveformAnnotationSequence[0].UnformattedTextValue = "MRN 12345678"
    pydicom.dcmwrite(str(phi_text_path), wf_ds2, enforce_file_format=True)
    phi = inspect_dicom(phi_text_path, ocr_engine=missing_ocr)
    assert phi.status == "fail"
    assert "WAVEFORM_ANNOTATION_PHI" in phi.finding_codes
    assert "12345678" not in json.dumps(phi.to_dict())

    private_path = tmp_path / "private_waveform.dcm"
    wf_ds3 = pydicom.dcmread(str(wf_path))
    wf_ds3.add_new((0x0011, 0x1010), "LO", "PRIVATE^VALUE")
    pydicom.dcmwrite(str(private_path), wf_ds3, enforce_file_format=True)
    private = inspect_dicom(private_path, ocr_engine=missing_ocr)
    assert private.status == "fail"
    assert "PRIVATE_TAGS" in private.finding_codes


def test_materialize_derived_success_lockfile_and_idempotent(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    fixture = make_derived_fixture(workspace, data_root, tmp_path)
    service = GovernanceService(workspace, data_root)

    decision = service.verify_and_gate(DERIVED_ID, DERIVED_VERSION, "demo")
    assert decision.allowed is True, decision.reasons
    result = service.materialize(DERIVED_ID, DERIVED_VERSION)
    assert result["ok"] is True
    assert result["already_materialized"] is False
    raw_dir = data_root / "raw" / DERIVED_ID / DERIVED_VERSION
    manifest = fixture["manifest"]
    assert {item["path"] for item in result["files"]} == {entry["path"] for entry in manifest["entries"]}
    for entry in manifest["entries"]:
        raw_file = raw_dir / entry["path"]
        assert raw_file.is_file()
        assert raw_file.stat().st_size == entry["size_bytes"]
        assert sha256_file(raw_file) == entry["source_sha256"]
    lock_path = Path(result["lockfile_path"])
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    assert lock["derivation"]["source_sha256"] == fixture["source_sha256"]
    assert lock["derivation"]["converter_version"] == CONVERTER_VERSION
    assert lock["derivation"]["outputs"]
    for output in lock["derivation"]["outputs"]:
        assert output["sha256"]
        assert output["sop_instance_uid"]
    assert service.read_for_use(DERIVED_ID, DERIVED_VERSION, action="demo")["ok"] is True
    completed = [e for e in audit_entries(data_root) if e["event"] == "download_completed" and e["dataset_id"] == DERIVED_ID]
    assert completed and completed[-1]["derivation_source_sha256"] == fixture["source_sha256"]

    # Re-running materialize verifies existing outputs without rewriting them.
    before = {entry["path"]: sha256_file(raw_dir / entry["path"]) for entry in manifest["entries"]}
    second = service.materialize(DERIVED_ID, DERIVED_VERSION)
    assert second["ok"] is True
    assert second["already_materialized"] is True
    assert {item["path"]: item["actual_sha256"] for item in second["files"]} == before
    assert any(e["event"] == "derivation_materialize_verified" for e in audit_entries(data_root))

    # Tampered existing output must fail without overwriting.
    tampered_path = raw_dir / manifest["entries"][0]["path"]
    original = tampered_path.read_bytes()
    tampered_path.write_bytes(original + b"TAMPER")
    with pytest.raises(GovernanceError) as exc:
        service.materialize(DERIVED_ID, DERIVED_VERSION)
    assert exc.value.code == "OUTPUT_HASH_MISMATCH"
    assert tampered_path.read_bytes() == original + b"TAMPER"


def test_materialize_derived_rejects_unapproved_replaced_source_and_output_hash(tmp_path: Path) -> None:
    # Unapproved derived dataset is rejected and creates nothing.
    workspace, data_root = make_workspace(tmp_path / "unapproved")
    make_derived_fixture(workspace, data_root, tmp_path / "unapproved")
    approval_path = workspace / "datasets" / "approvals" / DERIVED_ID / f"{DERIVED_VERSION}.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    approval["approved_for"]["download"] = False
    write_json(approval_path, approval)
    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as exc:
        service.materialize(DERIVED_ID, DERIVED_VERSION)
    assert exc.value.code == "GATE_DENIED"
    assert not (data_root / "raw" / DERIVED_ID / DERIVED_VERSION).exists()

    # Replaced source raw file fails provenance gate/materialize.
    workspace_src, data_src = make_workspace(tmp_path / "source-replaced")
    make_derived_fixture(workspace_src, data_src, tmp_path / "source-replaced")
    source_raw = data_src / "raw" / "t0-synthetic-demo" / "1.0.0" / "eeg" / "synthetic_t0.edf"
    source_raw.write_bytes(b"replaced source bytes")
    service_src = GovernanceService(workspace_src, data_src)
    decision = service_src.verify_and_gate(DERIVED_ID, DERIVED_VERSION, "demo")
    assert decision.allowed is False
    assert "PROVENANCE_MISMATCH" in decision.reason_codes
    with pytest.raises(GovernanceError) as src_exc:
        service_src.materialize(DERIVED_ID, DERIVED_VERSION)
    assert src_exc.value.code == "PROVENANCE_MISMATCH"
    assert not (data_src / "raw" / DERIVED_ID / DERIVED_VERSION).exists()

    # Manifest output hash mismatch fails after conversion without leaving raw.
    workspace_hash, data_hash = make_workspace(tmp_path / "output-hash")
    fixture = make_derived_fixture(workspace_hash, data_hash, tmp_path / "output-hash")
    manifest_path = fixture["manifest_path"]
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["entries"][0]["source_sha256"] = "0" * 64
    text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(text, encoding="utf-8")
    approval_path = workspace_hash / "datasets" / "approvals" / DERIVED_ID / f"{DERIVED_VERSION}.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    approval["manifest_sha256"] = sha256_bytes(text.encode("utf-8"))
    write_json(approval_path, approval)
    service_hash = GovernanceService(workspace_hash, data_hash)
    with pytest.raises(GovernanceError) as out_exc:
        service_hash.materialize(DERIVED_ID, DERIVED_VERSION)
    assert out_exc.value.code in {"OUTPUT_HASH_MISMATCH", "PROVENANCE_MISMATCH"}
    assert not (data_hash / "raw" / DERIVED_ID / DERIVED_VERSION).exists()


def test_metadata_eegmmidb_s001r04_dicom_manifest_and_snapshot_tamper(tmp_path: Path) -> None:
    manifest = load_manifest(ROOT, REAL_DERIVED_ID, REAL_DERIVED_VERSION).manifest
    approval = load_approval(ROOT, REAL_DERIVED_ID, REAL_DERIVED_VERSION).approval
    assert manifest["license"]["id"] == "ODC-By-1.0"
    assert "ODC" in manifest["attribution"] or "ODC" in manifest["notes"]
    assert "Schalk" in manifest["citation"]
    assert "10.13026/C28G6P" in manifest["citation"]
    derivation = manifest["derivation"]
    assert derivation["source"]["dataset_id"] == "eegmmidb"
    assert derivation["source"]["version"] == "1.0.0"
    assert derivation["source"]["path"] == "S001/S001R04.edf"
    assert derivation["source"]["sha256"] == "3d161f88e1c00632585287d2ce584c2bc0f08862438eb255ea8723e00fac693d"
    assert derivation["converter"]["name"] == CONVERTER_NAME
    assert derivation["converter"]["version"] == CONVERTER_VERSION
    assert {output["role"] for output in derivation["outputs"]} == {"waveform", "preview"}
    snapshot_path = ROOT / manifest["license"]["snapshot_path"]
    assert snapshot_path.is_file()
    assert sha256_file(snapshot_path) == manifest["license"]["snapshot_sha256"]
    assert approval["license_snapshot_sha256"] == manifest["license"]["snapshot_sha256"]
    assert approval["manifest_sha256"] == sha256_file(
        ROOT / "datasets" / "manifests" / REAL_DERIVED_ID / f"{REAL_DERIVED_VERSION}.json"
    )
    review_hashes = {review["file_sha256"] for review in approval["privacy_reviews"]}
    assert {entry["source_sha256"] for entry in manifest["entries"]} <= review_hashes
    assert approval["approved_for"]["demo"] is True

    workspace, data_root = make_workspace(tmp_path / "tamper")
    tampered_snapshot = workspace / manifest["license"]["snapshot_path"]
    tampered_snapshot.write_text(
        tampered_snapshot.read_text(encoding="utf-8") + "\nTAMPERED\n",
        encoding="utf-8",
    )
    service = GovernanceService(workspace, data_root)
    decision = service.verify_and_gate(REAL_DERIVED_ID, REAL_DERIVED_VERSION, "demo")
    assert decision.allowed is False
    assert "LICENSE_SNAPSHOT_MISMATCH" in decision.reason_codes


def test_partial_import_detection_and_cleanup_preserve_other_dataset(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    fixture = make_derived_fixture(workspace, data_root, tmp_path)
    service = GovernanceService(workspace, data_root)
    service.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
    service.materialize(DERIVED_ID, DERIVED_VERSION)
    fake = FakeOrthanc()

    t0_seed = seed_orthanc(
        service,
        dataset_id=PACS_DEMO_DATASET_ID,
        version=PACS_DEMO_VERSION,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert t0_seed["imported"] == 53
    derived_seed = seed_orthanc(
        service,
        dataset_id=DERIVED_ID,
        version=DERIVED_VERSION,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert derived_seed["imported"] == 2
    assert derived_seed["skipped"] == 0
    assert fake.statistics() == {"CountStudies": 4, "CountSeries": 7, "CountInstances": 55}

    # Second seed reports all existing as skipped and leaves counts unchanged.
    second = seed_orthanc(
        service,
        dataset_id=DERIVED_ID,
        version=DERIVED_VERSION,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert second["imported"] == 0
    assert second["skipped"] == 2
    assert second["skipped_paths"] == [item["path"] for item in fixture["manifest"]["entries"]]
    assert fake.statistics() == {"CountStudies": 4, "CountSeries": 7, "CountInstances": 55}

    # Coexisting datasets each verify through QIDO (manifest-driven, no global counts).
    server = FakeOrthancHTTPServer(fake).start()
    try:
        auth = auth_header("orthanc", "test-password")
        t0_identity = dataset_identity(service, PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
        derived_identity = dataset_identity(service, DERIVED_ID, DERIVED_VERSION)
        t0_qido = check_qido(
            server.url,
            auth,
            dataset_id=PACS_DEMO_DATASET_ID,
            version=PACS_DEMO_VERSION,
            identity=t0_identity,
        )
        assert t0_qido["studies"] == 3 and t0_qido["instances"] == 53
        derived_qido = check_qido(
            server.url,
            auth,
            dataset_id=DERIVED_ID,
            version=DERIVED_VERSION,
            identity=derived_identity,
        )
        assert derived_qido["studies"] == 1
        assert derived_qido["series"] == 2
        assert derived_qido["instances"] == 2
        derived_audit = check_audit(
            data_root,
            dataset_id=DERIVED_ID,
            version=DERIVED_VERSION,
            expected_sops=derived_identity["sop_uids"],
            expected_paths={item["path"] for item in derived_identity["files"]},
            require_provenance=True,
        )
        assert derived_audit["orthanc_import_completed"] == 2
    finally:
        server.close()

    # Cleanup removes only target dataset instances; t0 counts and prior audit remain.
    audit_files_before = {
        path.name: path.read_text(encoding="utf-8")
        for path in sorted((data_root / "audit").glob("audit-*.jsonl"))
    }
    cleaned = cleanup_orthanc(
        service,
        DERIVED_ID,
        DERIVED_VERSION,
        password="test-password",
        urlopen=fake.urlopen,
    )
    assert cleaned["deleted_count"] == 2
    assert fake.statistics() == {"CountStudies": 3, "CountSeries": 5, "CountInstances": 53}
    for sop in derived_identity["sop_uids"]:
        assert find_instance_ids(server_url := "http://127.0.0.1:8042", auth=auth, sop_instance_uid=sop, urlopen=lambda *a, **k: fake.urlopen(*a, **k)) == []
    for sop in PACS_DEMO_SOP_INSTANCE_UIDS:
        assert len(find_instance_ids("http://127.0.0.1:8042", auth, sop, urlopen=fake.urlopen)) == 1
    for name, before_text in audit_files_before.items():
        current = (data_root / "audit" / name).read_text(encoding="utf-8")
        assert current.startswith(before_text)
    assert any(entry["event"] == "orthanc_cleanup_completed" for entry in audit_entries(data_root))

    # Simulate a partial import failing on the second POST /instances.
    post_calls = {"count": 0}

    def failing_urlopen(request: Any, timeout: int = 30) -> Any:
        if request.get_method() == "POST" and request.full_url.endswith("/instances"):
            post_calls["count"] += 1
            if post_calls["count"] == 2:
                raise urllib.error.HTTPError(request.full_url, 500, "Server Error", None, None)
        return fake.urlopen(request, timeout=timeout)

    with pytest.raises(GovernanceError) as partial_exc:
        seed_orthanc(
            service,
            dataset_id=DERIVED_ID,
            version=DERIVED_VERSION,
            password="test-password",
            urlopen=failing_urlopen,
            ocr_engine=missing_ocr,
        )
    assert partial_exc.value.code == "ORTHANC_IMPORT_FAILED"
    partial_stats = fake.statistics()
    assert partial_stats == {"CountStudies": 4, "CountSeries": 6, "CountInstances": 54}
    assert any(entry["event"] == "orthanc_import_failed" for entry in audit_entries(data_root))
    server2 = FakeOrthancHTTPServer(fake).start()
    try:
        auth = auth_header("orthanc", "test-password")
        with pytest.raises(VerifyError) as verify_exc:
            check_qido(
                server2.url,
                auth,
                dataset_id=DERIVED_ID,
                version=DERIVED_VERSION,
                identity=dataset_identity(service, DERIVED_ID, DERIVED_VERSION),
            )
        assert "缺少" in str(verify_exc.value)
        env = dict(os.environ)
        env.update(
            {
                "ORTHANC_PASSWORD": "test-password",
                "ORTHANC_USERNAME": "orthanc",
                "MIA_DEMO_ORTHANC_URL": server2.url,
                "MIA_DATA_ROOT": str(data_root),
            }
        )
        cli = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DEMO / "verify_demo.py"),
                "--workspace-root",
                str(workspace),
                "--data-root",
                str(data_root),
                "--dataset-id",
                DERIVED_ID,
                "--version",
                DERIVED_VERSION,
            ],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert cli.returncode != 0
        assert "VERIFY_FAILED" in cli.stderr
        assert "test-password" not in cli.stdout + cli.stderr
    finally:
        server2.close()

    partial_cleanup = cleanup_orthanc(
        service,
        DERIVED_ID,
        DERIVED_VERSION,
        password="test-password",
        urlopen=fake.urlopen,
    )
    assert partial_cleanup["deleted_count"] == 1
    assert fake.statistics() == {"CountStudies": 3, "CountSeries": 5, "CountInstances": 53}
