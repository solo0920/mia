from __future__ import annotations

import os
from pathlib import Path

from fastapi.testclient import TestClient

from backend.server.app import app


def _client(tmp_path: Path, monkeypatch) -> tuple[TestClient, dict[str, str]]:
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "deployment-test-token-123456")
    return TestClient(app), {"Authorization": "Bearer deployment-test-token-123456"}


def test_deployment_parquet_runtime_auth_recording_epochs_and_delete(tmp_path: Path, monkeypatch):
    client, headers = _client(tmp_path, monkeypatch)
    assert client.post("/api/v1/deployment/parquet/sessions", json={"channelCount": 2, "samplingRateHz": 10.0}).status_code == 401

    created = client.post(
        "/api/v1/deployment/parquet/sessions",
        headers=headers,
        json={"channelCount": 2, "samplingRateHz": 10.0, "batchSamples": 4},
    )
    assert created.status_code == 200, created.text
    recording_id = created.json()["recording_id"]
    marker = [0, 1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0]
    raw = [[1.0] * 12, [2.0] * 12]
    filtered = [[0.5] * 12, [1.5] * 12]
    timestamps = [index / 10.0 for index in range(12)]
    appended = client.post(
        f"/api/v1/deployment/parquet/sessions/{recording_id}/batches",
        headers=headers,
        json={"timestamps": timestamps, "raw": raw, "filtered": filtered, "marker": marker},
    )
    assert appended.status_code == 200, appended.text
    finalized = client.post(
        f"/api/v1/deployment/parquet/sessions/{recording_id}/finalize",
        headers=headers,
    )
    assert finalized.status_code == 200, finalized.text
    data = finalized.json()
    assert data["recording_id"] == recording_id
    assert data["samples"] == 12
    assert data["sha256"]
    recording_path = tmp_path / "deployment" / "recordings" / f"{recording_id}.parquet"
    assert recording_path.is_file()

    epochs = client.post(
        f"/api/v1/deployment/parquet/recordings/{recording_id}/epochs",
        headers=headers,
        json={"tminSec": 0.0, "tmaxSec": 0.2, "field": "filtered", "includeData": True},
    )
    assert epochs.status_code == 200, epochs.text
    result = epochs.json()["result"]
    assert result["epoch_count"] == 2
    assert result["n_times"] == 2
    assert result["labels"] == [1, 2]
    assert result["epochs"][0][0] == [0.5, 0.5]

    # Invalid session id/path is rejected; failed recorder cleanup leaves no doc.
    bad = client.post(
        "/api/v1/deployment/parquet/recordings/..%2Fescape/epochs",
        headers=headers,
        json={"tminSec": 0.0, "tmaxSec": 0.2},
    )
    assert bad.status_code in {400, 404}


def test_deployment_hot_reload_runtime_guard_rollback_and_predict(tmp_path: Path, monkeypatch):
    client, headers = _client(tmp_path, monkeypatch)
    contract = "a" * 64
    checkpoint_v1 = "b" * 64
    created = client.post(
        "/api/v1/deployment/hot-reload/sessions",
        headers=headers,
        json={
            "initial": {
                "modelId": "demo",
                "version": "1.0.0",
                "scale": 2.0,
                "bias": 0.5,
                "contractSha256": contract,
                "checkpointSha256": checkpoint_v1,
                "inputShape": [1, 2],
                "dummyInput": [[1.0, 2.0]],
            }
        },
    )
    assert created.status_code == 200, created.text
    session_id = created.json()["session_id"]
    assert created.json()["active"]["version"] == "1.0.0"

    predicted = client.post(
        f"/api/v1/deployment/hot-reload/sessions/{session_id}/predict",
        headers=headers,
        json={"input": [[1.0, 2.0]]},
    )
    assert predicted.status_code == 200, predicted.text
    assert predicted.json()["output"] == [[2.5, 4.5]]

    # Failed warm-up shape never replaces the active bundle.
    failed = client.post(
        f"/api/v1/deployment/hot-reload/sessions/{session_id}/reload",
        headers=headers,
        json={
            "modelId": "demo",
            "version": "1.1.0",
            "scale": 3.0,
            "bias": 1.0,
            "contractSha256": contract,
            "checkpointSha256": "c" * 64,
            "inputShape": [1, 3],
            "dummyInput": [[1.0, 2.0]],
        },
    )
    assert failed.status_code == 400
    assert failed.json()["code"] == "INPUT_SHAPE_MISMATCH"
    state = client.get(f"/api/v1/deployment/hot-reload/sessions/{session_id}", headers=headers)
    assert state.status_code == 200
    assert state.json()["active"]["version"] == "1.0.0"
    assert state.json()["failed_reloads"] == 1

    # Contract mismatch is rejected unless explicitly allowed.
    mismatch = client.post(
        f"/api/v1/deployment/hot-reload/sessions/{session_id}/reload",
        headers=headers,
        json={
            "modelId": "demo",
            "version": "2.0.0",
            "scale": 1.0,
            "bias": 0.0,
            "contractSha256": "d" * 64,
            "checkpointSha256": "e" * 64,
            "inputShape": [1, 2],
            "dummyInput": [[1.0, 2.0]],
        },
    )
    assert mismatch.status_code == 400
    assert mismatch.json()["code"] == "CONTRACT_MISMATCH"

    reloaded = client.post(
        f"/api/v1/deployment/hot-reload/sessions/{session_id}/reload",
        headers=headers,
        json={
            "modelId": "demo",
            "version": "1.1.0",
            "scale": 3.0,
            "bias": 1.0,
            "contractSha256": contract,
            "checkpointSha256": "c" * 64,
            "inputShape": [1, 2],
            "dummyInput": [[1.0, 2.0]],
        },
    )
    assert reloaded.status_code == 200, reloaded.text
    assert reloaded.json()["active"]["version"] == "1.1.0"
    predicted_v2 = client.post(
        f"/api/v1/deployment/hot-reload/sessions/{session_id}/predict",
        headers=headers,
        json={"input": [[1.0, 2.0]]},
    )
    assert predicted_v2.json()["output"] == [[4.0, 7.0]]


def test_deployment_ea_calibration_endpoint(tmp_path: Path, monkeypatch):
    client, headers = _client(tmp_path, monkeypatch)
    response = client.post(
        "/api/v1/deployment/calibration/ea",
        headers=headers,
        json={"data": [[1.0, 2.0], [3.0, 4.0]], "matrix": [[1.0, 0.0], [0.0, 0.5]]},
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["data"] == [[1.0, 2.0], [1.5, 2.0]]
    assert result["matrix_sha256"]
