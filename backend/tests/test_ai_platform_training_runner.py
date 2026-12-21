from __future__ import annotations

import copy
import hashlib
import json
import shutil
from pathlib import Path
from typing import Any

import pytest

from backend.ai_platform.canonical import canonical_hash, canonical_json, record_hash, sha256_file
from backend.ai_platform.control_plane import ControlPlane
from backend.ai_platform.errors import PlatformError
from backend.ai_platform.evaluation.loader import (
    validate_frozen_preprocessing_state,
    verify_model_package_files,
)
from backend.ai_platform.domain import validate_model_package_manifest
from backend.ai_platform.snapshots import SnapshotService
from backend.ai_platform.training_runner import prepare_training_data, run_training_job
from backend.tests.evaluation_fixtures import fixture_template_approval
from backend.tests.execution_fixtures import (
    build_governance_workspace,
    cleanup_readonly_tree,
    fixture_environment,
    label_spec_4class_run_conditioned,
    make_fixture_edf_bytes,
    make_fixture_files,
    make_tree_writable,
    model_spec_fixture,
    preprocessing_spec_fixture,
)

SPLIT = {"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]}


def _setup_case(
    tmp_path: Path,
    *,
    files: dict[str, bytes] | None = None,
    label_spec: dict | None = None,
    model_spec: dict | None = None,
    epoch_max: int = 4,
) -> dict[str, Any]:
    workspace, data_root = build_governance_workspace(
        tmp_path,
        files=files or make_fixture_files(("S001", "S002", "S003", "S004"), ("04", "06")),
    )
    cp = ControlPlane(data_root=data_root, workspace_root=workspace)
    service = SnapshotService(workspace_root=workspace, data_root=data_root, control_plane=cp)
    resolved_label = label_spec or label_spec_4class_run_conditioned()
    resolved_model = model_spec or model_spec_fixture(
        channels=2,
        samples=65,
        n_classes=4,
        epochs=1,
        batch_size=8,
        max_epochs_per_recording=epoch_max,
    )
    created = service.create_snapshot(
        dataset_id="eeg-fixture",
        version="1.0.0",
        label_spec=resolved_label,
        preprocessing_spec=preprocessing_spec_fixture(),
        split=SPLIT,
        timestamp="2026-12-21T00:00:00Z",
    )
    snapshot_id = created["snapshot_id"]
    service.materialize(snapshot_id, timestamp="2026-12-21T00:00:01Z")
    manifest = cp.create_execution_manifest(
        snapshot_id=snapshot_id,
        model_spec=resolved_model,
        environment=fixture_environment(),
        timestamp="2026-12-21T00:10:00Z",
    )
    projection = service.build_training_projection(manifest["execution_manifest_id"], timestamp="2026-12-21T00:11:00Z")
    roots = tmp_path / "projection-workspace"
    train_root = roots / "train"
    validation_root = roots / "validation"
    train_root.mkdir(parents=True, exist_ok=True)
    validation_root.mkdir(parents=True, exist_ok=True)
    materialized = service.files_dir(snapshot_id)
    train_ids = set(projection["train_subject_ids"])
    for item in projection["files"]:
        split = "train" if item["subject_id"] in train_ids else "validation"
        destination = (train_root if split == "train" else validation_root) / item["path"]
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(materialized / item["path"], destination)
        destination.chmod(0o644)
    return {
        "service": service,
        "cp": cp,
        "data_root": data_root,
        "snapshot_id": snapshot_id,
        "manifest": manifest,
        "projection": projection,
        "label_spec": resolved_label,
        "preprocessing_spec": preprocessing_spec_fixture(),
        "model_spec": resolved_model,
        "train_root": train_root,
        "validation_root": validation_root,
    }


def _run_case(case: dict[str, Any], output_dir: Path, *, device: str = "cpu", manifest: dict | None = None, model_spec: dict | None = None) -> dict[str, Any]:
    return run_training_job(
        manifest=manifest or case["manifest"],
        projection=case["projection"],
        label_spec=case["label_spec"],
        preprocessing_spec=case["preprocessing_spec"],
        model_spec=model_spec or case["model_spec"],
        train_root=case["train_root"],
        validation_root=case["validation_root"],
        output_dir=output_dir,
        device=device,
        timestamp="2026-12-21T01:00:00Z",
    )


def test_training_runner_run_conditioned_labels_train_only_normalization_and_model_package(tmp_path: Path) -> None:
    case = _setup_case(tmp_path)
    try:
        prepared = prepare_training_data(
            manifest=case["manifest"],
            projection=case["projection"],
            label_spec=case["label_spec"],
            preprocessing_spec=case["preprocessing_spec"],
            model_spec=case["model_spec"],
            train_root=case["train_root"],
            validation_root=case["validation_root"],
        )
        assert prepared["label_counts"]["train"] == {
            "imagine_left_fist": 4,
            "imagine_right_fist": 4,
            "imagine_both_fists": 4,
            "imagine_both_feet": 4,
        }
        # Run-conditioned mapping: T1 on R04 -> left fist, T1 on R06 -> both fists.
        mapping = {
            (meta["run_number"], meta["annotation_code"], meta["mapped_label"])
            for meta in prepared["train_metadata"]
        }
        assert ("04", "T1", "imagine_left_fist") in mapping
        assert ("04", "T2", "imagine_right_fist") in mapping
        assert ("06", "T1", "imagine_both_fists") in mapping
        assert ("06", "T2", "imagine_both_feet") in mapping
        state = prepared["preprocessing_state"]
        assert state["fit_scope"] == "train_only"
        assert state["frozen"] is True
        assert state["method"] == "zscore_per_channel_train_fit"
        assert state["channel_count"] == 2
        assert len(state["channel_means"]) == 2 and len(state["channel_stds"]) == 2
        assert all(value > 0 for value in state["channel_stds"])
        validate_frozen_preprocessing_state(state, case["model_spec"])

        output_dir = tmp_path / "run-output"
        result = _run_case(case, output_dir)
        assert result["ok"] is True
        assert result["test_accessed"] is False
        metrics = result["metrics"]
        assert metrics["scope"] == "train_validation_self_report"
        assert metrics["formal_test_metrics_included"] is False
        assert metrics["test_metrics"] is None
        assert metrics["train_samples"] == 16
        assert metrics["validation_samples"] == 8
        assert metrics["label_counts"]["train"] == prepared["label_counts"]["train"]
        assert 0.0 <= metrics["validation_accuracy"] <= 1.0
        for filename in (
            "fold-0.pt",
            "metrics.json",
            "training.log",
            "preprocessing_state.json",
            "model_spec.json",
            "model_card_stub.json",
            "weights.pt",
            "model_package_manifest.json",
            "environment.json",
        ):
            assert (output_dir / filename).is_file(), filename
        package_path = output_dir / "model_package_manifest.json"
        package = json.loads(package_path.read_text(encoding="utf-8"))
        validate_model_package_manifest(package, environment=case["manifest"]["environment"])
        assert package["weights_sha256"] == sha256_file(output_dir / "weights.pt")
        assert package["preprocessing_state_sha256"] == sha256_file(output_dir / "preprocessing_state.json")
        assert package["model_spec_hash"] == canonical_hash(case["model_spec"])
        assert sha256_file(output_dir / "model_spec.json") == result["files"]["model_spec"]["sha256"]
        # The model package must be verifiable by the Evaluation Center loader.
        verified = verify_model_package_files(
            output_dir,
            template_approval=fixture_template_approval(),
            environment=case["manifest"]["environment"],
        )
        assert verified["package"]["model_spec_id"] == case["model_spec"]["model_spec_id"]
        assert verified["weights_sha256"] == package["weights_sha256"]
        assert "formal_test_metrics_included" in (output_dir / "metrics.json").read_text(encoding="utf-8")
        assert "test_metrics\":null" in canonical_json(metrics)
    finally:
        cleanup_readonly_tree(Path(case["data_root"]) / "ai-platform")
        case["service"].close()


def test_training_runner_normalization_statistics_do_not_depend_on_validation_split(tmp_path: Path) -> None:
    files_a = make_fixture_files(("S001", "S002", "S003", "S004"), ("04", "06"))
    files_b = dict(files_a)
    # Same train files, different validation (S003) content.
    for run in ("04", "06"):
        files_b[f"S003/S003R{run}.edf"] = make_fixture_edf_bytes(9000 + int(run))
    case_a = _setup_case(tmp_path / "a", files=files_a)
    case_b = _setup_case(tmp_path / "b", files=files_b)
    try:
        prep_a = prepare_training_data(
            manifest=case_a["manifest"],
            projection=case_a["projection"],
            label_spec=case_a["label_spec"],
            preprocessing_spec=case_a["preprocessing_spec"],
            model_spec=case_a["model_spec"],
            train_root=case_a["train_root"],
            validation_root=case_a["validation_root"],
        )
        prep_b = prepare_training_data(
            manifest=case_b["manifest"],
            projection=case_b["projection"],
            label_spec=case_b["label_spec"],
            preprocessing_spec=case_b["preprocessing_spec"],
            model_spec=case_b["model_spec"],
            train_root=case_b["train_root"],
            validation_root=case_b["validation_root"],
        )
        assert prep_a["preprocessing_state"]["channel_means"] == pytest.approx(
            prep_b["preprocessing_state"]["channel_means"], abs=1e-12
        )
        assert prep_a["preprocessing_state"]["channel_stds"] == pytest.approx(
            prep_b["preprocessing_state"]["channel_stds"], abs=1e-12
        )
        assert prep_a["preprocessing_state"]["fit_scope"] == "train_only"
        # Normalized train data has zero-ish channel mean / unit-ish std by construction.
        assert float(prep_a["train_data"].mean(axis=(0, 2)).max()) == pytest.approx(0.0, abs=1e-5)
    finally:
        for case in (case_a, case_b):
            cleanup_readonly_tree(Path(case["data_root"]) / "ai-platform")
            case["service"].close()


def test_training_runner_rejects_test_access_hash_mismatch_and_invalid_manifest(tmp_path: Path) -> None:
    case = _setup_case(tmp_path)
    try:
        output_dir = tmp_path / "rejected-output"
        # Inject a test-split file into the train mount -> access denied.
        extra = case["train_root"] / "SUBJ-0004" / "S004R04.edf"
        extra.parent.mkdir(parents=True, exist_ok=True)
        extra.write_bytes((Path(case["train_root"]) / case["projection"]["files"][0]["path"]).read_bytes())
        with pytest.raises(PlatformError) as extra_exc:
            _run_case(case, output_dir)
        assert extra_exc.value.code == "TRAINING_ACCESS_DENIED"
        assert not (output_dir / "model_package_manifest.json").exists()
        extra.unlink()

        # Symlink in a mounted training directory is rejected.
        first_path = case["train_root"] / case["projection"]["files"][0]["path"]
        backup = first_path.read_bytes()
        first_path.unlink()
        first_path.symlink_to(case["validation_root"] / case["projection"]["files"][-1]["path"])
        with pytest.raises(PlatformError) as symlink_exc:
            _run_case(case, output_dir)
        assert symlink_exc.value.code == "TRAINING_ACCESS_DENIED"
        first_path.unlink()
        first_path.write_bytes(backup)

        # Tampered data content size/hash rejected.
        first_path.write_bytes(first_path.read_bytes()[:-1] + bytes([first_path.read_bytes()[-1] ^ 0x7F]))
        with pytest.raises(PlatformError) as tamper_exc:
            _run_case(case, output_dir)
        assert tamper_exc.value.code == "TRAINING_DATA_HASH_MISMATCH"
        first_path.write_bytes(backup)

        # Manifest with a recomputed hash but wrong model spec hash is rejected.
        bad_manifest = copy.deepcopy(case["manifest"])
        bad_manifest["model_spec_hash"] = "0" * 64
        bad_manifest["execution_manifest_hash"] = record_hash(bad_manifest, "execution_manifest_hash")
        with pytest.raises(PlatformError) as hash_exc:
            _run_case(case, output_dir, manifest=bad_manifest)
        assert hash_exc.value.code == "MODEL_SPEC_HASH_MISMATCH"

        # Environment mismatch with preprocessing MNE version.
        env_manifest = copy.deepcopy(case["manifest"])
        env_manifest["environment"]["mne_version"] = "0.0.0"
        env_manifest["execution_manifest_hash"] = record_hash(env_manifest, "execution_manifest_hash")
        with pytest.raises(PlatformError) as env_exc:
            _run_case(case, output_dir, manifest=env_manifest)
        assert env_exc.value.code == "ENVIRONMENT_SPEC_MISMATCH"

        # Projection containing a test subject / unsafe path is rejected.
        bad_projection = copy.deepcopy(case["projection"])
        bad_projection["files"][0]["subject_id"] = "eeg-fixture:SUBJ-0004"
        bad_projection["projection_hash"] = record_hash(bad_projection, "projection_hash")
        with pytest.raises(PlatformError) as proj_exc:
            run_training_job(
                manifest=case["manifest"],
                projection=bad_projection,
                label_spec=case["label_spec"],
                preprocessing_spec=case["preprocessing_spec"],
                model_spec=case["model_spec"],
                train_root=case["train_root"],
                validation_root=case["validation_root"],
                output_dir=output_dir,
                device="cpu",
                timestamp="2026-12-21T01:00:00Z",
            )
        assert proj_exc.value.code == "TRAINING_ACCESS_DENIED"
        assert not (output_dir / "model_package_manifest.json").exists()
    finally:
        cleanup_readonly_tree(Path(case["data_root"]) / "ai-platform")
        case["service"].close()
