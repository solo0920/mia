from __future__ import annotations

import json
import sys
import urllib.error
from pathlib import Path

import pytest

from backend.governance import GovernanceError, GovernanceService, OcrResult
from backend.governance.checksum import sha256_bytes
from backend.governance.t0 import generate_content

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "datasets"))
from import_orthanc import import_file  # noqa: E402


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


def audit_entries(data_root: Path) -> list[dict[str, object]]:
    entries: list[dict[str, object]] = []
    for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
        for line in audit_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
    return entries


def ok_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=True, text="")


def make_workspace(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    data_root = tmp_path / "data"
    dataset_id = "t0-orthanc-test"
    version = "1.0.0"
    snapshot = "T0 Orthanc demo license fixture\n"
    snapshot_path = workspace / "datasets" / "license-snapshots" / dataset_id / f"{version}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_path.write_text(snapshot, encoding="utf-8")
    content = generate_content("dicom/synthetic_privacy_t0.dcm", "mia-t0-v1")
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": "T0 Orthanc Test",
        "modality": "dicom",
        "tier": "T0",
        "source": {"name": "MIA T0 Synthetic Generator", "url": "synthetic://t0-orthanc-test", "doi": None},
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


def test_demo_compose_binds_localhost_uses_auth_separate_volumes_and_disables_stow() -> None:
    compose = (ROOT / "docker-compose.demo.yml").read_text(encoding="utf-8")
    assert "0.0.0.0" not in compose
    assert "127.0.0.1:${MIA_DEMO_BACKEND_PORT:-8787}:8787" in compose
    assert "127.0.0.1:${ORTHANC_HTTP_PORT:-8042}:8042" in compose
    assert "127.0.0.1:${ORTHANC_DICOM_PORT:-4242}:4242" in compose
    assert "MIA_BACKEND_API_TOKEN" in compose
    assert "ORTHANC_PASSWORD" in compose
    assert 'ORTHANC__AUTHENTICATION_ENABLED: "true"' in compose
    assert 'ORTHANC__DICOM_WEB__ENABLE_STOW: "false"' in compose
    assert 'ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "false"' in compose
    assert 'ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "true"' not in compose
    assert "mia-demo-backend-data:/data" in compose
    assert "mia-demo-orthanc-data:/var/lib/orthanc/db" in compose
    assert "mia-data:/data" not in compose
    assert "mia-data:" not in compose


def test_demo_cstore_opt_in_override_is_separate_and_explicit() -> None:
    override = (ROOT / "docker-compose.demo-cstore.yml").read_text(encoding="utf-8")
    assert "OPT-IN C-STORE PROTOCOL DEMO ONLY" in override
    assert 'ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "true"' in override
    assert "services:" in override
    assert "orthanc:" in override


def test_default_commands_and_demo_scripts_do_not_load_cstore_override() -> None:
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    scripts = package["scripts"]
    assert "cstore" not in scripts["test"]
    assert "MIA_TEST_ORTHANC_CSTORE" not in scripts["test"]
    assert scripts["test:integration:cstore"] == "node scripts/run-orthanc-cstore-test.mjs"
    runner = (ROOT / "scripts" / "run-orthanc-cstore-test.mjs").read_text(encoding="utf-8")
    assert "MIA_TEST_ORTHANC_CSTORE: '1'" in runner
    assert "orthanc-demo-cstore.test.ts" in runner
    for script in sorted((ROOT / "scripts" / "demo").glob("*.sh")):
        text = script.read_text(encoding="utf-8")
        assert "docker-compose.demo-cstore.yml" not in text
        assert "demo-cstore" not in text


def test_import_script_blocks_then_imports_after_review(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)
    service.materialize("t0-orthanc-test", "1.0.0")

    requests_seen: list[object] = []

    class FakeResponse:
        status = 200

        def __enter__(self) -> "FakeResponse":
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def read(self) -> bytes:
            return b'{"ID": "orthanc-instance-1"}'

    def fake_urlopen(request: object, timeout: int = 30) -> FakeResponse:
        requests_seen.append(request)
        return FakeResponse()

    with pytest.raises(GovernanceError) as exc:
        import_file(
            service,
            "t0-orthanc-test",
            "1.0.0",
            "dicom/synthetic_privacy_t0.dcm",
            password="demo-password",
            ocr_engine=missing_ocr,
            urlopen=fake_urlopen,
        )
    assert exc.value.code == "PRIVACY_MANUAL_REVIEW_REQUIRED"
    assert requests_seen == []

    service.record_privacy_review(
        "t0-orthanc-test",
        "1.0.0",
        "dicom/synthetic_privacy_t0.dcm",
        review_note="已人工審查 synthetic T0 DICOM",
        ocr_engine=missing_ocr,
    )
    result = import_file(
        service,
        "t0-orthanc-test",
        "1.0.0",
        "dicom/synthetic_privacy_t0.dcm",
        password="demo-password",
        ocr_engine=missing_ocr,
        urlopen=fake_urlopen,
    )
    assert result["ok"] is True
    assert result["orthanc_instance_id"] == "orthanc-instance-1"
    assert result["sop_instance_uid"] == "1.2.826.0.1.3680043.8.498.11"
    assert len(requests_seen) == 1
    request = requests_seen[0]
    assert request.full_url == "http://127.0.0.1:8042/instances"
    assert "/dicom-web/studies" not in request.full_url
    assert request.get_method() == "POST"
    assert request.get_header("Authorization", "").startswith("Basic ")

    completed = [entry for entry in audit_entries(data_root) if entry["event"] == "orthanc_import_completed"]
    assert len(completed) == 1
    completed_entry = completed[0]
    assert completed_entry["dataset_id"] == "t0-orthanc-test"
    assert completed_entry["version"] == "1.0.0"
    assert completed_entry["relative_path"] == "dicom/synthetic_privacy_t0.dcm"
    assert completed_entry["file_sha256"] == result["file_sha256"]
    assert completed_entry["sop_instance_uid"] == "1.2.826.0.1.3680043.8.498.11"
    assert completed_entry["orthanc_instance_id"] == "orthanc-instance-1"
    assert completed_entry["http_status"] == 200
    assert completed_entry["timestamp"]

    # Fail inspection is always rejected, before any HTTP request.
    workspace2, data_root2 = make_workspace(tmp_path / "fail")
    service2 = GovernanceService(workspace2, data_root2)
    service2.materialize("t0-orthanc-test", "1.0.0")
    with pytest.raises(GovernanceError) as fail_exc:
        import_file(
            service2,
            "t0-orthanc-test",
            "1.0.0",
            "dicom/synthetic_privacy_t0.dcm",
            password="demo-password",
            ocr_engine=lambda _tmp, _ds: OcrResult(executed=True, text="BURNED IN"),
            urlopen=lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("must not call HTTP")),
        )
    assert fail_exc.value.code == "PRIVACY_INSPECTION_FAILED"


