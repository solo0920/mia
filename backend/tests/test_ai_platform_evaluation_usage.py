from __future__ import annotations

import copy
from pathlib import Path

import pytest

from backend.ai_platform.canonical import record_hash
from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.store import EvaluationStore
from backend.ai_platform.evaluation.usage import TestEvaluationUsageLedger
from backend.tests.evaluation_fixtures import paper_exercise_records


def _report(records: dict, *, evaluation_id: str, purpose: str, risk: str, approval_id: str | None = "APR-EVAL-0001") -> dict:
    report = copy.deepcopy(records["evaluation-report.json"])
    report["evaluation_id"] = evaluation_id
    report["purpose"] = purpose
    report["test_contamination_risk"] = risk
    if approval_id is not None:
        report["approval_id"] = approval_id
    report["evaluation_report_hash"] = record_hash(report, "evaluation_report_hash")
    return report


def test_exploratory_and_confirmatory_usage_ledger_contamination_and_history(tmp_path: Path) -> None:
    records = paper_exercise_records()
    store = EvaluationStore(tmp_path / "store.sqlite3")
    ledger = TestEvaluationUsageLedger(store)
    split_hash = records["evaluation-report.json"]["test_split_hash"]

    exploratory_report = _report(records, evaluation_id="EVAL-0010", purpose="exploratory", risk="none")
    exploratory = ledger.record_for_report(
        exploratory_report,
        operator="researcher-a",
        approval_id=None,
        executed_at="2026-12-21T01:00:00Z",
    )
    assert exploratory["purpose"] == "exploratory"
    assert exploratory["approval_id"] is None
    assert ledger.risk_for(split_hash) == "none"
    assert ledger.history(test_split_hash=split_hash) == [exploratory]
    assert ledger.history(evaluation_id="EVAL-0010") == [exploratory]
    summary = ledger.history_summary(test_split_hash=split_hash)
    assert summary["count"] == 1
    assert summary["confirmatory_count"] == 0
    assert summary["next_contamination_risk"] == "none"

    confirmatory_report = _report(records, evaluation_id="EVAL-0011", purpose="confirmatory", risk="none")
    first = ledger.record_for_report(
        confirmatory_report,
        operator="researcher-b",
        approval_id="APR-EVAL-0011",
        executed_at="2026-12-21T01:10:00Z",
    )
    assert first["purpose"] == "confirmatory"
    assert first["approval_id"] == "APR-EVAL-0011"
    assert ledger.risk_for(split_hash) == "possible"
    assert ledger.get("EVAL-0011") == first

    second_report = _report(records, evaluation_id="EVAL-0012", purpose="confirmatory", risk="possible")
    second = ledger.record_for_report(
        second_report,
        operator="researcher-b",
        approval_id="APR-EVAL-0012",
        executed_at="2026-12-21T01:20:00Z",
    )
    assert second["approval_id"] == "APR-EVAL-0012"
    history = ledger.history(test_split_hash=split_hash)
    assert [item["evaluation_id"] for item in history] == ["EVAL-0010", "EVAL-0011", "EVAL-0012"]
    assert ledger.history_summary(test_split_hash=split_hash)["confirmatory_count"] == 2
    events = [entry["event_type"] for entry in store.verify_audit_chain()]
    assert events == ["test_usage_recorded", "test_usage_recorded", "test_usage_recorded"]
    assert store.verify_audit_chain()[1]["payload"]["test_contamination_risk"] == "none"
    assert store.verify_audit_chain()[2]["payload"]["test_contamination_risk"] == "possible"
    store.close()


def test_confirmatory_requires_approval_rejects_reuse_and_risk_mismatch(tmp_path: Path) -> None:
    records = paper_exercise_records()
    store = EvaluationStore(tmp_path / "store.sqlite3")
    ledger = TestEvaluationUsageLedger(store)
    split_hash = records["evaluation-report.json"]["test_split_hash"]

    missing_report = _report(records, evaluation_id="EVAL-0020", purpose="confirmatory", risk="none")
    with pytest.raises(EvaluationError) as missing_exc:
        ledger.record_for_report(
            missing_report,
            operator="researcher",
            approval_id="",
            executed_at="2026-12-21T02:00:00Z",
        )
    assert missing_exc.value.code == "CONFIRMATORY_APPROVAL_REQUIRED"
    assert ledger.history() == []
    assert store.verify_audit_chain() == []

    first_report = _report(records, evaluation_id="EVAL-0021", purpose="confirmatory", risk="none")
    ledger.record_for_report(
        first_report,
        operator="researcher",
        approval_id="APR-EVAL-0021",
        executed_at="2026-12-21T02:10:00Z",
    )
    reused_report = _report(records, evaluation_id="EVAL-0022", purpose="confirmatory", risk="possible")
    with pytest.raises(EvaluationError) as reuse_exc:
        ledger.record_for_report(
            reused_report,
            operator="researcher",
            approval_id="APR-EVAL-0021",
            executed_at="2026-12-21T02:20:00Z",
        )
    assert reuse_exc.value.code == "REPEAT_APPROVAL_REUSED"

    wrong_risk = _report(records, evaluation_id="EVAL-0023", purpose="confirmatory", risk="none")
    with pytest.raises(EvaluationError) as risk_exc:
        ledger.record_for_report(
            wrong_risk,
            operator="researcher",
            approval_id="APR-EVAL-0023",
            executed_at="2026-12-21T02:30:00Z",
        )
    assert risk_exc.value.code == "TEST_CONTAMINATION_RISK_MISMATCH"
    assert [item["evaluation_id"] for item in ledger.history(test_split_hash=split_hash)] == ["EVAL-0021"]

    with pytest.raises(EvaluationError) as precheck_exc:
        ledger.precheck(purpose="confirmatory", test_split_hash=split_hash, approval_id="APR-EVAL-0021")
    assert precheck_exc.value.code == "REPEAT_APPROVAL_REUSED"
    store.close()
