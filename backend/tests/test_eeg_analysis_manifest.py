from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import pytest

from backend.eeg_analysis.errors import EegAnalysisError
from backend.eeg_analysis.manifest import (
    annotation_summary,
    audit_payload,
    build_artifact_entry,
    build_run_manifest,
    collect_environment,
    local_classification,
    manifest_sha256,
    resolve_input_provenance,
    sanitize_error,
    sanitize_text,
    validate_environment,
    validate_run_manifest,
)
from backend.eeg_analysis.recipe import OPERATOR_CATALOG_VERSION, recipe_sha256
from backend.governance import GovernanceService
from backend.governance.checksum import sha256_file

ROOT = Path(__file__).resolve().parents[2]


def env(app_version="0.2.4"):
    return {
        "python": "3.11.18",
        "mne": "1.13.2",
        "numpy": "2.4.6",
        "scipy": "1.17.1",
        "matplotlib": "3.11.2",
        "platform": "macOS-test",
        "app_version": app_version,
    }


def recipe_for(sha: str, **extra):
    return {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": sha, "format": "EDF", **extra},
        "excluded_channels": ["Cz"],
        "steps": [
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []},
            },
            {"id": "step-2", "op": "average_reference", "op_version": "1", "params": {}},
        ],
    }


class FakeAnnotations:
    onset = [1.0, 2.5]
    duration = [0.0, 0.25]
    description = ["blink", "marker"]


def test_manifest_build_and_validate_complete_contract(tmp_path: Path):
    source = tmp_path / "sample.edf"
    source.write_bytes(b"source-data")
    source_sha = hashlib.sha256(b"source-data").hexdigest()
    provenance = resolve_input_provenance(
        {"sha256": source_sha, "format": "EDF"},
        file_path=source,
    )
    artifact_path = tmp_path / "derived.fif"
    artifact_path.write_bytes(b"derived-bytes")
    artifact = build_artifact_entry(
        role="derived_fif",
        relative_path="derived.fif",
        fmt="FIF",
        path=artifact_path,
    )
    built = build_run_manifest(
        run_id="run-1",
        job_id="job-1",
        recipe=recipe_for(source_sha),
        provenance=provenance,
        environment=env(),
        annotations=FakeAnnotations(),
        artifacts=[artifact],
        channels={
            "participating": ["Fz", "Pz"],
            "excluded": ["Cz"],
            "ignored": ["Stim"],
        },
        steps=[
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []},
                "resolved_params": {"filter_length": "4.5s", "phase": "zero"},
                "duration_ms": 12.5,
                "warnings": [],
            },
            {
                "id": "step-2",
                "op": "average_reference",
                "op_version": "1",
                "params": {},
                "resolved_params": {"method": "average"},
                "duration_ms": 3.0,
                "warnings": [],
                "participating": ["Fz", "Pz"],
                "excluded": ["Cz"],
                "ignored": ["Stim"],
            },
        ],
        metrics={
            "samples": 1000,
            "channels": 4,
            "sfreq": 256.0,
            "duration_seconds": 3.90625,
            "processing_seconds": 0.0155,
        },
    )
    validated = validate_run_manifest(built)
    assert validated["schema_version"] == 1
    assert validated["recipe_sha256"] == recipe_sha256(recipe_for(source_sha))
    assert validated["environment"]["mne"] == "1.13.2"
    assert validated["artifacts"][0]["sha256"] == hashlib.sha256(b"derived-bytes").hexdigest()
    assert validated["annotations_summary"]["count"] == 2
    assert "blink" not in json.dumps(validated)
    assert len(manifest_sha256(validated)) == 64
    assert validated["channels"]["participating"] == ["Fz", "Pz"]

    # Required field missing rejected
    broken = json.loads(json.dumps(validated))
    del broken["environment"]["mne"]
    with pytest.raises(EegAnalysisError) as exc:
        validate_run_manifest(broken)
    assert exc.value.code in ("ENVIRONMENT_MISSING", "INVALID_MANIFEST")


def test_environment_capture_and_missing_or_old_versions_rejected(monkeypatch):
    captured = collect_environment("1.2.3")
    assert captured["python"]
    assert captured["mne"]
    assert captured["numpy"]
    assert captured["scipy"]
    assert captured["matplotlib"]
    assert captured["app_version"] == "1.2.3"
    validate_environment(captured)

    missing = env()
    del missing["scipy"]
    with pytest.raises(EegAnalysisError) as exc:
        validate_environment(missing)
    assert exc.value.code == "ENVIRONMENT_MISSING"

    old_mne = env()
    old_mne["mne"] = "1.5.9"
    with pytest.raises(EegAnalysisError) as exc:
        validate_environment(old_mne)
    assert exc.value.code == "UNSUPPORTED_ENVIRONMENT"

    old_numpy = env()
    old_numpy["numpy"] = "1.23.5"
    with pytest.raises(EegAnalysisError) as exc:
        validate_environment(old_numpy)
    assert exc.value.code == "UNSUPPORTED_ENVIRONMENT"

    no_app = env(app_version="")
    with pytest.raises(EegAnalysisError) as exc:
        validate_environment(no_app)
    assert exc.value.code == "ENVIRONMENT_MISSING"


