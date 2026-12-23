from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.server.app import app

client = TestClient(app)


def test_advanced_api_auth_and_endpoints(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    headers = {"Authorization": "Bearer secret-token"}
    assert client.post("/api/v1/interpretability/topomap", json={}).status_code == 401

    positions = {"Fz": [0.0, 0.8], "Cz": [0.0, 0.0], "Pz": [0.0, -0.8], "C3": [-0.8, 0.0], "C4": [0.8, 0.0]}
    topo = client.post(
        "/api/v1/interpretability/topomap",
        headers=headers,
        json={"weights": [[0.0, 1.0, 0.0, 0.0, 0.0]], "channelNames": ["Fz", "Cz", "Pz", "C3", "C4"], "positions": positions, "gridResolution": 8},
    )
    assert topo.status_code == 200, topo.text
    assert topo.json()["result"]["filters"][0]["peak_channel"] == "Cz"

    haufe = client.post(
        "/api/v1/interpretability/haufe",
        headers=headers,
        json={"spatialFilters": [[1.0, 0.0], [0.0, 1.0]], "covariance": [[1.0, 0.0], [0.0, 1.0]]},
    )
    assert haufe.status_code == 200
    assert len(haufe.json()["result"]["patterns"]) == 2

    data = np.random.default_rng(3).normal(0, 10, size=(2, 160)).tolist()
    quality = client.post(
        "/api/v1/eeg-analysis/foundation/quality",
        headers=headers,
        json={"data": data, "sfreq": 128.0, "channelNames": ["C3", "C4"]},
    )
    assert quality.status_code == 200
    assert quality.json()["report"]["channel_count"] == 2

    resample = client.post(
        "/api/v1/eeg-analysis/foundation/resample",
        headers=headers,
        json={"data": data, "sourceSfreq": 128.0, "targetSfreq": 64.0},
    )
    assert resample.status_code == 200
    assert len(resample.json()["result"]["data"][0]) == 80

    epochs = client.post(
        "/api/v1/eeg-analysis/foundation/epochs",
        headers=headers,
        json={"data": data, "sfreq": 128.0, "events": [{"sample": 10, "label": 1}], "tminSec": 0.0, "tmaxSec": 0.5},
    )
    assert epochs.status_code == 200
    assert epochs.json()["result"]["epochs"][0].__len__() == 2

    reg = client.post(
        "/api/v1/denoising/regress",
        headers=headers,
        json={"data": data, "references": (np.asarray(data) * 0.5).tolist(), "method": "ols"},
    )
    assert reg.status_code == 200
    assert reg.json()["result"]["method"] == "ols"

    bad = client.post("/api/v1/eeg-analysis/foundation/quality", headers=headers, json={"data": [[1.0]], "sfreq": 128.0})
    assert bad.status_code == 400
    assert bad.json()["code"] == "INVALID_DATA"
