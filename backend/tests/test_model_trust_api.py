from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.model_trust import FINAL_HOLDOUT_NAME, PASSED, build_threshold_policy, evaluate_contract_binding
from backend.preprocessing_contract import contract_sha256, default_contract, validate_contract
from backend.pytorch_workbench import WorkbenchManager
from backend.server.app import app

ROOT = Path(__file__).resolve().parents[2]
client = TestClient(app)
SHA_A = "a" * 64
SHA_B = "b" * 64


def _metadata():
    contract = validate_contract(default_contract(channel_names=["E1", "E2", "E3", "E4"]))
    return {
        "model_id": "eegnet",
        "version": "1.0.0",
        "source_sha256": SHA_A,
        "checkpoint_sha256": SHA_B,
        "contract_sha256": contract_sha256(contract),
        "preprocessing_contract": contract,
        "stats_sha256": None,
        "channels": 4,
        "samples": 640,
        "channel_names": ["E1", "E2", "E3", "E4"],
        "class_names": ["T1", "T2"],
    }


def _checks():
    return {
        "primary_performance": {
            "check_id": "primary_performance",
            "status": PASSED,
            "reason": None,
            "threshold_status": "confirmed",
            "metric": "balanced_accuracy",
            "metrics": {"balanced_accuracy_mean": 0.8},
            "ci": {"point": 0.8, "low": 0.75, "high": 0.85},
            "threshold": {"balanced_accuracy_mean_min": 0.65},
        },
        "channel_ablation": {
            "check_id": "channel_ablation",
            "status": PASSED,
            "reason": None,
            "threshold_status": "confirmed",
            "metric": "ablation_delta_mean",
            "metrics": {"subject_mean_delta": 0.05},
            "ci": {"point": 0.05, "low": 0.02, "high": 0.08},
            "threshold": {"pass_mean_max": 0.10},
        },
        "frequency_stress": {
            "check_id": "frequency_stress",
            "status": PASSED,
            "reason": None,
            "threshold_status": "confirmed",
            "metric": "stress_probability",
            "metrics": {"probability": 0.55},
            "ci": {"point": 0.55, "low": 0.52, "high": 0.58},
            "threshold": {"pass_probability_max": 0.60},
        },
    }


