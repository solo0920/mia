from __future__ import annotations

import copy
import json
import sqlite3
from pathlib import Path

import pytest

from backend.ai_platform.canonical import record_hash
from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.store import EvaluationStore
from backend.tests.evaluation_fixtures import paper_exercise_records


def test_fresh_database_migrates_to_schema_version_2_and_reopens(tmp_path: Path) -> None:
    db = tmp_path / "control-plane.sqlite3"
    records = paper_exercise_records()
    store = EvaluationStore(db)
    assert store.schema_version == 2
    raw = sqlite3.connect(db)
    assert raw.execute("PRAGMA user_version").fetchone()[0] == 2
    tables = {row[0] for row in raw.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {
        "evaluation_manifests",
        "evaluation_reports",
        "test_evaluation_usages",
        "model_template_approvals",
        "model_versions_candidate",
        "audit_entries",
    }.issubset(tables)
    raw.close()
    store.store_manifest(records["evaluation-manifest.json"])
    store.close()

    reopened = EvaluationStore(db)
    assert reopened.get_manifest(records["evaluation-manifest.json"]["evaluation_manifest_id"]) == records["evaluation-manifest.json"]
    reopened.close()


def test_migration_from_schema_v1_and_rollback(tmp_path: Path) -> None:
    db = tmp_path / "v1.sqlite3"
    raw = sqlite3.connect(db)
    raw.executescript(
        """
        CREATE TABLE schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL);
        CREATE TABLE audit_entries (sequence INTEGER PRIMARY KEY, entry_json TEXT NOT NULL, entry_hash TEXT NOT NULL UNIQUE);
        INSERT INTO schema_meta (id, schema_version) VALUES (1, 1);
        PRAGMA user_version = 1;
        """
    )
    raw.commit()
    raw.close()
    store = EvaluationStore(db)
    assert store.schema_version == 2
    assert store.verify_audit_chain() == []
    store.append_audit_entry(
        timestamp="2026-12-21T01:00:00Z",
        actor="test",
        event_type="evaluation_store_migrated",
        subject_ref="SYS",
        payload={"schema_version": 2},
    )
    assert len(store.verify_audit_chain()) == 1
    # Rollback removes only additive v2 tables; base audit data remains.
    store.rollback_migration()
    assert store.schema_version == 1
    tables = {row[0] for row in store.connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "evaluation_reports" not in tables
    assert "audit_entries" in tables
    assert len(store.verify_audit_chain()) == 1
    store.close()

    migrated_again = EvaluationStore(db)
    assert migrated_again.schema_version == 2
    assert "evaluation_reports" in {
        row[0] for row in migrated_again.connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    migrated_again.close()


def test_manifest_and_report_are_immutable_and_tamper_detected(tmp_path: Path) -> None:
    records = paper_exercise_records()
    store = EvaluationStore(tmp_path / "store.sqlite3")
    manifest = records["evaluation-manifest.json"]
    store.store_manifest(manifest)
    changed_manifest = copy.deepcopy(manifest)
    changed_manifest["approval_id"] = "APR-CHANGED"
    with pytest.raises(EvaluationError) as manifest_immutable:
        store.store_manifest(changed_manifest)
    assert manifest_immutable.value.code == "EVALUATION_MANIFEST_HASH_MISMATCH"
    changed_manifest["evaluation_manifest_hash"] = record_hash(changed_manifest, "evaluation_manifest_hash")
    with pytest.raises(EvaluationError) as manifest_modified:
        store.store_manifest(changed_manifest)
    assert manifest_modified.value.code == "IMMUTABLE_RECORD_MODIFIED"

    report = records["evaluation-report.json"]
    store.store_report(report)
    assert store.get_report(report["evaluation_id"]) == report
    tampered = copy.deepcopy(report)
    tampered["metrics"]["balanced_accuracy"] = 0.99
    with pytest.raises(EvaluationError) as report_hash_exc:
        store.store_report(tampered)
    assert report_hash_exc.value.code == "EVALUATION_REPORT_HASH_MISMATCH"
    tampered["evaluation_report_hash"] = record_hash(tampered, "evaluation_report_hash")
    with pytest.raises(EvaluationError) as report_modified:
        store.store_report(tampered)
    assert report_modified.value.code == "IMMUTABLE_RECORD_MODIFIED"

    # Direct SQL tampering of stored report metrics is detected on read.
    raw_report = copy.deepcopy(report)
    raw_report["metrics"]["balanced_accuracy"] = 0.5
    store.connection.execute(
        "UPDATE evaluation_reports SET report_json = ? WHERE evaluation_id = ?",
        (json.dumps(raw_report, ensure_ascii=False, sort_keys=True), report["evaluation_id"]),
    )
    with pytest.raises(EvaluationError) as tamper_exc:
        store.get_report(report["evaluation_id"])
    assert tamper_exc.value.code == "EVALUATION_REPORT_HASH_MISMATCH"
    store.close()


def test_transaction_rollback_leaves_no_partial_records(tmp_path: Path) -> None:
    records = paper_exercise_records()
    store = EvaluationStore(tmp_path / "store.sqlite3")
    manifest = records["evaluation-manifest.json"]
    with pytest.raises(RuntimeError):
        with store.transaction() as conn:
            store.store_manifest(manifest, connection=conn)
            store.append_audit_entry(
                timestamp="2026-12-21T01:00:00Z",
                actor="test",
                event_type="manifest_created",
                subject_ref=manifest["evaluation_manifest_id"],
                payload={"evaluation_manifest_hash": manifest["evaluation_manifest_hash"]},
                connection=conn,
            )
            raise RuntimeError("abort transaction")
    assert store.list_manifests() == []
    assert store.verify_audit_chain() == []
    # A failed commit does not corrupt the store; subsequent writes succeed.
    store.store_manifest(manifest)
    assert len(store.list_manifests()) == 1
    store.close()


def test_usage_template_candidate_and_audit_tamper_detection(tmp_path: Path) -> None:
    records = paper_exercise_records()
    store = EvaluationStore(tmp_path / "store.sqlite3")
    usage = records["test-evaluation-usage.json"]
    store.store_usage(usage)
    assert store.get_usage(usage["evaluation_id"]) == usage
    assert store.list_usages(test_split_hash=usage["test_split_hash"]) == [usage]

    missing = copy.deepcopy(usage)
    missing["evaluation_id"] = "EVAL-0002"
    missing["approval_id"] = None
    with pytest.raises(EvaluationError) as approval_exc:
        store.store_usage(missing)
    assert approval_exc.value.code == "CONFIRMATORY_APPROVAL_REQUIRED"
    reused = copy.deepcopy(missing)
    reused["approval_id"] = usage["approval_id"]
    with pytest.raises(EvaluationError) as reuse_exc:
        store.store_usage(reused)
    assert reuse_exc.value.code == "REPEAT_APPROVAL_REUSED"

    template = records["model-template-approval.json"]
    store.store_template_approval(template)
    active = store.get_active_template_row(template["template_id"])
    assert active["approval"] == template
    assert active["revoked_at"] is None
    revoked = store.revoke_template(
        template["approval_record_id"],
        revoked_at="2026-12-21T02:00:00Z",
        reason="template withdrawn",
    )
    assert revoked["revoked_at"] == "2026-12-21T02:00:00Z"
    assert revoked["approval"] == template
    with pytest.raises(EvaluationError) as revoked_exc:
        store.get_active_template_row(template["template_id"])
    assert revoked_exc.value.code == "TEMPLATE_NOT_APPROVED"

    candidate = records["model-version.json"]
    store.store_candidate(candidate)
    assert store.get_candidate(candidate["model_version_id"]) == candidate
    invalid_candidate = copy.deepcopy(candidate)
    invalid_candidate["model_version_id"] = "MVER-0099"
    invalid_candidate["status"] = "released"
    with pytest.raises(EvaluationError) as candidate_exc:
        store.store_candidate(invalid_candidate)
    assert candidate_exc.value.code == "MODEL_VERSION_INVALID"

    entry = store.append_audit_entry(
        timestamp="2026-12-21T03:00:00Z",
        actor="test",
        event_type="usage_recorded",
        subject_ref=usage["evaluation_id"],
        payload={"purpose": usage["purpose"]},
    )
    assert entry["sequence"] == 1
    store.append_audit_entry(
        timestamp="2026-12-21T03:01:00Z",
        actor="test",
        event_type="candidate_created",
        subject_ref=candidate["model_version_id"],
        payload={"status": "candidate"},
    )
    chain = store.verify_audit_chain()
    assert len(chain) == 2
    store.connection.execute(
        "UPDATE audit_entries SET entry_json = ? WHERE sequence = 1",
        (json.dumps({**chain[0], "payload": {"purpose": "tampered"}}, ensure_ascii=False, sort_keys=True),),
    )
    with pytest.raises(EvaluationError) as audit_exc:
        store.verify_audit_chain()
    assert audit_exc.value.code == "AUDIT_HASH_MISMATCH"
    store.close()