def test_import_script_records_sop_uid_on_http_failure_without_completed(tmp_path: Path) -> None:
    workspace, data_root = make_workspace(tmp_path)
    service = GovernanceService(workspace, data_root)
    service.materialize("t0-orthanc-test", "1.0.0")
    service.record_privacy_review(
        "t0-orthanc-test",
        "1.0.0",
        "dicom/synthetic_privacy_t0.dcm",
        review_note="已人工審查 synthetic T0 DICOM",
        ocr_engine=missing_ocr,
    )

    def failing_http(request: object, timeout: int = 30) -> object:
        raise urllib.error.HTTPError(
            getattr(request, "full_url", "http://127.0.0.1:8042/instances"),
            500,
            "Server Error",
            None,
            None,
        )

    with pytest.raises(GovernanceError) as http_exc:
        import_file(
            service,
            "t0-orthanc-test",
            "1.0.0",
            "dicom/synthetic_privacy_t0.dcm",
            password="demo-password",
            ocr_engine=missing_ocr,
            urlopen=failing_http,
        )
    assert http_exc.value.code == "ORTHANC_IMPORT_FAILED"

    def failing_network(request: object, timeout: int = 30) -> object:
        raise urllib.error.URLError("offline")

    with pytest.raises(GovernanceError) as network_exc:
        import_file(
            service,
            "t0-orthanc-test",
            "1.0.0",
            "dicom/synthetic_privacy_t0.dcm",
            password="demo-password",
            ocr_engine=missing_ocr,
            urlopen=failing_network,
        )
    assert network_exc.value.code == "ORTHANC_IMPORT_FAILED"

    entries = audit_entries(data_root)
    failed = [entry for entry in entries if entry["event"] == "orthanc_import_failed"]
    assert len(failed) == 2
    for entry in failed:
        assert entry["dataset_id"] == "t0-orthanc-test"
        assert entry["version"] == "1.0.0"
        assert entry["relative_path"] == "dicom/synthetic_privacy_t0.dcm"
        assert entry["sop_instance_uid"] == "1.2.826.0.1.3680043.8.498.11"
        assert entry["file_sha256"]
        assert entry["timestamp"]
    assert any(entry.get("http_status") == 500 for entry in failed)
    assert any(entry.get("error") == "URLError" for entry in failed)
    assert not any(entry["event"] == "orthanc_import_completed" for entry in entries)
