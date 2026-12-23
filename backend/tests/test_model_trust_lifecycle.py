from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.model_trust import (
    ModelLifecycleStore,
    ModelTrustError,
    ModelTrustReportStore,
)
from backend.model_trust.governance import ModelCardStore
from backend.server.app import app

client = TestClient(app)

SHA_A = "a" * 64
SHA_B = "b" * 64
SHA_C = "c" * 64
SHA_D = "d" * 64


def _job(job_id: str = "PTJOB-0001", **overrides):
    job = {
        "id": job_id,
        "modelId": "eegnet",
        "modelName": "EEGNet",
        "version": "0.4.0-life",
        "status": "completed",
        "sourceSha256": SHA_A,
        "checkpointSha256": SHA_B,
        "contractSha256": SHA_C,
        "statsSha256": SHA_D,
        "contractStatus": "contract_bound",
        "split": {"trainSubjects": ["S001"], "validationSubjects": ["S002"], "testSubjects": ["S003"]},
    }
    job.update(overrides)
    return job


def _evaluation(evaluation_id: str = "PTEVAL-0001", job_id: str = "PTJOB-0001", **overrides):
    evaluation = {
        "id": evaluation_id,
        "jobId": job_id,
        "status": "completed",
        "sourceSha256": SHA_A,
        "checkpointSha256": SHA_B,
        "contractSha256": SHA_C,
        "statsSha256": SHA_D,
        "datasetId": "eegmmidb",
        "datasetVersion": "1.0.0",
        "split": "test",
        "balancedAccuracy": 0.8,
        "accuracy": 0.82,
        "macroF1": 0.8,
        "cohenKappa": 0.5,
        "a1Eligible": True,
        "environment": {"python": "3.11"},
    }
    evaluation.update(overrides)
    return evaluation


def _passed_gate_report():
    return {
        "overall": {"status": "passed", "reason": None},
        "contract_sha256": SHA_C,
        "checkpoint_sha256": SHA_B,
        "report_scope": "formal",
        "threshold_status": "confirmed",
    }


def test_lifecycle_store_transitions_gate_and_immutability(tmp_path: Path):
    store = ModelLifecycleStore(tmp_path)
    candidate = store.create_candidate(
        job=_job(),
        evaluation=_evaluation(),
        intended_use="研究用途模型驗證；非臨床診斷",
        actor="analyst",
        reason="建立候選",
    )
    assert candidate["model_version_id"] == "PTMVER-0001"
    assert candidate["status"] == "candidate"
    assert candidate["revision"] == 1
    assert candidate["gate_status"] == "not_executed"
    assert candidate["history"][0]["status"] == "candidate"
    assert candidate["non_clinical_disclaimer"] == "研究用途，非臨床診斷"
    assert len(candidate["snapshot_sha256"]) == 64
    cards = ModelCardStore(tmp_path).list_cards()
    assert any(card["model_card_sha256"] == candidate["model_card_sha256"] for card in cards)

    with pytest.raises(ModelTrustError) as duplicate:
        store.create_candidate(
            job=_job(),
            evaluation=_evaluation(),
            intended_use="研究用途模型驗證；非臨床診斷",
        )
    assert duplicate.value.code == "MODEL_VERSION_EXISTS"

    reviewed = store.transition(
        "PTMVER-0001",
        to_status="reviewed",
        actor="reviewer",
        reason="已人工檢視報告",
    )
    assert reviewed["status"] == "reviewed"
    assert reviewed["revision"] == 2
    assert len(reviewed["history"]) == 2
    with pytest.raises(ModelTrustError) as bad_transition:
        store.transition(
            "PTMVER-0001",
            to_status="promoted",
            actor="approver",
            reason="嘗試跳過 Gate",
        )
    assert bad_transition.value.code == "GATE_NOT_PASSED"
    with pytest.raises(ModelTrustError) as backward:
        store.transition(
            "PTMVER-0001",
            to_status="candidate",
            actor="reviewer",
            reason="退回",
        )
    assert backward.value.code == "INVALID_LIFECYCLE_TRANSITION"

    passed_store = ModelLifecycleStore(tmp_path)
    passed = passed_store.create_candidate(
        job=_job("PTJOB-0002", statsSha256="e" * 64),
        evaluation=_evaluation("PTEVAL-0002", "PTJOB-0002"),
        intended_use="研究用途模型驗證；非臨床診斷",
        gate_report=_passed_gate_report(),
        actor="analyst",
    )
    assert passed["gate_status"] == "passed"
    assert passed["model_version_id"] == "PTMVER-0002"
    passed_store.transition(
        passed["model_version_id"], to_status="reviewed", actor="reviewer", reason="審閱"
    )
    promoted = passed_store.transition(
        passed["model_version_id"], to_status="promoted", actor="approver", reason="核准上線"
    )
    assert promoted["status"] == "promoted"
    assert promoted["history"][-1]["from_status"] == "reviewed"
    retired = passed_store.transition(
        passed["model_version_id"], to_status="retired", actor="owner", reason="版本淘汰"
    )
    assert retired["status"] == "retired"
    assert retired["revision"] == 4
    previous_revision_path = passed_store.versions_dir / passed["model_version_id"] / "rev-0003.json"
    previous_revision_bytes = previous_revision_path.read_bytes()
    with pytest.raises(ModelTrustError) as retired_transition:
        passed_store.transition(
            passed["model_version_id"], to_status="reviewed", actor="owner", reason="重啟"
        )
    assert retired_transition.value.code == "INVALID_LIFECYCLE_TRANSITION"
    assert previous_revision_path.read_bytes() == previous_revision_bytes


