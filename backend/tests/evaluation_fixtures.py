"""Test and calibration fixtures for the MIA Evaluation Center."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Mapping

from backend.ai_platform.canonical import canonical_hash, canonical_json, sha256_file
from backend.ai_platform.evaluation.loader import (
    MODEL_PACKAGE_MANIFEST_FILENAME,
    MODEL_SPEC_FILENAME,
    ROOT,
    compute_source_bundle_hash,
    compute_template_sha256,
)
from backend.ai_platform.paper_exercise import load_record_bundle, validate_committed_exercise


def paper_exercise_records() -> dict[str, Any]:
    return validate_committed_exercise()


def fixture_environment(container_digest: str | None = None) -> dict[str, Any]:
    digest = container_digest or "sha256:" + "1" * 64
    return {
        "container_digest": digest,
        "container_platform": "linux/amd64",
        "environment_lock_hash": canonical_hash(
            {
                "backend/Dockerfile": sha256_file(ROOT / "backend" / "Dockerfile"),
                "backend/requirements-server.txt": sha256_file(ROOT / "backend" / "requirements-server.txt"),
            }
        ),
        "gpu_model": "test-gpu",
        "gpu_compute_capability": "8.9",
        "nvidia_driver_version": "550.54.15",
        "cuda_runtime_version": "12.1",
        "cudnn_version": "9",
        "pytorch_version": "2.4.1",
        "mne_version": "1.13.2",
        "deterministic_algorithms": True,
        "cudnn_deterministic": True,
        "cudnn_benchmark": False,
        "random_seed": 42,
    }


def fixture_template_approval(
    *,
    template_id: str = "TPL-0001",
    template_version: str = "1.0.0",
    approved_by: str = "test-reviewer",
    approval_record_id: str = "APR-TPL-0001",
    timestamp: str = "2026-12-20T00:30:00Z",
    root: Path | str = ROOT,
) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "template_id": template_id,
        "template_version": template_version,
        "template_sha256": compute_template_sha256(root, template_id),
        "approved_by": approved_by,
        "approved_at": timestamp,
        "approval_record_id": approval_record_id,
        "created_at": timestamp,
        "updated_at": timestamp,
    }


def make_model_package(
    package_dir: Path | str,
    *,
    n_classes: int = 4,
    channels: int = 64,
    samples: int = 385,
    seed: int = 42,
    environment: Mapping[str, Any] | None = None,
    root: Path | str = ROOT,
    write: bool = True,
) -> dict[str, Any]:
    """Build a deterministic EEGNet model package fixture.

    The weights are seeded and untrained unless the caller overwrites them;
    this package is intended for contract/loader/integration testing, not as
    model performance evidence.
    """
    import torch

    from backend.ai_platform.evaluation.loader import DEFAULT_TEMPLATE_VERSIONS
    from backend.training.eegnet import build_eegnet

    package_path = Path(package_dir)
    package_path.mkdir(parents=True, exist_ok=True)
    env = dict(environment or fixture_environment())
    template_id = "TPL-0001"
    template_hash = compute_template_sha256(root, template_id)
    source_bundle_hash = compute_source_bundle_hash(root, template_id)
    model_spec = {
        "schema_version": 1,
        "model_spec_id": "EEGNET-0001",
        "architecture": "EEGNet",
        "source_file": "backend/training/eegnet.py",
        "n_classes": int(n_classes),
        "input": {"channels": int(channels), "samples": int(samples)},
        "params": {"F1": 8, "D": 2, "F2": 16, "kernel_length": 64, "dropout": 0.25},
    }
    model_spec_hash = canonical_hash(model_spec)
    preprocessing_state = {
        "schema_version": 1,
        "method": "zscore_per_channel_train_fit",
        "fit_scope": "train_only",
        "frozen": True,
        "channel_count": int(channels),
        "channel_means": [0.0] * int(channels),
        "channel_stds": [1.0] * int(channels),
        "note": "deterministic fixture frozen preprocessing state",
    }
    model_card_stub = {
        "schema_version": 1,
        "notice": "fixture model package；非臨床診斷用途，非模型效能證據",
        "intended_use": "evaluation_center_test",
    }
    package = {
        "schema_version": 1,
        "model_spec_id": model_spec["model_spec_id"],
        "model_spec_hash": model_spec_hash,
        "template_id": template_id,
        "template_hash": template_hash,
        "weights_path": "weights.pt",
        "weights_sha256": "",
        "preprocessing_state_path": "preprocessing_state.json",
        "preprocessing_state_sha256": "",
        "source_bundle_hash": source_bundle_hash,
        "environment_lock_hash": env["environment_lock_hash"],
        "container_digest": env["container_digest"],
        "model_card_stub_path": "model_card_stub.json",
        "created_at": "2026-12-20T01:50:00Z",
    }
    weights_path = package_path / "weights.pt"
    if write:
        with torch.random.fork_rng(devices=[]):
            torch.manual_seed(int(seed))
            model = build_eegnet(
                n_classes=int(n_classes),
                channels=int(channels),
                samples=int(samples),
                config=dict(model_spec["params"]),
            )
            model.eval()
            torch.save(model.state_dict(), weights_path)
        (package_path / MODEL_SPEC_FILENAME).write_text(
            json.dumps(model_spec, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        preprocessing_bytes = (
            json.dumps(preprocessing_state, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        ).encode("utf-8")
        (package_path / "preprocessing_state.json").write_bytes(preprocessing_bytes)
        (package_path / "model_card_stub.json").write_text(
            json.dumps(model_card_stub, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        package["weights_sha256"] = sha256_file(weights_path)
        package["preprocessing_state_sha256"] = sha256_file(package_path / "preprocessing_state.json")
        manifest_path = package_path / MODEL_PACKAGE_MANIFEST_FILENAME
        manifest_path.write_bytes(canonical_json(package).encode("utf-8"))
        manifest_sha = sha256_file(manifest_path)
    else:  # pragma: no cover - write=False not used currently
        manifest_sha = ""
    return {
        "dir": str(package_path),
        "manifest": package,
        "manifest_sha256": manifest_sha,
        "model_spec": model_spec,
        "preprocessing_state": preprocessing_state,
        "template_id": template_id,
        "template_version": DEFAULT_TEMPLATE_VERSIONS[template_id],
        "template_hash": template_hash,
        "source_bundle_hash": source_bundle_hash,
        "environment": env,
        "template_approval": fixture_template_approval(root=root),
    }


def worker_result_for_manifest(
    records: Mapping[str, Any],
    manifest: Mapping[str, Any],
    package: Mapping[str, Any],
    *,
    predictions: list[int] | None = None,
    true_labels: list[int] | None = None,
    subject_ids: list[str] | None = None,
    test_features: list[list[float]] | None = None,
) -> dict[str, Any]:
    labels = list(records["label-spec.json"]["task_labels"])
    test_subjects = list(records["dataset-snapshot.json"]["split_manifest"]["test"])
    if true_labels is None:
        true_labels = [0, 1, 2, 3, 0, 1, 2, 3]
    if predictions is None:
        predictions = list(true_labels)
    if subject_ids is None:
        subject_ids = [test_subjects[index % len(test_subjects)] for index in range(len(true_labels))]
    if test_features is None:
        test_features = [
            [0.1 + index * 0.01, 0.2, 0.3, 0.4] for index in range(len(true_labels))
        ]
    return {
        "labels": labels,
        "true_labels": list(true_labels),
        "predictions": list(predictions),
        "subject_ids": list(subject_ids),
        "n_epochs": len(predictions),
        "test_features": test_features,
        "template_id": manifest["template_id"],
        "template_hash": manifest["template_hash"],
        "preprocessing_state_sha256": manifest["preprocessing_state_sha256"],
        "model_spec_hash": manifest["model_spec_hash"],
        "model_package_manifest_sha256": manifest["model_artifact_sha256"],
        "environment": dict(manifest["environment"]),
        "completed_at": "2026-12-21T01:00:00Z",
    }


def fixture_manifest_request(
    *,
    records: Mapping[str, Any],
    package: Mapping[str, Any],
    model_version_id: str = "MVER-0001",
    purpose: str = "confirmatory",
    approval_id: str | None = "APR-EVAL-TEST-1",
    source_data_root: str = "var/mia-data/raw/eegmmidb/1.0.0",
) -> dict[str, Any]:
    environment = package["environment"]
    return {
        "snapshot": records["dataset-snapshot.json"],
        "snapshot_status": records["dataset-snapshot-status.json"],
        "label_spec": records["label-spec.json"],
        "preprocessing_spec": records["preprocessing-spec.json"],
        "template_id": "TPL-0001",
        "template_version": "1.0.0",
        "model_package_dir": package["dir"],
        "environment": environment,
        "model_version_id": model_version_id,
        "purpose": purpose,
        "approval_id": approval_id if purpose == "confirmatory" else None,
        "training_manifest": {"environment": environment},
        "source_data_root": source_data_root,
        "actor": "test",
    }


def paper_exercise_input_records() -> dict[str, Any]:
    return load_record_bundle()["records"]
