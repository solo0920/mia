from __future__ import annotations

import numpy as np
import pytest

from backend.interpretability import (
    InterpretabilityError,
    align_channel_positions,
    build_interpretability_report,
    compute_topomap,
    haufe_activation_patterns,
    integrated_gradients,
    project_positions_2d,
)


POSITIONS = {
    "Fz": [0.0, 0.8],
    "Cz": [0.0, 0.0],
    "Pz": [0.0, -0.8],
    "C3": [-0.8, 0.0],
    "C4": [0.8, 0.0],
}


def test_channel_coordinate_alignment_and_projection():
    names = ["Fz", "Cz", "Pz", "C3", "C4"]
    aligned = align_channel_positions(["C4", "Fz", "Pz", "Cz", "C3"], POSITIONS, names)
    assert aligned["channel_names"] == names
    assert aligned["order_verified"] is True
    assert aligned["positions"][0].tolist() == [0.0, 0.8]
    assert aligned["positions"][1].tolist() == [0.0, 0.0]
    assert len(aligned["coordinate_sha256"]) == 64

    with pytest.raises(InterpretabilityError) as exc:
        align_channel_positions(["Fz"], {"Fz": [0.0, 0.0]}, ["Fz", "Cz"])
    assert exc.value.code == "COORDINATE_MISSING"
    assert "Cz" in exc.value.details["missing_channels"]

    with pytest.raises(InterpretabilityError) as exc:
        align_channel_positions(names, POSITIONS, ["Fz", "Cz"])
    assert exc.value.code == "CHANNEL_ORDER_MISMATCH"

    three_d = project_positions_2d([[0.0, 0.0, 0.0], [1.0, 0.0, 0.2], [0.0, 1.0, -0.2]])
    assert three_d.shape == (3, 2)
    assert np.all(np.isfinite(three_d))


def test_topomap_interpolates_and_reports_peak_channel():
    weights = np.array([[0.0, 1.0, 0.0, 0.0, 0.0], [0.5, 0.0, -0.5, 0.0, 0.0]])
    result = compute_topomap(weights, ["Fz", "Cz", "Pz", "C3", "C4"], POSITIONS, grid_resolution=16)
    assert len(result["filters"]) == 2
    assert result["filters"][0]["peak_channel"] == "Cz"
    assert result["filters"][0]["peak_value"] == 1.0
    assert len(result["filters"][0]["values"]) == 16
    assert len(result["filters"][0]["values"][0]) == 16
    assert "非臨床" in result["research_note"]
    assert result["coordinate_sha256"]

    with pytest.raises(InterpretabilityError) as exc:
        compute_topomap([[1.0, 2.0, 3.0]], ["Fz", "Cz"], POSITIONS)
    assert exc.value.code == "INVALID_WEIGHTS"


def test_haufe_activation_patterns_recover_linear_mixing_matrix():
    rng = np.random.default_rng(7)
    true_mixing = np.array(
        [
            [1.0, 0.4, 0.1],
            [0.2, 1.0, 0.3],
            [0.3, 0.1, 1.0],
            [0.1, 0.3, 0.2],
        ],
        dtype=np.float64,
    )
    sources = rng.normal(size=(3, 4000))
    data = true_mixing @ sources
    spatial_filters = np.linalg.pinv(true_mixing)
    result = haufe_activation_patterns(spatial_filters, data=data, channel_names=["E1", "E2", "E3", "E4"])
    patterns = np.asarray(result["patterns"])
    assert patterns.shape == (3, 4)
    # Row i of patterns is column i of the mixing matrix.
    np.testing.assert_allclose(patterns.T, true_mixing, rtol=0.15, atol=0.08)
    assert len(result["pattern_sha256"]) == 64
    # Explicit covariance path agrees with data-estimated path.
    cov = np.cov(data, rowvar=True)
    result2 = haufe_activation_patterns(spatial_filters, covariance=cov)
    assert result2["patterns"] == result["patterns"]

    with pytest.raises(InterpretabilityError) as exc:
        haufe_activation_patterns(spatial_filters, covariance=np.eye(2))
    assert exc.value.code == "INVALID_COVARIANCE"