def test_lifecycle_validation_and_tamper_detection(tmp_path: Path):
    store = ModelLifecycleStore(tmp_path)
    legacy = _job("PTJOB-0010", contractStatus="legacy_unversioned", contractSha256=None, statsSha256=None)
    with pytest.raises(ModelTrustError) as legacy_error:
        store.create_candidate(
            job=legacy,
            evaluation=_evaluation("PTEVAL-0010", "PTJOB-0010"),
            intended_use="研究用途",
        )
    assert legacy_error.value.code == "MODEL_VERSION_NOT_ELIGIBLE"

    with pytest.raises(ModelTrustError) as mismatch:
        store.create_candidate(
            job=_job("PTJOB-0011"),
            evaluation=_evaluation("PTEVAL-0011", "PTJOB-9999"),
            intended_use="研究用途",
        )
    assert mismatch.value.code == "MODEL_VERSION_MISMATCH"

    with pytest.raises(ModelTrustError) as incomplete:
        store.create_candidate(
            job=_job("PTJOB-0012"),
            evaluation=_evaluation("PTEVAL-0012", "PTJOB-0012", status="failed"),
            intended_use="研究用途",
        )
    assert incomplete.value.code == "EVALUATION_NOT_COMPLETED"

    created = store.create_candidate(
        job=_job("PTJOB-0013"),
        evaluation=_evaluation("PTEVAL-0013", "PTJOB-0013"),
        intended_use="研究用途",
    )
    snapshot_path = tmp_path / "model-lifecycle" / "versions" / created["model_version_id"] / "rev-0001.json"
    os.chmod(snapshot_path, 0o644)
    snapshot_path.write_text(
        snapshot_path.read_text(encoding="utf-8").replace('"status":"candidate"', '"status":"promoted"'),
        encoding="utf-8",
    )
    with pytest.raises(ModelTrustError) as tampered:
        store.get_version(created["model_version_id"])
    assert tampered.value.code == "MODEL_VERSION_INTEGRITY_FAILED"


