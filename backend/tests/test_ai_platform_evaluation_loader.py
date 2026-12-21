from __future__ import annotations

import copy
import json
import os
from pathlib import Path

import pytest
import torch

from backend.ai_platform.canonical import canonical_hash, canonical_json, sha256_file
from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.loader import (
    MODEL_PACKAGE_MANIFEST_FILENAME,
    load_model_package,
    verify_model_package_files,
)
from backend.tests.evaluation_fixtures import fixture_template_approval, make_model_package


def _write_manifest(package_dir: Path, manifest: dict) -> None:
    (package_dir / MODEL_PACKAGE_MANIFEST_FILENAME).write_bytes(canonical_json(manifest).encode("utf-8"))


def test_load_model_package_success_verifies_template_shapes_and_frozen_state(tmp_path: Path) -> None:
    package = make_model_package(tmp_path / "pkg")
    loaded = load_model_package(
        tmp_path / "pkg",
        template_approval=package["template_approval"],
        template_id="TPL-0001",
        template_version="1.0.0",
        environment=package["environment"],
    )
    assert loaded.template_id == "TPL-0001"
    assert loaded.template_hash == package["template_hash"]
    assert loaded.input_shape == (64, 385)
    assert loaded.n_classes == 4
    assert loaded.weights_sha256 == package["manifest"]["weights_sha256"]
    assert loaded.preprocessing_state["frozen"] is True
    assert loaded.preprocessing_state["fit_scope"] == "train_only"
    # Forward shape is validated on load.
    with torch.no_grad():
        output = loaded.model(torch.zeros(1, 1, 64, 385))
    assert tuple(output.shape) == (1, 4)


def test_loader_rejects_unapproved_template_and_template_mismatch(tmp_path: Path) -> None:
    package = make_model_package(tmp_path / "pkg")
    unapproved = copy.deepcopy(package["template_approval"])
    unapproved["template_id"] = "TPL-9999"
    with pytest.raises(EvaluationError) as rejected:
        load_model_package(tmp_path / "pkg", template_approval=unapproved)
    assert rejected.value.code in {"TEMPLATE_NOT_APPROVED", "TEMPLATE_MISMATCH"}

    wrong_version = copy.deepcopy(package["template_approval"])
    wrong_version["template_version"] = "9.9.9"
    with pytest.raises(EvaluationError) as version_exc:
        load_model_package(tmp_path / "pkg", template_approval=wrong_version, template_version="1.0.0")
    assert version_exc.value.code == "TEMPLATE_MISMATCH"

    wrong_hash = fixture_template_approval(approval_record_id="APR-OTHER")
    wrong_hash["template_sha256"] = "0" * 64
    with pytest.raises(EvaluationError) as hash_exc:
        load_model_package(tmp_path / "pkg", template_approval=wrong_hash)
    assert hash_exc.value.code == "TEMPLATE_MISMATCH"

    manifest_path = tmp_path / "pkg" / MODEL_PACKAGE_MANIFEST_FILENAME
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["template_id"] = "TPL-9999"
    _write_manifest(tmp_path / "pkg", manifest)
    with pytest.raises(EvaluationError) as unknown:
        verify_model_package_files(tmp_path / "pkg", verify_repo_sources=False)
    assert unknown.value.code == "TEMPLATE_NOT_APPROVED"


def test_loader_rejects_tampered_weights_and_preprocessing_state(tmp_path: Path) -> None:
    package = make_model_package(tmp_path / "pkg")
    weights_path = tmp_path / "pkg" / "weights.pt"
    original = weights_path.read_bytes()
    weights_path.write_bytes(original + b"tamper")
    with pytest.raises(EvaluationError) as weights_exc:
        load_model_package(tmp_path / "pkg", template_approval=package["template_approval"])
    assert weights_exc.value.code == "ARTIFACT_HASH_MISMATCH"
    weights_path.write_bytes(original)

    state_path = tmp_path / "pkg" / "preprocessing_state.json"
    state = json.loads(state_path.read_text(encoding="utf-8"))
    state["frozen"] = False
    state_path.write_text(json.dumps(state), encoding="utf-8")
    manifest_path = tmp_path / "pkg" / MODEL_PACKAGE_MANIFEST_FILENAME
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["preprocessing_state_sha256"] = sha256_file(state_path)
    _write_manifest(tmp_path / "pkg", manifest)
    with pytest.raises(EvaluationError) as state_exc:
        load_model_package(tmp_path / "pkg", template_approval=package["template_approval"])
    assert state_exc.value.code == "PREPROCESSING_STATE_MISMATCH"


def test_loader_rejects_path_traversal_and_symlink_escape(tmp_path: Path) -> None:
    package = make_model_package(tmp_path / "pkg")
    manifest_path = tmp_path / "pkg" / MODEL_PACKAGE_MANIFEST_FILENAME
    trail = json.loads(manifest_path.read_text(encoding="utf-8"))
    trail["weights_path"] = "../outside.pt"
    _write_manifest(tmp_path / "pkg", trail)
    with pytest.raises(EvaluationError) as unsafe:
        verify_model_package_files(tmp_path / "pkg", template_approval=package["template_approval"])
    assert unsafe.value.code == "UNSAFE_PATH"

    # Symlink inside the package that points outside must also be rejected.
    package2 = make_model_package(tmp_path / "pkg2")
    outside = tmp_path / "outside.pt"
    outside.write_bytes((tmp_path / "pkg2" / "weights.pt").read_bytes())
    weights = tmp_path / "pkg2" / "weights.pt"
    weights.unlink()
    os.symlink(outside, weights)
    manifest2_path = tmp_path / "pkg2" / MODEL_PACKAGE_MANIFEST_FILENAME
    manifest2 = json.loads(manifest2_path.read_text(encoding="utf-8"))
    manifest2["weights_sha256"] = sha256_file(outside)
    _write_manifest(tmp_path / "pkg2", manifest2)
    with pytest.raises(EvaluationError) as symlink_exc:
        verify_model_package_files(tmp_path / "pkg2", template_approval=package2["template_approval"])
    assert symlink_exc.value.code == "UNSAFE_PATH"


def test_loader_rejects_model_spec_shape_mismatch_and_unsafe_weights_object(tmp_path: Path) -> None:
    package = make_model_package(tmp_path / "pkg")
    spec_path = tmp_path / "pkg" / "model_spec.json"
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    spec["n_classes"] = 3
    spec_path.write_text(json.dumps(spec, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    manifest_path = tmp_path / "pkg" / MODEL_PACKAGE_MANIFEST_FILENAME
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["model_spec_hash"] = canonical_hash(spec)
    _write_manifest(tmp_path / "pkg", manifest)
    with pytest.raises(EvaluationError) as shape_exc:
        load_model_package(tmp_path / "pkg", template_approval=package["template_approval"])
    assert shape_exc.value.code == "MODEL_SPEC_MISMATCH"

    package2 = make_model_package(tmp_path / "pkg2")
    weights_path = tmp_path / "pkg2" / "weights.pt"
    torch.save({"not": ["a", "state", "dict"]}, weights_path)
    manifest2_path = tmp_path / "pkg2" / MODEL_PACKAGE_MANIFEST_FILENAME
    manifest2 = json.loads(manifest2_path.read_text(encoding="utf-8"))
    manifest2["weights_sha256"] = sha256_file(weights_path)
    _write_manifest(tmp_path / "pkg2", manifest2)
    with pytest.raises(EvaluationError) as weights_exc:
        load_model_package(tmp_path / "pkg2", template_approval=package2["template_approval"])
    assert weights_exc.value.code == "MODEL_PACKAGE_INVALID"
