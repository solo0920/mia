"""TestEvaluationUsage ledger and contamination risk tracking."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from typing import Any, Mapping

from ..domain import validate_test_evaluation_usage
from . import EVALUATOR_VERSION
from .errors import EvaluationError
from .store import EvaluationStore


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _contract_error(exc: Exception) -> EvaluationError:
    if isinstance(exc, EvaluationError):
        return exc
    code = getattr(exc, "code", None)
    if code:
        return EvaluationError(str(code), str(getattr(exc, "message", str(exc))))
    return EvaluationError("TEST_USAGE_INVALID", str(exc))


class TestEvaluationUsageLedger:
    __test__ = False

    def __init__(self, store: EvaluationStore) -> None:
        self.store = store

    def history(
        self,
        *,
        test_split_hash: str | None = None,
        evaluation_id: str | None = None,
    ) -> list[dict[str, Any]]:
        usages = self.store.list_usages(test_split_hash=test_split_hash)
        if evaluation_id is not None:
            usages = [item for item in usages if item["evaluation_id"] == evaluation_id]
        return usages

    def history_summary(self, *, test_split_hash: str | None = None) -> dict[str, Any]:
        usages = self.history(test_split_hash=test_split_hash)
        return {
            "test_split_hash": test_split_hash,
            "usages": usages,
            "count": len(usages),
            "confirmatory_count": sum(1 for item in usages if item["purpose"] == "confirmatory"),
            "next_contamination_risk": self.risk_for(test_split_hash) if test_split_hash else "none",
        }

    def get(self, evaluation_id: str) -> dict[str, Any]:
        return self.store.get_usage(evaluation_id)

    def risk_for(self, test_split_hash: str) -> str:
        prior = self.store.list_usages(test_split_hash=test_split_hash, purpose="confirmatory")
        return "possible" if prior else "none"

    def precheck(
        self,
        *,
        purpose: str,
        test_split_hash: str,
        approval_id: str | None,
    ) -> None:
        if purpose not in {"exploratory", "confirmatory"}:
            raise EvaluationError("EVALUATION_PURPOSE_INVALID", "purpose 必須為 exploratory 或 confirmatory")
        if purpose == "confirmatory":
            if not isinstance(approval_id, str) or approval_id.strip() == "":
                raise EvaluationError("CONFIRMATORY_APPROVAL_REQUIRED", "confirmatory test evaluation 必須有 approval_id")
            for prior in self.store.list_usages(test_split_hash=test_split_hash, purpose="confirmatory"):
                if prior.get("approval_id") == approval_id:
                    raise EvaluationError(
                        "REPEAT_APPROVAL_REUSED",
                        "同一 test_split_hash 重複 confirmatory 不得重用相同 approval_id",
                    )

    def build_usage(
        self,
        report: Mapping[str, Any],
        *,
        operator: str,
        approval_id: str | None = None,
        executed_at: str | None = None,
        evaluator_version: str = EVALUATOR_VERSION,
    ) -> dict[str, Any]:
        if not isinstance(operator, str) or not operator.strip():
            raise EvaluationError("USAGE_OPERATOR_REQUIRED", "operator 不得為空")
        timestamp = executed_at or _now()
        purpose = report.get("purpose")
        resolved_approval = approval_id if approval_id is not None else None
        if purpose == "confirmatory":
            if resolved_approval is None:
                # Allow approval_id to be supplied on the report manifest; the
                # caller may pass it explicitly. Missing remains rejected.
                resolved_approval = report.get("approval_id")
            if not isinstance(resolved_approval, str) or resolved_approval.strip() == "":
                raise EvaluationError("CONFIRMATORY_APPROVAL_REQUIRED", "confirmatory test evaluation 必須有 approval_id")
        usage = {
            "schema_version": 1,
            "evaluation_id": report["evaluation_id"],
            "dataset_snapshot_id": report["dataset_snapshot_id"],
            "test_split_hash": report["test_split_hash"],
            "model_version_id": report["model_version_id"],
            "model_artifact_sha256": report["model_artifact_sha256"],
            "evaluator_version": evaluator_version,
            "container_digest": report["environment"]["container_digest"],
            "purpose": purpose,
            "operator": operator.strip(),
            "executed_at": timestamp,
            "approval_id": resolved_approval,
            "created_at": timestamp,
            "updated_at": timestamp,
        }
        return usage

    def record_for_report(
        self,
        report: Mapping[str, Any],
        *,
        operator: str,
        approval_id: str | None = None,
        executed_at: str | None = None,
        evaluator_version: str = EVALUATOR_VERSION,
        actor: str | None = None,
        connection: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        usage = self.build_usage(
            report,
            operator=operator,
            approval_id=approval_id,
            executed_at=executed_at,
            evaluator_version=evaluator_version,
        )
        history = self.history(test_split_hash=usage["test_split_hash"])
        try:
            validate_test_evaluation_usage(usage, report, history=history)
        except Exception as exc:
            raise _contract_error(exc) from exc

        def _record(conn: sqlite3.Connection) -> dict[str, Any]:
            stored = self.store.store_usage(usage, connection=conn)
            self.store.append_audit_entry(
                timestamp=usage["executed_at"],
                actor=actor or usage["operator"],
                event_type="test_usage_recorded",
                subject_ref=usage["evaluation_id"],
                payload={
                    "evaluation_id": usage["evaluation_id"],
                    "test_split_hash": usage["test_split_hash"],
                    "purpose": usage["purpose"],
                    "approval_id": usage["approval_id"],
                    "test_contamination_risk": report["test_contamination_risk"],
                },
                connection=conn,
            )
            return stored

        if connection is not None:
            return _record(connection)
        with self.store.transaction() as tx:
            return _record(tx)


__all__ = ["TestEvaluationUsageLedger"]
