"""Model Template Approval registry for the Evaluation Center."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from ..domain import validate_model_template_approval
from .errors import EvaluationError
from .loader import DEFAULT_TEMPLATE_VERSIONS, ROOT, TEMPLATE_SOURCES, compute_template_sha256
from .store import EvaluationStore


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class TemplateRegistry:
    def __init__(self, store: EvaluationStore, *, root: Path | str = ROOT) -> None:
        self.store = store
        self.root = Path(root)

    def approve(
        self,
        *,
        template_id: str,
        template_version: str | None = None,
        approved_by: str,
        approval_record_id: str,
        timestamp: str | None = None,
        expected_sha256: str | None = None,
        actor: str = "evaluation-governance",
    ) -> dict[str, Any]:
        version = template_version or DEFAULT_TEMPLATE_VERSIONS.get(template_id)
        if not version:
            raise EvaluationError("TEMPLATE_NOT_APPROVED", f"未知模板或缺少版本：{template_id}")
        if template_id not in TEMPLATE_SOURCES:
            raise EvaluationError("TEMPLATE_NOT_APPROVED", f"模板不在 repo 核准清單：{template_id}")
        if not isinstance(approved_by, str) or not approved_by.strip():
            raise EvaluationError("APPROVAL_REQUIRED", "approved_by 不得為空")
        if not isinstance(approval_record_id, str) or not approval_record_id.strip():
            raise EvaluationError("APPROVAL_REQUIRED", "approval_record_id 不得為空")
        server_sha256 = compute_template_sha256(self.root, template_id)
        if expected_sha256 is not None and expected_sha256 != server_sha256:
            raise EvaluationError("TEMPLATE_MISMATCH", "提供 hash 與 server 端重算模板 source hash 不符")
        now = timestamp or _now()
        record: dict[str, Any] = {
            "schema_version": 1,
            "template_id": template_id,
            "template_version": version,
            "template_sha256": server_sha256,
            "approved_by": approved_by.strip(),
            "approved_at": now,
            "approval_record_id": approval_record_id.strip(),
            "created_at": now,
            "updated_at": now,
        }
        validate_model_template_approval(record)
        with self.store.transaction() as conn:
            existing = conn.execute(
                "SELECT approval_json FROM model_template_approvals WHERE approval_record_id = ?",
                (record["approval_record_id"],),
            ).fetchone()
            stored = self.store.store_template_approval(record, connection=conn)
            if existing is None:
                self.store.append_audit_entry(
                    timestamp=now,
                    actor=actor,
                    event_type="template_approved",
                    subject_ref=template_id,
                    payload={
                        "template_id": template_id,
                        "template_version": version,
                        "template_sha256": server_sha256,
                        "approval_record_id": record["approval_record_id"],
                    },
                    connection=conn,
                )
        return stored

    def _flat(self, row: Mapping[str, Any]) -> dict[str, Any]:
        record = dict(row["approval"])
        record["revoked_at"] = row.get("revoked_at")
        record["revoke_reason"] = row.get("revoke_reason")
        record["status"] = "revoked" if row.get("revoked_at") else "active"
        return record

    def list_templates(self, *, include_revoked: bool = True) -> list[dict[str, Any]]:
        return [self._flat(row) for row in self.store.list_template_rows(include_revoked=include_revoked)]

    def get_approval(self, approval_record_id: str) -> dict[str, Any]:
        return self._flat(self.store.get_template_row(approval_record_id))

    def get_active(self, template_id: str, template_version: str | None = None) -> dict[str, Any]:
        row = self.store.get_active_template_row(template_id, template_version)
        return dict(row["approval"])

    def revoke(
        self,
        *,
        approval_record_id: str,
        reason: str,
        timestamp: str | None = None,
        actor: str = "evaluation-governance",
    ) -> dict[str, Any]:
        now = timestamp or _now()
        if not isinstance(reason, str) or not reason.strip():
            raise EvaluationError("APPROVAL_REQUIRED", "撤銷理由不得為空")
        with self.store.transaction() as conn:
            row = conn.execute(
                "SELECT template_id FROM model_template_approvals WHERE approval_record_id = ?",
                (approval_record_id,),
            ).fetchone()
            if row is None:
                raise EvaluationError("TEMPLATE_NOT_APPROVED", f"找不到 template approval：{approval_record_id}")
            updated = self.store.revoke_template(
                approval_record_id,
                revoked_at=now,
                reason=reason,
                connection=conn,
            )
            self.store.append_audit_entry(
                timestamp=now,
                actor=actor,
                event_type="template_revoked",
                subject_ref=updated["approval"]["template_id"],
                payload={
                    "approval_record_id": approval_record_id,
                    "template_id": updated["approval"]["template_id"],
                    "template_version": updated["approval"]["template_version"],
                    "revoke_reason": reason.strip(),
                },
                connection=conn,
            )
        return self._flat(updated)

    def verify_for_evaluation(
        self,
        *,
        template_id: str,
        template_hash: str,
        template_version: str | None = None,
    ) -> dict[str, Any]:
        try:
            approval = self.get_active(template_id, template_version)
        except EvaluationError:
            raise
        if approval["template_sha256"] != template_hash:
            raise EvaluationError("TEMPLATE_MISMATCH", "EvaluationManifest template_hash 與核准模板不一致")
        current_sha = compute_template_sha256(self.root, template_id)
        if current_sha != approval["template_sha256"]:
            raise EvaluationError("TEMPLATE_MISMATCH", "repo 模板 source files hash 已變更，與核准紀錄不符")
        return approval

    def verify_template_sources(self, *, template_id: str, expected_sha256: str) -> str:
        current = compute_template_sha256(self.root, template_id)
        if current != expected_sha256:
            raise EvaluationError("TEMPLATE_MISMATCH", "模板 source hash 不符")
        return current


__all__ = ["TemplateRegistry"]
