from __future__ import annotations

from pathlib import Path

import pytest

from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.loader import compute_template_sha256
from backend.ai_platform.evaluation.store import EvaluationStore
from backend.ai_platform.evaluation.templates import TemplateRegistry


def test_template_approval_list_revoke_preserves_immutable_record_and_audit(tmp_path: Path) -> None:
    store = EvaluationStore(tmp_path / "store.sqlite3")
    registry = TemplateRegistry(store)
    expected_sha = compute_template_sha256(root=Path("."), template_id="TPL-0001")
    record = registry.approve(
        template_id="TPL-0001",
        template_version="1.0.0",
        approved_by="dr-reviewer",
        approval_record_id="APR-TPL-0001",
        timestamp="2026-12-21T01:00:00Z",
    )
    assert record["template_sha256"] == expected_sha
    assert record["approved_by"] == "dr-reviewer"
    assert record["approval_record_id"] == "APR-TPL-0001"
    listed = registry.list_templates()
    assert len(listed) == 1
    assert listed[0]["status"] == "active"
    assert registry.get_active("TPL-0001", "1.0.0") == record
    assert registry.verify_for_evaluation(template_id="TPL-0001", template_hash=expected_sha) == record
    chain = store.verify_audit_chain()
    assert [entry["event_type"] for entry in chain] == ["template_approved"]
    assert chain[0]["subject_ref"] == "TPL-0001"

    revoked = registry.revoke(
        approval_record_id="APR-TPL-0001",
        reason="template deprecated",
        timestamp="2026-12-21T02:00:00Z",
    )
    assert revoked["status"] == "revoked"
    assert revoked["revoked_at"] == "2026-12-21T02:00:00Z"
    assert revoked["revoke_reason"] == "template deprecated"
    # Original immutable approval fields remain unchanged.
    assert revoked["approved_by"] == record["approved_by"]
    assert revoked["approved_at"] == record["approved_at"]
    assert revoked["template_sha256"] == record["template_sha256"]
    assert revoked["updated_at"] == record["updated_at"]
    with pytest.raises(EvaluationError) as exc:
        registry.get_active("TPL-0001")
    assert exc.value.code == "TEMPLATE_NOT_APPROVED"
    assert registry.get_approval("APR-TPL-0001")["status"] == "revoked"
    assert [entry["event_type"] for entry in store.verify_audit_chain()] == [
        "template_approved",
        "template_revoked",
    ]
    store.close()


def test_template_approval_rejects_unapproved_hash_mismatch_and_missing_metadata(tmp_path: Path) -> None:
    store = EvaluationStore(tmp_path / "store.sqlite3")
    registry = TemplateRegistry(store)
    with pytest.raises(EvaluationError) as unknown:
        registry.approve(
            template_id="TPL-9999",
            template_version="1.0.0",
            approved_by="reviewer",
            approval_record_id="APR-X",
        )
    assert unknown.value.code == "TEMPLATE_NOT_APPROVED"
    with pytest.raises(EvaluationError) as mismatch:
        registry.approve(
            template_id="TPL-0001",
            template_version="1.0.0",
            approved_by="reviewer",
            approval_record_id="APR-X",
            expected_sha256="0" * 64,
        )
    assert mismatch.value.code == "TEMPLATE_MISMATCH"
    with pytest.raises(EvaluationError) as no_approver:
        registry.approve(
            template_id="TPL-0001",
            template_version="1.0.0",
            approved_by=" ",
            approval_record_id="APR-X",
        )
    assert no_approver.value.code == "APPROVAL_REQUIRED"
    with pytest.raises(EvaluationError) as no_record:
        registry.approve(
            template_id="TPL-0001",
            template_version="1.0.0",
            approved_by="reviewer",
            approval_record_id="",
        )
    assert no_record.value.code == "APPROVAL_REQUIRED"
    # No approval or audit written on failures.
    assert registry.list_templates() == []
    assert store.verify_audit_chain() == []

    approved = registry.approve(
        template_id="TPL-0001",
        template_version="1.0.0",
        approved_by="reviewer",
        approval_record_id="APR-TPL-0001",
    )
    with pytest.raises(EvaluationError) as duplicate:
        registry.approve(
            template_id="TPL-0001",
            template_version="1.0.0",
            approved_by="reviewer-2",
            approval_record_id="APR-TPL-0002",
        )
    assert duplicate.value.code == "TEMPLATE_ALREADY_APPROVED"
    with pytest.raises(EvaluationError) as verify_mismatch:
        registry.verify_for_evaluation(template_id="TPL-0001", template_hash="0" * 64)
    assert verify_mismatch.value.code == "TEMPLATE_MISMATCH"
    with pytest.raises(EvaluationError) as no_version:
        registry.get_active("TPL-0001", "2.0.0")
    assert no_version.value.code == "TEMPLATE_NOT_APPROVED"
    assert approved["approval_record_id"] == "APR-TPL-0001"
    # Server-side recompute notices repo template source changes.
    root_copy = tmp_path / "repo"
    source_dir = root_copy / "backend" / "training"
    source_dir.mkdir(parents=True)
    for relative in ("backend/training/eegnet.py", "backend/training/preprocess.py"):
        target = root_copy / relative
        target.write_text(Path(relative).read_text(encoding="utf-8"), encoding="utf-8")
    repo_registry = TemplateRegistry(store, root=root_copy)
    (source_dir / "eegnet.py").write_text("tampered\n", encoding="utf-8")
    with pytest.raises(EvaluationError) as source_exc:
        repo_registry.verify_for_evaluation(
            template_id="TPL-0001",
            template_hash=approved["template_sha256"],
        )
    assert source_exc.value.code == "TEMPLATE_MISMATCH"
    store.close()
