"""Candidate ModelVersion creation gated on complete evaluation + usage."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from typing import Any, Mapping

from ..domain import validate_model_version, validate_test_evaluation_usage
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
    return EvaluationError("MODEL_VERSION_INVALID", str(exc))


class CandidateModelVersionService:
    def __init__(self, store: EvaluationStore) -> None:
        self.store = store

    def create_candidate(
        self,
        *,
        report: Mapping[str, Any],
        manifest: Mapping[str, Any] | None = None,
        usage: Mapping[str, Any] | None = None,
        source_run_id: str,
        artifact_id: str,
        model_id: str = "MODEL-0001",
        version: str = "v1",
        artifact_record: Mapping[str, Any] | None = None,
        model_package: Mapping[str, Any] | None = None,
        template_approval: Mapping[str, Any] | None = None,
        timestamp: str | None = None,
        actor: str = "evaluation-governance",
        connection: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        if report.get("status") != "complete":
            raise EvaluationError("EVALUATION_NOT_COMPLETE", "只有 complete EvaluationReport 可建立 candidate ModelVersion")
        if usage is None:
            try:
                usage = self.store.get_usage(report["evaluation_id"])
            except EvaluationError as exc:
                raise EvaluationError("EVALUATION_NOT_COMPLETE", "缺少對應的 TestEvaluationUsage，不得建立 candidate") from exc
        if usage.get("evaluation_id") != report["evaluation_id"]:
            raise EvaluationError("EVALUATION_NOT_COMPLETE", "usage 與 report 不對應")
        prior_history = [
            item
            for item in self.store.list_usages(test_split_hash=report["test_split_hash"])
            if item["evaluation_id"] != usage["evaluation_id"]
        ]
        try:
            validate_test_evaluation_usage(usage, report, history=prior_history)
        except Exception as exc:
            raise _contract_error(exc) from exc

        model_spec_id: str | None = None
        if model_package is not None:
            model_spec_id = str(model_package["model_spec_id"])
        elif manifest is not None:
            model_spec_id = str(manifest["model_spec_id"])
        if not model_spec_id:
            raise EvaluationError("MODEL_VERSION_INVALID", "缺少 model_spec_id 來源")
        if manifest is not None:
            if manifest.get("model_spec_hash") != report.get("model_spec_hash"):
                raise EvaluationError("MODEL_VERSION_MISMATCH", "manifest 與 report 的 model_spec_hash 不一致")
            if manifest.get("dataset_snapshot_id") != report.get("dataset_snapshot_id"):
                raise EvaluationError("MODEL_VERSION_MISMATCH", "manifest 與 report 的 snapshot 不一致")

        now = timestamp or _now()
        record: dict[str, Any] = {
            "schema_version": 1,
            "model_version_id": report["model_version_id"],
            "model_id": model_id,
            "version": version,
            "model_spec_id": model_spec_id,
            "model_spec_hash": report["model_spec_hash"],
            "source_run_id": source_run_id,
            "artifact_id": artifact_id,
            "artifact_sha256": report["model_artifact_sha256"],
            "dataset_snapshot_id": report["dataset_snapshot_id"],
            "evaluation_report_id": report["evaluation_id"],
            "status": "candidate",
            "human_review_status": "pending",
            "created_at": now,
            "updated_at": now,
        }
        try:
            validate_model_version(
                record,
                report=report,
                artifact_record=artifact_record,
                model_package=model_package,
                template_approval=template_approval,
            )
        except Exception as exc:
            raise _contract_error(exc) from exc

        def _store(conn: sqlite3.Connection) -> dict[str, Any]:
            stored = self.store.store_candidate(record, connection=conn)
            self.store.append_audit_entry(
                timestamp=now,
                actor=actor,
                event_type="model_version_candidate_created",
                subject_ref=record["model_version_id"],
                payload={
                    "status": record["status"],
                    "human_review_status": record["human_review_status"],
                    "evaluation_report_id": record["evaluation_report_id"],
                    "artifact_id": record["artifact_id"],
                    "artifact_sha256": record["artifact_sha256"],
                    "dataset_snapshot_id": record["dataset_snapshot_id"],
                },
                connection=conn,
            )
            return stored

        if connection is not None:
            return _store(connection)
        with self.store.transaction() as tx:
            return _store(tx)

    def get_candidate(self, model_version_id: str) -> dict[str, Any]:
        return self.store.get_candidate(model_version_id)

    def list_candidates(self) -> list[dict[str, Any]]:
        return self.store.list_candidates()


__all__ = ["CandidateModelVersionService"]
