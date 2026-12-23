from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.pytorch_workbench import WorkbenchError, WorkbenchManager
from backend.pytorch_workbench.experiments import paired_significance, summarize_sweep
from backend.server.app import app
from backend.tests.test_pytorch_workbench import (
    ROOT,
    _config,
    _tiny_source,
    _write_tiny_eeg,
)

client = TestClient(app)


def _manager(tmp_path: Path) -> WorkbenchManager:
    _write_tiny_eeg(tmp_path)
    return WorkbenchManager(
        data_root=tmp_path,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )


def test_advanced_training_options_resume_export_benchmark_and_adapt(tmp_path: Path) -> None:
    manager = _manager(tmp_path)
    config = _config(
        epochs=2,
        lrScheduler="step",
        lrSchedulerStepSize=1,
        lrSchedulerGamma=0.5,
        earlyStoppingPatience=2,
        earlyStoppingMinDelta=0.0,
        classWeight="balanced",
        amp=True,
        gradientAccumulationSteps=2,
        gradientClipNorm=1.0,
        torchCompile=False,
    )
    job = manager.submit_training(
        {
            "modelId": "eegnet",
            "version": "0.9.0-adv",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "config": config,
            "notes": "advanced training options",
        }
    )
    assert job["status"] == "completed", job.get("error")
    effective = job["effectiveTrainingOptions"]
    assert effective["lrScheduler"] == "step"
    assert effective["lrSchedulerStepSize"] == 1
    assert effective["earlyStoppingPatience"] == 2
    assert effective["classWeight"] == "balanced"
    assert effective["classWeights"] is not None
    assert effective["ampRequested"] is True
    assert effective["ampEffective"] is False
    assert effective["ampReason"] == "requires_cuda"
    assert effective["gradientAccumulationSteps"] == 2
    assert effective["gradientClipNorm"] == 1.0
    assert effective["torchCompileEffective"] is False
    assert (manager.jobs_dir / job["id"] / "resume_state.pt").is_file()
    assert job["trainingOptions"]["classWeight"] == "balanced"

    resumed = manager.resume_training(job["id"])
    assert resumed["status"] == "completed", resumed.get("error")
    assert resumed["resumedFromJobId"] == job["id"]
    assert resumed["effectiveTrainingOptions"]["resumedFromEpoch"] == 2
    assert (manager.jobs_dir / resumed["id"] / "resume_state.pt").is_file()

    for fmt, filename in (("onnx", "model.onnx"), ("torchscript", "model.ts")):
        report = manager.export_model(job["id"], {"format": fmt, "atol": 1e-3})
        assert report["ok"] is True
        assert report["format"] == fmt
        assert report["filename"] == filename
        assert report["parityPassed"] is True
        assert report["maxAbsDiff"] <= report["atol"]
        assert len(report["sha256"]) == 64
        assert report["sizeBytes"] > 0
        assert report["inputShape"] == [1, 1, 4, 384]
        assert report["outputShape"][-1] == 2
        assert report["artifactId"].startswith("ART-")

    benchmark = manager.benchmark_job(job["id"], {"iterations": 2, "warmup": 1, "batchSize": 2})
    assert benchmark["size"]["parameterCount"] > 0
    assert benchmark["size"]["checkpointBytes"] > 0
    assert benchmark["latency"]["cpu"]["available"] is True
    assert benchmark["latency"]["cpu"]["iterations"] == 2
    assert benchmark["memory"]["processPeakRssBytes"] is not None
    assert "gpu" in benchmark["latency"]

    adabn = manager.adapt_model(job["id"], {"method": "adabn", "steps": 2, "calibrationSubjects": ["S003"]})
    assert adabn["method"] == "adabn"
    assert adabn["adaptationId"] == "ADAPT-0001"
    assert adabn["sourceModelUnchanged"] is True
    assert adabn["calibrationSubjects"] == ["S003"]
    assert len(adabn["adaptedCheckpointSha256"]) == 64
    assert (manager.jobs_dir / job["id"] / "adaptations" / "ADAPT-0001" / "checkpoint.pt").is_file()
    finetune = manager.adapt_model(
        job["id"],
        {
            "method": "finetune",
            "steps": 2,
            "learningRate": 0.001,
            "calibrationSubjects": ["S003"],
            "freezePrefixes": ["block1"],
        },
    )
    assert finetune["method"] == "finetune"
    assert finetune["adaptationId"] == "ADAPT-0002"
    assert finetune["losses"] and len(finetune["losses"]) == 2
    with pytest.raises(WorkbenchError) as overlap:
        manager.adapt_model(job["id"], {"method": "adabn", "calibrationSubjects": ["S004"]})
    assert overlap.value.code == "ADAPT_SPLIT_INVALID"

    bundle = manager.get_inference_bundle(job["id"])
    assert bundle["format"] == "onnx"
    assert bundle["classNames"] == ["T1", "T2"]
    assert bundle["contract"]["model_input"]["shape"] == [1, 1, 4, 384]
    assert isinstance(bundle["base64"], str) and len(bundle["base64"]) > 100
    assert bundle["normalizationStats"]["channel_means"]

    context = manager.context()
    assert context["serviceDeployment"]["role"] in {"all", "training", "evaluation"}
    assert any(item["jobId"] == job["id"] for item in context["artifacts"])
    assert len(context["artifacts"]) >= 2
    assert len(manager.get_job(job["id"])["exports"]) == 2

    with pytest.raises(WorkbenchError) as invalid_format:
        manager.export_model(job["id"], {"format": "tensorrt"})
    assert invalid_format.value.code == "EXPORT_FORMAT_INVALID"
    with pytest.raises(WorkbenchError) as invalid_config:
        manager.submit_training(
            {
                "modelId": "eegnet",
                "version": "bad",
                "source": _tiny_source(),
                "entryClass": "TinyEEGNet",
                "config": {**_config(), "lrScheduler": "magic"},
            }
        )
    assert invalid_config.value.code == "CONFIG_INVALID"


