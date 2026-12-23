from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import torch
import torch.nn as nn
from fastapi.testclient import TestClient

from backend.pytorch_workbench import WorkbenchError, WorkbenchManager
from backend.pytorch_workbench.automation.baselines import build_baseline_ladder
from backend.pytorch_workbench.automation.hpo import HpoStudyStore, default_parameter_space
from backend.pytorch_workbench.automation.ledger import ExperimentsLedger
from backend.pytorch_workbench.automation.provenance import DatasetProvenanceStore, HoldoutLockStore  # noqa: F401
from backend.pytorch_workbench.automation.quality import (
    apply_max_norm_constraints,
    apply_training_augmentation,
    check_channel_quality,
    reject_iqr_epochs,
    run_overfit_sanity_check,
)
from backend.pytorch_workbench.automation.service import AutomationService, DEFAULT_GATE_POLICY
from backend.pytorch_workbench.datasets import build_split_plan, compute_split
from backend.pytorch_workbench.manager import normalize_config
from backend.pytorch_workbench.metrics import compute_classification_metrics, summarize_subject_metrics
from backend.server.app import app
from backend.tests.eeg_fixtures import write_edf
from backend.tests.test_pytorch_workbench import ROOT, _config, _tiny_source, _write_tiny_eeg

client = TestClient(app)

PERMISSIVE_POLICY = {
    "minBalancedAccuracy": 0.0,
    "requireBaselineWin": False,
    "minMaskedBalancedAccuracy": 0.0,
    "maxNoiseBalancedAccuracy": 1.0,
    "maxP99LatencyMs": 600000.0,
}

ENERGY_SOURCE = '''"""Energy feature classifier used to exercise deterministic gate promotion."""

from __future__ import annotations

import torch
import torch.nn as nn


class EnergyNet(nn.Module):
    def __init__(self, *, n_classes: int = 2, channels: int = 4, samples: int = 384, dropout: float = 0.25) -> None:
        super().__init__()
        self.classifier = nn.Linear(channels, n_classes)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        energy = x.square().mean(dim=(1, 3))
        features = (energy + 1e-6).log()
        return self.classifier(features)
'''


def _manager(tmp_path: Path) -> WorkbenchManager:
    _write_tiny_eeg(tmp_path)
    return WorkbenchManager(
        data_root=tmp_path,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )


