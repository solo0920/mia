from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from backend.governance import GovernanceError, GovernanceService, load_manifest
from backend.governance.checksum import is_sha256_hex, sha256_bytes, sha256_file

ROOT = Path(__file__).resolve().parents[2]
DATASET_ID = "t0-synthetic-demo"
VERSION = "1.0.0"


def make_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    data_root = tmp_path / "runtime-data"
    return workspace, data_root


def write_manifest_and_approval(
    workspace: Path,
    manifest: dict,
    approval: dict | None = None,
    *,
    manifest_path: Path | None = None,
    approval_path: Path | None = None,
) -> tuple[str, str]:
    default_manifest_path = workspace / "datasets" / "manifests" / DATASET_ID / f"{VERSION}.json"
    default_approval_path = workspace / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json"
    manifest_file = manifest_path or default_manifest_path
    approval_file = approval_path or default_approval_path
    manifest_file.parent.mkdir(parents=True, exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_file.write_text(manifest_text, encoding="utf-8")
    manifest_sha = sha256_bytes(manifest_text.encode("utf-8"))
    if approval is None:
        approval = {
            "schema_version": 1,
            "manifest_sha256": manifest_sha,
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
    else:
        approval = dict(approval)
        approval["manifest_sha256"] = manifest_sha
    approval_file.parent.mkdir(parents=True, exist_ok=True)
    approval_file.write_text(
        json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return manifest_sha, sha256_file(approval_file)


def load_fixture(workspace: Path) -> tuple[dict, dict]:
    manifest = load_manifest(workspace, DATASET_ID, VERSION).manifest
    approval_file = workspace / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json"
    return manifest, json.loads(approval_file.read_text(encoding="utf-8"))


def audit_lines(data_root: Path) -> list[dict]:
    files = sorted((data_root / "audit").glob("audit-*.jsonl"))
    lines: list[dict] = []
    for file in files:
        lines.extend(json.loads(line) for line in file.read_text(encoding="utf-8").splitlines() if line.strip())
    return lines


def test_t0_vertical_slice_and_audit(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)

    download = service.verify_and_gate(DATASET_ID, VERSION, "download")
    assert download.allowed is True
    training = service.verify_and_gate(DATASET_ID, VERSION, "training")
    assert training.allowed is True
    remote = service.verify_and_gate(DATASET_ID, VERSION, "remote_transfer", context={"destination": "x570"})
    assert remote.allowed is False
    assert "NOT_APPROVED:remote_transfer" in remote.reason_codes

    result = service.materialize(DATASET_ID, VERSION)
    raw_dir = data_root / "raw" / DATASET_ID / VERSION
    assert Path(result["raw_dir"]) == raw_dir
    for item in result["files"]:
        path = raw_dir / item["path"]
        assert path.is_file()
        assert path.stat().st_size == item["size_bytes"]
        assert sha256_file(path) == item["actual_sha256"]
        assert item["source_hash_provided"] is False
        assert item["source_sha256"] is None
    lockfile = json.loads(Path(result["lockfile_path"]).read_text(encoding="utf-8"))
    assert lockfile["manifest_sha256"] == download.manifest_sha256
    assert lockfile["approval_sha256"] == download.approval_sha256
    assert (raw_dir / "metadata" / "synthetic_metadata.json").read_text(encoding="utf-8").find("synthetic") >= 0
    assert (raw_dir / "dicom" / "synthetic_t0.dcm").read_bytes()[128:132] == b"DICM"

    read = service.read_for_use(DATASET_ID, VERSION, action="training")
    assert read["ok"] is True
    assert all(Path(item["absolute_path"]).is_file() for item in read["files"])
    assert set(item["path"] for item in read["files"]) == {
        "eeg/synthetic_t0.edf",
        "dicom/synthetic_t0.dcm",
        "metadata/synthetic_metadata.json",
    }
    events = [entry["event"] for entry in audit_lines(data_root)]
    assert "gate_decision" in events
    assert "download_started" in events
    assert "download_completed" in events
    assert "usage_read" in events

    # TOCTOU: tampering after materialize is rejected and audited.
    (raw_dir / "metadata" / "synthetic_metadata.json").write_text("tampered\n", encoding="utf-8")
    with pytest.raises(GovernanceError) as exc:
        service.read_for_use(DATASET_ID, VERSION, action="training")
    assert exc.value.code == "CHECKSUM_MISMATCH"
    events_after = [entry["event"] for entry in audit_lines(data_root)]
    assert "read_checksum_failed" in events_after


def test_negative_gates(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    manifest, approval = load_fixture(workspace)

    # license_verified=false
    verified_manifest = json.loads(json.dumps(manifest))
    verified_manifest["license_verified"] = False
    write_manifest_and_approval(workspace, verified_manifest, approval)
    service = GovernanceService(workspace, data_root)
    decision = service.verify_and_gate(DATASET_ID, VERSION, "download")
    assert decision.allowed is False
    assert "LICENSE_NOT_VERIFIED" in decision.reason_codes

    # missing approval
    workspace2, data_root2 = make_workspace(tmp_path / "missing-approval")
    (workspace2 / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json").unlink()
    decision = GovernanceService(workspace2, data_root2).verify_and_gate(DATASET_ID, VERSION, "download")
    assert decision.allowed is False
    assert "APPROVAL_MISSING" in decision.reason_codes

    # manifest modified after approval
    workspace3, data_root3 = make_workspace(tmp_path / "hash-mismatch")
    manifest_file = workspace3 / "datasets" / "manifests" / DATASET_ID / f"{VERSION}.json"
    manifest["title"] = "Modified after approval"
    manifest_file.write_text(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    decision = GovernanceService(workspace3, data_root3).verify_and_gate(DATASET_ID, VERSION, "download")
    assert decision.allowed is False
    assert "MANIFEST_HASH_MISMATCH" in decision.reason_codes

    # unknown license
    workspace4, data_root4 = make_workspace(tmp_path / "unknown-license")
    manifest, approval = load_fixture(workspace4)
    manifest["license"]["id"] = "NO-SUCH-LICENSE"
    manifest["entries"][0]["license_id"] = "NO-SUCH-LICENSE"
    write_manifest_and_approval(workspace4, manifest, approval)
    decision = GovernanceService(workspace4, data_root4).verify_and_gate(DATASET_ID, VERSION, "demo")
    assert decision.allowed is False
    assert "UNKNOWN_LICENSE:NO-SUCH-LICENSE" in decision.reason_codes

    # missing entry license_id -> invalid manifest
    workspace5, data_root5 = make_workspace(tmp_path / "missing-entry-license")
    manifest, approval = load_fixture(workspace5)
    del manifest["entries"][0]["license_id"]
    write_manifest_and_approval(workspace5, manifest, approval)
    decision = GovernanceService(workspace5, data_root5).verify_and_gate(DATASET_ID, VERSION, "download")
    assert decision.allowed is False
    assert "INVALID_MANIFEST" in decision.reason_codes


def test_source_hash_mismatch_cleans_quarantine(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    manifest, approval = load_fixture(workspace)
    manifest["entries"][0]["source_sha256"] = "0" * 64
    write_manifest_and_approval(workspace, manifest, approval)
    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as exc:
        service.materialize(DATASET_ID, VERSION)
    assert exc.value.code == "CHECKSUM_MISMATCH"
    assert not (data_root / "raw" / DATASET_ID / VERSION).exists()
    assert not (data_root / "quarantine" / DATASET_ID / VERSION).exists()
    events = [entry["event"] for entry in audit_lines(data_root)]
    assert "materialize_failed" in events


def test_license_obligations_commercial_and_tiers(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path / "cc-by")
    manifest, approval = load_fixture(workspace)
    manifest["license"]["id"] = "CC-BY-4.0"
    for entry in manifest["entries"]:
        entry["license_id"] = "CC-BY-4.0"
    approval["approved_for"]["redistribution"] = True
    write_manifest_and_approval(workspace, manifest, approval)
    service = GovernanceService(workspace, data_root)
    decision = service.verify_and_gate(DATASET_ID, VERSION, "demo", context={"commercial": True})
    assert decision.allowed is True
    assert any(item.startswith("attribution:") for item in decision.obligations)
    redistribution = service.verify_and_gate(DATASET_ID, VERSION, "redistribution")
    assert redistribution.allowed is True

    workspace_nc, data_root_nc = make_workspace(tmp_path / "cc-by-nc")
    manifest, approval = load_fixture(workspace_nc)
    manifest["license"]["id"] = "CC-BY-NC-4.0"
    for entry in manifest["entries"]:
        entry["license_id"] = "CC-BY-NC-4.0"
    write_manifest_and_approval(workspace_nc, manifest, approval)
    nc_service = GovernanceService(workspace_nc, data_root_nc)
    commercial = nc_service.verify_and_gate(DATASET_ID, VERSION, "demo", context={"commercial": True})
    assert commercial.allowed is False
    assert "COMMERCIAL_USE_NOT_ALLOWED:CC-BY-NC-4.0" in commercial.reason_codes

    workspace_arr, data_root_arr = make_workspace(tmp_path / "arr")
    manifest, approval = load_fixture(workspace_arr)
    manifest["license"]["id"] = "ALL-RIGHTS-RESERVED"
    for entry in manifest["entries"]:
        entry["license_id"] = "ALL-RIGHTS-RESERVED"
    approval["approved_for"]["redistribution"] = True
    write_manifest_and_approval(workspace_arr, manifest, approval)
    arr_service = GovernanceService(workspace_arr, data_root_arr)
    conflict = arr_service.verify_and_gate(DATASET_ID, VERSION, "redistribution")
    assert conflict.allowed is False
    assert "REDISTRIBUTION_NOT_ALLOWED:ALL-RIGHTS-RESERVED" in conflict.reason_codes

    workspace_t3, data_root_t3 = make_workspace(tmp_path / "t3")
    manifest, approval = load_fixture(workspace_t3)
    manifest["tier"] = "T3"
    manifest.pop("generator", None)
    write_manifest_and_approval(workspace_t3, manifest, approval)
    t3_service = GovernanceService(workspace_t3, data_root_t3)
    assert t3_service.verify_and_gate(DATASET_ID, VERSION, "demo", context={"ci": True}).allowed is False
    assert "TIER_NOT_ALLOWED_FOR_CI:T3" in t3_service.verify_and_gate(
        DATASET_ID, VERSION, "demo", context={"ci": True}
    ).reason_codes
    remote = t3_service.verify_and_gate(DATASET_ID, VERSION, "remote_transfer", context={"destination": "x570"})
    assert "TIER_NOT_ALLOWED_FOR_REMOTE_TRANSFER:T3" in remote.reason_codes


def test_cli_materialize_read_and_denied_verify(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    base = [
        sys.executable,
        "-m",
        "backend.governance",
        "--workspace-root",
        str(workspace),
        "--data-root",
        str(data_root),
    ]
    materialized = subprocess.run(
        base + ["materialize", DATASET_ID, "--version", VERSION],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert materialized.returncode == 0, materialized.stderr
    payload = json.loads(materialized.stdout)
    assert payload["ok"] is True
    assert is_sha256_hex(payload["files"][0]["actual_sha256"])
    read = subprocess.run(
        base + ["read", DATASET_ID, "--version", VERSION],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert read.returncode == 0, read.stderr
    assert json.loads(read.stdout)["ok"] is True
    denied = subprocess.run(
        base + ["verify", DATASET_ID, "--version", VERSION, "--action", "remote_transfer", "--destination", "x570"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert denied.returncode == 1
    assert json.loads(denied.stdout)["allowed"] is False