def test_model_trust_api_auth_policy_reports_and_immutability(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    headers = {"Authorization": "Bearer secret-token"}

    assert client.get("/api/v1/model-trust/policy").status_code == 401
    policy_response = client.get("/api/v1/model-trust/policy", headers=headers)
    assert policy_response.status_code == 200
    policy = policy_response.json()["policy"]
    assert policy["threshold_status"] == "provisional"
    assert policy["procedure_version"] == "a1-procedure-1"

    # Provisional policy evaluates as not_executed but keeps pilot observations.
    create_body = {
        "modelMetadata": _metadata(),
        "thresholdPolicy": policy,
        "checks": _checks(),
        "reportScope": "formal",
        "finalHoldout": {
            "ready": True,
            "holdout_name": FINAL_HOLDOUT_NAME,
            "selected_subjects": [f"S{i:03d}" for i in range(11, 21)],
            "split_hash": SHA_A,
            "subject_count": 10,
        },
        "dataset": {"dataset_id": "eegmmidb", "version": "1.0.0"},
        "split": {"pilot_development": {"subjects": [f"S{i:03d}" for i in range(1, 6)]}},
        "environment": {"python": "3.11"},
    }
    provisional = client.post("/api/v1/model-trust/reports/evaluate", headers=headers, json=create_body)
    assert provisional.status_code == 200, provisional.text
    provisional_report = provisional.json()["report"]
    assert provisional_report["overall"]["status"] == "not_executed"
    assert provisional_report["overall"]["reason"] == "thresholds_not_confirmed"
    assert provisional_report["disclaimer"] == "研究用途，非臨床診斷"
    assert provisional_report["checks"][0]["status"] == "not_executed"

    # Confirmation needs baseline evidence and is immutable afterwards.
    bad_confirm = client.post(
        "/api/v1/model-trust/policy/confirm",
        headers=headers,
        json={"baselineModelId": "", "baselineEvidenceSha256": "x", "confirmedBy": "u", "confirmedAt": "t"},
    )
    assert bad_confirm.status_code == 400
    assert bad_confirm.json()["code"] == "BASELINE_REQUIRED"
    confirmed_response = client.post(
        "/api/v1/model-trust/policy/confirm",
        headers=headers,
        json={
            "baselineModelId": "baseline",
            "baselineEvidenceSha256": SHA_A,
            "confirmedBy": "reviewer",
            "confirmedAt": "2026-12-22T00:00:00Z",
        },
    )
    assert confirmed_response.status_code == 200, confirmed_response.text
    confirmed = confirmed_response.json()["policy"]
    assert confirmed["threshold_status"] == "confirmed"
    second_confirm = client.post(
        "/api/v1/model-trust/policy/confirm",
        headers=headers,
        json={
            "baselineModelId": "baseline",
            "baselineEvidenceSha256": SHA_A,
            "confirmedBy": "reviewer",
            "confirmedAt": "2026-12-22T00:00:01Z",
        },
    )
    assert second_confirm.status_code == 400
    assert second_confirm.json()["code"] == "THRESHOLD_POLICY_IMMUTABLE"
    assert client.get("/api/v1/model-trust/policy", headers=headers).json()["policy"]["threshold_status"] == "confirmed"

    confirmed_body = {**create_body, "thresholdPolicy": confirmed}
    first = client.post("/api/v1/model-trust/reports/evaluate", headers=headers, json=confirmed_body)
    assert first.status_code == 200, first.text
    first_report = first.json()["report"]
    assert first_report["overall"]["status"] == PASSED
    assert first_report["threshold_status"] == "confirmed"
    assert len(first_report["report_sha256"]) == 64

    second = client.post("/api/v1/model-trust/reports/evaluate", headers=headers, json=confirmed_body)
    second_report = second.json()["report"]
    assert second_report["report_id"] != first_report["report_id"]
    listed = client.get("/api/v1/model-trust/reports", headers=headers)
    assert listed.status_code == 200
    ids = [item["report_id"] for item in listed.json()["reports"]]
    assert ids[:2] == [second_report["report_id"], first_report["report_id"]]
    got = client.get(f"/api/v1/model-trust/reports/{first_report['report_id']}", headers=headers)
    assert got.status_code == 200
    assert got.json()["report"]["report_sha256"] == first_report["report_sha256"]
    assert client.get("/api/v1/model-trust/reports/A1REPORT-9999", headers=headers).status_code == 404

    # Workbench context exposes validated gate reports for UI consumption.
    manager = WorkbenchManager(data_root=tmp_path, workspace_root=ROOT, models_root=ROOT / "models", synchronous=True)
    context = manager.context()
    assert "gateReports" in context
    assert any(item["report_id"] == second_report["report_id"] for item in context["gateReports"])
    assert "gateReportsError" in context

    # Tampering the stored report is detected by integrity hash.
    path = tmp_path / "model-trust" / "reports" / f"{first_report['report_id']}.json"
    path.chmod(0o644)
    payload = json.loads(path.read_text(encoding="utf-8"))
    payload["overall"]["status"] = "failed"
    path.write_text(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
    tampered = client.get(f"/api/v1/model-trust/reports/{first_report['report_id']}", headers=headers)
    assert tampered.status_code == 409
    assert tampered.json()["code"] == "REPORT_INTEGRITY_FAILED"


def test_model_trust_model_card_lineage_and_audit_api(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    headers = {"Authorization": "Bearer secret-token"}
    created = client.post(
        "/api/v1/model-trust/model-cards",
        headers=headers,
        json={
            "modelId": "eegnet",
            "version": "1.0.0",
            "intendedUse": "研究用途分類；非臨床診斷",
            "trainingDataset": {"dataset_id": "eegmmidb", "version": "1.0.0"},
            "split": {"pilot_development": ["S001", "S002"]},
            "contractSha256": SHA_A,
            "statsSha256": SHA_B,
            "sourceSha256": SHA_A,
            "checkpointSha256": SHA_B,
            "limitations": ["研究用途"],
        },
    )
    assert created.status_code == 200, created.text
    card = created.json()["card"]
    assert card["model_card_sha256"]
    listed = client.get("/api/v1/model-trust/model-cards", headers=headers)
    assert listed.status_code == 200
    assert any(item["model_card_sha256"] == card["model_card_sha256"] for item in listed.json()["modelCards"])
    lineage = client.post(
        "/api/v1/model-trust/lineage",
        headers=headers,
        json={
            "gateReport": {
                "contract_sha256": SHA_A,
                "checkpoint_sha256": SHA_B,
                "overall": {"status": "not_executed", "reason": "thresholds_not_confirmed"},
                "dataset": {"dataset_id": "eegmmidb", "version": "1.0.0"},
                "split": {"pilot_development": ["S001", "S002"]},
            },
            "modelCard": card,
        },
    )
    assert lineage.status_code == 200, lineage.text
    assert lineage.json()["lineage"]["lineage_sha256"]
    audit = client.get("/api/v1/model-trust/audit", headers=headers)
    assert audit.status_code == 200
    events = audit.json()["events"]
    assert any(item.get("event") == "model_card_created" for item in events)
    assert all("raw" not in item and "patient" not in item for item in events)


def test_model_trust_api_rejects_bad_payload_and_missing_auth(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MIA_DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(ROOT))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")
    headers = {"Authorization": "Bearer secret-token"}
    bad = client.post("/api/v1/model-trust/reports/evaluate", headers=headers, json={"modelMetadata": None})
    assert bad.status_code == 400
    assert bad.json()["code"] == "INVALID_MODEL_METADATA"
    bad_policy = client.post(
        "/api/v1/model-trust/reports/evaluate",
        headers=headers,
        json={"modelMetadata": _metadata(), "thresholdPolicy": {"threshold_status": "confirmed"}},
    )
    assert bad_policy.status_code == 400
