from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from backend.deployment import (
    DeploymentError,
    HotReloadService,
    ModelBundle,
    ParquetRecorder,
    adapt_batchnorm,
    apply_ea_calibration_matrix,
    fine_tune_model,
    read_parquet_recording,
    reconstruct_epochs_from_parquet,
    validate_parity,
)
from backend.deployment import onnx_runtime


class ScaleModel:
    def __init__(self, factor: float) -> None:
        self.factor = float(factor)

    def __call__(self, array: np.ndarray) -> np.ndarray:
        return array * self.factor


def test_parquet_recording_roundtrip_and_epoch_reconstruction(tmp_path: Path):
    rng = np.random.default_rng(5)
    path = tmp_path / "recording.parquet"
    recorder = ParquetRecorder(path, channel_count=2, sampling_rate_hz=10.0, batch_samples=8, compression="zstd")
    raw = rng.normal(0, 10, size=(2, 30)).astype(np.float32)
    filtered = raw * 0.5
    timestamps = np.arange(30) / 10.0
    marker = np.zeros(30, dtype=np.int32)
    marker[4] = 1
    marker[16] = 2
    for start in range(0, 30, 7):
        chunk = slice(start, min(30, start + 7))
        recorder.append(timestamps[chunk], raw=raw[:, chunk], filtered=filtered[:, chunk], marker=marker[chunk])
    summary = recorder.finalize()
    assert summary["samples"] == 30
    assert summary["rows"] == 30
    assert len(summary["sha256"]) == 64
    loaded = read_parquet_recording(path)
    assert loaded["sample_count"] == 30
    assert loaded["channel_count"] == 2
    np.testing.assert_allclose(loaded["timestamp"], timestamps)
    np.testing.assert_array_equal(loaded["marker"], marker)
    np.testing.assert_allclose(loaded["raw"], raw, atol=1e-6)
    np.testing.assert_allclose(loaded["filtered"], filtered, atol=1e-6)

    epochs = reconstruct_epochs_from_parquet(
        path,
        tmin_sec=0.0,
        tmax_sec=0.5,
        sampling_rate_hz=10.0,
    )
    assert epochs["n_times"] == 5
    assert epochs["epoch_count"] == 2
    assert epochs["epochs"].shape == (2, 2, 5)
    assert epochs["labels"].tolist() == [1, 2]
    np.testing.assert_allclose(epochs["epochs"][0], filtered[:, 4:9], atol=1e-6)
    np.testing.assert_allclose(epochs["epochs"][1], filtered[:, 16:21], atol=1e-6)

    # Bounded pending queue drops oldest batches and reports dropped samples.
    bounded = ParquetRecorder(tmp_path / "bounded.parquet", channel_count=1, sampling_rate_hz=10.0, batch_samples=100, max_pending_batches=2)
    for _ in range(3):
        bounded.append([0.1, 0.2, 0.3], raw=np.ones((1, 3)), filtered=np.ones((1, 3)))
    assert bounded.dropped_samples == 3
    with pytest.raises(DeploymentError) as exc:
        bounded.append([0.1], raw=np.ones((2, 1)), filtered=np.ones((1, 1)))
    assert exc.value.code == "INVALID_SAMPLE_BATCH"


def test_hot_reload_atomic_swap_rollback_and_contract_guard():
    bundle_v1 = ModelBundle(model_id="eegnet", version="1.0", model=ScaleModel(1.0), contract_sha256="a" * 64, checkpoint_sha256="1" * 64, input_shape=(1, 1, 2, 4))
    service = HotReloadService(bundle_v1)
    dummy = np.ones((1, 1, 2, 4), dtype=np.float32)
    np.testing.assert_allclose(service.predict(dummy), dummy)
    event = service.reload(
        ModelBundle(model_id="eegnet", version="2.0", model=ScaleModel(2.0), contract_sha256="a" * 64, checkpoint_sha256="2" * 64, input_shape=(1, 1, 2, 4)),
        dummy_input=dummy,
        operator="test",
    )
    assert event["status"] == "completed"
    assert event["old_version"] == "1.0"
    assert event["new_version"] == "2.0"
    np.testing.assert_allclose(service.predict(dummy), dummy * 2.0)

    # Different contract requires explicit rebuild / allow_contract_change.
    with pytest.raises(DeploymentError) as exc:
        service.reload(
            ModelBundle(model_id="eegnet", version="3.0", model=ScaleModel(3.0), contract_sha256="b" * 64, input_shape=(1, 1, 2, 4)),
            dummy_input=dummy,
        )
    assert exc.value.code == "CONTRACT_MISMATCH"
    assert service.active().version == "2.0"
    np.testing.assert_allclose(service.predict(dummy), dummy * 2.0)

    # Bad warmup keeps old model serving.
    class Broken:
        def __call__(self, array):
            raise RuntimeError("boom")

    with pytest.raises(DeploymentError) as exc:
        service.reload(
            ModelBundle(model_id="eegnet", version="4.0", model=Broken(), contract_sha256="a" * 64, input_shape=(1, 1, 2, 4)),
            dummy_input=dummy,
        )
    assert exc.value.code == "WARMUP_FAILED"
    assert service.active().version == "2.0"
    np.testing.assert_allclose(service.predict(dummy), dummy * 2.0)
    assert service.failed_reloads == 2
    assert len(service.history) >= 3

    # Shape validation on inference.
    with pytest.raises(DeploymentError) as exc:
        service.predict(np.ones((1, 1, 2, 5), dtype=np.float32))
    assert exc.value.code == "INPUT_SHAPE_MISMATCH"