def test_integrated_gradients_linear_model_matches_input_weight_product():
    torch = pytest.importorskip("torch")

    class Linear(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.weight = torch.nn.Parameter(torch.tensor([[2.0, -1.0, 0.5, 0.25]]))
            self.bias = torch.nn.Parameter(torch.tensor([0.1]))

        def forward(self, x):
            x = x.flatten(start_dim=1)
            return x @ self.weight.T + self.bias

    model = Linear().double()
    x = torch.tensor([[[[0.5, 0.25, -0.3, 0.4]]]], dtype=torch.float64)
    result = integrated_gradients(model, x, steps=32, target=0)
    attribution = np.asarray(result["attributions"])
    expected = x.numpy()[0, 0, 0] * np.array([2.0, -1.0, 0.5, 0.25])
    np.testing.assert_allclose(attribution[0, 0, 0], expected, rtol=1e-6, atol=1e-6)
    assert result["convergence_delta"] < 1e-6
    assert result["steps"] == 32
    assert result["attribution_shape"] == list(x.shape)
    assert "非臨床" in result["research_note"]


def test_workbench_job_interpretability_extracts_spatial_filters(tmp_path):
    import json

    torch = pytest.importorskip("torch")
    from backend.interpretability.workbench import build_interpretability_report_for_job

    job_dir = tmp_path / "pytorch-workbench" / "jobs" / "PTJOB-0001"
    job_dir.mkdir(parents=True)
    state = {"block2.weight": torch.arange(2 * 1 * 3 * 1, dtype=torch.float32).reshape(2, 1, 3, 1)}
    torch.save(state, job_dir / "checkpoint.pt")
    (job_dir / "model_meta.json").write_text(
        json.dumps(
            {
                "model_id": "eegnet",
                "version": "0.3.0",
                "checkpoint_sha256": "a" * 64,
                "contract_sha256": "b" * 64,
                "channel_names": ["C3", "Cz", "C4"],
                "config": {"datasetId": "eegmmidb", "version": "1.0.0"},
            }
        ),
        encoding="utf-8",
    )
    report = build_interpretability_report_for_job(job_dir, data_root=tmp_path)
    assert report["job_id"] == "PTJOB-0001"
    assert report["spatial_filter_key"] == "block2.weight"
    assert report["topomap"]["filters"][0]["peak_channel"] in {"C3", "Cz", "C4"}
    assert report["saved_report_version"] == "a2-report-1"
    assert (tmp_path / "model-trust" / "interpretability-reports" / "PTJOB-0001.json").is_file()


def test_interpretability_report_export_is_traceable_and_readonly():
    report = build_interpretability_report(
        model_id="eegnet",
        version="1.0.0",
        checkpoint_sha256="a" * 64,
        contract_sha256="b" * 64,
        channel_names=["Fz", "Cz", "Pz", "C3", "C4"],
        positions=POSITIONS,
        spatial_filters=[[0.0, 1.0, 0.0, 0.0, 0.0]],
        covariance=np.eye(5),
        dataset={"dataset_id": "eegmmidb", "version": "1.0.0"},
        generated_at="2026-12-23T00:00:00Z",
    )
    assert report["read_only"] is True
    assert report["model"]["contract_sha256"] == "b" * 64
    assert "非臨床" in report["research_disclaimer"]
    assert len(report["report_sha256"]) == 64
    assert report["topomap"]["filters"][0]["peak_channel"] == "Cz"
    assert "patterns" in report["haufe"]
    from backend.preprocessing_contract import sha256_canonical

    body = {key: value for key, value in report.items() if key != "report_sha256"}
    assert report["report_sha256"] == sha256_canonical(body)
