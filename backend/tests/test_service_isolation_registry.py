from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.model_trust import ModelTrustError
from backend.model_trust.registry import ArtifactRegistry
from backend.server.app import app

client = TestClient(app)


def _sha(ch: str) -> str:
    return ch * 64


def test_artifact_registry_immutable_and_conflict_and_tamper(tmp_path: Path) -> None:
    registry = ArtifactRegistry(tmp_path)
    payload = {
        "sha256": _sha("a"),
        "format": "onnx",
        "sizeBytes": 1024,
        "jobId": "PTJOB-0001",
        "modelId": "eegnet",
        "version": "1.0.0",
        "contractSha256": _sha("b"),
        "checkpointSha256": _sha("c"),
        "registeredBy": "reviewer",
        "artifactType": "model_artifact",
        "note": "onnx export",
    }
    record = registry.register(payload)
    assert record["artifact_id"] == "ART-" + "a" * 12
    assert record["classification"]["distribution"] == "local_only"
    assert record["classification"]["privacy_classification"] == "restricted_governance"
    assert record["research_only"] is True
    assert len(record["record_sha256"]) == 64
    again = registry.register(payload)
    assert again["artifact_id"] == record["artifact_id"]
    assert again["record_sha256"] == record["record_sha256"]
    listed = registry.list_artifacts()
    assert [item["artifact_id"] for item in listed] == [record["artifact_id"]]
    assert registry.get_artifact(record["artifact_id"])["sha256"] == _sha("a")

    with pytest.raises(ModelTrustError) as conflict:
        registry.register({**payload, "sizeBytes": 2048})
    assert conflict.value.code == "ARTIFACT_CONFLICT"
    with pytest.raises(ModelTrustError) as invalid:
        registry.register({**payload, "sha256": "nope"})
    assert invalid.value.code == "INVALID_ARTIFACT"
    with pytest.raises(ModelTrustError) as missing_actor:
        registry.register({**payload, "sha256": _sha("d"), "registeredBy": ""})
    assert missing_actor.value.code == "ACTOR_REQUIRED"

    record_path = tmp_path / "model-registry" / "artifacts" / f"artifact-{_sha('a')}.json"
    data = json.loads(record_path.read_text(encoding="utf-8"))
    data["sizeBytes"] = 999999
    record_path.chmod(0o644)
    record_path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(ModelTrustError) as tampered:
        registry.list_artifacts()
    assert tampered.value.code == "ARTIFACT_INTEGRITY_FAILED"


def test_service_role_separation_and_scoped_tokens(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(tmp_path.parent))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "global-token-1234567890")
    monkeypatch.setenv("MIA_TRAINING_SERVICE_TOKEN", "training-token-1234567890")
    monkeypatch.setenv("MIA_EVALUATION_SERVICE_TOKEN", "evaluation-token-1234567890")
    monkeypatch.setenv("MIA_BACKEND_SERVICE_ROLE", "training")
    global_headers = {"Authorization": "Bearer global-token-1234567890"}
    training_headers = {"Authorization": "Bearer training-token-1234567890"}
    evaluation_headers = {"Authorization": "Bearer evaluation-token-1234567890"}

    status = client.get("/api/v1/service/status", headers=global_headers)
    assert status.status_code == 200, status.text
    info = status.json()["service"]
    assert info["role"] == "training"
    assert info["roles"] == {"training": True, "evaluation": False}
    assert info["trainingTokenConfigured"] is True
    assert info["evaluationTokenConfigured"] is True

    # Training path accepts only the training service token while scoped.
    assert client.get("/api/v1/pytorch/workbench/training-jobs", headers=training_headers).status_code == 200
    assert client.get("/api/v1/pytorch/workbench/training-jobs", headers=evaluation_headers).status_code == 401
    assert client.get("/api/v1/pytorch/workbench/training-jobs", headers=global_headers).status_code == 401
    assert client.get("/api/v1/pytorch/workbench/training-jobs", headers={"Authorization": "Bearer wrong-token"}).status_code == 401

    # Evaluation paths are forbidden on the training service.
    denied = client.get("/api/v1/model-trust/artifacts", headers=evaluation_headers)
    assert denied.status_code == 403
    assert denied.json()["code"] == "SERVICE_ROLE_FORBIDDEN"
    denied_eval = client.post(
        "/api/v1/pytorch/workbench/evaluations",
        headers=evaluation_headers,
        json={"jobId": "PTJOB-0001", "datasetId": "d", "version": "1.0.0"},
    )
    assert denied_eval.status_code == 403
    assert denied_eval.json()["code"] == "SERVICE_ROLE_FORBIDDEN"

    # Shared context remains available with global token.
    assert client.get("/api/v1/pytorch/workbench/context", headers=global_headers).status_code == 200

    # Switch to evaluation service.
    monkeypatch.setenv("MIA_BACKEND_SERVICE_ROLE", "evaluation")
    assert client.get("/api/v1/model-trust/artifacts", headers=evaluation_headers).status_code == 200
    assert client.get("/api/v1/pytorch/workbench/training-jobs", headers=training_headers).status_code == 403
    assert client.get("/api/v1/model-trust/artifacts", headers=training_headers).status_code == 401

    # Register an artifact through the evaluation-plane API.
    registered = client.post(
        "/api/v1/model-trust/artifacts",
        headers=evaluation_headers,
        json={
            "sha256": _sha("e"),
            "format": "torchscript",
            "sizeBytes": 512,
            "registeredBy": "reviewer",
        },
    )
    assert registered.status_code == 200, registered.text
    artifact = registered.json()["artifact"]
    assert artifact["artifact_id"].startswith("ART-")
    fetched = client.get(f"/api/v1/model-trust/artifacts/{artifact['artifact_id']}", headers=evaluation_headers)
    assert fetched.status_code == 200
    assert fetched.json()["artifact"]["sha256"] == _sha("e")
    audit = client.get("/api/v1/model-trust/audit", headers=evaluation_headers)
    assert audit.status_code == 200
    assert any(item.get("event") == "artifact_registered" for item in audit.json()["events"])
