from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import pytest

from eeg_demo.errors import PipelineError
from eeg_demo.models import load_model_bundle, sha256_file
from eeg_demo.preprocessing import file_sha256
from eeg_demo.training import load_training_records

ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS_DIR = ROOT / "eeg_demo" / "artifacts"
SAMPLE_PATH = ROOT / "eeg_demo" / "samples" / "S030R04.edf"
DATASET_MANIFEST = ROOT / "datasets" / "manifests" / "eegmmidb" / "1.0.0.json"


def _manifest() -> dict:
    return json.loads((ARTIFACTS_DIR / "model_manifest.json").read_text(encoding="utf-8"))


def test_model_manifest_integrity_and_hashes() -> None:
    manifest = _manifest()
    assert manifest["schema_version"] == 1
    assert manifest["artifact_version"] == "0.2.0"
    assert manifest["preprocessing"]["ica"]["component_policy"] == "effective_rank"
    assert manifest["preprocessing"]["ica"]["effective_rank_all16"] == 15
    assert manifest["a1_preregistration_sha256"] == sha256_file(
        ROOT / "eeg_demo" / "A1_PREREGISTRATION.md"
    )
    assert manifest["dataset"]["id"] == "eegmmidb"
    assert manifest["dataset"]["license"] == "ODC-By-1.0"
    assert manifest["dataset"]["runs"] == [4, 8, 12]
    assert len(manifest["training_subjects"]) == 29
    assert manifest["training_subjects"] == sorted(manifest["training_subjects"])
    assert "S030" not in manifest["training_subjects"]
    assert manifest["holdout_subjects"] == ["S030"]
    assert "subject-wise" in manifest["evaluation"]["protocol"].lower()
    assert "S030" in manifest["evaluation"]["protocol"]
    assert len(manifest["files"]) == 90
    assert all(item["run"] in (4, 8, 12) for item in manifest["files"])

    artifacts = {item["role"]: item for item in manifest["artifacts"]}
    assert set(artifacts) == {"psd_ml", "eegnet"}
    for role, entry in artifacts.items():
        path = ARTIFACTS_DIR / entry["path"]
        assert path.is_file()
        assert entry["version"] == "0.2.0"
        assert sha256_file(path) == entry["sha256"]
        assert path.stat().st_size == entry["size_bytes"]
        assert entry["metrics"]["cv"]
        assert entry["metrics"]["holdout"]
        assert role in ("psd_ml", "eegnet")

    bundle = load_model_bundle(ARTIFACTS_DIR)
    assert bundle.manifest_sha256 == sha256_file(ARTIFACTS_DIR / "model_manifest.json")
    assert bundle.psd_model.artifact_sha256 == artifacts["psd_ml"]["sha256"]
    assert bundle.eegnet_model.artifact_sha256 == artifacts["eegnet"]["sha256"]


def test_subject_wise_cv_folds_do_not_leak() -> None:
    evaluation = _manifest()["evaluation"]
    folds = evaluation["folds"]
    assert len(folds) == 5
    training_subjects = set(_manifest()["training_subjects"])
    seen_validation: list[str] = []
    for fold in folds:
        train = set(fold["train_subjects"])
        val = set(fold["val_subjects"])
        assert train and val
        assert train.isdisjoint(val)
        assert train | val == training_subjects
        assert "S030" not in train and "S030" not in val
        assert fold["psd_ml"]["balancedAccuracy"] is not None
        assert fold["eegnet"]["balancedAccuracy"] is not None
        assert fold["csp_lda"]["available"] is True
        seen_validation.extend(sorted(val))
    assert sorted(seen_validation) == sorted(training_subjects)
    assert len(seen_validation) == len(set(seen_validation))
    cv = evaluation["cv_mean_std"]
    for model_name in ("psd_ml", "eegnet", "csp_lda"):
        assert cv[model_name]["balancedAccuracy"]["n"] == 5
        assert cv[model_name]["balancedAccuracy"]["mean"] is not None


