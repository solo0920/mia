from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.pytorch_workbench import WorkbenchError, WorkbenchManager
from backend.pytorch_workbench.datasets import compute_split, discover_datasets
from backend.pytorch_workbench.metrics import compare_evaluations, compute_classification_metrics
from backend.pytorch_workbench.validation import validate_model_source
from backend.server.app import app
from backend.tests.eeg_fixtures import write_edf

ROOT = Path(__file__).resolve().parents[2]
client = TestClient(app)


def _write_tiny_eeg(root: Path, dataset: str = "eeg-fixture", version: str = "1.0.0", subjects=("S001", "S002", "S003", "S004")) -> None:
    rng = np.random.default_rng(7)
    for subject_index, subject in enumerate(subjects):
        n_samples = 768  # 6 seconds at 128 Hz
        channels = []
        for ch_index in range(4):
            base = rng.normal(0.0, 40.0, size=n_samples).astype(np.int64)
            # deterministic 10 Hz oscillation for enough band power
            oscillation = (20 + subject_index * 2 + ch_index) * np.sin(np.linspace(0, 2 * np.pi * 10 * 6, n_samples))
            digital = np.clip(base + oscillation.astype(np.int64), -1000, 1000)
            digital[0] = 0
            digital[1] = 50
            digital[2] = -50
            channels.append(
                {
                    "label": f"EEG{ch_index + 1}",
                    "digital": digital.tolist(),
                    "sfreq": 128.0,
                    "physical_min": -100.0,
                    "physical_max": 100.0,
                    "digital_min": -32768,
                    "digital_max": 32767,
                }
            )
        annotations = [
            (0.6, 0.2, "T1"),
            (1.2, 0.2, "T2"),
            (1.8, 0.2, "T1"),
            (2.4, 0.2, "T2"),
        ]
        write_edf(
            root / "raw" / dataset / version / subject / f"{subject}R04.edf",
            channels=channels,
            annotations=annotations,
            patient="X X X X",
            recording=f"Startdate 01-JAN-2026 X X X {subject}",
        )


def _tiny_source() -> str:
    return '''"""Tiny EEG classifier used for workbench tests."""

from __future__ import annotations

import torch
import torch.nn as nn


class TinyEEGNet(nn.Module):
    def __init__(self, *, n_classes: int = 2, channels: int = 4, samples: int = 385, dropout: float = 0.25) -> None:
        super().__init__()
        self.block1 = nn.Sequential(
            nn.Conv2d(1, 4, (1, 32), padding=(0, 16), bias=False),
            nn.BatchNorm2d(4),
            nn.ELU(),
            nn.AvgPool2d((1, 4)),
            nn.Dropout(dropout),
        )
        self.block2 = nn.Sequential(
            nn.Conv2d(4, 8, (channels, 1), groups=4, bias=False),
            nn.BatchNorm2d(8),
            nn.ELU(),
            nn.AvgPool2d((1, 8)),
            nn.Dropout(dropout),
        )
        pooled_samples = max(1, (samples // 32))
        self.classifier = nn.Linear(8 * pooled_samples, n_classes)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.block1(x)
        x = self.block2(x)
        x = x.flatten(start_dim=1)
        return self.classifier(x)
'''


def _config(**overrides):
    config = {
        "datasetId": "eeg-fixture",
        "version": "1.0.0",
        "epochs": 1,
        "batchSize": 4,
        "learningRate": 0.001,
        "seed": 42,
        "maxFilesPerSubject": 1,
        "maxEpochsPerRecording": 2,
        "f1": 4,
        "d": 1,
        "f2": 8,
        "kernelLength": 32,
        "dropout": 0.25,
    }
    config.update(overrides)
    return config


