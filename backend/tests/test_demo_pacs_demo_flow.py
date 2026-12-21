from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from backend.governance import GovernanceError, GovernanceService, OcrResult
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.governance.t0 import (
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_PATHS,
    PACS_DEMO_VERSION,
)

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "datasets"))
from import_orthanc import import_file  # noqa: E402

EXPECTED_APPROVAL_SHA256 = "76052ab19b5613298c6224904dda58c2ec181b52965a912bf8cb4be234f67964"
FIXTURE = ROOT / "tests" / "fixtures" / "dicom-privacy" / "privacy_patient_tags.dcm"


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def snapshot_tree(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    if path.is_file():
        return {path.name: sha256_file(path)}
    return {
        item.relative_to(path).as_posix(): sha256_file(item)
        for item in sorted(path.rglob("*"))
        if item.is_file()
    }


def test_manual_review_demo_script_is_isolated_and_reproducible() -> None:
    approval_file = (
        ROOT / "datasets" / "approvals" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    )
    approval_before = approval_file.read_bytes()
    formal_audit_before = snapshot_tree(ROOT / "var" / "mia-data" / "audit")
    formal_raw_before = snapshot_tree(
        ROOT / "var" / "mia-data" / "raw" / PACS_DEMO_DATASET_ID / PACS_DEMO_VERSION
    )
    formal_lockfile = ROOT / "var" / "mia-data" / "lockfiles" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    formal_lockfile_before = formal_lockfile.read_bytes() if formal_lockfile.is_file() else None

    env = dict(os.environ)
    env["PYTHON"] = sys.executable
    completed = subprocess.run(
        [str(ROOT / "scripts" / "demo" / "manual-review-demo.sh")],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    summary = json.loads(completed.stdout)

    assert summary["mode"] == "isolated-temp-workspace"
    assert summary["dataset_id"] == PACS_DEMO_DATASET_ID
    assert summary["version"] == PACS_DEMO_VERSION
    assert summary["removed_path"] == PACS_DEMO_PATHS[0]
    assert summary["blocked"] == {"code": "PRIVACY_MANUAL_REVIEW_REQUIRED", "http_requests": 0}
    assert summary["manual_review_recorded"] is True
    assert summary["after_review"]["precheck_ok"] is True
    assert summary["after_review"]["privacy_status"] == "manual_review"
    assert summary["after_review"]["import_ok"] is True
    assert summary["after_review"]["orthanc_instance_id"] == "temp-orthanc-instance-1"
    assert summary["after_review"]["http_requests"] == 1
    assert summary["temp_workspace_cleaned"] is True
    assert summary["tracked_approval_unchanged"] is True
    assert summary["tracked_approval_sha256"] == EXPECTED_APPROVAL_SHA256

    events = set(summary["audit_events"])
    assert "privacy_inspection_manual_review_required" in events
    assert "privacy_manual_review_recorded" in events
    assert "privacy_inspection_manual_review_accepted" in events
    assert "orthanc_import_completed" in events
    assert "privacy_inspection_passed" not in events
    assert "isolated-demo-password" not in (completed.stdout + completed.stderr)

    assert approval_file.read_bytes() == approval_before
    assert snapshot_tree(ROOT / "var" / "mia-data" / "audit") == formal_audit_before
    assert (
        snapshot_tree(ROOT / "var" / "mia-data" / "raw" / PACS_DEMO_DATASET_ID / PACS_DEMO_VERSION)
        == formal_raw_before
    )
    assert (
        formal_lockfile.read_bytes() if formal_lockfile.is_file() else None
    ) == formal_lockfile_before


def make_fake_phi_workspace(tmp_path: Path) -> dict[str, Any]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "t0-fake-phi-test"
    version = "1.0.0"
    relative_path = "dicom/fake_phi.dcm"
    snapshot_text = "T0 synthetic fake-PHI rejection test fixture license\n"
    snapshot_rel = f"datasets/license-snapshots/{dataset_id}/{version}.txt"
    snapshot_path = workspace / snapshot_rel
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot_text, encoding="utf-8")
    snapshot_sha = sha256_bytes(snapshot_text.encode("utf-8"))

    raw_path = data_root / "raw" / dataset_id / version / relative_path
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(FIXTURE, raw_path)
    raw_size = raw_path.stat().st_size
    raw_sha = sha256_file(raw_path)

    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "T0 Fake PHI Rejection Test",
        "modality": "dicom",
        "tier": "T0",
        "source": {
            "name": "MIA Test Fixture",
            "url": f"synthetic://{dataset_id}",
            "doi": None,
        },
        "license": {
            "id": "CC0-1.0",
            "url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "snapshot_path": snapshot_rel,
            "snapshot_sha256": snapshot_sha,
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "entries": [
            {
                "license_id": "CC0-1.0",
                "path": relative_path,
                "size_bytes": raw_size,
                "source_sha256": raw_sha,
            }
        ],
    }
    manifest_path = workspace / "datasets" / "manifests" / dataset_id / f"{version}.json"
    write_json(manifest_path, manifest)
    manifest_sha = sha256_file(manifest_path)
    approval = {
        "schema_version": 1,
        "manifest_sha256": manifest_sha,
        "license_snapshot_sha256": snapshot_sha,
        "approved_for": {
            "download": True,
            "training": True,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "Temporary fake-PHI rejection test workspace only.",
        "privacy_reviews": [],
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    write_json(approval_path, approval)
    approval_sha = sha256_file(approval_path)
    lockfile = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "manifest_sha256": manifest_sha,
        "approval_sha256": approval_sha,
        "files": [
            {
                "path": relative_path,
                "size_bytes": raw_size,
                "source_sha256": raw_sha,
                "source_hash_provided": True,
                "actual_sha256": raw_sha,
            }
        ],
    }
    write_json(data_root / "lockfiles" / dataset_id / f"{version}.json", lockfile)
    return {
        "workspace": workspace,
        "data_root": data_root,
        "dataset_id": dataset_id,
        "version": version,
        "relative_path": relative_path,
        "approval_path": approval_path,
    }


def test_fake_phi_fixture_is_rejected_before_http_and_cannot_be_reviewed(tmp_path: Path) -> None:
    assert FIXTURE.is_file()
    cli = subprocess.run(
        [sys.executable, "-m", "backend.governance", "privacy-check", str(FIXTURE)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli.returncode != 0
    payload = json.loads(cli.stdout)
    assert payload["status"] == "fail"
    finding_codes = [finding["code"] for finding in payload["findings"]]
    assert "PATIENT_IDENTIFYING_TAGS" in finding_codes

    setup = make_fake_phi_workspace(tmp_path)
    service = GovernanceService(setup["workspace"], setup["data_root"])
    http_calls: list[str] = []

    def forbidden_urlopen(request: object, timeout: int = 30) -> object:
        http_calls.append("unexpected-http-call")
        raise AssertionError("HTTP must not be called for a failed Privacy Inspection")

    with pytest.raises(GovernanceError) as import_exc:
        import_file(
            service,
            setup["dataset_id"],
            setup["version"],
            setup["relative_path"],
            password="demo-password",
            ocr_engine=missing_ocr,
            urlopen=forbidden_urlopen,
        )
    assert import_exc.value.code == "PRIVACY_INSPECTION_FAILED"
    assert http_calls == []

    approval_before = setup["approval_path"].read_bytes()
    with pytest.raises(GovernanceError) as review_exc:
        service.record_privacy_review(
            setup["dataset_id"],
            setup["version"],
            setup["relative_path"],
            review_note="不得放行 fail 結果",
            ocr_engine=missing_ocr,
        )
    assert review_exc.value.code == "PRIVACY_INSPECTION_FAILED"
    assert setup["approval_path"].read_bytes() == approval_before

    events: list[dict[str, Any]] = []
    for audit_file in sorted((setup["data_root"] / "audit").glob("audit-*.jsonl")):
        for line in audit_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                events.append(json.loads(line))
    event_names = [entry["event"] for entry in events]
    assert "privacy_inspection_failed" in event_names
    assert "orthanc_import_completed" not in event_names
    assert "orthanc_import_failed" not in event_names
    failed_event = next(entry for entry in events if entry["event"] == "privacy_inspection_failed")
    assert "PATIENT_IDENTIFYING_TAGS" in failed_event["finding_codes"]
    assert failed_event["privacy_status"] == "fail"

    fixture_sha = sha256_file(FIXTURE)
    fixture_size = FIXTURE.stat().st_size
    for scan_root in (ROOT / "datasets", ROOT / "var" / "mia-data" / "raw"):
        if not scan_root.exists():
            continue
        for path in scan_root.rglob("*"):
            if path.is_file() and path.stat().st_size == fixture_size:
                assert sha256_file(path) != fixture_sha, f"fake PHI fixture copied to {path}"
    for manifest_path in sorted((ROOT / "datasets" / "manifests").rglob("*.json")):
        manifest_text = manifest_path.read_text(encoding="utf-8")
        assert FIXTURE.name not in manifest_text
        assert "dicom/fake_phi.dcm" not in manifest_text
