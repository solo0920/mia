from __future__ import annotations

from pathlib import Path

import pytest

from backend.model_trust import (
    ModelTrustError,
    ModelTrustReportStore,
    build_gate_report,
    build_threshold_policy,
    confirm_threshold_policy,
)
from backend.model_trust.governance import (
    DISCLAIMER,
    ModelCardStore,
    ModelTrustAudit,
    build_evaluation_lineage,
    build_model_card,
    sanitize_audit_payload,
)
from backend.preprocessing_contract import contract_sha256, default_contract, validate_contract

SHA_A = "a" * 64
SHA_B = "b" * 64
SHA_C = "c" * 64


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


def _report(tmp_path: Path):
    policy = confirm_threshold_policy(
        build_threshold_policy(),
        baseline_model_id="baseline",
        baseline_evidence_sha256=SHA_A,
        confirmed_by="reviewer",
        confirmed_at="2026-12-23T00:00:00Z",
    )
    checks = {
        "primary_performance": {"check_id": "primary_performance", "status": "passed", "reason": None},
        "channel_ablation": {"check_id": "channel_ablation", "status": "passed", "reason": None},
        "frequency_stress": {"check_id": "frequency_stress", "status": "passed", "reason": None},
    }
    report = build_gate_report(
        model_metadata=_metadata(),
        threshold_policy=policy,
        checks=checks,
        report_scope="formal",
        final_holdout={
            "ready": True,
            "holdout_name": "同資料集 subject-independent final holdout",
            "selected_subjects": [f"S{i:03d}" for i in range(11, 21)],
            "split_hash": SHA_A,
            "subject_count": 10,
        },
        dataset={"dataset_id": "eegmmidb", "version": "1.0.0"},
        split={"pilot_development": {"subjects": ["S001", "S002"]}},
        environment={"python": "3.11.18"},
        generated_at="2026-12-23T00:00:00Z",
    )
    return ModelTrustReportStore(tmp_path).create_report(report)


def test_model_card_lineage_and_immutable_store(tmp_path: Path):
    report = _report(tmp_path)
    card = build_model_card(
        model_id="eegnet",
        version="1.0.0",
        intended_use="研究用 EEG 運動想像分類；非臨床診斷",
        training_dataset={"dataset_id": "eegmmidb", "version": "1.0.0", "classification": {"source_trust": "governed"}},
        split={"pilot_development": ["S001", "S002"], "final_holdout": [f"S{i:03d}" for i in range(11, 21)]},
        contract_sha256=report["contract_sha256"],
        stats_sha256=report["stats_sha256"],
        source_sha256=report["source_sha256"],
        checkpoint_sha256=report["checkpoint_sha256"],
        gate_report=report,
        limitations=["僅供研究與教學參考", "不得宣稱臨床診斷"],
        authors=["MIA"],
    )
    assert card["non_clinical_disclaimer"] == DISCLAIMER
    assert card["not_for_clinical_diagnosis"] is True
    assert card["a1_gate"]["status"] == "passed"
    assert card["model_card_sha256"] and len(card["model_card_sha256"]) == 64

    store = ModelCardStore(tmp_path)
    written = store.write(card)
    again = store.write(card)
    assert written["model_card_sha256"] == again["model_card_sha256"]
    cards = store.list_cards()
    assert any(item["model_card_sha256"] == card["model_card_sha256"] for item in cards)

    lineage = build_evaluation_lineage(gate_report=report, model_card=card)
    assert lineage["hashes"]["contract_sha256"] == report["contract_sha256"]
    assert lineage["formal_evaluation_center_claim"] is False
    assert lineage["non_clinical_disclaimer"] == DISCLAIMER
    assert len(lineage["lineage_sha256"]) == 64

    with pytest.raises(ModelTrustError) as exc:
        build_evaluation_lineage(gate_report={**report, "checkpoint_sha256": SHA_C}, model_card=card)
    assert exc.value.code == "LINEAGE_MISMATCH"

    legacy_card = build_model_card(
        model_id="legacy",
        version="0.1.0",
        intended_use="legacy 研究重現",
        training_dataset={"dataset_id": "eegmmidb", "version": "1.0.0"},
        split={},
        contract_sha256=None,
        stats_sha256=None,
        source_sha256=SHA_A,
        checkpoint_sha256=SHA_B,
    )
    assert legacy_card["a1_gate"]["status"] == "not_executed"
    assert legacy_card["a1_gate"]["reason"] == "legacy_unversioned"
    assert legacy_card["non_clinical_disclaimer"] == DISCLAIMER


def test_audit_logger_allowlist_redacts_samples_and_secrets(tmp_path: Path):
    purged = sanitize_audit_payload(
        {
            "event": "a1_report_created",
            "report_id": "A1REPORT-0001",
            "raw": [[1, 2, 3]],
            "samples": [1, 2],
            "patient": "Patient Name",
            "token": "secret-token",
            "path": "/secret/local/file.edf",
            "status": "passed",
        }
    )
    assert purged == {"event": "a1_report_created", "report_id": "A1REPORT-0001", "status": "passed"}

    audit = ModelTrustAudit(tmp_path / "audit")
    audit.record(
        "a1_report_created",
        report_id="A1REPORT-0001",
        report_sha256=SHA_A,
        model_id="eegnet",
        contract_sha256=SHA_B,
        status="passed",
        raw="sensitive waveform",
        patient="PHI",
        token="secret",
    )
    entries = audit.recent()
    assert len(entries) == 1
    assert entries[0]["event"] == "a1_report_created"
    assert entries[0]["report_sha256"] == SHA_A
    assert "raw" not in entries[0]
    assert "patient" not in entries[0]
    assert "token" not in entries[0]