def test_sweep_experiment_and_paired_significance(tmp_path: Path) -> None:
    manager = _manager(tmp_path)
    job = manager.submit_training(
        {
            "modelId": "eegnet",
            "version": "0.9.0-sweep",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "config": _config(),
        }
    )
    assert job["status"] == "completed", job.get("error")
    sweep = manager.submit_experiment(
        {
            "jobId": job["id"],
            "kind": "sweep",
            "sweepParameter": "dropout",
            "sweepValues": [0.1, 0.25],
            "seeds": [42],
        }
    )
    assert sweep["status"] == "completed", sweep.get("error")
    assert sweep["kind"] == "sweep"
    assert sweep["sweepParameter"] == "dropout"
    assert sweep["sweepValues"] == [0.1, 0.25]
    assert set(trial["variant"] for trial in sweep["trials"]) == {"baseline", "dropout=0.1"}
    summary = sweep["summary"]["sweep"]
    assert summary["parameter"] == "dropout"
    assert summary["baselineVariant"] == "baseline"
    assert summary["baselineValue"] == 0.25
    assert len(summary["comparisons"]) == 2
    nonbaseline = next(row for row in summary["comparisons"] if not row["isBaseline"])
    assert nonbaseline["pairedSubjectCount"] == 1
    assert nonbaseline["available"] is False
    assert nonbaseline.get("pValue") is None
    assert "Holm" in summary["interpretation"] or "paired" in summary["interpretation"]
    assert len(sweep["experimentSha256"]) == 64

    # Paired significance unit behavior with >=2 paired subjects.
    result = paired_significance([0.6, 0.7, 0.8, 0.75], [0.7, 0.8, 0.78, 0.85], alpha=0.05)
    assert result["available"] is True
    assert result["pairedSubjectCount"] == 4
    assert result["test"] == "paired_t_test"
    assert result["pValue"] is not None and 0.0 <= result["pValue"] <= 1.0
    assert result["ci"]["available"] is True
    assert result["cohensD"] is not None
    assert paired_significance([0.8], [0.9])["available"] is False

    fabricated = [
        {
            "status": "completed",
            "variant": "baseline",
            "metrics": {"balancedAccuracy": 0.70},
            "perSubject": [{"subject": "S1", "balancedAccuracy": 0.70}, {"subject": "S2", "balancedAccuracy": 0.72}],
        }
        for _ in range(3)
    ] + [
        {
            "status": "completed",
            "variant": "dropout=0.1",
            "metrics": {"balancedAccuracy": 0.78},
            "perSubject": [{"subject": "S1", "balancedAccuracy": 0.78}, {"subject": "S2", "balancedAccuracy": 0.80}],
        }
        for _ in range(3)
    ]
    summary2 = summarize_sweep(
        fabricated,
        {
            "parameter": "dropout",
            "baselineValue": 0.25,
            "values": [0.25, 0.1],
            "variants": [{"variant": "baseline", "value": 0.25}, {"variant": "dropout=0.1", "value": 0.1}],
        },
    )
    row = next(item for item in summary2["comparisons"] if item["variant"] == "dropout=0.1")
    assert row["meanDelta"] == pytest.approx(0.08, abs=1e-6)
    assert row["pairedSubjectCount"] == 2
    assert row["correctedPValue"] is not None

    with pytest.raises(WorkbenchError) as bad_values:
        manager.submit_experiment(
            {"jobId": job["id"], "kind": "sweep", "sweepParameter": "dropout", "sweepValues": [0.25], "seeds": [42]}
        )
    assert bad_values.value.code == "EXPERIMENT_SWEEP_INVALID"