def test_annotation_summary_normalizes_and_hashes_without_free_text():
    summary1 = annotation_summary(FakeAnnotations())
    class Decomposed:
        onset = [1.0, 2.5]
        duration = [0.0, 0.25]
        description = ["blink", "marker"]
    summary2 = annotation_summary(Decomposed())
    assert summary1 == summary2
    assert summary1["count"] == 2
    assert len(summary1["sha256"]) == 64
    assert "blink" not in json.dumps(summary1)
    empty = annotation_summary(None)
    assert empty["count"] == 0
    assert len(empty["sha256"]) == 64


def test_manifest_hash_changes_with_recipe_and_artifact_hash(tmp_path: Path):
    source = tmp_path / "a.edf"
    source.write_bytes(b"abc")
    sha = hashlib.sha256(b"abc").hexdigest()
    prov = resolve_input_provenance({"sha256": sha, "format": "EDF"}, file_path=source)
    artifact_file = tmp_path / "d.fif"
    artifact_file.write_bytes(b"one")
    base = build_run_manifest(
        run_id="r1",
        job_id="j1",
        recipe=recipe_for(sha),
        provenance=prov,
        environment=env(),
        artifacts=[
            build_artifact_entry(
                role="derived_fif", relative_path="d.fif", fmt="FIF", path=artifact_file
            )
        ],
    )
    sha_base = manifest_sha256(base)
    other_recipe = recipe_for(sha)
    other_recipe["steps"][0]["params"]["low_pass_hz"] = 30.0
    changed = build_run_manifest(
        run_id="r1",
        job_id="j1",
        recipe=other_recipe,
        provenance=prov,
        environment=env(),
        artifacts=base["artifacts"],
    )
    assert manifest_sha256(changed) != sha_base
    assert changed["recipe_sha256"] != base["recipe_sha256"]

    artifact_file.write_bytes(b"two")
    changed_artifact = build_run_manifest(
        run_id="r1",
        job_id="j1",
        recipe=recipe_for(sha),
        provenance=prov,
        environment=env(),
        artifacts=[
            build_artifact_entry(
                role="derived_fif", relative_path="d.fif", fmt="FIF", path=artifact_file
            )
        ],
    )
    assert changed_artifact["artifacts"][0]["sha256"] != base["artifacts"][0]["sha256"]


def test_local_file_provenance_defaults_most_restrictive_classification(tmp_path: Path):
    source = tmp_path / "private.edf"
    source.write_bytes(b"local-eeg")
    sha = hashlib.sha256(b"local-eeg").hexdigest()
    provenance = resolve_input_provenance(
        {"sha256": sha, "format": "EDF"},
        file_path=source,
    )
    classification = provenance["classification"]
    assert classification == local_classification()
    assert classification["source_trust"] == "source_unverified"
    assert classification["privacy_classification"] == "source_unverified"
    assert classification["distribution"] == "local_only"
    assert classification["approved_for"] is None
    assert classification["remote_transfer_allowed"] is False
    assert classification["redistribution_allowed"] is False
    assert classification["license_id"] is None
    assert str(tmp_path) not in json.dumps(provenance)

    artifact_file = tmp_path / "local-derived.fif"
    artifact_file.write_bytes(b"derived")
    built = build_run_manifest(
        run_id="r-local",
        job_id="j-local",
        recipe=recipe_for(sha),
        provenance=provenance,
        environment=env(),
        artifacts=[
            build_artifact_entry(
                role="derived_fif", relative_path="local-derived.fif", fmt="FIF", path=artifact_file
            )
        ],
    )
    assert built["input"]["classification"]["source_trust"] == "source_unverified"
    assert built["classification"]["distribution"] == "local_only"

    with pytest.raises(EegAnalysisError) as exc:
        resolve_input_provenance(
            {"sha256": "0" * 64, "format": "EDF"}, file_path=source
        )
    assert exc.value.code == "INPUT_SHA256_MISMATCH"