def test_dataset_discovery_and_split_are_subject_wise(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    datasets = discover_datasets(tmp_path)
    assert len(datasets) == 1
    dataset = datasets[0]
    assert dataset["id"] == "eeg-fixture"
    assert dataset["version"] == "1.0.0"
    assert dataset["subjects"] == ["S001", "S002", "S003", "S004"]
    assert dataset["testSubjects"] == ["S004"]
    assert dataset["fileCount"] == 4
    assert dataset["formats"] == ["EDF"]
    split = compute_split(dataset["subjects"])
    assert split == {"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]}


def test_source_validation_accepts_pytorch_module_and_rejects_unsafe_source(tmp_path: Path) -> None:
    info = validate_model_source((ROOT / "backend" / "training" / "eegnet.py").read_text(encoding="utf-8"), entry_class="EEGNet")
    assert info.entry_class == "EEGNet"
    assert info.uses_nn_module is True
    for source in [
        "import os\nclass M(nn.Module):\n    def forward(self, x):\n        return x\n",
        "import torch\nclass M(torch.nn.Module):\n    def forward(self, x):\n        return __import__('os').getcwd()\n",
        "import torch\nclass M(torch.nn.Module):\n    def forward(self, x):\n        return eval('x')\n",
        "import torch\nclass M(torch.nn.Module):\n    def forward(self, x):\n        while True:\n            pass\n",
        "class M:\n    pass\n",
        "def broken(:\n",
    ]:
        with pytest.raises(WorkbenchError) as excinfo:
            validate_model_source(source)
        assert excinfo.value.code in {"SOURCE_REJECTED", "SOURCE_SYNTAX_ERROR"}
    with pytest.raises(WorkbenchError) as excinfo:
        validate_model_source(_tiny_source(), entry_class="Missing")
    assert excinfo.value.code == "SOURCE_REJECTED"


def test_metrics_and_comparison_report() -> None:
    result = compute_classification_metrics([0, 0, 1, 1], [0, 1, 1, 1], ["T1", "T2"])
    assert result["accuracy"] == 0.75
    assert result["balancedAccuracy"] == 0.75
    assert result["confusionMatrix"] == {"labels": ["T1", "T2"], "matrix": [[1, 1], [0, 2]]}
    assert [item["support"] for item in result["perClass"]] == [2, 2]
    report = compare_evaluations(
        [
            {
                "id": "PTEVAL-0001",
                "jobId": "PTJOB-0001",
                "modelId": "tiny",
                "modelName": "Tiny",
                "version": "0.1.0",
                "datasetId": "eeg-fixture",
                "datasetVersion": "1.0.0",
                "status": "completed",
                "balancedAccuracy": 0.5,
                "accuracy": 0.5,
                "macroF1": 0.4,
                "createdAt": "2026-01-01T00:00:00Z",
                "config": {"dropout": 0.25, "epochs": 1},
            },
            {
                "id": "PTEVAL-0002",
                "jobId": "PTJOB-0002",
                "modelId": "tiny",
                "modelName": "Tiny",
                "version": "0.2.0",
                "datasetId": "eeg-fixture",
                "datasetVersion": "1.0.0",
                "status": "completed",
                "balancedAccuracy": 0.75,
                "accuracy": 0.75,
                "macroF1": 0.74,
                "createdAt": "2026-01-02T00:00:00Z",
                "config": {"dropout": 0.1, "epochs": 2},
            },
        ]
    )
    assert report["bestEvaluationId"] == "PTEVAL-0002"
    assert report["ranking"][0]["modelName"] == "Tiny"
    assert report["totalEvaluations"] == 2
    assert any("dropout" in line or "Dropout" in line for line in report["insights"])
    assert any("非" in line or "診斷" in line for line in report["recommendations"])


def test_training_acceptance_history_and_comparison_end_to_end(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    manager = WorkbenchManager(data_root=tmp_path, workspace_root=ROOT, models_root=ROOT / "models", synchronous=True)

    job = manager.submit_training(
        {
            "modelId": "eegnet",
            "version": "0.2.0-test",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "notes": "integration test",
            "config": _config(),
        }
    )
    assert job["status"] == "completed", job.get("error")
    assert job["error"] is None
    assert job["sourceSha256"]
    assert job["checkpointSha256"]
    assert job["split"] == {"trainSubjects": ["S001", "S002"], "validationSubjects": ["S003"], "testSubjects": ["S004"]}
    metric_names = {metric["name"] for metric in job["metrics"]}
    assert "validation_balanced_accuracy" in metric_names
    assert "test_epochs" not in metric_names
    job_dir = manager.jobs_dir / job["id"]
    assert (job_dir / "checkpoint.pt").is_file()
    assert (job_dir / "model.py").is_file()
    meta = json.loads((job_dir / "model_meta.json").read_text(encoding="utf-8"))
    assert meta["constructor_kwargs"]["n_classes"] == 2
    assert meta["constructor_kwargs"]["channels"] == 4
    assert meta["constructor_kwargs"]["samples"] == 385
    assert meta["preprocessing"]["fit_scope"] == "train_only"

    first = manager.evaluate({"jobId": job["id"], "datasetId": "eeg-fixture", "version": "1.0.0", "notes": "first acceptance"})
    assert first["status"] == "completed", first.get("error")
    assert first["epochCount"] == 2
    assert first["subjects"] == ["S004"]
    assert first["confusionMatrix"]["labels"] == ["T1", "T2"]
    assert len(first["perClass"]) == 2
    assert first["isBest"] is True
    assert 0.0 <= first["balancedAccuracy"] <= 1.0
    assert first["insights"]

    second_job = manager.submit_training(
        {
            "modelId": "eegnet",
            "version": "0.3.0-test",
            "source": _tiny_source().replace("dropout: float = 0.25", "dropout: float = 0.1"),
            "entryClass": "TinyEEGNet",
            "config": _config(dropout=0.1, f2=8),
        }
    )
    assert second_job["status"] == "completed", second_job.get("error")
    second = manager.evaluate({"jobId": second_job["id"], "datasetId": "eeg-fixture", "version": "1.0.0"})
    assert second["status"] == "completed", second.get("error")
    assert second["comparedToEvaluationId"] == first["id"]
    assert second["deltaBalancedAccuracy"] is not None

    comparison = manager.comparison_report()
    assert comparison["totalEvaluations"] == 2
    assert comparison["bestEvaluationId"] in {first["id"], second["id"]}
    assert [row["rank"] for row in comparison["ranking"]] == [1, 2]
    assert comparison["insights"]
    assert any("dropout" in line or "Dropout" in line for line in comparison["insights"] + comparison["recommendations"])
    context = manager.context()
    assert len(context["jobs"]) == 2
    assert len(context["evaluations"]) == 2
    assert context["datasets"][0]["testSubjects"] == ["S004"]

    # Persisted history is reloaded by a fresh manager instance.
    reloaded = WorkbenchManager(data_root=tmp_path, workspace_root=ROOT, models_root=ROOT / "models", synchronous=True)
    assert len(reloaded.list_jobs()) == 2
    assert len(reloaded.list_evaluations()) == 2
    assert reloaded.comparison_report()["totalEvaluations"] == 2


def test_training_failure_is_recorded_with_readable_error(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    manager = WorkbenchManager(data_root=tmp_path, workspace_root=ROOT, models_root=ROOT / "models", synchronous=True)
    bad = _tiny_source().replace("return self.classifier(x)", "return self.classifier(x)[:, :1]")
    job = manager.submit_training(
        {"modelId": "eegnet", "version": "bad", "source": bad, "entryClass": "TinyEEGNet", "config": _config()}
    )
    assert job["status"] == "failed"
    assert job["error"] and "類別數" in job["error"]
    with pytest.raises(WorkbenchError) as excinfo:
        manager.evaluate({"jobId": job["id"], "datasetId": "eeg-fixture", "version": "1.0.0"})
    assert excinfo.value.code == "JOB_NOT_COMPLETED"


def test_fastapi_workbench_endpoints_auth_and_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write_tiny_eeg(tmp_path)
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.delenv("MIA_PYTORCH_MODELS_ROOT", raising=False)
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    monkeypatch.setenv("MIA_PYTORCH_WORKBENCH_SYNC", "1")

    assert client.get("/api/v1/pytorch/workbench/context").status_code == 401
    headers = {"Authorization": "Bearer secret-token"}
    context = client.get("/api/v1/pytorch/workbench/context", headers=headers)
    assert context.status_code == 200
    body = context.json()
    assert body["ok"] is True
    assert body["datasets"][0]["id"] == "eeg-fixture"

    rejected = client.post(
        "/api/v1/pytorch/workbench/training-jobs",
        headers=headers,
        json={"modelId": "eegnet", "version": "0.2.0", "source": "import os\n", "config": _config()},
    )
    assert rejected.status_code == 400
    assert rejected.json()["code"] == "SOURCE_REJECTED"

    submitted = client.post(
        "/api/v1/pytorch/workbench/training-jobs",
        headers=headers,
        json={
            "modelId": "eegnet",
            "version": "0.2.0",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "config": _config(),
        },
    )
    assert submitted.status_code == 200, submitted.text
    job = submitted.json()["job"]
    assert job["status"] == "completed"

    listed = client.get("/api/v1/pytorch/workbench/training-jobs", headers=headers).json()
    assert [item["id"] for item in listed["jobs"]] == [job["id"]]
    evaluated = client.post(
        "/api/v1/pytorch/workbench/evaluations",
        headers=headers,
        json={"jobId": job["id"], "datasetId": "eeg-fixture", "version": "1.0.0"},
    )
    assert evaluated.status_code == 200, evaluated.text
    report = evaluated.json()["report"]
    assert report["status"] == "completed"
    assert report["metrics"][0]["name"] == "balanced_accuracy"

    evaluations = client.get("/api/v1/pytorch/workbench/evaluations", headers=headers).json()
    assert evaluations["evaluations"][0]["id"] == report["id"]
    comparison = client.get("/api/v1/pytorch/workbench/comparison", headers=headers).json()
    assert comparison["comparison"]["bestEvaluationId"] == report["id"]

    missing = client.post(
        "/api/v1/pytorch/workbench/evaluations",
        headers=headers,
        json={"jobId": "PTJOB-9999", "datasetId": "eeg-fixture", "version": "1.0.0"},
    )
    assert missing.status_code == 404
    assert missing.json()["code"] == "JOB_NOT_FOUND"
    monkeypatch.delenv("MIA_BACKEND_API_TOKEN", raising=False)
    assert client.get("/api/v1/pytorch/workbench/context").status_code == 200
