from __future__ import annotations

import json
import shutil
import socket
import subprocess
import urllib.request
from pathlib import Path

import pytest

from backend.governance import GovernanceError, GovernanceService, OcrResult
from backend.governance.checksum import sha256_bytes, sha256_file

ROOT = Path(__file__).resolve().parents[2]
DATASET_ID = "t0-synthetic-demo"
VERSION = "1.0.0"


def copy_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    return workspace, tmp_path / "data"


def rewrite_approval(workspace: Path, mutate) -> None:
    approval_path = workspace / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    mutate(approval)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def make_clean_privacy_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "t0-p0-privacy"
    version = "1.0.0"
    snapshot = "P0 test snapshot\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / dataset_id / f"{version}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    from backend.governance.t0 import generate_content

    content = generate_content("dicom/synthetic_privacy_t0.dcm", "mia-t0-v1")
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "T0 P0 Privacy",
        "modality": "dicom",
        "tier": "T0",
        "source": {"name": "MIA T0", "url": "synthetic://t0-p0", "doi": None},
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
    text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(text, encoding="utf-8")
    approval = {
        "schema_version": 1,
        "manifest_sha256": sha256_bytes(text.encode("utf-8")),
        "license_snapshot_sha256": manifest["license"]["snapshot_sha256"],
        "approved_for": {
            "download": True,
            "training": True,
            "demo": False,
            "redistribution": False,
            "remote_transfer": False,
        },
        "reviewed_at": "2026-12-20T00:00:00Z",
        "review_note": "P0 fixture",
    }
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    approval_path.parent.mkdir(parents=True, exist_ok=True)
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return workspace, data_root


def test_p0_unapproved_data_cannot_download_train_demo_import_or_remote_transfer(tmp_path: Path) -> None:
    workspace, data_root = copy_workspace(tmp_path)
    rewrite_approval(
        workspace,
        lambda approval: approval["approved_for"].update(
            {"download": False, "training": False, "demo": False, "remote_transfer": False}
        ),
    )
    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as download_exc:
        service.materialize(DATASET_ID, VERSION)
    assert download_exc.value.code == "GATE_DENIED"
    for action, context in (
        ("training", {}),
        ("demo", {}),
        ("remote_transfer", {"destination": "x570"}),
    ):
        decision = service.verify_and_gate(DATASET_ID, VERSION, action, context=context)
        assert decision.allowed is False
        assert f"NOT_APPROVED:{action}" in decision.reason_codes
    with pytest.raises(GovernanceError) as read_exc:
        service.read_for_use(DATASET_ID, VERSION, action="training")
    assert read_exc.value.code == "GATE_DENIED"
    with pytest.raises(GovernanceError) as remote_exc:
        service.remote_transfer(
            DATASET_ID, VERSION, "x570", upload_fn=lambda **kwargs: {"uploaded": True}
        )
    assert remote_exc.value.code == "GATE_DENIED"
    assert not (data_root / "raw").exists()

    # Orthanc import: approved for download but demo/import denied -> blocked before any HTTP.
    privacy_workspace, privacy_data = make_clean_privacy_workspace(tmp_path / "privacy")
    privacy_service = GovernanceService(privacy_workspace, privacy_data)
    privacy_service.materialize("t0-p0-privacy", "1.0.0")
    with pytest.raises(GovernanceError) as import_exc:
        privacy_service.verify_dicom_import(
            "t0-p0-privacy",
            "1.0.0",
            "dicom/synthetic_privacy_t0.dcm",
            ocr_engine=missing_ocr,
        )
    assert import_exc.value.code == "GATE_DENIED"


def test_p0_raw_data_never_tracked_in_git_or_docker_image() -> None:
    gitignore = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
    dockerignore = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    for entry in ("var/", "data/", "mia-data/", "datasets/raw/", "datasets/quarantine/", "datasets/downloads/", "datasets/derived/"):
        assert entry in gitignore, entry
    for entry in ("var", "data", "mia-data", "datasets/raw", "datasets/quarantine", "datasets/downloads", "datasets/derived"):
        assert entry in dockerignore, entry
    tracked = subprocess.run(
        ["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=False
    )
    if tracked.returncode == 0:
        for line in tracked.stdout.splitlines():
            assert not line.startswith(("var/", "data/", "mia-data/", "datasets/raw/", "datasets/quarantine/", "datasets/downloads/", "datasets/derived/")), line
    dockerfile = (ROOT / "backend" / "Dockerfile").read_text(encoding="utf-8")
    for forbidden in ("var/", "datasets/raw", "datasets/quarantine", "datasets/downloads", "datasets/derived"):
        assert forbidden not in dockerfile
    compose = (ROOT / "docker-compose.demo.yml").read_text(encoding="utf-8")
    assert "0.0.0.0" not in compose


def test_p0_source_and_actual_hash_mismatch_reject_import(tmp_path: Path) -> None:
    workspace, data_root = copy_workspace(tmp_path)
    manifest_path = workspace / "datasets" / "manifests" / DATASET_ID / f"{VERSION}.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["entries"][0]["source_sha256"] = "0" * 64
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(manifest_text, encoding="utf-8")
    rewrite_approval(workspace, lambda approval: approval.update(manifest_sha256=sha256_bytes(manifest_text.encode("utf-8"))))
    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as exc:
        service.materialize(DATASET_ID, VERSION)
    assert exc.value.code == "CHECKSUM_MISMATCH"
    assert not (data_root / "raw" / DATASET_ID / VERSION).exists()
    assert not (data_root / "quarantine" / DATASET_ID / VERSION).exists()
    events = [
        json.loads(line)["event"]
        for path in sorted((data_root / "audit").glob("audit-*.jsonl"))
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert "materialize_failed" in events

    # actual hash tampering after materialize is rejected before read/import/training.
    workspace2, data_root2 = copy_workspace(tmp_path / "tamper")
    service2 = GovernanceService(workspace2, data_root2)
    service2.materialize(DATASET_ID, VERSION)
    raw_file = data_root2 / "raw" / DATASET_ID / VERSION / "metadata" / "synthetic_metadata.json"
    original = raw_file.read_bytes()
    raw_file.write_bytes(original + b"tampered")
    with pytest.raises(GovernanceError) as tamper_exc:
        service2.read_for_use(DATASET_ID, VERSION, action="training")
    assert tamper_exc.value.code == "CHECKSUM_MISMATCH"


def test_p0_t0_vertical_slice_passes_completely_offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def forbidden(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("network access is forbidden in T0 offline test")

    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket, "create_connection", forbidden)
    monkeypatch.setattr(urllib.request, "urlopen", forbidden)
    workspace, data_root = copy_workspace(tmp_path)
    service = GovernanceService(
        workspace,
        data_root,
        downloader=lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("downloader must not be called")),
    )
    decision = service.verify_and_gate(DATASET_ID, VERSION, "demo")
    assert decision.allowed is True
    materialized = service.materialize(DATASET_ID, VERSION)
    assert materialized["ok"] is True
    assert len(materialized["files"]) == 3
    read = service.read_for_use(DATASET_ID, VERSION, action="training")
    assert read["ok"] is True
    assert all(sha256_file(Path(item["absolute_path"])) == item["sha256"] for item in read["files"])
    raw_dir = data_root / "raw" / DATASET_ID / VERSION
    assert (raw_dir / "dicom" / "synthetic_t0.dcm").read_bytes()[128:132] == b"DICM"
    events = [
        json.loads(line)["event"]
        for path in sorted((data_root / "audit").glob("audit-*.jsonl"))
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert "download_started" in events
    assert "download_completed" in events
    assert "usage_read" in events