def test_lifecycle_api_end_to_end_audit_and_validation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_AI_PLATFORM_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(Path(__file__).resolve().parents[2]))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    headers = {"Authorization": "Bearer secret-token"}

    state_dir = tmp_path / "pytorch-workbench"
    state_dir.mkdir(parents=True)
    (state_dir / "state.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "nextJob": 3,
                "nextEval": 3,
                "nextExperiment": 1,
                "jobs": [_job(), _job("PTJOB-0002")],
                "evaluations": [
                    _evaluation(),
                    _evaluation("PTEVAL-0002", "PTJOB-0002"),
                ],
                "experiments": [],
            }
        ),
        encoding="utf-8",
    )
    report = ModelTrustReportStore(tmp_path).create_report(_passed_gate_report())
    report_id = report["report_id"]

    assert client.get("/api/v1/model-trust/lifecycle/versions").status_code == 401
    created_response = client.post(
        "/api/v1/model-trust/lifecycle/versions",
        headers=headers,
        json={
            "jobId": "PTJOB-0001",
            "evaluationId": "PTEVAL-0001",
            "gateReportId": report_id,
            "intendedUse": "研究用途 EEG 模型比較；非臨床診斷",
            "limitations": ["僅供研究與教學"],
            "authors": ["MIA"],
            "actor": "analyst",
        },
    )
    assert created_response.status_code == 200, created_response.text
    created = created_response.json()["version"]
    assert created["status"] == "candidate"
    assert created["gate_status"] == "passed"
    assert created["gate_report_id"] == report_id
    assert created["lineage"]["hashes"]["checkpoint_sha256"] == SHA_B

    duplicate = client.post(
        "/api/v1/model-trust/lifecycle/versions",
        headers=headers,
        json={"jobId": "PTJOB-0001", "evaluationId": "PTEVAL-0001", "intendedUse": "研究"},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "MODEL_VERSION_EXISTS"

    forged = client.post(
        "/api/v1/model-trust/lifecycle/versions",
        headers=headers,
        json={
            "jobId": "PTJOB-0002",
            "evaluationId": "PTEVAL-0002",
            "intendedUse": "研究",
            "gateReport": {"report_id": report_id, "report_sha256": "f" * 64},
        },
    )
    assert forged.status_code == 409
    assert forged.json()["code"] == "REPORT_INTEGRITY_FAILED"
    unpersisted = client.post(
        "/api/v1/model-trust/lifecycle/versions",
        headers=headers,
        json={
            "jobId": "PTJOB-0002",
            "evaluationId": "PTEVAL-0002",
            "intendedUse": "研究",
            "gateReport": {"overall": {"status": "passed"}},
        },
    )
    assert unpersisted.status_code == 400
    assert unpersisted.json()["code"] == "INVALID_GATE_REPORT"

    skipped = client.post(
        f"/api/v1/model-trust/lifecycle/versions/{created['model_version_id']}/transition",
        headers=headers,
        json={"toStatus": "promoted", "actor": "approver", "reason": "跳級"},
    )
    assert skipped.status_code == 409
    assert skipped.json()["code"] == "INVALID_LIFECYCLE_TRANSITION"
    for to_status, actor, reason in (
        ("reviewed", "reviewer", "人工審閱"),
        ("promoted", "approver", "核准"),
        ("retired", "owner", "淘汰"),
    ):
        response = client.post(
            f"/api/v1/model-trust/lifecycle/versions/{created['model_version_id']}/transition",
            headers=headers,
            json={"toStatus": to_status, "actor": actor, "reason": reason},
        )
        assert response.status_code == 200, response.text
        assert response.json()["version"]["status"] == to_status

    listed = client.get("/api/v1/model-trust/lifecycle/versions", headers=headers)
    assert listed.status_code == 200
    versions = listed.json()["versions"]
    assert len(versions) == 1
    assert versions[0]["status"] == "retired"
    assert versions[0]["revision"] == 4

    audit = client.get("/api/v1/model-trust/audit", headers=headers)
    assert audit.status_code == 200
    events = audit.json()["events"]
    event_names = [event.get("event") for event in events]
    assert "model_lifecycle_version_created" in event_names
    assert event_names.count("model_lifecycle_transition") == 3
    created_event = next(event for event in events if event.get("event") == "model_lifecycle_version_created")
    assert created_event["model_version_id"] == created["model_version_id"]
    assert created_event["training_job_id"] == "PTJOB-0001"
    assert "raw" not in created_event

    created_without_gate = client.post(
        "/api/v1/model-trust/lifecycle/versions",
        headers=headers,
        json={"jobId": "PTJOB-0002", "evaluationId": "PTEVAL-0002", "intendedUse": "研究用途"},
    )
    assert created_without_gate.status_code == 200
    second_id = created_without_gate.json()["version"]["model_version_id"]
    client.post(
        f"/api/v1/model-trust/lifecycle/versions/{second_id}/transition",
        headers=headers,
        json={"toStatus": "reviewed", "actor": "reviewer", "reason": "審閱"},
    )
    blocked = client.post(
        f"/api/v1/model-trust/lifecycle/versions/{second_id}/transition",
        headers=headers,
        json={"toStatus": "promoted", "actor": "approver", "reason": "無 Gate 嘗試上線"},
    )
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "GATE_NOT_PASSED"
