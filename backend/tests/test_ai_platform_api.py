from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.tests.execution_fixtures import (
    build_governance_workspace,
    fixture_environment,
    label_spec_2class,
    model_spec_fixture,
    preprocessing_spec_fixture,
)

TOKEN = "test-execution-secret-token"


def test_execution_api_auth_schema_flow_errors_and_audit_verify(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    workspace, data_root = build_governance_workspace(tmp_path)
    store_path = data_root / "ai-platform" / "control-plane.sqlite3"
    monkeypatch.setenv("MIA_GOVERNANCE_ROOT", str(workspace))
    monkeypatch.setenv("MIA_DATA_ROOT", str(data_root))
    monkeypatch.setenv("MIA_AI_PLATFORM_STORE", str(store_path))
    monkeypatch.setenv("MIA_AI_PLATFORM_DATA_ROOT", str(data_root))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", TOKEN)
    from backend.server.app import app

    client = TestClient(app)
    headers = {"Authorization": f"Bearer {TOKEN}"}

    # Auth failures return 401 and never execute or leak the token.
    assert client.get("/api/v1/ai/snapshots").status_code == 401
    wrong = client.post(
        "/api/v1/ai/snapshots",
        headers={"Authorization": "Bearer wrong-token"},
        json={"dataset_id": "eeg-fixture", "version": "1.0.0"},
    )
    assert wrong.status_code == 401
    assert TOKEN not in wrong.text
    assert "wrong-token" not in wrong.text

    # Worker registration follows Foundation workerRegistration schema.
    worker = client.post(
        "/api/v1/ai/workers/register",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "display_name": "x570 GPU worker",
            "device": "cuda",
            "gpu_model": "test-gpu",
            "cpu_cores": 8,
            "ram_gb": 32,
            "credential_fingerprint": "a" * 64,
            "timestamp": "2026-12-21T00:00:00Z",
        },
    )
    assert worker.status_code == 200, worker.text
    assert worker.json()["worker"]["worker_id"] == "x570-worker"
    assert client.get("/api/v1/ai/snapshots", headers=headers).json()["snapshots"] == []

    snapshot_body = {
        "dataset_id": "eeg-fixture",
        "version": "1.0.0",
        "label_spec": label_spec_2class(),
        "preprocessing_spec": preprocessing_spec_fixture(),
        "split": {"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]},
        "timestamp": "2026-12-21T00:00:00Z",
    }
    leaked = client.post(
        "/api/v1/ai/snapshots",
        headers=headers,
        json={
            **snapshot_body,
            "split": {"train": ["S001", "S002"], "validation": ["S003"], "test": ["S003", "S004"]},
        },
    )
    assert leaked.status_code == 400
    assert leaked.json()["code"] == "SUBJECT_SPLIT_LEAKAGE"
    assert leaked.json()["detail"]["code"] == "SUBJECT_SPLIT_LEAKAGE"

    created = client.post("/api/v1/ai/snapshots", headers=headers, json=snapshot_body)
    assert created.status_code == 200, created.text
    created_payload = created.json()
    snapshot_id = created_payload["snapshot_id"]
    assert snapshot_id == "SNAP-0001"
    assert created_payload["status"]["lifecycle_status"] == "active"
    assert created_payload["snapshot"]["snapshot_manifest_hash"] == created_payload["snapshot_manifest_hash"]
    status_response = client.get(f"/api/v1/ai/snapshots/{snapshot_id}/status", headers=headers)
    assert status_response.status_code == 200
    assert status_response.json()["status"]["governance_eligibility"] == "approved"

    materialized = client.post(f"/api/v1/ai/snapshots/{snapshot_id}/materialize", headers=headers)
    assert materialized.status_code == 200, materialized.text
    assert materialized.json()["materialized_dir"].endswith("files")
    verified = client.post(
        f"/api/v1/ai/snapshots/{snapshot_id}/verify?mode=full",
        headers=headers,
    )
    assert verified.status_code == 200
    assert verified.json()["verification"] == "full"

    manifest_body = {
        "snapshot_id": snapshot_id,
        "model_spec": model_spec_fixture(),
        "environment": fixture_environment(),
        "retry_policy": {"max_attempts": 2, "retry_on": ["worker_lost"]},
        "timestamp": "2026-12-21T00:10:00Z",
    }
    bad_env = client.post(
        "/api/v1/ai/manifests",
        headers=headers,
        json={**manifest_body, "environment": fixture_environment(mne_version="0.0.1")},
    )
    assert bad_env.status_code == 400
    assert bad_env.json()["code"] == "ENVIRONMENT_SPEC_MISMATCH"
    manifest_response = client.post("/api/v1/ai/manifests", headers=headers, json=manifest_body)
    assert manifest_response.status_code == 200, manifest_response.text
    manifest = manifest_response.json()["manifest"]
    manifest_id = manifest_response.json()["execution_manifest_id"]
    assert manifest_id == "EM-0001"
    assert manifest["execution_manifest_hash"] == manifest_response.json()["manifest"]["execution_manifest_hash"]
    assert client.get(f"/api/v1/ai/manifests/{manifest_id}", headers=headers).status_code == 200
    assert client.get(f"/api/v1/ai/manifests/{manifest_id}/model-spec", headers=headers).json()["model_spec"]["architecture"] == "EEGNet"
    missing_manifest = client.get("/api/v1/ai/manifests/EM-9999", headers=headers)
    assert missing_manifest.status_code == 404
    assert missing_manifest.json()["code"] == "MANIFEST_NOT_FOUND"

    job_response = client.post(
        "/api/v1/ai/jobs",
        headers=headers,
        json={"execution_manifest_id": manifest_id},
    )
    assert job_response.status_code == 200, job_response.text
    job_id = job_response.json()["job"]["job_id"]
    assert job_id == "JOB-0001"
    claimed_response = client.post(
        "/api/v1/ai/jobs/claim",
        headers=headers,
        json={"worker_id": "x570-worker", "lease_seconds": 60},
    )
    assert claimed_response.status_code == 200, claimed_response.text
    claimed = claimed_response.json()
    assert claimed["fencing_token"] == 1
    assert claimed["run"]["attempt"] == 1
    assert claimed["projection"]["projection_id"].startswith("TP-")
    assert "test_subject_ids" not in json.dumps(claimed["projection"])
    assert claimed["label_spec"]["spec_id"] == "LABEL-FIXTURE-1"
    assert claimed["preprocessing_spec"]["spec_id"] == "PREP-FIXTURE-1"
    projection_id = claimed["projection"]["projection_id"]
    assert client.get(f"/api/v1/ai/projections/{projection_id}", headers=headers).status_code == 200
    assert client.get(f"/api/v1/ai/jobs/{job_id}", headers=headers).json()["job"]["state"] == "leased"
    run_id = claimed["run_id"]
    lease_id = claimed["lease_id"]

    # Old/unknown fencing token is rejected with structured error.
    bad_token = client.post(
        f"/api/v1/ai/runs/{run_id}",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "lease_id": lease_id,
            "fencing_token": 999,
            "status": "running",
        },
    )
    assert bad_token.status_code == 409
    assert bad_token.json()["code"] == "FENCING_TOKEN_REJECTED"

    running = client.post(
        f"/api/v1/ai/runs/{run_id}",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "lease_id": lease_id,
            "fencing_token": 1,
            "status": "running",
        },
    )
    assert running.status_code == 200, running.text
    assert running.json()["run"]["status"] == "running"
    heartbeat = client.post(
        f"/api/v1/ai/leases/{lease_id}/heartbeat",
        headers=headers,
        json={"worker_id": "x570-worker", "fencing_token": 1, "lease_seconds": 60},
    )
    assert heartbeat.status_code == 200
    assert heartbeat.json()["accepted"] is True

    # Metrics artifact: authorize -> multipart upload -> finalize -> get.
    metrics_content = json.dumps({"validation_accuracy": 0.75}).encode("utf-8")
    auth_response = client.post(
        "/api/v1/ai/artifacts/authorize",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "run_id": run_id,
            "lease_id": lease_id,
            "fencing_token": 1,
            "artifact_type": "metrics",
            "filename": "metrics.json",
            "size_bytes": len(metrics_content),
        },
    )
    assert auth_response.status_code == 200, auth_response.text
    upload_id = auth_response.json()["upload_id"]
    upload = client.post(
        f"/api/v1/ai/artifacts/{upload_id}/upload",
        headers=headers,
        files={"file": ("metrics.json", metrics_content, "application/json")},
        data={"worker_id": "x570-worker", "lease_id": lease_id, "fencing_token": "1"},
    )
    assert upload.status_code == 200, upload.text
    assert upload.json()["status"] == "pending_staging"
    sha = hashlib.sha256(metrics_content).hexdigest()
    finalize_body = {
        "schema_version": 1,
        "upload_id": upload_id,
        "job_id": job_id,
        "run_id": run_id,
        "worker_id": "x570-worker",
        "lease_id": lease_id,
        "fencing_token": 1,
        "sha256": sha,
        "size_bytes": len(metrics_content),
    }
    finalized = client.post(f"/api/v1/ai/artifacts/{upload_id}/finalize", headers=headers, json=finalize_body)
    assert finalized.status_code == 200, finalized.text
    artifact = finalized.json()["artifact"]
    assert artifact["artifact_id"] == "ART-0001"
    assert artifact["status"] == "available"
    assert artifact["privacy_class"] == "internal"
    assert artifact["access_policy"] == "project_reviewers"
    assert client.get("/api/v1/ai/artifacts/ART-0001", headers=headers).json()["artifact"]["sha256"] == sha
    repeated = client.post(f"/api/v1/ai/artifacts/{upload_id}/finalize", headers=headers, json=finalize_body)
    assert repeated.status_code == 200
    assert repeated.json()["idempotent"] is True

    # Unsafe upload authorization errors are structured.
    bad_upload = client.post(
        "/api/v1/ai/artifacts/authorize",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "run_id": run_id,
            "lease_id": lease_id,
            "fencing_token": 1,
            "artifact_type": "metrics",
            "filename": "../metrics.json",
            "size_bytes": 10,
        },
    )
    assert bad_upload.status_code == 400
    assert bad_upload.json()["code"] == "INVALID_ARTIFACT_FILENAME"

    # Checkpoint is restricted and hidden from general reviewer API.
    checkpoint_content = b"checkpoint-bytes"
    cp_auth = client.post(
        "/api/v1/ai/artifacts/authorize",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "run_id": run_id,
            "lease_id": lease_id,
            "fencing_token": 1,
            "artifact_type": "checkpoint",
            "filename": "fold-0.pt",
            "size_bytes": len(checkpoint_content),
        },
    )
    assert cp_auth.status_code == 200, cp_auth.text
    cp_upload_id = cp_auth.json()["upload_id"]
    cp_upload = client.post(
        f"/api/v1/ai/artifacts/{cp_upload_id}/upload",
        headers=headers,
        files={"file": ("fold-0.pt", checkpoint_content, "application/octet-stream")},
        data={"worker_id": "x570-worker", "lease_id": lease_id, "fencing_token": "1"},
    )
    assert cp_upload.status_code == 200, cp_upload.text
    cp_final = client.post(
        f"/api/v1/ai/artifacts/{cp_upload_id}/finalize",
        headers=headers,
        json={
            "schema_version": 1,
            "upload_id": cp_upload_id,
            "job_id": job_id,
            "run_id": run_id,
            "worker_id": "x570-worker",
            "lease_id": lease_id,
            "fencing_token": 1,
            "sha256": hashlib.sha256(checkpoint_content).hexdigest(),
            "size_bytes": len(checkpoint_content),
        },
    )
    assert cp_final.status_code == 200, cp_final.text
    cp_id = cp_final.json()["artifact"]["artifact_id"]
    assert cp_final.json()["artifact"]["privacy_class"] == "restricted"
    assert cp_final.json()["artifact"]["access_policy"] == "restricted_governance"
    denied = client.get(f"/api/v1/ai/artifacts/{cp_id}", headers=headers)
    assert denied.status_code == 403
    assert denied.json()["code"] == "ARTIFACT_ACCESS_DENIED"
    assert checkpoint_content.decode("latin-1") not in denied.text
    assert client.get(f"/api/v1/ai/artifacts/{cp_id}").status_code == 401

    # Update Run completed -> Job succeeded, then audit chains verify.
    completed = client.post(
        f"/api/v1/ai/runs/{run_id}",
        headers=headers,
        json={
            "worker_id": "x570-worker",
            "lease_id": lease_id,
            "fencing_token": 1,
            "status": "completed",
            "exit_reason": "COMPLETED",
        },
    )
    assert completed.status_code == 200, completed.text
    assert completed.json()["job"]["state"] == "succeeded"
    audit = client.get("/api/v1/ai/audit/verify", headers=headers)
    assert audit.status_code == 200, audit.text
    assert audit.json()["valid"] is True
    assert audit.json()["entries"] >= 10
    control_audit = client.get("/api/v1/ai/control-plane/audit/verify", headers=headers)
    assert control_audit.status_code == 200
    assert control_audit.json()["valid"] is True
