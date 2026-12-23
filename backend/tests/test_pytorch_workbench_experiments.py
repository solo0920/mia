from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.pytorch_workbench import WorkbenchError, WorkbenchManager
from backend.server.app import app
from backend.tests.eeg_fixtures import write_edf

ROOT = Path(__file__).resolve().parents[2]
client = TestClient(app)


def _write_tiny_eeg(root: Path, dataset: str = "eeg-fixture", version: str = "1.0.0") -> None:
    rng = np.random.default_rng(11)
    for subject_index, subject in enumerate(("S001", "S002", "S003", "S004")):
        n_samples = 768
        channels = []
        for ch_index in range(2):
            base = rng.normal(0.0, 40.0, size=n_samples).astype(np.int64)
            oscillation = (20 + subject_index * 2 + ch_index) * np.sin(
                np.linspace(0, 2 * np.pi * 10 * 6, n_samples)
            )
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
    return '''"""Tiny EEG classifier used for experiment tests."""

from __future__ import annotations

import torch
import torch.nn as nn


class TinyEEGNet(nn.Module):
    def __init__(self, *, n_classes: int = 2, channels: int = 2, samples: int = 385, dropout: float = 0.25) -> None:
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


def _payload(**overrides):
    payload = {
        "modelId": "eegnet",
        "version": "0.4.0-exp",
        "source": _tiny_source(),
        "entryClass": "TinyEEGNet",
        "config": _config(),
        "kind": "multi_seed",
        "seeds": [42, 43],
        "notes": "experiment test",
    }
    payload.update(overrides)
    return payload


def test_multi_seed_kfold_and_ablation_experiments(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    manager = WorkbenchManager(
        data_root=tmp_path,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )

    multi = manager.submit_experiment(_payload())
    assert multi["status"] == "completed", multi.get("error")
    assert multi["id"] == "PTEXP-0001"
    assert len(multi["trials"]) == 2
    assert {trial["seed"] for trial in multi["trials"]} == {42, 43}
    assert all(trial["status"] == "completed" for trial in multi["trials"])
    assert all(trial["testSubjects"] == ["S004"] for trial in multi["trials"])
    assert all(trial["metrics"]["balancedAccuracy"] >= 0 for trial in multi["trials"])
    assert all(trial["perSubject"] and trial["perSubject"][0]["subject"] == "S004" for trial in multi["trials"])
    summary = multi["summary"]
    assert summary["completedTrials"] == 2
    assert summary["seedCount"] == 2
    assert summary["variants"]["full"]["trialCount"] == 2
    assert summary["variants"]["full"]["subjectCount"] == 1
    assert summary["variants"]["full"]["ci"]["available"] is False
    assert summary["smallSampleWarning"]
    assert summary["disclaimer"]
    assert len(multi["experimentSha256"]) == 64

    kfold = manager.submit_experiment(
        _payload(kind="k_fold", seeds=[42], folds=2, notes="kfold test")
    )
    assert kfold["status"] == "completed", kfold.get("error")
    assert kfold["id"] == "PTEXP-0002"
    assert len(kfold["trials"]) == 2
    test_sets = [set(trial["testSubjects"]) for trial in kfold["trials"]]
    assert set().union(*test_sets) == {"S001", "S002", "S003", "S004"}
    assert all(fold["trainSubjects"] and fold["validationSubjects"] and fold["testSubjects"] for fold in kfold["trials"])
    assert kfold["summary"]["foldCount"] == 2
    assert kfold["summary"]["variants"]["full"]["subjectCount"] == 4
    ci = kfold["summary"]["variants"]["full"]["ci"]
    assert ci["available"] is True
    assert ci["low"] <= ci["point"] <= ci["high"]

    ablation = manager.submit_experiment(
        _payload(
            kind="ablation",
            seeds=[42],
            ablationChannels=["EEG1"],
            notes="ablation test",
        )
    )
    assert ablation["status"] == "completed", ablation.get("error")
    assert ablation["id"] == "PTEXP-0003"
    assert [trial["variant"] for trial in ablation["trials"]] == ["full", "ablated"]
    ablated_trial = ablation["trials"][1]
    assert ablated_trial["ablatedChannels"] == ["EEG1"]
    assert "E1" not in ablated_trial["ablatedChannels"]
    ablation_summary = ablation["summary"]["ablation"]
    assert ablation_summary["pairedSubjectCount"] == 1
    assert ablation_summary["ci"]["available"] is False
    assert ablation_summary["meanDelta"] is not None
    assert "因果" in ablation_summary["interpretation"]
    assert "channel ablation" in ablation_summary["interpretation"]

    context = manager.context()
    assert len(context["experiments"]) == 3
    reloaded = WorkbenchManager(
        data_root=tmp_path,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )
    assert len(reloaded.list_experiments()) == 3
    assert reloaded.get_experiment(kfold["id"])["summary"]["foldCount"] == 2


def test_experiment_can_reuse_completed_training_job_snapshot(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    manager = WorkbenchManager(data_root=tmp_path, workspace_root=ROOT, models_root=ROOT / "models", synchronous=True)
    job = manager.submit_training(
        {
            "modelId": "eegnet",
            "version": "0.4.0-job",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "config": _config(),
            "notes": "job snapshot source",
        }
    )
    assert job["status"] == "completed", job.get("error")
    experiment = manager.submit_experiment(
        {"jobId": job["id"], "kind": "multi_seed", "seeds": [42], "notes": "from job"}
    )
    assert experiment["status"] == "completed", experiment.get("error")
    assert experiment["modelId"] == job["modelId"]
    assert experiment["version"] == job["version"]
    assert experiment["sourceSha256"] == job["sourceSha256"]
    assert experiment["config"] == job["config"]
    assert len(experiment["trials"]) == 1
    assert experiment["trials"][0]["testSubjects"] == ["S004"]
    with pytest.raises(WorkbenchError) as missing:
        manager.submit_experiment({"jobId": "PTJOB-9999", "kind": "multi_seed"})
    assert missing.value.code == "JOB_NOT_FOUND"
    with pytest.raises(WorkbenchError) as invalid:
        manager.submit_experiment({"jobId": "bad", "kind": "multi_seed"})
    assert invalid.value.code == "INVALID_JOB_ID"


def test_experiment_validation_and_persistence_errors(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    manager = WorkbenchManager(data_root=tmp_path, workspace_root=ROOT, models_root=ROOT / "models", synchronous=True)

    with pytest.raises(WorkbenchError) as kind_error:
        manager.submit_experiment(_payload(kind="unknown"))
    assert kind_error.value.code == "EXPERIMENT_KIND_INVALID"

    with pytest.raises(WorkbenchError) as duplicate:
        manager.submit_experiment(_payload(seeds=[42, 42]))
    assert duplicate.value.code == "EXPERIMENT_SEEDS_INVALID"

    with pytest.raises(WorkbenchError) as folds_error:
        manager.submit_experiment(_payload(kind="k_fold", folds=5, seeds=[42]))
    assert folds_error.value.code == "EXPERIMENT_FOLDS_INVALID"

    with pytest.raises(WorkbenchError) as ablation_error:
        manager.submit_experiment(_payload(kind="ablation", ablationChannels=[]))
    assert ablation_error.value.code == "EXPERIMENT_ABLATION_INVALID"

    with pytest.raises(WorkbenchError) as missing_error:
        manager.get_experiment("PTEXP-9999")
    assert missing_error.value.code == "EXPERIMENT_NOT_FOUND"


def test_experiment_api_requires_auth_and_validates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write_tiny_eeg(tmp_path)
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_AI_PLATFORM_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    headers = {"Authorization": "Bearer secret-token"}

    unauth = client.get("/api/v1/pytorch/workbench/experiments")
    assert unauth.status_code == 401
    listed = client.get("/api/v1/pytorch/workbench/experiments", headers=headers)
    assert listed.status_code == 200
    assert listed.json()["experiments"] == []

    invalid = client.post(
        "/api/v1/pytorch/workbench/experiments",
        headers=headers,
        json=_payload(kind="nope"),
    )
    assert invalid.status_code == 400
    body = invalid.json()
    assert body["ok"] is False
    assert body["code"] == "EXPERIMENT_KIND_INVALID"
