from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.governance import GovernanceError, GovernanceService
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.server import app as app_module

ROOT = Path(__file__).resolve().parents[2]


def make_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "eeg-remote-test"
    version = "1.0.0"
    snapshot = "Synthetic remote transfer license snapshot\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / dataset_id / f"{version}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    content = b"synthetic-eeg-content-for-remote-transfer"
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "Synthetic Remote Transfer Test",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": "Local test", "url": "https://example.invalid/remote/", "doi": None},
        "license": {
            "id": "CC-BY-4.0",
            "url": "https://creativecommons.org/licenses/by/4.0/",
            "snapshot_path": f"datasets/license-snapshots/{dataset_id}/{version}.txt",
            "snapshot_sha256": sha256_bytes(snapshot.encode("utf-8")),
            "captured_at": "2026-12-20T00:00:00Z",
        },
        "license_verified": True,
        "dua": {"required": False, "notes": "none"},
        "entries": [
            {
                "path": "S001/S001R01.edf",
                "size_bytes": len(content),
                "source_sha256": sha256_bytes(content),
                "license_id": "CC-BY-4.0",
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

    def fake_downloader(url: str, destination: Path, *, expected_size: int | None = None, resume: bool = True) -> dict:
        relative = destination.as_posix().split("/downloads/eeg-remote-test/1.0.0/", 1)[1]
        assert relative == "S001/S001R01.edf"
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        return {"url": url, "path": str(destination), "size_bytes": len(content)}

    service = GovernanceService(workspace, data_root, downloader=fake_downloader)
    service.materialize(dataset_id, version)
    return workspace, data_root


def set_approval(workspace: Path, **changes: object) -> None:
    approval_path = workspace / "datasets" / "approvals" / "eeg-remote-test" / "1.0.0.json"
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    for key, value in changes.items():
        if key == "approved_for":
            approval["approved_for"].update(value)  # type: ignore[arg-type]
        else:
            approval[key] = value
    approval_path.write_text(json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    # Tests approve before the next gate operation; keep the fixture lockfile's
    # recorded approval hash in sync with the updated approval file.
    lockfile = workspace.parent / "data" / "lockfiles" / "eeg-remote-test" / "1.0.0.json"
    if lockfile.is_file():
        lock = json.loads(lockfile.read_text(encoding="utf-8"))
        lock["approval_sha256"] = sha256_file(approval_path)
        lockfile.write_text(json.dumps(lock, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def audit_events(data_root: Path, event_prefix: str = "") -> list[dict]:
    entries = []
    for path in sorted((data_root / "audit").glob("audit-*.jsonl")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            item = json.loads(line)
            if not event_prefix or str(item.get("event", "")).startswith(event_prefix):
                entries.append(item)
    return entries


def test_remote_transfer_default_denied_and_destination_allowlist(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    workspace, data_root = make_workspace(tmp_path)
    monkeypatch.setenv("MIA_REMOTE_TRANSFER_ALLOWLIST", "x570")
    called: list[object] = []
    service = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as exc:
        service.remote_transfer(
            "eeg-remote-test",
            "1.0.0",
            "x570",
            upload_fn=lambda **kwargs: called.append(kwargs) or {},
        )
    assert exc.value.code == "GATE_DENIED"
    assert "NOT_APPROVED:remote_transfer" in exc.value.details["reasonCodes"]  # type: ignore[index]
    assert called == []

    set_approval(workspace, approved_for={"remote_transfer": True})
    service2 = GovernanceService(workspace, data_root)
    with pytest.raises(GovernanceError) as dest_exc:
        service2.remote_transfer(
            "eeg-remote-test",
            "1.0.0",
            "untrusted-host",
            upload_fn=lambda **kwargs: called.append(kwargs) or {},
        )
    assert dest_exc.value.code == "GATE_DENIED"
    assert "REMOTE_DESTINATION_NOT_ALLOWED" in dest_exc.value.details["reasonCodes"]  # type: ignore[index]
    assert called == []


def test_remote_transfer_denies_t2_t3_and_dua_even_if_approved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIA_REMOTE_TRANSFER_ALLOWLIST", "x570")
    for tier, dua in (("T2", False), ("T3", False), ("T1", True)):
        workspace, data_root = make_workspace(tmp_path / f"{tier}-{dua}")
        manifest_path = workspace / "datasets" / "manifests" / "eeg-remote-test" / "1.0.0.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["tier"] = tier
        manifest["dua"] = {"required": dua, "notes": "test"}
        manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        manifest_path.write_text(manifest_text, encoding="utf-8")
        set_approval(workspace, manifest_sha256=sha256_bytes(manifest_text.encode("utf-8")), approved_for={"remote_transfer": True})
        service = GovernanceService(workspace, data_root)
        decision = service.verify_and_gate("eeg-remote-test", "1.0.0", "remote_transfer", context={"destination": "x570"})
        assert decision.allowed is False
        if tier in ("T2", "T3"):
            assert f"TIER_NOT_ALLOWED_FOR_REMOTE_TRANSFER:{tier}" in decision.reason_codes
        if dua:
            assert "DUA_RESTRICTED_NO_REMOTE_TRANSFER" in decision.reason_codes
        with pytest.raises(GovernanceError) as exc:
            service.remote_transfer(
                "eeg-remote-test",
                "1.0.0",
                "x570",
                upload_fn=lambda **kwargs: (_ for _ in ()).throw(AssertionError("must not upload")),
            )
        assert exc.value.code == "GATE_DENIED"


def test_remote_transfer_hashes_temp_files_cleans_up_and_logs_no_identifiers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, data_root = make_workspace(tmp_path)
    set_approval(workspace, approved_for={"remote_transfer": True})
    monkeypatch.setenv("MIA_REMOTE_TRANSFER_ALLOWLIST", "x570")
    service = GovernanceService(workspace, data_root)
    seen: list[dict] = []
    captured_temp_paths: list[Path] = []

    def fake_upload(**kwargs: object) -> dict[str, str]:
        seen.append(dict(kwargs))
        files = kwargs["files"]
        assert isinstance(files, list)
        for item in files:
            path = Path(item["temp_path"])
            captured_temp_paths.append(path)
            assert path.is_file()
            assert not any(token in path.name.lower() for token in ("s001", "patient", "doe"))
            assert path.name.endswith(".edf")
            assert sha256_file(path) == item["sha256"]
        return {"channels": ["Fp1"]}

    result = service.remote_transfer(
        "eeg-remote-test",
        "1.0.0",
        "x570",
        request_id="req-123",
        upload_fn=fake_upload,
    )
    assert result["ok"] is True
    assert result["temp_deleted"] is True
    assert result["destination"] == "x570"
    assert result["request_id"] == "req-123"
    assert len(seen) == 1
    assert seen[0]["manifest_sha256"] == result["manifest_sha256"]
    assert captured_temp_paths and all(not path.exists() for path in captured_temp_paths)
    assert any(item.startswith("attribution:") for item in result["obligations"])
    events = audit_events(data_root, "remote_transfer")
    assert [event["event"] for event in events] == ["remote_transfer_started", "remote_transfer_completed"]
    serialized = json.dumps(events)
    assert "S001" not in serialized
    assert "S001R01" not in serialized
    assert "patient" not in serialized.lower()
    completed = events[-1]
    assert completed["request_id"] == "req-123"
    assert completed["destination"] == "x570"
    assert completed["manifest_sha256"] == result["manifest_sha256"]
    assert completed["temp_deleted"] is True
    assert completed["files"][0]["sha256"] == result["files"][0]["sha256"]


def test_remote_transfer_failure_cleans_temp_and_audits(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    workspace, data_root = make_workspace(tmp_path)
    set_approval(workspace, approved_for={"remote_transfer": True})
    monkeypatch.setenv("MIA_REMOTE_TRANSFER_ALLOWLIST", "x570")
    service = GovernanceService(workspace, data_root)
    captured: list[Path] = []

    def failing_upload(**kwargs: object) -> dict:
        files = kwargs["files"]
        assert isinstance(files, list)
        captured.extend(Path(item["temp_path"]) for item in files)
        raise RuntimeError("x570 unavailable")

    with pytest.raises(GovernanceError) as exc:
        service.remote_transfer("eeg-remote-test", "1.0.0", "x570", upload_fn=failing_upload)
    assert exc.value.code == "REMOTE_TRANSFER_FAILED"
    assert captured and all(not path.exists() for path in captured)
    events = audit_events(data_root, "remote_transfer")
    assert events[-1]["event"] == "remote_transfer_failed"
    assert events[-1]["error_code"] == "RuntimeError"


def test_x570_analyze_endpoint_requires_transfer_gate_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    workspace, data_root = make_workspace(tmp_path)
    set_approval(workspace, approved_for={"remote_transfer": True})
    monkeypatch.setenv("MIA_REQUIRE_REMOTE_TRANSFER_GATE", "true")
    monkeypatch.setenv("MIA_REMOTE_TRANSFER_ALLOWLIST", "x570")
    monkeypatch.setenv("MIA_REMOTE_TRANSFER_DESTINATION", "x570")
    monkeypatch.setenv("MIA_GOVERNANCE_ROOT", str(workspace))
    monkeypatch.setenv("MIA_DATA_ROOT", str(data_root))
    monkeypatch.delenv("MIA_BACKEND_API_TOKEN", raising=False)
    client = TestClient(app_module.app)
    file_payload = {"file": ("patient-DOE.edf", b"synthetic-bytes", "application/octet-stream")}

    missing = client.post("/api/v1/eeg/analyze", files=file_payload)
    assert missing.status_code == 403

    unknown = client.post(
        "/api/v1/eeg/analyze",
        files=file_payload,
        headers={
            "X-MIA-Dataset-Id": "no-such-dataset",
            "X-MIA-Dataset-Version": "1.0.0",
            "X-MIA-Request-Id": "req-403",
        },
    )
    assert unknown.status_code == 403

    calls: list[str] = []

    def fake_analyze(path: str) -> dict:
        calls.append(path)
        return {"ok": True, "channels": ["Fp1"]}

    monkeypatch.setattr(app_module, "analyze_eeg_file", fake_analyze)
    logging.getLogger("mia.backend").setLevel(logging.INFO)
    with caplog.at_level(logging.INFO, logger="mia.backend"):
        ok = client.post(
            "/api/v1/eeg/analyze",
            files=file_payload,
            headers={
                "X-MIA-Dataset-Id": "eeg-remote-test",
                "X-MIA-Dataset-Version": "1.0.0",
                "X-MIA-Request-Id": "req-200",
                "X-MIA-Destination": "x570",
            },
        )
    assert ok.status_code == 200, ok.text
    assert calls and len(calls) == 1
    log_text = "\n".join(record.getMessage() for record in caplog.records)
    assert "req-200" in log_text
    assert "patient-DOE" not in log_text
    assert "DOE" not in log_text