def test_advanced_workbench_api_endpoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write_tiny_eeg(tmp_path)
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.delenv("MIA_PYTORCH_MODELS_ROOT", raising=False)
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    monkeypatch.setenv("MIA_PYTORCH_WORKBENCH_SYNC", "1")
    monkeypatch.delenv("MIA_BACKEND_SERVICE_ROLE", raising=False)
    headers = {"Authorization": "Bearer secret-token"}

    assert client.post("/api/v1/pytorch/workbench/training-jobs/PTJOB-0001/export", json={}).status_code == 401
    submitted = client.post(
        "/api/v1/pytorch/workbench/training-jobs",
        headers=headers,
        json={
            "modelId": "eegnet",
            "version": "1.0.0-api",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "config": _config(),
        },
    )
    assert submitted.status_code == 200, submitted.text
    job_id = submitted.json()["job"]["id"]

    exported = client.post(
        f"/api/v1/pytorch/workbench/training-jobs/{job_id}/export",
        headers=headers,
        json={"format": "onnx", "atol": 1e-3},
    )
    assert exported.status_code == 200, exported.text
    assert exported.json()["export"]["parityPassed"] is True
    assert exported.json()["export"]["artifactId"].startswith("ART-")

    benchmark = client.post(
        f"/api/v1/pytorch/workbench/training-jobs/{job_id}/benchmark",
        headers=headers,
        json={"iterations": 1, "warmup": 0},
    )
    assert benchmark.status_code == 200, benchmark.text
    assert benchmark.json()["benchmark"]["latency"]["cpu"]["iterations"] == 1

    adapt = client.post(
        f"/api/v1/pytorch/workbench/training-jobs/{job_id}/adapt",
        headers=headers,
        json={"method": "adabn", "steps": 1, "calibrationSubjects": ["S003"]},
    )
    assert adapt.status_code == 200, adapt.text
    assert adapt.json()["adaptation"]["sourceModelUnchanged"] is True

    bundle = client.get(
        f"/api/v1/pytorch/workbench/training-jobs/{job_id}/inference-bundle", headers=headers
    )
    assert bundle.status_code == 200, bundle.text
    assert bundle.json()["bundle"]["format"] == "onnx"

    resumed = client.post(f"/api/v1/pytorch/workbench/training-jobs/{job_id}/resume", headers=headers)
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["job"]["resumedFromJobId"] == job_id

    artifacts = client.get("/api/v1/model-trust/artifacts", headers=headers)
    assert artifacts.status_code == 200, artifacts.text
    assert any(item["artifactId"] if "artifactId" in item else item["artifact_id"].startswith("ART-") for item in artifacts.json()["artifacts"])

    sweep = client.post(
        "/api/v1/pytorch/workbench/experiments",
        headers=headers,
        json={
            "jobId": job_id,
            "kind": "sweep",
            "sweepParameter": "dropout",
            "sweepValues": [0.1, 0.25],
            "seeds": [42],
        },
    )
    assert sweep.status_code == 200, sweep.text
    assert sweep.json()["experiment"]["summary"]["sweep"]["parameter"] == "dropout"
