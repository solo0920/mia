from __future__ import annotations

import base64
from pathlib import Path

import pytest
import torch
from fastapi.testclient import TestClient

from backend.deployment import export_onnx_model
from backend.preprocessing_contract import default_contract, validate_contract
from backend.streaming.app import create_stream_app

TOKEN = "stream-inference-test-token-123456"
HEADERS = {"Authorization": f"Bearer {TOKEN}"}


class _TinyClassifier(torch.nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.linear = torch.nn.Linear(4 * 384, 2)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.linear(x.flatten(start_dim=1))


def _contract(*, with_fir: bool = False, resample: bool = False) -> dict:
    contract = default_contract(channel_names=["Fz", "Cz", "Pz", "Oz"], sampling_rate_hz=128.0)
    contract["epoch"] = {
        "tmin_sec": 0.0,
        "tmax_sec": 3.0,
        "n_times": 384,
        "endpoint_inclusive": False,
        "stride_sec": 0.0,
        "baseline": None,
    }
    contract["model_input"] = {
        "shape": [1, 1, 4, 384],
        "num_classes": 2,
        "class_order": ["T1", "T2"],
    }
    contract["normalization"] = {"profile": "per_trial_zscore", "fit_scope": "not_applicable", "stats_sha256": None}
    if with_fir:
        contract["filters"] = [
            {"kind": "bandpass", "family": "fir", "phase": "zero_phase", "low_hz": 1.0, "high_hz": 40.0, "order": 4}
        ]
    if resample:
        contract["resample"] = {"enabled": True, "target_hz": 128.0}
    return validate_contract(contract)


def _onnx_base64(tmp_path: Path) -> str:
    model = _TinyClassifier().eval()
    dummy = torch.zeros(1, 1, 4, 384)
    with torch.no_grad():
        model(dummy)
    path = tmp_path / "tiny.onnx"
    export_onnx_model(model, dummy, path, opset_version=17)
    return base64.b64encode(path.read_bytes()).decode("ascii")


def test_inference_session_causal_window_sliding_metrics_and_auth(tmp_path: Path) -> None:
    app = create_stream_app(token=TOKEN, enable_ticker=False)
    client = TestClient(app)
    model_b64 = _onnx_base64(tmp_path)
    contract = _contract()
    assert client.post("/api/v1/eeg/stream/inference/sessions", json={}).status_code == 401
    created = client.post(
        "/api/v1/eeg/stream/inference/sessions",
        headers=HEADERS,
        json={
            "modelBase64": model_b64,
            "contract": contract,
            "classNames": ["T1", "T2"],
            "labelSource": "simulated",
            "historySize": 8,
        },
    )
    assert created.status_code == 201, created.text
    payload = created.json()
    assert payload["processingMode"] == "causal_iir"
    assert payload["modelInputShape"] == [1, 1, 4, 384]
    session_id = payload["inferenceSessionId"]
    assert session_id.startswith("inf-")
    import numpy as np

    rng = np.random.default_rng(3)
    first = None
    responses = []
    for index in range(12):
        samples = rng.normal(0, 5, size=(4, 32)).tolist()
        response = client.post(
            f"/api/v1/eeg/stream/inference/sessions/{session_id}/chunks",
            headers=HEADERS,
            json={"samples": samples, "timestamp": index * 32 / 128.0, "samplingRate": 128.0},
        )
        assert response.status_code == 200, response.text
        body = response.json()
        responses.append(body)
        if index < 11:
            assert body["ready"] is False
            assert body["windowCount"] == 0
        else:
            first = body
    assert first is not None
    assert first["ready"] is True
    assert first["windowCount"] == 1
    assert len(first["probs"]) == 2
    assert abs(sum(first["probs"]) - 1.0) < 1e-5
    assert first["label"] in (0, 1)
    assert first["labelSimulated"] is True
    assert first["slidingBalancedAccuracy"] is not None
    assert first["slidingAccuracy"] in (0.0, 1.0)
    assert "T1" in first["perClassRecall"]
    assert len(first["recentPredictions"]) == 1
    assert first["modelSha256"]
    assert first["processingMode"] == "causal_iir"
    assert first.get("preprocessingWarning") is None

    # Manual truth label is applied to the next ready window.
    response = client.post(
        f"/api/v1/eeg/stream/inference/sessions/{session_id}/chunks",
        headers=HEADERS,
        json={
            "samples": rng.normal(0, 5, size=(4, 32)).tolist(),
            "timestamp": 12 * 32 / 128.0,
            "samplingRate": 128.0,
            "truth": 1,
        },
    )
    assert response.status_code == 200
    assert response.json()["label"] == 1
    assert response.json()["labelSimulated"] is False
    assert response.json()["labeledWindowCount"] == 2

    deleted = client.delete(f"/api/v1/eeg/stream/inference/sessions/{session_id}", headers=HEADERS)
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True
    missing = client.post(
        f"/api/v1/eeg/stream/inference/sessions/{session_id}/chunks",
        headers=HEADERS,
        json={"samples": [[0.0] * 32] * 4},
    )
    assert missing.status_code == 404


def test_inference_window_emulation_for_fir_contract_and_bad_inputs(tmp_path: Path) -> None:
    app = create_stream_app(token=TOKEN, enable_ticker=False)
    client = TestClient(app)
    model_b64 = _onnx_base64(tmp_path)
    contract = _contract(with_fir=True, resample=True)
    created = client.post(
        "/api/v1/eeg/stream/inference/sessions",
        headers=HEADERS,
        json={
            "modelBase64": model_b64,
            "contract": contract,
            "normalizationStats": {"channel_means": [0.0] * 4, "channel_stds": [1.0] * 4},
            "labelSource": "manual",
        },
    )
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["processingMode"] == "offline_window_emulation"
    assert body["preprocessingWarning"]
    session_id = body["inferenceSessionId"]
    import numpy as np

    rng = np.random.default_rng(9)
    ready = False
    for index in range(30):
        response = client.post(
            f"/api/v1/eeg/stream/inference/sessions/{session_id}/chunks",
            headers=HEADERS,
            json={
                "samples": rng.normal(0, 4, size=(4, 32)).tolist(),
                "timestamp": index * 32 / 256.0,
                "samplingRate": 256.0,
            },
        )
        assert response.status_code == 200, response.text
        if response.json()["ready"]:
            ready = True
            assert response.json()["label"] is None
            assert response.json()["slidingBalancedAccuracy"] is None
            break
    assert ready is True

    bad_shape = client.post(
        f"/api/v1/eeg/stream/inference/sessions/{session_id}/chunks",
        headers=HEADERS,
        json={"samples": [[0.0] * 32] * 3},
    )
    assert bad_shape.status_code == 400
    assert bad_shape.json()["code"] == "INVALID_SIGNAL_SHAPE"
    bad_truth = client.post(
        f"/api/v1/eeg/stream/inference/sessions/{session_id}/chunks",
        headers=HEADERS,
        json={"samples": [[0.0] * 32] * 4, "truth": "not-a-class"},
    )
    assert bad_truth.status_code == 400
    assert bad_truth.json()["code"] == "INVALID_TRUTH_LABEL"
    bad_bundle = client.post(
        "/api/v1/eeg/stream/inference/sessions",
        headers=HEADERS,
        json={"modelBase64": "not-base64", "contract": contract},
    )
    assert bad_bundle.status_code == 400
    assert bad_bundle.json()["code"] == "INVALID_MODEL_BUNDLE"
    bad_input_shape = client.post(
        "/api/v1/eeg/stream/inference/sessions",
        headers=HEADERS,
        json={
            "modelBase64": model_b64,
            "contract": _contract(),
            "classNames": ["only-one"],
        },
    )
    assert bad_input_shape.status_code == 400
    assert bad_input_shape.json()["code"] == "INVALID_CLASS_NAMES"
