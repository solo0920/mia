from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.ai_platform.evaluation.policy import load_tolerance_policy
from backend.ai_platform.evaluation.service import EvaluationService
from backend.tests.evaluation_fixtures import (
    fixture_manifest_request,
    make_model_package,
    paper_exercise_records,
    worker_result_for_manifest,
)

POLICY_PATH = Path("backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json")


def _fake_runner(records, package):
    def fake(self, *, manifest, model_package_dir, test_snapshot_dir, output_dir, context, device=None):
        result = worker_result_for_manifest(records, manifest, package)
        metadata = {
            "image_digest": manifest["environment"]["container_digest"],
            "network_policy": "deny_all",
            "read_only_rootfs": True,
            "user": "10001:10001",
            "resource_limits": manifest["resource_limits"],
            "mounts": [
                {"source": str(model_package_dir), "target": "/evaluation/model_package", "read_only": True},
                {"source": str(test_snapshot_dir), "target": "/evaluation/test_snapshot", "read_only": True},
                {"source": str(output_dir), "target": "/evaluation/output", "read_only": False},
            ],
            "exit_code": 0,
        }
        (Path(output_dir) / "result.json").write_text(json.dumps(result), encoding="utf-8")
        return result, metadata

    return fake


def test_api_evaluation_end_to_end_auth_errors_reports_usage_candidate_templates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    records = paper_exercise_records()
    package = make_model_package(tmp_path / "package")
    policy = load_tolerance_policy(POLICY_PATH)
    store_path = tmp_path / "control-plane.sqlite3"
    monkeypatch.setenv("MIA_AI_PLATFORM_STORE", str(store_path))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "test-secret-token")
    monkeypatch.setattr(
        EvaluationService,
        "_default_sandbox_runner",
        _fake_runner(records, package),
    )
    from backend.server.app import app

    client = TestClient(app)
    headers = {"Authorization": "Bearer test-secret-token"}

    # Unauthorized requests return 401 and do not start anything.
    unauthorized = client.get("/api/v1/ai/templates")
    assert unauthorized.status_code == 401
    wrong = client.post("/api/v1/ai/templates", json={"template_id": "TPL-0001"}, headers={"Authorization": "Bearer wrong"})
    assert wrong.status_code == 401
    assert "test-secret-token" not in wrong.text

    approved = client.post(
        "/api/v1/ai/templates",
        headers=headers,
        json={
            "template_id": "TPL-0001",
            "template_version": "1.0.0",
            "approved_by": "api-reviewer",
            "approval_record_id": "APR-TPL-0001",
            "timestamp": "2026-12-21T01:00:00Z",
        },
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["template"]["approved_by"] == "api-reviewer"
    assert client.get("/api/v1/ai/templates", headers=headers).json()["templates"][0]["status"] == "active"
    assert client.get("/api/v1/ai/templates/TPL-0001", headers=headers).json()["template"]["template_id"] == "TPL-0001"

    request_body = fixture_manifest_request(records=records, package=package)
    request_body["training_manifest"] = {"environment": package["environment"]}
    created = client.post("/api/v1/ai/evaluations", headers=headers, json=request_body)
    assert created.status_code == 200, created.text
    manifest_id = created.json()["evaluation_manifest_id"]
    assert manifest_id == "EM-0001"

    # Invalid input returns structured error and creates nothing.
    invalid = client.post("/api/v1/ai/evaluations", headers=headers, json={"template_id": "TPL-0001"})
    assert invalid.status_code == 400
    invalid_payload = invalid.json()
    assert invalid_payload["ok"] is False
    assert invalid_payload["code"] == "EVALUATION_INPUT_INVALID"
    assert invalid_payload["detail"]["code"] == "EVALUATION_INPUT_INVALID"

    no_approval = client.post(
        "/api/v1/ai/evaluations",
        headers=headers,
        json={**request_body, "approval_id": ""},
    )
    assert no_approval.status_code == 403
    assert no_approval.json()["code"] == "CONFIRMATORY_APPROVAL_REQUIRED"

    manifest_show = client.get(f"/api/v1/ai/evaluations/{manifest_id}", headers=headers)
    assert manifest_show.status_code == 200
    assert manifest_show.json()["reports"] == []

    unauth_run = client.post(
        f"/api/v1/ai/evaluations/{manifest_id}/run",
        json={"tolerance_policy": policy},
    )
    assert unauth_run.status_code == 401
    assert len(client.get("/api/v1/ai/evaluations", headers=headers).json()["evaluations"]) == 0

    run_response = client.post(
        f"/api/v1/ai/evaluations/{manifest_id}/run",
        headers=headers,
        json={
            "tolerance_policy": policy,
            "operator": "api-risk-reviewer",
            "training_self_report": {
                "predictions": [0, 1, 2, 3, 0, 1, 2, 3],
                "metrics": {"balanced_accuracy": 1.0, "macro_f1": 1.0, "cohen_kappa": 1.0},
            },
        },
    )
    assert run_response.status_code == 200, run_response.text
    run_payload = run_response.json()
    evaluation_id = run_payload["evaluation_id"]
    assert evaluation_id == "EVAL-0001"
    assert run_payload["status"] in {"complete", "reproducibility_warning"}
    assert run_payload["report"]["metric_authority"] == "independent_evaluation_center"
    assert run_payload["usage"]["operator"] == "api-risk-reviewer"

    report_response = client.get(f"/api/v1/ai/evaluations/{evaluation_id}/report", headers=headers)
    assert report_response.status_code == 200
    report = report_response.json()["report"]
    assert report["metrics"]["baseline_comparison"]["note"] == "baseline 僅供研究對照，不是可部署模型"
    usage_response = client.get(f"/api/v1/ai/evaluations/{evaluation_id}/usage", headers=headers)
    assert usage_response.status_code == 200
    assert usage_response.json()["usage"]["evaluation_id"] == evaluation_id
    history = client.get("/api/v1/ai/usage", headers=headers, params={"test_split_hash": report["test_split_hash"]})
    assert history.status_code == 200
    assert history.json()["count"] == 1
    compat = client.get("/api/v1/ai/evaluations/usage", headers=headers, params={"evaluation_id": evaluation_id})
    assert compat.status_code == 200
    assert compat.json()["usages"][0]["evaluation_id"] == evaluation_id

    if report["status"] == "complete":
        candidate_response = client.post(
            f"/api/v1/ai/evaluations/{evaluation_id}/candidate",
            headers=headers,
            json={"source_run_id": "RUN-0002", "artifact_id": "ART-0004", "version": "v1"},
        )
        assert candidate_response.status_code == 200, candidate_response.text
        candidate = candidate_response.json()["model_version"]
        assert candidate["status"] == "candidate"
        assert candidate["human_review_status"] == "pending"
        show = client.get(f"/api/v1/ai/evaluations/{evaluation_id}", headers=headers)
        assert show.status_code == 200
        assert show.json()["candidate"]["model_version_id"] == candidate["model_version_id"]

    audit = client.get("/api/v1/ai/audit/verify", headers=headers)
    assert audit.status_code == 200
    assert audit.json()["valid"] is True
    assert audit.json()["entries"] >= 4

    revoked = client.post(
        "/api/v1/ai/templates/APR-TPL-0001/revoke",
        headers=headers,
        json={"reason": "withdrawn by reviewer", "timestamp": "2026-12-21T03:00:00Z"},
    )
    assert revoked.status_code == 200
    assert revoked.json()["template"]["status"] == "revoked"
    after_revoke = client.get("/api/v1/ai/templates/TPL-0001", headers=headers)
    assert after_revoke.status_code == 403
    assert after_revoke.json()["code"] == "TEMPLATE_NOT_APPROVED"


def test_cli_manifest_run_query_candidate_audit_and_invalid_input(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    records = paper_exercise_records()
    package = make_model_package(tmp_path / "package")
    policy = load_tolerance_policy(POLICY_PATH)
    store_path = tmp_path / "control-plane.sqlite3"
    request_file = tmp_path / "request.json"
    request_file.write_text(
        json.dumps(fixture_manifest_request(records=records, package=package), ensure_ascii=False),
        encoding="utf-8",
    )
    policy_file = tmp_path / "policy.json"
    policy_file.write_text(json.dumps(policy), encoding="utf-8")

    script_path = Path("scripts/datasets/run_evaluation.py")
    spec = importlib.util.spec_from_file_location("run_evaluation_cli", script_path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    monkeypatch.setattr(EvaluationService, "_default_sandbox_runner", _fake_runner(records, package))

    def run_cli(args: list[str]) -> tuple[int, dict]:
        capsys.readouterr()
        code = module.main(["--store", str(store_path), *args])
        captured = capsys.readouterr()
        if code == 0:
            return code, json.loads(captured.out)
        return code, json.loads(captured.err)

    code, approved = run_cli(
        [
            "templates",
            "approve",
            "--template-id",
            "TPL-0001",
            "--template-version",
            "1.0.0",
            "--approved-by",
            "cli-reviewer",
            "--approval-record-id",
            "APR-TPL-0001",
        ]
    )
    assert code == 0
    assert approved["template"]["approved_by"] == "cli-reviewer"

    code, created = run_cli(["manifest", "create", "--request-file", str(request_file)])
    assert code == 0
    manifest_id = created["evaluation_manifest_id"]

    code, shown = run_cli(["manifest", "get", "--manifest-id", manifest_id])
    assert code == 0
    assert shown["manifest"]["evaluation_manifest_id"] == manifest_id

    code, executed = run_cli(
        [
            "run",
            "--manifest-id",
            manifest_id,
            "--policy-file",
            str(policy_file),
            "--operator",
            "cli-runner",
        ]
    )
    assert code == 0, executed
    evaluation_id = executed["evaluation_id"]
    assert executed["usage"]["operator"] == "cli-runner"

    code, report = run_cli(["report", "get", "--evaluation-id", evaluation_id])
    assert code == 0
    assert report["report"]["evaluation_id"] == evaluation_id

    code, history = run_cli(["usage", "history", "--evaluation-id", evaluation_id])
    assert code == 0
    assert history["usages"][0]["evaluation_id"] == evaluation_id

    code, candidate = run_cli(
        [
            "candidate",
            "create",
            "--evaluation-id",
            evaluation_id,
            "--source-run-id",
            "RUN-0002",
            "--artifact-id",
            "ART-0004",
        ]
    )
    assert code == 0
    assert candidate["model_version"]["status"] == "candidate"

    code, fetched = run_cli(["candidate", "get", "--model-version-id", "MVER-0001"])
    assert code == 0
    assert fetched["model_version"]["evaluation_report_id"] == evaluation_id

    code, audit = run_cli(["audit", "verify"])
    assert code == 0
    assert audit["valid"] is True

    # Invalid input returns structured error JSON on stderr and non-zero code.
    code, error = run_cli(["run", "--manifest-id", "EM-9999", "--policy-file", str(policy_file)])
    assert code == 2
    assert error["ok"] is False
    assert error["code"] == "EVALUATION_MANIFEST_NOT_FOUND"
    capsys.readouterr()