def _train(
    manager: WorkbenchManager,
    *,
    version: str = "0.2.0-test",
    source: str | None = None,
    entry_class: str = "TinyEEGNet",
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    job = manager.submit_training(
        {
            "modelId": "eegnet",
            "version": version,
            "source": source or _tiny_source(),
            "entryClass": entry_class,
            "config": config or _config(),
        }
    )
    assert job["status"] == "completed", job.get("error")
    return job


def _write_signal_eeg(
    root: Path,
    *,
    dataset: str = "eeg-fixture",
    version: str = "1.0.0",
    subjects: tuple[str, ...] = ("S001", "S002", "S003", "S004"),
    amplitude_scale: float = 1.0,
) -> None:
    """16 s EDF with Fp1/Fp2/C3/C4 and clean high/low-energy T1/T2 windows."""
    sfreq = 128.0
    duration = 16.0
    samples = int(sfreq * duration)
    labels = ["Fp1", "Fp2", "C3", "C4"]
    for subject_index, subject in enumerate(subjects):
        rng = np.random.default_rng(300 + subjects.index(subject))
        times = np.arange(samples) / sfreq
        data = rng.normal(0.0, 15.0, size=(len(labels), samples))
        markers = [(0.2, "T1"), (4.2, "T2"), (8.2, "T1"), (12.2, "T2")]
        for onset, label in markers:
            start = int((onset + 0.5) * sfreq)
            end = int((onset + 3.5) * sfreq)
            window = times[start:end]
            amplitude = 90.0 if label == "T1" else 5.0
            frequency = 10.0 if label == "T1" else 6.0
            for channel in range(len(labels)):
                data[channel, start:end] += (
                    amplitude
                    * (0.8 + 0.1 * channel)
                    * np.sin(2.0 * np.pi * frequency * window + 0.3 * channel + 0.1 * subject_index)
                )
        digital = np.clip(data * amplitude_scale / 100.0 * 32767.0, -32768, 32767).astype(np.int64)
        channels = [
            {
                "label": label,
                "digital": digital[index].tolist(),
                "sfreq": sfreq,
                "physical_min": -100.0,
                "physical_max": 100.0,
                "digital_min": -32768,
                "digital_max": 32767,
            }
            for index, label in enumerate(labels)
        ]
        annotations = [(onset, 0.1, label) for onset, label in markers]
        write_edf(
            root / "raw" / dataset / version / subject / f"{subject}R04.edf",
            channels=channels,
            annotations=annotations,
            patient="X X X X",
            recording=f"Startdate 01-JAN-2026 X X X {subject}",
        )


# ---------------------------------------------------------------------------
# Provenance, holdout and leakage controls
# ---------------------------------------------------------------------------


def test_provenance_and_holdout_lock_integrity(tmp_path: Path) -> None:
    manager = _manager(tmp_path)
    service = AutomationService(manager)

    with pytest.raises(WorkbenchError) as missing:
        service.verify_provenance({"datasetId": "eeg-fixture", "version": "1.0.0"})
    assert missing.value.code == "PROVENANCE_MISSING"

    first = service.record_provenance(
        {"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]}
    )
    snapshot = first["provenance"]
    assert len(snapshot["manifestSha256"]) == 64
    assert snapshot["fileCount"] == 4
    assert snapshot["subjectCount"] == 4
    assert snapshot["subjects"] == ["S001", "S002", "S003", "S004"]
    assert all(len(item["sha256"]) == 64 for item in snapshot["files"])
    assert first["holdout"]["subjectIds"] == ["S004"]
    assert first["provenanceSha256"] == snapshot["manifestSha256"]
    assert first["researchOnly"] is True
    assert first["formalA1Gate"] == "not_executed"
    assert first["thresholdPolicy"] == "provisional"
    assert first["externalValidation"] == "blocked"

    snapshot_path = (
        tmp_path
        / "pytorch-workbench"
        / "automation"
        / "provenance"
        / "eeg-fixture"
        / "1.0.0"
        / "snapshots"
        / f"{snapshot['manifestSha256']}.json"
    )
    assert snapshot_path.is_file()
    holdout_path = tmp_path / "pytorch-workbench" / "automation" / "holdout" / "eeg-fixture" / "1.0.0.json"
    assert holdout_path.is_file()

    events_before = service.ledger.list_events()
    again = service.record_provenance({"datasetId": "eeg-fixture", "version": "1.0.0"})
    assert again["provenanceSha256"] == snapshot["manifestSha256"]
    assert [event["kind"] for event in service.ledger.list_events()] == [event["kind"] for event in events_before]

    verified = service.verify_provenance(
        {
            "datasetId": "eeg-fixture",
            "version": "1.0.0",
            "manifestSha256": snapshot["manifestSha256"],
        }
    )
    assert verified["verified"] is True
    assert verified["provenance"]["requestedSnapshotMatchesLatest"] is True
    assert verified["provenance"]["mismatches"] == []

    with pytest.raises(WorkbenchError) as conflict:
        service.lock_holdout(
            {"datasetId": "eeg-fixture", "version": "1.0.0", "subjects": ["S003"]}
        )
    assert conflict.value.code == "HOLDOUT_LOCK_CONFLICT"
    with pytest.raises(WorkbenchError) as unknown:
        service.lock_holdout(
            {"datasetId": "eeg-fixture", "version": "1.0.0", "subjects": ["S999"]}
        )
    assert unknown.value.code == "HOLDOUT_LOCK_INVALID"

    # Tampered snapshot must fail integrity checks on read.
    snapshot_path.chmod(0o644)
    tampered = json.loads(snapshot_path.read_text(encoding="utf-8"))
    tampered["files"][0]["sha256"] = "0" * 64
    snapshot_path.write_text(json.dumps(tampered), encoding="utf-8")
    with pytest.raises(WorkbenchError) as tamper:
        service.verify_provenance({"datasetId": "eeg-fixture", "version": "1.0.0"})
    assert tamper.value.code == "PROVENANCE_INTEGRITY_FAILED"


def test_split_plan_and_holdout_leakage_guard() -> None:
    split = compute_split(
        ["S001", "S002", "S003", "S004"], golden_holdout=["S002"]
    )
    assert split == {
        "train": ["S001", "S003"],
        "validation": ["S004"],
        "test": ["S002"],
    }

    for protocol in ("subject_holdout", "grouped_subject", "loso"):
        plan = build_split_plan(
            ["S001", "S002", "S003", "S004", "S005"],
            protocol=protocol,
            golden_holdout=["S004"],
        )
        assert plan["goldenHoldout"] == ["S004"]
        assert plan["split"]["test"] == ["S004"]
        assert "S004" not in set(plan["split"]["train"] + plan["split"]["validation"])
        assert plan["leakageChecks"]["subjectDisjoint"] is True
        assert plan["leakageChecks"]["holdoutExcludedFromDevelopment"] is True
        assert plan["leakageChecks"]["foldsExcludeHoldout"] is True
        for fold in plan["folds"]:
            assert "S004" not in set(fold["train"] + fold["validation"])

    with pytest.raises(WorkbenchError) as leakage:
        from backend.pytorch_workbench.automation.provenance import ensure_no_holdout_usage

        ensure_no_holdout_usage(
            {"subjectIds": ["S004"]}, ["S001", "S004"], purpose="early_stopping"
        )
    assert leakage.value.code == "HOLDOUT_LEAKAGE"
    assert leakage.value.status_code == 409


# ---------------------------------------------------------------------------
# Quality, IQR, augmentation and sanity helpers
# ---------------------------------------------------------------------------


def test_quality_iqr_augmentation_max_norm_and_sanity() -> None:
    rng = np.random.default_rng(5)
    epochs = rng.normal(0.0, 1.0, size=(12, 3, 32)).astype(np.float32)
    epochs[:, 1, :] = 0.0
    quality = check_channel_quality(epochs, ["EEG1", "EEG2", "EEG3"], flatline_std_uv=1e-6)
    assert quality["passed"] is False
    assert "EEG2" in quality["flatlineChannels"]
    assert quality["flatlineChannels"] == ["EEG2"]

    non_finite = epochs.copy()
    non_finite[0, 0, 0] = np.nan
    bad_quality = check_channel_quality(non_finite, ["EEG1", "EEG2", "EEG3"], flatline_std_uv=1e-6)
    assert bad_quality["nonFiniteCount"] == 1
    assert bad_quality["warnings"]

    clean = rng.normal(0.0, 1.0, size=(11, 3, 32)).astype(np.float32)
    clean[10] *= 1000.0  # extreme RMS amplitude outlier
    labels = np.array([0, 1] * 5 + [0], dtype=np.int64)
    metadata = [{"subject": "S001", "index": index} for index in range(11)]
    rejected = reject_iqr_epochs(clean, labels, metadata, k=1.5)
    assert rejected["removedCount"] == 1
    assert rejected["removedIndices"] == [10]
    assert rejected["keptEpochs"].shape == (10, 3, 32)
    assert len(rejected["keptMetadata"]) == 10
    assert "iqr" in rejected["threshold"]

    with pytest.raises(WorkbenchError) as invalid_k:
        reject_iqr_epochs(clean, labels, k=50.0)
    assert invalid_k.value.code == "VALIDATION_ERROR"

    tensor = torch.ones((6, 4, 64), dtype=torch.float32)
    augmented, stats = apply_training_augmentation(
        tensor,
        time_mask_prob=1.0,
        time_mask_width=8,
        channel_dropout_prob=1.0,
        gaussian_noise_std=0.5,
        generator=torch.Generator().manual_seed(9),
    )
    assert augmented.shape == tensor.shape
    assert stats["timeMasked"] == 6
    assert stats["channelDropped"] == 6
    assert stats["noiseApplied"] is True
    assert not torch.equal(augmented, tensor)

    class _Depthwise(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.depthwise = nn.Conv2d(4, 8, (4, 1), groups=4, bias=False)
            self.pointwise = nn.Conv2d(8, 8, 1)

    model = _Depthwise()
    with torch.no_grad():
        model.depthwise.weight.mul_(10.0)
    constrained = apply_max_norm_constraints(model, 1.0)
    assert constrained == 1
    norms = model.depthwise.weight.reshape(8, -1).norm(dim=1)
    assert torch.all(norms <= 1.0 + 1e-4)

    sanity_model = nn.Sequential(nn.Flatten(), nn.Linear(4 * 8, 2))
    sample_x = rng.normal(0.0, 1.0, size=(4, 4, 8)).astype(np.float32)
    sample_y = np.array([0, 1, 0, 1], dtype=np.int64)
    sanity = run_overfit_sanity_check(
        sanity_model, sample_x, sample_y, device=torch.device("cpu"), steps=8, learning_rate=0.05
    )
    assert sanity["executed"] is True
    assert sanity["passed"] is True
    assert sanity["steps"] == 8


# ---------------------------------------------------------------------------
# Preprocessing contracts: legacy FIR vs causal IIR + average reference + EA + IQR
# ---------------------------------------------------------------------------


def test_causal_average_reference_ea_iqr_and_legacy_training_contracts(tmp_path: Path) -> None:
    manager = _manager(tmp_path)
    service = AutomationService(manager)
    service.record_provenance(
        {"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]}
    )

    legacy = _train(manager, version="0.8.0-legacy")
    legacy_meta = json.loads((manager.jobs_dir / legacy["id"] / "model_meta.json").read_text(encoding="utf-8"))
    legacy_contract = legacy_meta["preprocessing_contract"]
    assert legacy_contract["filters"][0]["family"] == "fir"
    assert legacy_contract["filters"][0]["phase"] == "zero_phase"
    assert legacy_contract["reference"]["type"] == "none"
    assert legacy_contract["spatial_alignment"]["enabled"] is False
    assert legacy["dataQuality"]["iqr"] is None

    config = _config(
        filterMode="causal",
        referenceType="average_reference",
        eaEnabled=True,
        rejectIqrOutliers=True,
        iqrK=1.5,
        epochs=2,
    )
    processed = _train(manager, version="0.9.0-causal-ea", config=config)
    meta = json.loads((manager.jobs_dir / processed["id"] / "model_meta.json").read_text(encoding="utf-8"))
    contract = meta["preprocessing_contract"]
    assert contract["filters"][0]["family"] == "iir"
    assert contract["filters"][0]["phase"] == "causal"
    assert contract["reference"]["type"] == "average_reference"
    assert contract["spatial_alignment"]["enabled"] is True
    assert contract["spatial_alignment"]["order"] == "reference_before_ea"
    assert any(step["op"] == "reference" for step in contract["pipeline_steps"])
    assert any(step["op"] == "ea" for step in contract["pipeline_steps"])
    assert processed["dataQuality"]["train"]["nonFiniteCount"] == 0
    assert processed["dataQuality"]["iqr"] is not None
    assert processed["dataQuality"]["iqr"]["keptCount"] >= 1
    assert processed["dataQuality"]["iqr"]["threshold"]["k"] == 1.5

    ea_calibration = meta["stats_artifact"]["ea_calibration"]
    ea_meta = ea_calibration["metadata"]
    assert ea_meta["calibration_source"]["split"] == "train"
    assert ea_meta["calibration_source"]["subject_ids"] == ["S001", "S002"]
    assert ea_meta["calibration_source"]["file_sha256s"]
    assert ea_meta["rbar_frozen"] is True
    assert ea_meta["reference_policy"] == "reference_before_ea"
    assert "S003" not in ea_meta["calibration_source"]["subject_ids"]
    assert "S004" not in ea_meta["calibration_source"]["subject_ids"]

    # Frozen EA metadata must be accepted by automated golden-holdout evaluation.
    report = service.evaluate_automation(
        {"jobId": processed["id"], "gatePolicy": PERMISSIVE_POLICY}
    )
    assert report["evaluationSplit"] == "golden_holdout"
    assert report["contractSha256"] == processed["contractSha256"]
    assert report["statsSha256"] == processed["statsSha256"]

    # Tampering with frozen EA calibration must fail hash validation at evaluation.
    original = (manager.jobs_dir / processed["id"] / "model_meta.json").read_text(encoding="utf-8")
    tampered = json.loads(original)
    matrix = tampered["stats_artifact"]["ea_calibration"]["matrix"]
    matrix[0][0] = float(matrix[0][0]) + 5.0
    (manager.jobs_dir / processed["id"] / "model_meta.json").write_text(
        json.dumps(tampered), encoding="utf-8"
    )
    with pytest.raises(WorkbenchError) as excinfo:
        service.evaluate_automation({"jobId": processed["id"], "gatePolicy": PERMISSIVE_POLICY})
    assert excinfo.value.code in {
        "STATS_HASH_MISMATCH",
        "EA_CALIBRATION_HASH_MISMATCH",
        "EA_CONTRACT_MISMATCH",
    }
    (manager.jobs_dir / processed["id"] / "model_meta.json").write_text(original, encoding="utf-8")


# ---------------------------------------------------------------------------
# Training recipe, HPO, experiment ledger and study integrity
# ---------------------------------------------------------------------------


def test_training_recipe_hpo_and_ledger(tmp_path: Path) -> None:
    manager = _manager(tmp_path)
    service = AutomationService(manager)
    service.record_provenance(
        {"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]}
    )

    recipe_config = _config(
        epochs=2,
        optimizerType="adamw",
        weightDecay=0.02,
        lrScheduler="cosine",
        lrWarmupEpochs=1,
        labelSmoothing=0.1,
        sampler="weighted",
        eegnetMaxNorm=1.0,
        augmentTimeMaskProb=0.5,
        augmentTimeMaskWidth=8,
        augmentChannelDropoutProb=0.5,
        augmentGaussianNoiseStd=0.01,
        swaEpochs=2,
        overfitSanityCheck=True,
        overfitSanitySteps=16,
        gradientClipNorm=1.0,
    )
    job = _train(manager, version="1.0.0-recipe", config=recipe_config)
    effective = job["effectiveTrainingOptions"]
    assert effective["optimizerType"] == "adamw"
    assert effective["weightDecay"] == 0.02
    assert effective["lrScheduler"] == "cosine"
    assert effective["lrWarmupEpochs"] == 1
    assert effective["labelSmoothing"] == 0.1
    assert effective["sampler"] == "weighted"
    assert effective["samplerEffective"] is True
    assert effective["maxNormLayerCount"] == 1
    assert effective["augmentation"]["requested"] is True
    assert effective["augmentation"]["effective"] is True
    assert effective["swa"]["requestedEpochs"] == 2
    assert effective["swaEpochsAveraged"] >= 1
    assert effective["overfitSanityCheck"]["executed"] is True
    assert effective["overfitSanityCheck"]["passed"] is True
    assert effective["epochsCompleted"] == 2
    assert job["trainingHistoryCount"] == 2

    with pytest.raises(WorkbenchError) as bad_optimizer:
        normalize_config(_config(optimizerType="rmsprop"))
    assert bad_optimizer.value.code == "CONFIG_INVALID"
    with pytest.raises(WorkbenchError) as bad_iqr:
        normalize_config(_config(iqrK=50.0))
    assert bad_iqr.value.code == "CONFIG_INVALID"
    with pytest.raises(WorkbenchError) as bad_max_norm:
        normalize_config(_config(eegnetMaxNorm=99.0))
    assert bad_max_norm.value.code == "CONFIG_INVALID"

    assert default_parameter_space(_config())["learningRate"] == sorted(
        {
            default_parameter_space(_config())["learningRate"][0],
            default_parameter_space(_config())["learningRate"][1],
        }
    )

    # HPO config validation before running any extra training jobs.
    for payload, code in [
        ({"jobId": job["id"], "parameterSpace": {"unknownParam": [1, 2]}}, "HPO_CONFIG_INVALID"),
        ({"jobId": job["id"], "parameterSpace": {"dropout": [0.1]}}, "HPO_CONFIG_INVALID"),
        ({"jobId": job["id"], "parameterSpace": {"dropout": [0.1, 0.1]}}, "HPO_CONFIG_INVALID"),
        ({"jobId": job["id"], "maxTrials": 31}, "HPO_CONFIG_INVALID"),
        ({"jobId": job["id"], "stages": 4}, "HPO_CONFIG_INVALID"),
        ({"jobId": job["id"], "stages": 2, "epochsPerStage": [1]}, "HPO_CONFIG_INVALID"),
        ({"jobId": job["id"], "epochs": 51}, "HPO_CONFIG_INVALID"),
    ]:
        with pytest.raises(WorkbenchError) as invalid:
            service.run_hpo(payload)
        assert invalid.value.code == code

    with pytest.raises(WorkbenchError) as missing_job:
        service.run_hpo({"parameterSpace": {"dropout": [0.1, 0.25]}})
    assert missing_job.value.code == "HPO_CONFIG_INVALID"

    study = service.run_hpo(
        {
            "jobId": job["id"],
            "parameterSpace": {"dropout": [0.1, 0.25]},
            "maxTrials": 2,
            "stages": 2,
            "epochsPerStage": [1, 1],
        }
    )
    assert study["studyId"] == "PTHPO-0001"
    assert study["status"] == "completed"
    assert study["stages"] == 2
    assert study["stageEpochs"] == [1, 1]
    assert len(study["trials"]) == 2
    assert study["bestTrial"] is not None
    assert study["bestTrial"]["jobId"] in {trial["jobId"] for trial in study["trials"]}
    assert study["researchOnly"] is True
    assert study["formalA1Gate"] == "not_executed"
    assert study["externalValidation"] == "blocked"
    # Stage 1 halves survivors; one of two trials is pruned before stage 2.
    statuses = [trial["status"] for trial in study["trials"]]
    assert "pruned" in statuses
    assert sum(len(trial["stages"]) for trial in study["trials"]) == 3
    for trial in study["trials"]:
        for stage in trial["stages"]:
            trial_job = manager.get_job(stage["jobId"])
            assert trial_job["split"]["testSubjects"] == ["S004"]
            assert "S004" not in set(
                trial_job["split"]["trainSubjects"] + trial_job["split"]["validationSubjects"]
            )
    study_path = tmp_path / "pytorch-workbench" / "automation" / "hpo" / "PTHPO-0001.json"
    assert study_path.is_file()
    assert HpoStudyStore(tmp_path).get("PTHPO-0001")["studyId"] == "PTHPO-0001"
    hpo_events = [event for event in service.ledger.list_events() if event["kind"] in {"hpo_trial", "hpo_study"}]
    assert any(event["kind"] == "hpo_study" for event in hpo_events)
    assert any(event["kind"] == "hpo_trial" for event in hpo_events)

    study_path.chmod(0o644)
    raw_study = json.loads(study_path.read_text(encoding="utf-8"))
    raw_study["status"] = "tampered"
    study_path.write_text(json.dumps(raw_study), encoding="utf-8")
    with pytest.raises(WorkbenchError) as study_tamper:
        HpoStudyStore(tmp_path).get("PTHPO-0001")
    assert study_tamper.value.code == "HPO_STUDY_INTEGRITY_FAILED"

    # SQLite WAL ledger: append, verify and detect direct row tampering.
    ledger_root = tmp_path / "ledger-isolated"
    ledger = ExperimentsLedger(ledger_root)
    first_event = ledger.append("run-1", "metric", {"name": "balanced_accuracy", "value": 0.5})
    second_event = ledger.append("run-1", "metric", {"name": "macro_f1", "value": 0.4})
    assert first_event["seq"] == 1
    assert second_event["prevHash"] == first_event["eventHash"]
    assert ledger.verify()["valid"] is True
    assert ledger.verify()["eventCount"] == 2
    assert ledger.summary()["countsByKind"]["metric"] == 2
    filtered = ledger.list_events(run_id="run-1", kind="metric")
    assert [event["seq"] for event in filtered] == [1, 2]
    connection = sqlite3.connect(str(ledger.db_path))
    try:
        journal_mode = connection.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(journal_mode).lower() == "wal"
        connection.execute(
            "UPDATE events SET payload_json = ? WHERE seq = 1",
            (json.dumps({"name": "balanced_accuracy", "value": 0.99}),),
        )
        connection.commit()
    finally:
        connection.close()
    with pytest.raises(WorkbenchError) as ledger_tamper:
        ledger.verify()
    assert ledger_tamper.value.code == "LEDGER_INTEGRITY_FAILED"


# ---------------------------------------------------------------------------
# Metrics, baselines and degenerate-data fallbacks
# ---------------------------------------------------------------------------


def test_metrics_subject_summary_and_baseline_ladder() -> None:
    perfect = compute_classification_metrics(
        [0, 0, 1, 1],
        [0, 0, 1, 1],
        ["T1", "T2"],
        probabilities=[[0.95, 0.05], [0.8, 0.2], [0.1, 0.9], [0.05, 0.95]],
    )
    assert perfect["logLoss"] is not None
    assert perfect["logLoss"] < 0.2
    assert perfect["aurocMacro"] == 1.0
    assert perfect["cohenKappa"] == 1.0

    summary = summarize_subject_metrics(
        [
            {"subject": "S001", "balancedAccuracy": 0.9},
            {"subject": "S002", "balancedAccuracy": 0.7},
            {"subject": "S003", "balancedAccuracy": 0.8},
        ]
    )
    assert summary["subjectCount"] == 3
    assert summary["mean"] == pytest.approx(0.8, abs=1e-6)
    assert summary["min"] == 0.7
    assert summary["max"] == 0.9
    assert summary["p10"] <= summary["mean"]
    assert summary["worstSubject"] == "S002"
    assert summarize_subject_metrics([])["mean"] is None

    rng = np.random.default_rng(21)
    train_x = rng.normal(0.0, 1.0, size=(24, 4, 64)).astype(np.float64)
    test_x = rng.normal(0.0, 1.0, size=(12, 4, 64)).astype(np.float64)
    train_y = np.array([0, 1] * 12, dtype=np.int64)
    test_y = np.array([0, 1] * 6, dtype=np.int64)
    champion = {
        "accuracy": 0.9,
        "balancedAccuracy": 0.9,
        "macroF1": 0.9,
        "cohenKappa": 0.8,
        "logLoss": 0.2,
    }
    challenger = {
        "accuracy": 0.8,
        "balancedAccuracy": 0.8,
        "macroF1": 0.8,
        "cohenKappa": 0.6,
        "logLoss": 0.3,
    }
    ladder = build_baseline_ladder(
        train_epochs=train_x,
        train_labels=train_y,
        test_epochs=test_x,
        test_labels=test_y,
        class_names=["T1", "T2"],
        champion_metrics=champion,
        challenger_metrics=challenger,
    )
    assert ladder["order"] == ["dummy", "csp_lda", "riemann_mdm", "champion", "challenger"]
    entries = {entry["name"]: entry for entry in ladder["entries"]}
    assert set(entries) == set(ladder["order"])
    assert entries["dummy"]["available"] is True
    assert entries["csp_lda"]["available"] is True
    assert entries["riemann_mdm"]["available"] is True
    assert entries["champion"]["metrics"]["balancedAccuracy"] == 0.9
    assert entries["challenger"]["metrics"]["balancedAccuracy"] == 0.8
    comparisons = ladder["comparisons"]
    assert comparisons["championBeatsDummy"] is True
    assert comparisons["challengerBeatsChampion"] is False
    assert comparisons["traditionalAvailable"] is True

    # Degenerate inputs must report unavailable instead of fabricated metrics.
    one_channel = rng.normal(size=(8, 1, 32))
    degenerate = build_baseline_ladder(
        train_epochs=one_channel,
        train_labels=np.array([0, 1] * 4),
        test_epochs=one_channel,
        test_labels=np.array([0, 1] * 4),
        class_names=["T1", "T2"],
        champion_metrics=champion,
    )
    deg_entries = {entry["name"]: entry for entry in degenerate["entries"]}
    assert deg_entries["csp_lda"]["available"] is False
    assert deg_entries["riemann_mdm"]["available"] is False
    assert deg_entries["csp_lda"]["metrics"] is None
    assert deg_entries["riemann_mdm"]["reason"]

    missing_class = build_baseline_ladder(
        train_epochs=train_x,
        train_labels=np.zeros(24, dtype=np.int64),
        test_epochs=test_x,
        test_labels=test_y,
        class_names=["T1", "T2"],
        champion_metrics=champion,
    )
    missing_entries = {entry["name"]: entry for entry in missing_class["entries"]}
    assert missing_entries["csp_lda"]["available"] is False
    assert missing_entries["riemann_mdm"]["available"] is False
    assert missing_entries["dummy"]["available"] is True

    non_finite = train_x.copy()
    non_finite[0, 0, 0] = np.nan
    invalid = build_baseline_ladder(
        train_epochs=non_finite,
        train_labels=train_y,
        test_epochs=test_x,
        test_labels=test_y,
        class_names=["T1", "T2"],
        champion_metrics=champion,
    )
    invalid_entries = {entry["name"]: entry for entry in invalid["entries"]}
    assert all(
        invalid_entries[name]["available"] is False
        for name in ("dummy", "csp_lda", "riemann_mdm")
    )


# ---------------------------------------------------------------------------
# Automated golden-holdout evaluation, gate, promotion, reload and rollback
# ---------------------------------------------------------------------------


def test_automation_gate_promotion_reload_and_rollback(tmp_path: Path) -> None:
    _write_signal_eeg(tmp_path)
    manager = WorkbenchManager(
        data_root=tmp_path,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )
    service = AutomationService(manager)

    locked = service.record_provenance(
        {"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]}
    )
    assert locked["holdout"]["subjectIds"] == ["S004"]

    # Tiny model scores above 0.5; EnergyNet scores 1.0 on the separated holdout.
    challenger_job = _train(
        manager,
        version="1.0.0",
        source=_tiny_source(),
        config=_config(epochs=6, maxEpochsPerRecording=8, maxFilesPerSubject=2),
    )
    better_job = _train(
        manager,
        version="2.0.0",
        source=ENERGY_SOURCE,
        entry_class="EnergyNet",
        config=_config(epochs=5, maxEpochsPerRecording=8, maxFilesPerSubject=2, learningRate=0.05),
    )

    # Missing governance state is reported before running a worker.
    provenance_dir = tmp_path / "pytorch-workbench" / "automation" / "provenance"
    holdout_dir = tmp_path / "pytorch-workbench" / "automation" / "holdout"
    provenance_backup = provenance_dir.with_name("provenance-missing-test")
    holdout_backup = holdout_dir.with_name("holdout-missing-test")
    provenance_dir.rename(provenance_backup)
    try:
        with pytest.raises(WorkbenchError) as no_provenance:
            service.evaluate_automation({"jobId": challenger_job["id"], "gatePolicy": PERMISSIVE_POLICY})
        assert no_provenance.value.code == "PROVENANCE_MISSING"
    finally:
        provenance_backup.rename(provenance_dir)
    holdout_dir.rename(holdout_backup)
    try:
        with pytest.raises(WorkbenchError) as no_holdout:
            service.evaluate_automation({"jobId": challenger_job["id"], "gatePolicy": PERMISSIVE_POLICY})
        assert no_holdout.value.code == "HOLDOUT_LOCK_MISSING"
    finally:
        holdout_backup.rename(holdout_dir)

    # Strict policy must fail gate and block promotion.
    strict = {
        "minBalancedAccuracy": 1.0,
        "requireBaselineWin": True,
        "minMaskedBalancedAccuracy": 1.0,
        "maxNoiseBalancedAccuracy": 0.0,
        "atol": 1e-4,
        "maxP99LatencyMs": 0.0001,
    }
    failed_report = service.evaluate_automation(
        {"jobId": challenger_job["id"], "gatePolicy": strict, "operator": "reviewer"}
    )
    assert failed_report["gateStatus"] == "failed"
    assert failed_report["gatePolicyOverridden"] is True
    assert failed_report["gatePolicy"]["minBalancedAccuracy"] == 1.0
    checks = {check["check_id"]: check for check in failed_report["gate"]["checks"]}
    assert set(checks) == {
        "provenance_binding",
        "holdout_lock",
        "primary_metrics",
        "baseline_ladder",
        "channel_masking_stress",
        "frequency_stress",
        "onnx_parity",
        "p99_latency",
    }
    assert checks["primary_metrics"]["status"] == "failed"
    assert checks["p99_latency"]["status"] == "failed"
    assert failed_report["gate"]["overall"]["status"] == "failed"
    with pytest.raises(WorkbenchError) as blocked:
        service.decide_promotion({"evaluationId": failed_report["id"]})
    assert blocked.value.code == "GATE_NOT_PASSED"

    # Permissive policy: all eight checks executed and passed on Fp1/Fp2 data.
    first_report = service.evaluate_automation(
        {"jobId": challenger_job["id"], "gatePolicy": PERMISSIVE_POLICY, "operator": "reviewer"}
    )
    assert first_report["evaluationId"] == "PTEVAL-0002"
    assert first_report["split"] == "golden_holdout"
    assert first_report["evaluationSplit"] == "golden_holdout"
    assert first_report["subjects"] == ["S004"]
    assert first_report["gateStatus"] == "passed"
    first_checks = {check["check_id"]: check for check in first_report["gate"]["checks"]}
    assert all(check["status"] == "passed" for check in first_checks.values())
    assert first_checks["channel_masking_stress"]["observed"]["executed"] is True
    assert first_checks["channel_masking_stress"]["observed"]["maskedChannels"] == ["Fp1", "Fp2"]
    assert first_checks["frequency_stress"]["observed"]["executed"] is True
    assert all(
        value > 40.0 for value in first_checks["frequency_stress"]["observed"]["frequenciesHz"]
    )
    assert first_report["logLoss"] is not None
    assert first_report["subjectSummary"]["worstSubject"] == "S004"
    assert first_report["subjectSummary"]["p10"] is not None
    assert first_report["baselineLadder"]["order"][0] == "dummy"
    assert first_report["baselineLadder"]["fitSplit"] == "train"
    assert first_report["pressureTests"]["channelMasking"]["maskedChannels"] == ["Fp1", "Fp2"]
    assert first_report["onnx"]["parityPassed"] is True
    assert first_report["onnx"]["maxAbsDiff"] <= first_report["onnx"]["atol"]
    assert first_report["onnx"]["p99LatencyMs"] > 0
    assert first_report["onnx"]["latency"]["samples"] >= 1
    assert first_report["reportSha256"] and len(first_report["reportSha256"]) == 64
    assert first_report["gateReportSha256"] == first_report["gate"]["gateReportSha256"]
    assert first_report["researchOnly"] is True
    assert first_report["formalA1Gate"] == "not_executed"
    assert first_report["thresholdPolicy"] == "provisional"
    assert first_report["externalValidation"] == "blocked"
    assert first_report["nonClinicalDisclaimer"]
    assert first_report["artifact"]["artifactId"].startswith("ART-")
    assert first_report["artifact"]["format"] == "onnx"
    first_path = (
        tmp_path
        / "pytorch-workbench"
        / "automation"
        / "evaluations"
        / f"{first_report['id']}.json"
    )
    assert first_path.is_file()
    assert service.load_evaluation_report(first_report["id"])["reportSha256"] == first_report["reportSha256"]
    assert any(
        item["id"] == first_report["id"] for item in manager.list_evaluations()
    )

    # Gate-passed but equal/weaker challenger cannot be promoted over champion.
    first_promotion = service.decide_promotion(
        {"evaluationId": first_report["id"], "operator": "reviewer", "autoReload": True}
    )
    assert first_promotion["promotionId"] == "PTPROM-0001"
    assert first_promotion["promotion"]["reloadStatus"] == "completed"
    assert first_promotion["champion"]["evaluationId"] == first_report["id"]
    assert first_promotion["active"]["evaluationId"] == first_report["id"]
    assert first_promotion["deployment"]["pendingReload"] is False
    assert first_promotion["artifact"]["artifactId"].startswith("ART-")
    assert first_promotion["deployment"]["champion"]["version"] == "1.0.0"
    with pytest.raises(WorkbenchError) as not_better:
        service.decide_promotion({"evaluationId": first_report["id"], "minImprovement": 0.0})
    assert not_better.value.code == "CHALLENGER_NOT_BETTER"

    # Second candidate passes gate with higher holdout accuracy; autoReload=false.
    better_report = service.evaluate_automation(
        {"jobId": better_job["id"], "gatePolicy": PERMISSIVE_POLICY, "operator": "reviewer"}
    )
    first_report_balanced = first_report["balancedAccuracy"]
    assert first_report_balanced > 0.5
    assert better_report["gateStatus"] == "passed"
    assert better_report["balancedAccuracy"] == 1.0
    assert better_report["balancedAccuracy"] > first_report_balanced
    pending = service.decide_promotion(
        {
            "evaluationId": better_report["id"],
            "operator": "reviewer",
            "autoReload": False,
            "minImprovement": 0.1,
        }
    )
    assert pending["promotionId"] == "PTPROM-0002"
    assert pending["promotion"]["reloadStatus"] == "pending"
    assert pending["champion"]["evaluationId"] == better_report["id"]
    assert pending["active"]["evaluationId"] == first_report["id"]
    assert pending["previous"]["evaluationId"] == first_report["id"]
    assert pending["deployment"]["pendingReload"] is True
    assert pending["reload"]["event"] == "promotion_pending_reload"

    reloaded = service.deploy_reload({"operator": "reviewer"})
    assert reloaded["reload"]["status"] == "completed"
    assert reloaded["active"]["evaluationId"] == better_report["id"]
    assert reloaded["champion"]["evaluationId"] == better_report["id"]
    assert reloaded["previous"]["evaluationId"] == first_report["id"]
    assert reloaded["deployment"]["pendingReload"] is False
    assert reloaded["reload"]["contract_change"] is False

    rolled_back = service.rollback({"operator": "reviewer"})
    assert rolled_back["reload"]["event"] == "rollback"
    assert rolled_back["reload"]["status"] == "completed"
    assert rolled_back["champion"]["evaluationId"] == first_report["id"]
    assert rolled_back["active"]["evaluationId"] == first_report["id"]
    assert rolled_back["deployment"]["previous"] is None
    with pytest.raises(WorkbenchError) as no_previous:
        service.rollback({"operator": "reviewer"})
    assert no_previous.value.code == "NO_PREVIOUS_CHAMPION"

    verified_ledger = service.ledger.verify()
    assert verified_ledger["valid"] is True
    event_kinds = [event["kind"] for event in service.ledger.list_events()]
    assert "promotion" in event_kinds
    assert "promotion_reload" in event_kinds
    assert "reload_pending" in event_kinds
    assert "reload" in event_kinds
    assert "rollback" in event_kinds
    context = service.context()
    assert context["champion"]["evaluationId"] == first_report["id"]
    assert context["challenger"]["evaluationId"] == better_report["id"]
    assert len(context["evaluations"]) == 3
    assert len(context["promotions"]) == 2
    assert context["ledger"]["valid"] is True
    assert context["gatePolicy"] == DEFAULT_GATE_POLICY
    assert context["researchOnly"] is True
    assert context["formalA1Gate"] == "not_executed"
    assert context["externalValidation"] == "blocked"

    # A contract-changing candidate must be rejected by the reload contract guard.
    causal_job = _train(
        manager,
        version="3.0.0-causal",
        source=ENERGY_SOURCE,
        entry_class="EnergyNet",
        config=_config(
            epochs=5,
            maxEpochsPerRecording=8,
            maxFilesPerSubject=2,
            learningRate=0.05,
            filterMode="causal",
        ),
    )
    causal_report = service.evaluate_automation(
        {"jobId": causal_job["id"], "gatePolicy": PERMISSIVE_POLICY, "operator": "reviewer"}
    )
    assert causal_report["gateStatus"] == "passed"
    assert causal_report["balancedAccuracy"] > first_report_balanced
    assert causal_report["contractSha256"] != first_report["contractSha256"]
    with pytest.raises(WorkbenchError) as contract_mismatch:
        service.decide_promotion({"evaluationId": causal_report["id"], "operator": "reviewer"})
    assert contract_mismatch.value.code == "CONTRACT_MISMATCH"
    assert service.context()["champion"]["evaluationId"] == first_report["id"]

    # Tampered evaluation report must be rejected and excluded from listings.
    first_path.chmod(0o644)
    raw_report = json.loads(first_path.read_text(encoding="utf-8"))
    raw_report["balancedAccuracy"] = 0.99
    first_path.write_text(json.dumps(raw_report), encoding="utf-8")
    with pytest.raises(WorkbenchError) as report_tamper:
        service.load_evaluation_report(first_report["id"])
    assert report_tamper.value.code == "EVALUATION_REPORT_INTEGRITY_FAILED"
    listed_ids = {item["id"] for item in service.list_evaluation_reports()}
    assert first_report["id"] not in listed_ids


# ---------------------------------------------------------------------------
# Retraining triggers: new data and sampled distribution drift
# ---------------------------------------------------------------------------


def test_retrain_triggers_new_data_drift_and_auto_submit(tmp_path: Path) -> None:
    _write_tiny_eeg(tmp_path)
    manager = WorkbenchManager(
        data_root=tmp_path,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )
    service = AutomationService(manager)
    service.record_provenance(
        {"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]}
    )
    job = _train(manager, version="0.5.0-trigger")

    clean = service.check_retrain_triggers({"jobId": job["id"]})
    report = clean["report"]
    assert report["triggered"] is False
    assert report["triggers"] == []
    assert report["newData"]["triggered"] is False
    assert report["dataDrift"]["executed"] is True
    assert report["dataDrift"]["triggered"] is False
    assert report["reportSha256"] and len(report["reportSha256"]) == 64
    assert report["researchOnly"] is True

    # Use an isolated drift dataset; rewrite one subject and record a new provenance snapshot.
    drift_root = tmp_path / "drift-data"
    drift_root.mkdir()
    _write_tiny_eeg(drift_root)
    drift_manager = WorkbenchManager(
        data_root=drift_root,
        workspace_root=ROOT,
        models_root=ROOT / "models",
        synchronous=True,
    )
    drift_service = AutomationService(drift_manager)
    drift_service.record_provenance(
        {"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]}
    )
    drift_job = _train(drift_manager, version="0.6.0-drift")
    # Rewrite one subject with amplified signal (std ratio > 2 triggers drift).
    rng = np.random.default_rng(77)
    samples = 768
    channels = []
    for channel_index in range(4):
        base = rng.normal(0.0, 200.0, size=samples).astype(np.int64)
        digital = np.clip(base, -1000, 1000)
        channels.append(
            {
                "label": f"EEG{channel_index + 1}",
                "digital": digital.tolist(),
                "sfreq": 128.0,
                "physical_min": -100.0,
                "physical_max": 100.0,
                "digital_min": -32768,
                "digital_max": 32767,
            }
        )
    write_edf(
        drift_root / "raw" / "eeg-fixture" / "1.0.0" / "S001" / "S001R04.edf",
        channels=channels,
        annotations=[(0.6, 0.2, "T1"), (1.2, 0.2, "T2"), (1.8, 0.2, "T1"), (2.4, 0.2, "T2")],
        patient="X X X X",
        recording="Startdate 01-JAN-2026 X X X S001",
    )
    drift_service.record_provenance({"datasetId": "eeg-fixture", "version": "1.0.0"})
    drifted = drift_service.check_retrain_triggers({"jobId": drift_job["id"]})
    drift_report = drifted["report"]
    assert drift_report["triggered"] is True
    assert "new_data" in drift_report["triggers"]
    assert drift_report["newData"]["changedCount"] >= 1
    assert any(path.endswith("S001R04.edf") for path in drift_report["newData"]["changedPaths"])
    assert drift_report["dataDrift"]["executed"] is True
    assert drift_report["dataDrift"]["triggered"] is True
    assert "data_drift" in drift_report["triggers"]
    assert drift_report["autoSubmit"] is False
    assert drift_report["triggerJobId"] is None

    # autoSubmit creates a retraining job from the bound source snapshot using locked holdout.
    auto = drift_service.check_retrain_triggers({"jobId": drift_job["id"], "autoSubmit": True})
    auto_report = auto["report"]
    assert auto_report["triggered"] is True
    assert auto_report["autoSubmit"] is True
    assert auto_report["triggerJobId"]
    retrain_job = drift_manager.get_job(auto_report["triggerJobId"])
    assert retrain_job["status"] == "completed", retrain_job.get("error")
    assert retrain_job["split"]["testSubjects"] == ["S004"]
    assert "S004" not in set(
        retrain_job["split"]["trainSubjects"] + retrain_job["split"]["validationSubjects"]
    )
    assert any(
        event["kind"] == "retrain_trigger" for event in drift_service.ledger.list_events()
    )

    # Adding a new subject file and recording provenance triggers new_data for old job.
    _write_tiny_eeg(drift_root, subjects=("S005",))
    drift_service.record_provenance({"datasetId": "eeg-fixture", "version": "1.0.0"})
    new_data_only = drift_service.check_retrain_triggers({"jobId": drift_job["id"]})
    assert "new_data" in new_data_only["report"]["triggers"]
    assert new_data_only["report"]["newData"]["addedPaths"]
    assert any(path.endswith("S005R04.edf") for path in new_data_only["report"]["newData"]["addedPaths"])

    with pytest.raises(WorkbenchError) as not_found:
        drift_service.check_retrain_triggers({"jobId": "PTJOB-9999"})
    assert not_found.value.code == "JOB_NOT_FOUND"


# ---------------------------------------------------------------------------
# FastAPI wrappers, validation and responses
# ---------------------------------------------------------------------------


def test_automation_api_endpoints_wrappers_and_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_signal_eeg(tmp_path)
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.setenv("MIA_PYTORCH_MODELS_ROOT", str(ROOT / "models"))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "automation-secret-token")
    monkeypatch.setenv("MIA_PYTORCH_WORKBENCH_SYNC", "1")
    headers = {"Authorization": "Bearer automation-secret-token"}

    assert client.get("/api/v1/pytorch/workbench/automation/context").status_code == 401

    context0 = client.get("/api/v1/pytorch/workbench/automation/context", headers=headers)
    assert context0.status_code == 200, context0.text
    body0 = context0.json()
    assert body0["ok"] is True
    assert body0["automation"]["provenance"] == []
    assert body0["context"]["gatePolicy"] == DEFAULT_GATE_POLICY

    provenance = client.post(
        "/api/v1/pytorch/workbench/automation/provenance",
        headers=headers,
        json={"datasetId": "eeg-fixture", "version": "1.0.0"},
    )
    assert provenance.status_code == 200, provenance.text
    provenance_body = provenance.json()
    assert provenance_body["ok"] is True
    assert provenance_body["provenance"]["manifestSha256"]
    assert provenance_body["researchOnly"] is True
    assert provenance_body["formalA1Gate"] == "not_executed"

    holdout = client.post(
        "/api/v1/pytorch/workbench/automation/provenance/holdout",
        headers=headers,
        json={"datasetId": "eeg-fixture", "version": "1.0.0", "holdoutSubjects": ["S004"]},
    )
    assert holdout.status_code == 200, holdout.text
    assert holdout.json()["holdout"]["subjectIds"] == ["S004"]

    verify = client.post(
        "/api/v1/pytorch/workbench/automation/provenance/verify",
        headers=headers,
        json={"datasetId": "eeg-fixture", "version": "1.0.0"},
    )
    assert verify.status_code == 200, verify.text
    assert verify.json()["verified"] is True

    invalid_provenance = client.post(
        "/api/v1/pytorch/workbench/automation/provenance/verify",
        headers=headers,
        json={"datasetId": "missing", "version": "1.0.0"},
    )
    assert invalid_provenance.status_code == 404
    assert invalid_provenance.json()["code"] in {"DATASET_NOT_FOUND", "PROVENANCE_MISSING", "INVALID_DATASET"}

    quality = client.post(
        "/api/v1/pytorch/workbench/automation/quality",
        headers=headers,
        json={"datasetId": "eeg-fixture", "version": "1.0.0", "subjects": ["S001"]},
    )
    assert quality.status_code == 200, quality.text
    quality_body = quality.json()
    assert quality_body["ok"] is True
    assert quality_body["quality"]["reportSha256"] == quality_body["report"]["reportSha256"]
    assert quality_body["channelQuality"]["passed"] is True
    assert quality_body["iqr"]["totalCount"] == 4

    submitted = client.post(
        "/api/v1/pytorch/workbench/training-jobs",
        headers=headers,
        json={
            "modelId": "eegnet",
            "version": "1.0.0",
            "source": _tiny_source(),
            "entryClass": "TinyEEGNet",
            "config": _config(epochs=3, maxEpochsPerRecording=8, maxFilesPerSubject=2),
        },
    )
    assert submitted.status_code == 200, submitted.text
    job = submitted.json()["job"]
    assert job["status"] == "completed", job.get("error")

    invalid_hpo = client.post(
        "/api/v1/pytorch/workbench/automation/hpo",
        headers=headers,
        json={"jobId": job["id"], "parameterSpace": {"badParam": [1, 2]}},
    )
    assert invalid_hpo.status_code == 400
    assert invalid_hpo.json()["code"] == "HPO_CONFIG_INVALID"

    missing_eval_body = client.post(
        "/api/v1/pytorch/workbench/automation/evaluations", headers=headers, json={}
    )
    assert missing_eval_body.status_code == 400
    assert missing_eval_body.json()["code"] == "VALIDATION_ERROR"

    evaluated = client.post(
        "/api/v1/pytorch/workbench/automation/evaluations",
        headers=headers,
        json={"jobId": job["id"], "gatePolicy": PERMISSIVE_POLICY, "operator": "api-reviewer"},
    )
    assert evaluated.status_code == 200, evaluated.text
    eval_body = evaluated.json()
    assert eval_body["ok"] is True
    assert eval_body["evaluation"]["id"] == eval_body["report"]["id"]
    assert eval_body["evaluation"]["gateStatus"] == "passed"
    evaluation_id = eval_body["evaluation"]["id"]

    promoted = client.post(
        "/api/v1/pytorch/workbench/automation/promotions",
        headers=headers,
        json={"evaluationId": evaluation_id, "operator": "api-reviewer", "autoReload": False},
    )
    assert promoted.status_code == 200, promoted.text
    promoted_body = promoted.json()
    assert promoted_body["ok"] is True
    assert promoted_body["promotionId"] == "PTPROM-0001"
    assert promoted_body["deployment"]["pendingReload"] is True
    assert promoted_body["promotion"]["reloadStatus"] == "pending"

    reloaded = client.post(
        "/api/v1/pytorch/workbench/automation/deploy/reload",
        headers=headers,
        json={"operator": "api-reviewer"},
    )
    assert reloaded.status_code == 200, reloaded.text
    reloaded_body = reloaded.json()
    assert reloaded_body["ok"] is True
    assert reloaded_body["reload"]["status"] == "completed"
    assert reloaded_body["deployment"]["pendingReload"] is False

    rollback_missing = client.post(
        "/api/v1/pytorch/workbench/automation/deploy/rollback",
        headers=headers,
        json={"operator": "api-reviewer"},
    )
    assert rollback_missing.status_code == 409
    assert rollback_missing.json()["code"] == "NO_PREVIOUS_CHAMPION"

    triggers = client.post(
        "/api/v1/pytorch/workbench/automation/triggers/check",
        headers=headers,
        json={"jobId": job["id"]},
    )
    assert triggers.status_code == 200, triggers.text
    trigger_body = triggers.json()
    assert trigger_body["ok"] is True
    assert trigger_body["report"]["triggered"] is False
    assert trigger_body["triggers"]["triggered"] is False

    context = client.get("/api/v1/pytorch/workbench/automation/context", headers=headers)
    assert context.status_code == 200, context.text
    context_body = context.json()
    assert context_body["ok"] is True
    assert context_body["automation"]["champion"]["evaluationId"] == evaluation_id
    assert context_body["automation"]["evaluations"][0]["id"] == evaluation_id
    assert context_body["automation"]["triggers"]["jobId"] == job["id"]

    workbench = client.get("/api/v1/pytorch/workbench/context", headers=headers)
    assert workbench.status_code == 200, workbench.text
    workbench_body = workbench.json()
    assert workbench_body["automation"]["champion"]["evaluationId"] == evaluation_id
    assert any(item["id"] == evaluation_id for item in workbench_body["automation"]["evaluations"])
    assert any(item["id"] == evaluation_id for item in workbench_body["evaluations"])


# ---------------------------------------------------------------------------
# Service role isolation for automation endpoints
# ---------------------------------------------------------------------------


def test_automation_service_role_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from backend.server.service_roles import path_role

    assert path_role("/api/v1/pytorch/workbench/automation/context") == "shared"
    assert path_role("/api/v1/pytorch/workbench/automation/provenance/verify") == "shared"
    assert path_role("/api/v1/pytorch/workbench/automation/quality") == "shared"
    assert path_role("/api/v1/pytorch/workbench/automation/hpo") == "training"
    assert path_role("/api/v1/pytorch/workbench/automation/triggers/check") == "training"
    assert path_role("/api/v1/pytorch/workbench/automation/evaluations") == "evaluation"
    assert path_role("/api/v1/pytorch/workbench/automation/promotions") == "evaluation"
    assert path_role("/api/v1/pytorch/workbench/automation/deploy/reload") == "evaluation"
    assert path_role("/api/v1/pytorch/workbench/automation/deploy/rollback") == "evaluation"

    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(tmp_path.parent))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "global-token-auto-123456")
    monkeypatch.setenv("MIA_TRAINING_SERVICE_TOKEN", "training-token-auto-123456")
    monkeypatch.setenv("MIA_EVALUATION_SERVICE_TOKEN", "evaluation-token-auto-123456")
    monkeypatch.setenv("MIA_BACKEND_SERVICE_ROLE", "training")
    global_headers = {"Authorization": "Bearer global-token-auto-123456"}
    training_headers = {"Authorization": "Bearer training-token-auto-123456"}
    evaluation_headers = {"Authorization": "Bearer evaluation-token-auto-123456"}

    # Shared automation context: all configured tokens are accepted by the route.
    assert client.get("/api/v1/pytorch/workbench/automation/context", headers=global_headers).status_code == 200
    assert client.get("/api/v1/pytorch/workbench/automation/context", headers=training_headers).status_code == 200
    assert client.get("/api/v1/pytorch/workbench/automation/context", headers=evaluation_headers).status_code == 200

    # Training role: training token accesses training paths; evaluation token is role-forbidden.
    assert client.post(
        "/api/v1/pytorch/workbench/automation/triggers/check", headers=training_headers, json={}
    ).json()["code"] == "VALIDATION_ERROR"
    forbidden_token = client.post(
        "/api/v1/pytorch/workbench/automation/triggers/check", headers=evaluation_headers, json={}
    )
    assert forbidden_token.status_code == 401
    assert forbidden_token.json()["code"] == "SERVICE_TOKEN_INVALID"
    no_token = client.post("/api/v1/pytorch/workbench/automation/hpo", json={})
    assert no_token.status_code == 401
    assert no_token.json()["code"] == "SERVICE_TOKEN_REQUIRED"
    forbidden_eval = client.post(
        "/api/v1/pytorch/workbench/automation/evaluations", headers=evaluation_headers, json={}
    )
    assert forbidden_eval.status_code == 403
    assert forbidden_eval.json()["code"] == "SERVICE_ROLE_FORBIDDEN"
    assert client.post(
        "/api/v1/pytorch/workbench/automation/evaluations", headers=global_headers, json={}
    ).status_code == 403
    # Global token is not the training-scoped service token.
    assert client.post(
        "/api/v1/pytorch/workbench/automation/hpo", headers=global_headers, json={}
    ).status_code == 401
    assert client.post(
        "/api/v1/pytorch/workbench/automation/hpo", headers=training_headers, json={}
    ).json()["code"] == "HPO_CONFIG_INVALID"

    # Evaluation role: evaluation token accesses evaluation paths, training token is rejected.
    monkeypatch.setenv("MIA_BACKEND_SERVICE_ROLE", "evaluation")
    assert client.post(
        "/api/v1/pytorch/workbench/automation/evaluations", headers=evaluation_headers, json={}
    ).json()["code"] == "VALIDATION_ERROR"
    training_token_on_eval = client.post(
        "/api/v1/pytorch/workbench/automation/evaluations", headers=training_headers, json={}
    )
    assert training_token_on_eval.status_code == 401
    assert training_token_on_eval.json()["code"] == "SERVICE_TOKEN_INVALID"
    assert client.post(
        "/api/v1/pytorch/workbench/automation/promotions", headers=global_headers, json={}
    ).status_code == 401
    forbidden_train = client.post(
        "/api/v1/pytorch/workbench/automation/hpo", headers=evaluation_headers, json={}
    )
    assert forbidden_train.status_code == 403
    assert forbidden_train.json()["code"] == "SERVICE_ROLE_FORBIDDEN"
    forbidden_trigger = client.post(
        "/api/v1/pytorch/workbench/automation/triggers/check", headers=training_headers, json={}
    )
    assert forbidden_trigger.status_code == 403
    assert forbidden_trigger.json()["code"] == "SERVICE_ROLE_FORBIDDEN"
    assert client.get("/api/v1/pytorch/workbench/automation/context", headers=global_headers).status_code == 200