def test_calibration_adabn_and_fine_tune_do_not_mutate_source():
    torch = pytest.importorskip("torch")
    import torch.nn as nn

    class BnModel(nn.Module):
        def __init__(self):
            super().__init__()
            self.bn = nn.BatchNorm1d(4)
            self.fc = nn.Linear(4, 2)

        def forward(self, x):
            if x.ndim == 1:
                x = x[None, :]
            return self.fc(self.bn(x))

    model = BnModel()
    torch.manual_seed(0)
    target = torch.randn(32, 4) * 5.0 + 3.0
    result = adapt_batchnorm(model, target, momentum=0.2, steps=3)
    assert result["layers"][0]["running_mean"] is not None
    assert len(result["layers"][0]["running_mean"]) == 4

    linear = nn.Linear(4, 2)
    before = linear.weight.detach().clone()
    x = torch.randn(16, 4)
    y = torch.argmax(x[:, :2], dim=1)
    tuned = fine_tune_model(linear, x, y, steps=20, learning_rate=0.05)
    assert tuned["source_model_unchanged"] is True
    assert torch.allclose(linear.weight.detach(), before)
    assert isinstance(tuned["model"], nn.Linear)
    assert not torch.allclose(tuned["model"].weight.detach(), before)

    matrix = np.array([[2.0, 0.0], [0.0, 0.5]])
    spatial = apply_ea_calibration_matrix(np.array([[1.0, 2.0], [4.0, 2.0]]), matrix)
    np.testing.assert_allclose(spatial["data"], matrix @ np.array([[1.0, 2.0], [4.0, 2.0]]))
    assert len(spatial["matrix_sha256"]) == 64


def test_onnx_export_and_runtime_parity(tmp_path: Path):
    torch = pytest.importorskip("torch")
    pytest.importorskip("onnx")
    pytest.importorskip("onnxruntime")

    class Tiny(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.linear = torch.nn.Linear(4, 2)

        def forward(self, x):
            return self.linear(x.flatten(start_dim=1))

    model = Tiny().eval()
    dummy = torch.randn(1, 1, 2, 2, dtype=torch.float32)
    export = onnx_runtime.export_onnx_model(model, dummy, tmp_path / "tiny.onnx")
    assert export["path"] == "tiny.onnx"
    assert export["shapes"][0]["name"] == "input"
    assert export["shapes"][0]["shape"] == [1, 1, 2, 2]
    parity = onnx_runtime.verify_onnx_parity(model, tmp_path / "tiny.onnx", dummy, atol=1e-4)
    assert parity["ok"] is True
    assert parity["onnx_sha256"] == export["sha256"]


def test_onnx_parity_validation_and_unavailable_message():
    dummy = np.array([[1.0, 2.0], [3.0, 4.0]], dtype=np.float32)
    result = validate_parity(lambda x: x * 2, lambda x: x * 2, dummy)
    assert result["ok"] is True
    assert result["max_abs_diff"] == 0.0
    with pytest.raises(DeploymentError) as exc:
        validate_parity(lambda x: x * 2, lambda x: x * 2.01, dummy, atol=1e-4)
    assert exc.value.code == "PARITY_TOLERANCE_EXCEEDED"
    with pytest.raises(DeploymentError) as exc:
        validate_parity(lambda x: x[:1], lambda x: x, dummy)
    assert exc.value.code == "PARITY_SHAPE_MISMATCH"
