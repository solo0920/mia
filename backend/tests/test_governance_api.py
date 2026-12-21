from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.server.app import app

ROOT = Path(__file__).resolve().parents[2]
DATASET_ID = "t0-synthetic-demo"
VERSION = "1.0.0"
client = TestClient(app)


@pytest.fixture()
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    monkeypatch.setenv("MIA_GOVERNANCE_ROOT", str(workspace))
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path / "runtime"))
    monkeypatch.delenv("MIA_BACKEND_API_TOKEN", raising=False)
    return workspace


def test_dataset_endpoints_list_verify_materialize_and_read(workspace: Path) -> None:
    listed = client.get("/api/v1/datasets")
    assert listed.status_code == 200
    datasets = listed.json()["datasets"]
    item = next(entry for entry in datasets if entry["dataset_id"] == DATASET_ID)
    assert item["dataset_id"] == DATASET_ID
    assert item["version"] == VERSION
    assert item["license_id"] == "CC0-1.0"
    assert item["license_verified"] is True
    assert item["approval_present"] is True
    assert item["approved_for"]["demo"] is True
    assert item["materialized"] is False

    detail = client.get(f"/api/v1/datasets/{DATASET_ID}/{VERSION}")
    assert detail.status_code == 200
    assert detail.json()["entries"][0]["path"] == "eeg/synthetic_t0.edf"

    verified = client.post(
        f"/api/v1/datasets/{DATASET_ID}/{VERSION}/verify",
        json={"action": "demo"},
    )
    assert verified.status_code == 200
    assert verified.json()["allowed"] is True

    denied = client.post(
        f"/api/v1/datasets/{DATASET_ID}/{VERSION}/verify",
        json={"action": "remote_transfer", "destination": "x570"},
    )
    assert denied.status_code == 200
    body = denied.json()
    assert body["allowed"] is False
    assert "NOT_APPROVED:remote_transfer" in body["reason_codes"]

    materialized = client.post(f"/api/v1/datasets/{DATASET_ID}/{VERSION}/materialize")
    assert materialized.status_code == 200, materialized.text
    assert materialized.json()["ok"] is True

    read = client.post(
        f"/api/v1/datasets/{DATASET_ID}/{VERSION}/read",
        json={"action": "training"},
    )
    assert read.status_code == 200, read.text
    assert read.json()["ok"] is True


def test_dataset_endpoints_require_token_when_configured(
    workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    assert client.get("/api/v1/datasets").status_code == 401
    ok = client.get("/api/v1/datasets", headers={"Authorization": "Bearer secret-token"})
    assert ok.status_code == 200