def test_model_card_and_attribution_files_exist() -> None:
    card = (ARTIFACTS_DIR / "MODEL_CARD.md").read_text(encoding="utf-8")
    assert "S030" in card and "held out" in card.lower()
    assert "not a clinical" in card.lower()
    assert "run 4/8/12" in card or "runs 4/8/12" in card.lower()
    assert "Artifact version: 0.2.0" in card
    assert "16 channels → 15 components" in card
    assert "un-reviewed research-demo rule" in card
    assert "possible non-motor confounds" in card.lower()
    assert "one-layer linear softmax" in card
    assert "logistic regression" not in card.lower()
    assert "referenced 90 EDF files" in card
    assert "bundles only the single public demo fixture" in card
    assert "ica_mode=none` is review-only" in card
    assert "not evidence of model generalisation" in card
    assert (ROOT / "eeg_demo" / "samples" / "ATTRIBUTION.md").is_file()
    assert (ROOT / "eeg_demo" / "samples" / "LICENSE-ODC-By-1.0.txt").is_file()
    attribution = (ROOT / "eeg_demo" / "samples" / "ATTRIBUTION.md").read_text(encoding="utf-8")
    assert "ODC-By" in attribution
    assert "PhysioNet" in attribution
    assert "demo fixture" in attribution.lower()
    assert "not evidence of model generalisation" in attribution.lower()
    readme = (ROOT / "eeg_demo" / "README.md").read_text(encoding="utf-8")
    assert "EEGMMIDB" in readme
    assert "ODC-By 1.0" in readme
    assert "demo fixture" in readme.lower()
    assert "not evidence of model generalisation" in readme.lower()
    known_issues = (ROOT / "eeg_demo" / "KNOWN_ISSUES.md").read_text(encoding="utf-8")
    assert "issues/1" in known_issues
    assert "not modified" in known_issues.lower()


def test_bundled_sample_matches_dataset_manifest() -> None:
    dataset_manifest = json.loads(DATASET_MANIFEST.read_text(encoding="utf-8"))
    entry = next(item for item in dataset_manifest["entries"] if item["path"] == "S030/S030R04.edf")
    assert file_sha256(SAMPLE_PATH) == entry["source_sha256"]
    assert SAMPLE_PATH.stat().st_size == entry["size_bytes"]
    # Run 6/10/14 files must not have been used for training artifacts.
    used_paths = {item["path"] for item in _manifest()["files"]}
    assert all("R06" not in path and "R10" not in path and "R14" not in path for path in used_paths)


def test_tampered_artifact_is_rejected(tmp_path: Path) -> None:
    copied = tmp_path / "artifacts"
    shutil.copytree(ARTIFACTS_DIR, copied)
    target = copied / "psd_classifier.pt"
    target.write_bytes(target.read_bytes() + b"tamper")
    with pytest.raises(PipelineError) as excinfo:
        load_model_bundle(copied)
    assert excinfo.value.code == "MODEL_ARTIFACT_HASH_MISMATCH"

    # The untouched directory still loads.
    assert load_model_bundle(ARTIFACTS_DIR).psd_model.artifact_sha256


def test_manifest_filtering_and_hash_validation(tmp_path: Path) -> None:
    data_root = tmp_path / "eegmmidb"
    target = data_root / "S030" / "S030R04.edf"
    target.parent.mkdir(parents=True)
    shutil.copy2(SAMPLE_PATH, target)
    good_entry = {
        "license_id": "ODC-By-1.0",
        "path": "S030/S030R04.edf",
        "size_bytes": target.stat().st_size,
        "source_sha256": file_sha256(target),
    }
    run6_entry = {
        "license_id": "ODC-By-1.0",
        "path": "S030/S030R06.edf",
        "size_bytes": 1,
        "source_sha256": "0" * 64,
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(
        json.dumps({"dataset_id": "eegmmidb", "version": "1.0.0", "entries": [good_entry, run6_entry]}),
        encoding="utf-8",
    )
    records, manifest_sha, meta = load_training_records(manifest_path, data_root)
    assert len(records) == 1
    assert records[0].run == 4
    assert records[0].subject == "S030"
    assert manifest_sha == hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    assert meta["runs"] == [4, 8, 12]

    tampered = dict(good_entry)
    tampered["source_sha256"] = "f" * 64
    manifest_path.write_text(
        json.dumps({"dataset_id": "eegmmidb", "version": "1.0.0", "entries": [tampered]}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="MANIFEST_SHA256_MISMATCH"):
        load_training_records(manifest_path, data_root)


def test_docker_cpu_configuration_static_checks() -> None:
    dockerfile = (ROOT / "eeg_demo" / "Dockerfile").read_text(encoding="utf-8")
    compose = (ROOT / "eeg_demo" / "docker-compose.yml").read_text(encoding="utf-8")
    assert "download.pytorch.org/whl/cpu" in dockerfile
    assert "torch" in dockerfile.lower()
    assert "nvidia" not in dockerfile.lower()
    assert "HEALTHCHECK" in dockerfile
    assert "eeg_demo.server:app" in dockerfile
    assert "USER mia" in dockerfile
    assert "nvidia" not in compose.lower()
    assert "deploy:" not in compose
    assert "8000" in compose
    assert "healthcheck:" in compose
    assert "eeg-demo-data" in compose
    assert "dockerfile: eeg_demo/Dockerfile" in compose
