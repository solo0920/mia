from __future__ import annotations

import copy
from pathlib import Path

import pytest

from backend.ai_platform.canonical import record_hash
from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.policy import load_tolerance_policy
from backend.ai_platform.evaluation.service import EvaluationService
from backend.tests.evaluation_fixtures import (
    fixture_manifest_request,
    make_model_package,
    paper_exercise_records,
    worker_result_for_manifest,
)

POLICY_PATH = Path("backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json")


def _setup(tmp_path: Path):
    records = paper_exercise_records()
    package = make_model_package(tmp_path / "package")
    policy = load_tolerance_policy(POLICY_PATH)
    holder: dict[str, object] = {}

    def fake_runner(*, manifest, model_package_dir, test_snapshot_dir, output_dir, context, device=None):
        result = worker_result_for_manifest(records, manifest, package)
        metadata = {
            "image_digest": manifest["environment"]["container_digest"],
            "network_policy": "deny_all",
            "read_only_rootfs": True,
            "user": "10001:10001",
            "resource_limits": manifest["resource_limits"],
            "mounts": [],
            "exit_code": 0,
        }
        return result, metadata

    service = EvaluationService(store_path=tmp_path / "control-plane.sqlite3", sandbox_runner=fake_runner)
    service.approve_template(
        template_id="TPL-0001",
        template_version="1.0.0",
        approved_by="reviewer",
        approval_record_id="APR-TPL-0001",
        timestamp="2026-12-21T00:00:00Z",
        actor="test",
    )
    return records, package, policy, service


def _create_and_run(service, records, package, policy, *, approval_id: str, purpose: str = "confirmatory", training_manifest=None, training_self_report=None):
    request = fixture_manifest_request(
        records=records,
        package=package,
        purpose=purpose,
        approval_id=approval_id,
    )
    request["training_manifest"] = training_manifest or {"environment": package["environment"]}
    manifest = service.create_manifest(**request)
    result = service.run_manifest(
        manifest["evaluation_manifest_id"],
        tolerance_policy=policy,
        training_manifest=request["training_manifest"],
        training_self_report=training_self_report,
        operator="test-runner",
        timestamp="2026-12-21T01:00:00Z",
    )
    return manifest, result


def test_candidate_created_only_for_complete_report_with_usage_and_audited(tmp_path: Path) -> None:
    records, package, policy, service = _setup(tmp_path)
    manifest, result = _create_and_run(service, records, package, policy, approval_id="APR-EVAL-C1")
    assert result["status"] == "complete"
    candidate = service.create_candidate(
        result["evaluation_id"],
        source_run_id="RUN-0002",
        artifact_id="ART-0004",
        model_id="MODEL-0001",
        version="v1",
        timestamp="2026-12-21T02:00:00Z",
        actor="test-reviewer",
    )
    assert candidate["model_version_id"] == "MVER-0001"
    assert candidate["status"] == "candidate"
    assert candidate["human_review_status"] == "pending"
    assert candidate["source_run_id"] == "RUN-0002"
    assert candidate["artifact_id"] == "ART-0004"
    assert candidate["artifact_sha256"] == manifest["model_artifact_sha256"]
    assert candidate["dataset_snapshot_id"] == manifest["dataset_snapshot_id"]
    assert candidate["evaluation_report_id"] == result["evaluation_id"]
    assert service.candidates.get_candidate("MVER-0001") == candidate
    events = [entry["event_type"] for entry in service.store.verify_audit_chain()]
    assert "model_version_candidate_created" in events
    created_entry = next(e for e in service.store.verify_audit_chain() if e["event_type"] == "model_version_candidate_created")
    assert created_entry["subject_ref"] == "MVER-0001"
    assert created_entry["actor"] == "test-reviewer"
    assert created_entry["payload"]["human_review_status"] == "pending"
    service.close()


def test_candidate_rejects_warning_environment_mismatch_failed_and_missing_usage(tmp_path: Path) -> None:
    records, package, policy, service = _setup(tmp_path)
    independent_pred = [0, 1, 2, 3, 0, 1, 2, 3]
    mismatched = list(independent_pred)
    mismatched[0] = 2
    # reproducibility_warning
    _, warning_result = _create_and_run(
        service,
        records,
        package,
        policy,
        approval_id="APR-EVAL-C2",
        training_self_report={"predictions": mismatched},
    )
    assert warning_result["status"] == "reproducibility_warning"
    with pytest.raises(EvaluationError) as warning_exc:
        service.create_candidate(warning_result["evaluation_id"], source_run_id="RUN-0002", artifact_id="ART-0004")
    assert warning_exc.value.code == "EVALUATION_NOT_COMPLETE"

    # environment_mismatch
    other_env = dict(package["environment"], gpu_model="different-gpu")
    _, env_result = _create_and_run(
        service,
        records,
        package,
        policy,
        approval_id="APR-EVAL-C3",
        training_manifest={"environment": other_env},
    )
    assert env_result["status"] == "environment_mismatch"
    with pytest.raises(EvaluationError) as env_exc:
        service.create_candidate(env_result["evaluation_id"], source_run_id="RUN-0002", artifact_id="ART-0004")
    assert env_exc.value.code == "EVALUATION_NOT_COMPLETE"

    # failed report is rejected before candidate creation
    complete_report = service.get_report(warning_result["evaluation_id"])
    failed_report = copy.deepcopy(complete_report)
    failed_report["status"] = "failed"
    failed_report["evaluation_report_hash"] = record_hash(failed_report, "evaluation_report_hash")
    with pytest.raises(EvaluationError) as failed_exc:
        service.candidates.create_candidate(
            report=failed_report,
            manifest=service.get_manifest(warning_result["evaluation_manifest_id"]),
            usage=service.get_usage(warning_result["evaluation_id"]),
            source_run_id="RUN-0002",
            artifact_id="ART-0004",
        )
    assert failed_exc.value.code == "EVALUATION_NOT_COMPLETE"

    # missing usage: a stored complete report with no ledger entry
    _, complete_result = _create_and_run(service, records, package, policy, approval_id="APR-EVAL-C4")
    orphan_report = copy.deepcopy(complete_result["report"])
    orphan_report["evaluation_id"] = "EVAL-0099"
    orphan_report["evaluation_report_hash"] = record_hash(orphan_report, "evaluation_report_hash")
    service.store.store_report(orphan_report)
    with pytest.raises(EvaluationError) as usage_exc:
        service.create_candidate("EVAL-0099", source_run_id="RUN-0002", artifact_id="ART-0004")
    assert usage_exc.value.code == "EVALUATION_NOT_COMPLETE"
    assert service.store.list_candidates() == []
    service.close()