def test_governance_provenance_verifies_gate_hash_and_inherits_classification(tmp_path: Path):
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    data_root = tmp_path / "data"
    service = GovernanceService(workspace, data_root)
    service.materialize("t0-synthetic-demo", "1.0.0")
    rel_path = "eeg/synthetic_t0.edf"
    file_path = service.storage.raw_dir("t0-synthetic-demo", "1.0.0") / rel_path
    sha = sha256_file(file_path)
    input_spec = {
        "sha256": sha,
        "format": "EDF",
        "kind": "governance-dataset",
        "dataset_id": "t0-synthetic-demo",
        "dataset_version": "1.0.0",
        "relative_path": rel_path,
    }
    provenance = resolve_input_provenance(
        input_spec,
        file_path=file_path,
        workspace_root=workspace,
        data_root=data_root,
    )
    classification = provenance["classification"]
    assert provenance["kind"] == "governance-dataset"
    assert provenance["dataset_id"] == "t0-synthetic-demo"
    assert len(provenance["manifest_sha256"]) == 64
    assert len(provenance["approval_sha256"]) == 64
    assert provenance["license_id"] == "CC0-1.0"
    assert classification["source_trust"] == "governance_verified"
    assert classification["privacy_classification"] == "T0"
    assert classification["license_id"] == "CC0-1.0"
    assert classification["approved_for"]["training"] is True
    # Derived output never becomes remotely transferable or redistributable.
    assert classification["remote_transfer_allowed"] is False
    assert classification["redistribution_allowed"] is False
    assert classification["distribution"] == "local_only"

    artifact_file = tmp_path / "gov-derived.fif"
    artifact_file.write_bytes(b"derived-gov")
    built = build_run_manifest(
        run_id="r-gov",
        job_id="j-gov",
        recipe=recipe_for(sha, kind="governance-dataset", dataset_id="t0-synthetic-demo", dataset_version="1.0.0", relative_path=rel_path),
        provenance=provenance,
        environment=env(),
        artifacts=[
            build_artifact_entry(
                role="derived_fif", relative_path="gov-derived.fif", fmt="FIF", path=artifact_file
            )
        ],
    )
    assert built["input"]["classification"]["license_id"] == "CC0-1.0"
    assert built["input"]["manifest_sha256"] == provenance["manifest_sha256"]


def test_governance_failure_rejected_and_no_staging_created(tmp_path: Path):
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    data_root = tmp_path / "data"
    # approval missing -> gate denied
    (workspace / "datasets" / "approvals" / "t0-synthetic-demo" / "1.0.0.json").unlink()
    file_path = tmp_path / "dummy.edf"
    file_path.write_bytes(b"dummy")
    sha = hashlib.sha256(b"dummy").hexdigest()
    input_spec = {
        "sha256": sha,
        "format": "EDF",
        "kind": "governance-dataset",
        "dataset_id": "t0-synthetic-demo",
        "dataset_version": "1.0.0",
        "relative_path": "eeg/synthetic_t0.edf",
    }
    with pytest.raises(EegAnalysisError) as exc:
        resolve_input_provenance(
            input_spec,
            file_path=file_path,
            workspace_root=workspace,
            data_root=data_root,
        )
    assert exc.value.code in ("GATE_DENIED", "PROVENANCE_MISMATCH", "CHECKSUM_MISMATCH")
    assert not (data_root / "eeg-analysis" / "staging").exists()


def test_governance_source_classification_not_relaxed(tmp_path: Path):
    # Direct inheritance checks: a source with local_only / restrictive policy
    # must not be relaxed by analysis output construction.
    workspace = tmp_path / "workspace"
    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    data_root = tmp_path / "data"
    service = GovernanceService(workspace, data_root)
    service.materialize("t0-synthetic-demo", "1.0.0")
    rel_path = "eeg/synthetic_t0.edf"
    file_path = service.storage.raw_dir("t0-synthetic-demo", "1.0.0") / rel_path
    sha = sha256_file(file_path)
    provenance = resolve_input_provenance(
        {
            "sha256": sha,
            "format": "EDF",
            "kind": "governance-dataset",
            "dataset_id": "t0-synthetic-demo",
            "dataset_version": "1.0.0",
            "relative_path": rel_path,
        },
        file_path=file_path,
        workspace_root=workspace,
        data_root=data_root,
    )
    assert provenance["classification"]["source_trust"] == "governance_verified"
    assert provenance["classification"]["privacy_classification"] == "T0"
    # Approval flags inherited exactly from approval, never elevated.
    assert provenance["classification"]["approved_for"]["remote_transfer"] is False
    assert provenance["classification"]["remote_transfer_allowed"] is False


def test_redaction_audit_payload_and_errors_have_no_sensitive_data():
    payload = audit_payload(
        job_id="job-1",
        run_id="run-1",
        recipe_sha256_value="a" * 64,
        input_sha256="b" * 64,
        status="completed",
        reason=None,
        duration_ms=12.3,
        manifest_sha256_value="c" * 64,
        artifacts=[{"role": "derived_fif", "size_bytes": 10, "sha256": "d" * 64, "path": "/secret/path"}],
    )
    serialized = json.dumps(payload)
    assert "/secret/path" not in serialized
    assert "annotation" not in serialized

    message = sanitize_text("failed reading /Users/alice/private.edf token=SECRET123\nTraceback line")
    assert "/Users/alice" not in message
    assert "SECRET123" not in message
    assert "Traceback" not in message

    err = sanitize_error(EegAnalysisError("INPUT_CHANGED_DURING_RUN", "changed /Users/alice/data.edf token=xyz"))
    assert err["code"] == "INPUT_CHANGED_DURING_RUN"
    assert "/Users/alice" not in err["message"]
    assert "xyz" not in err["message"]
