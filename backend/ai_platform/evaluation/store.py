"""SQLite control-plane storage for Evaluation Center governance.

Schema version 2 is an additive migration over the control-plane SQLite
schema version 1 baseline (audit entries). All immutable records are stored as
canonical JSON together with their hash; reads recompute hashes so direct
database tampering is detected. WAL mode and explicit ``BEGIN IMMEDIATE``
transactions provide durability and rollback semantics.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Mapping, Sequence

from ..canonical import canonical_json, record_hash
from ..domain import (
    build_audit_entry,
    validate_audit_chain,
    validate_audit_entry,
    validate_definition,
    validate_model_template_approval,
)
from .errors import EvaluationError

SCHEMA_VERSION = 2
BASE_SCHEMA_VERSION = 1

_BASE_V1_SQL = """
CREATE TABLE IF NOT EXISTS schema_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_entries (
    sequence INTEGER PRIMARY KEY,
    entry_json TEXT NOT NULL,
    entry_hash TEXT NOT NULL UNIQUE
);
INSERT OR IGNORE INTO schema_meta (id, schema_version) VALUES (1, 1);
"""

_MIGRATION_V2_SQL = """
CREATE TABLE IF NOT EXISTS evaluation_manifests (
    manifest_id TEXT PRIMARY KEY,
    manifest_json TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evaluation_reports (
    evaluation_id TEXT PRIMARY KEY,
    report_json TEXT NOT NULL,
    report_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS test_evaluation_usages (
    evaluation_id TEXT PRIMARY KEY,
    usage_json TEXT NOT NULL,
    test_split_hash TEXT NOT NULL,
    purpose TEXT NOT NULL,
    approval_id TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_test_usages_split ON test_evaluation_usages(test_split_hash);
CREATE TABLE IF NOT EXISTS model_template_approvals (
    approval_record_id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL,
    version TEXT NOT NULL,
    template_sha256 TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    approval_json TEXT NOT NULL,
    revoked_at TEXT,
    revoke_reason TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_template_approvals ON model_template_approvals(template_id, version);
CREATE TABLE IF NOT EXISTS model_versions_candidate (
    model_version_id TEXT PRIMARY KEY,
    record_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""

_V2_TABLES = (
    "evaluation_manifests",
    "evaluation_reports",
    "test_evaluation_usages",
    "model_template_approvals",
    "model_versions_candidate",
)


class EvaluationStore:
    def __init__(self, path: Path | str) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.path), timeout=30.0, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys=ON")
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=FULL")
        self._migrate()

    # -- connection lifecycle -------------------------------------------------
    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None  # type: ignore[assignment]

    def __enter__(self) -> "EvaluationStore":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    @property
    def connection(self) -> sqlite3.Connection:
        if self._conn is None:
            raise EvaluationError("EVALUATION_STORE_CLOSED", "store 已關閉")
        return self._conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        conn = self.connection
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
        except Exception:
            conn.execute("ROLLBACK")
            raise
        else:
            conn.execute("COMMIT")

    def _migrate(self) -> None:
        conn = self.connection
        try:
            version_row = conn.execute("PRAGMA user_version").fetchone()
            user_version = int(version_row[0]) if version_row else 0
        except sqlite3.DatabaseError as exc:
            raise EvaluationError("EVALUATION_STORE_CORRUPTED", "SQLite control-plane 無法讀取") from exc
        if user_version > SCHEMA_VERSION:
            raise EvaluationError("EVALUATION_STORE_SCHEMA_UNSUPPORTED", f"不支援的 schema version：{user_version}")
        if user_version < BASE_SCHEMA_VERSION:
            conn.executescript(_BASE_V1_SQL)
            conn.execute("PRAGMA user_version = 1")
            user_version = 1
        if user_version < SCHEMA_VERSION:
            conn.executescript(_MIGRATION_V2_SQL)
            conn.execute("PRAGMA user_version = 2")
            conn.execute("INSERT INTO schema_meta (id, schema_version) VALUES (1, 2) ON CONFLICT(id) DO UPDATE SET schema_version = 2")
        # Ensure schema_meta row exists and matches.
        conn.execute(
            "INSERT INTO schema_meta (id, schema_version) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET schema_version = excluded.schema_version",
            (SCHEMA_VERSION,),
        )

    @property
    def schema_version(self) -> int:
        row = self.connection.execute("SELECT schema_version FROM schema_meta WHERE id = 1").fetchone()
        return int(row[0]) if row else 0

    def rollback_migration(self) -> None:
        """Rollback v2 additive objects, leaving the v1 base intact."""
        conn = self.connection
        with self.transaction() as tx:
            for table in reversed(_V2_TABLES):
                tx.execute(f"DROP TABLE IF EXISTS {table}")
            tx.execute("UPDATE schema_meta SET schema_version = 1 WHERE id = 1")
            tx.execute("PRAGMA user_version = 1")

    # -- audit ----------------------------------------------------------------
    def append_audit_entry(
        self,
        *,
        timestamp: str,
        actor: str,
        event_type: str,
        subject_ref: str,
        payload: Mapping[str, Any],
        connection: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        def _append(conn: sqlite3.Connection) -> dict[str, Any]:
            last_row = conn.execute(
                "SELECT entry_json FROM audit_entries ORDER BY sequence DESC LIMIT 1"
            ).fetchone()
            previous = json.loads(last_row["entry_json"]) if last_row else None
            sequence = int(previous["sequence"]) + 1 if previous else 1
            prev_hash = previous["entry_hash"] if previous else "0" * 64
            entry = build_audit_entry(
                sequence=sequence,
                timestamp=timestamp,
                actor=actor,
                event_type=event_type,
                subject_ref=subject_ref,
                payload=dict(payload),
                prev_hash=prev_hash,
            )
            validate_audit_entry(entry, previous=previous)
            conn.execute(
                "INSERT INTO audit_entries (sequence, entry_json, entry_hash) VALUES (?, ?, ?)",
                (entry["sequence"], canonical_json(entry), entry["entry_hash"]),
            )
            return entry

        if connection is not None:
            return _append(connection)
        with self.transaction() as tx:
            return _append(tx)

    def list_audit_entries(self) -> list[dict[str, Any]]:
        rows = self.connection.execute("SELECT entry_json FROM audit_entries ORDER BY sequence ASC").fetchall()
        return [json.loads(row["entry_json"]) for row in rows]

    def verify_audit_chain(self) -> list[dict[str, Any]]:
        entries = self.list_audit_entries()
        if not entries:
            return []
        try:
            return validate_audit_chain(entries)
        except Exception as exc:
            code = getattr(exc, "code", "AUDIT_HASH_MISMATCH")
            raise EvaluationError(str(code), str(getattr(exc, "message", str(exc)))) from exc

    # -- evaluation manifests ------------------------------------------------
    def _insert_immutable(
        self,
        conn: sqlite3.Connection,
        *,
        table: str,
        id_column: str,
        record_id: str,
        json_column: str,
        hash_column: str,
        record: Mapping[str, Any],
        record_hash_value: str,
        hash_field: str,
        extra_columns: Mapping[str, Any] | None = None,
        tamper_code: str,
    ) -> dict[str, Any]:
        existing = conn.execute(
            f"SELECT {json_column}, {hash_column} FROM {table} WHERE {id_column} = ?", (record_id,)
        ).fetchone()
        serialized = canonical_json(record)
        if existing is not None:
            if existing[hash_column] == record_hash_value and existing[json_column] == serialized:
                return dict(record)
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", f"{table} 不可變紀錄不得原地修改：{record_id}")
        columns = [id_column, json_column, hash_column, *(extra_columns or {}).keys()]
        values = [record_id, serialized, record_hash_value, *(extra_columns or {}).values()]
        placeholders = ", ".join("?" for _ in columns)
        conn.execute(
            f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({placeholders})",
            values,
        )
        return dict(record)

    def store_manifest(self, manifest: Mapping[str, Any], *, connection: sqlite3.Connection | None = None) -> dict[str, Any]:
        body = dict(manifest)
        if body.get("updated_at") != body.get("created_at"):
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "immutable EvaluationManifest 必須 updated_at == created_at")
        expected_hash = record_hash(body, "evaluation_manifest_hash")
        if body.get("evaluation_manifest_hash") != expected_hash:
            raise EvaluationError("EVALUATION_MANIFEST_HASH_MISMATCH", "evaluation_manifest_hash 不一致")
        manifest_id = body.get("evaluation_manifest_id")
        if not isinstance(manifest_id, str) or not manifest_id:
            raise EvaluationError("EVALUATION_MANIFEST_INVALID", "缺少 evaluation_manifest_id")
        try:
            validate_definition("evaluationManifest", body)
        except Exception as exc:
            raise EvaluationError(str(getattr(exc, "code", "EVALUATION_MANIFEST_INVALID")), str(exc)) from exc

        def _store(conn: sqlite3.Connection) -> dict[str, Any]:
            return self._insert_immutable(
                conn,
                table="evaluation_manifests",
                id_column="manifest_id",
                record_id=manifest_id,
                json_column="manifest_json",
                hash_column="manifest_hash",
                record=body,
                record_hash_value=expected_hash,
                hash_field="evaluation_manifest_hash",
                extra_columns={"created_at": body["created_at"]},
                tamper_code="EVALUATION_MANIFEST_HASH_MISMATCH",
            )

        if connection is not None:
            return _store(connection)
        with self.transaction() as tx:
            return _store(tx)

    def get_manifest(self, manifest_id: str) -> dict[str, Any]:
        row = self.connection.execute(
            "SELECT manifest_json, manifest_hash FROM evaluation_manifests WHERE manifest_id = ?",
            (manifest_id,),
        ).fetchone()
        if row is None:
            raise EvaluationError("EVALUATION_MANIFEST_NOT_FOUND", f"找不到 evaluation manifest：{manifest_id}")
        try:
            manifest = json.loads(row["manifest_json"])
        except json.JSONDecodeError as exc:
            raise EvaluationError("EVALUATION_MANIFEST_HASH_MISMATCH", "manifest JSON 損壞") from exc
        if not isinstance(manifest, dict):
            raise EvaluationError("EVALUATION_MANIFEST_HASH_MISMATCH", "manifest 格式無效")
        if manifest.get("updated_at") != manifest.get("created_at"):
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "immutable EvaluationManifest 遭修改")
        actual_hash = record_hash(manifest, "evaluation_manifest_hash")
        if manifest.get("evaluation_manifest_hash") != actual_hash or actual_hash != row["manifest_hash"]:
            raise EvaluationError("EVALUATION_MANIFEST_HASH_MISMATCH", "EvaluationManifest hash 驗證失敗")
        return manifest

    def list_manifests(self) -> list[dict[str, Any]]:
        rows = self.connection.execute("SELECT manifest_id FROM evaluation_manifests ORDER BY created_at, manifest_id").fetchall()
        return [self.get_manifest(row["manifest_id"]) for row in rows]

    # -- evaluation reports ---------------------------------------------------
    def store_report(self, report: Mapping[str, Any], *, connection: sqlite3.Connection | None = None) -> dict[str, Any]:
        body = dict(report)
        if body.get("updated_at") != body.get("created_at"):
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "immutable EvaluationReport 必須 updated_at == created_at")
        expected_hash = record_hash(body, "evaluation_report_hash")
        if body.get("evaluation_report_hash") != expected_hash:
            raise EvaluationError("EVALUATION_REPORT_HASH_MISMATCH", "evaluation_report_hash 不一致")
        evaluation_id = body.get("evaluation_id")
        if not isinstance(evaluation_id, str) or not evaluation_id:
            raise EvaluationError("EVALUATION_REPORT_INVALID", "缺少 evaluation_id")
        status = body.get("status")
        if status not in {"complete", "environment_mismatch", "reproducibility_warning", "failed"}:
            raise EvaluationError("EVALUATION_STATUS_INVALID", "EvaluationReport status 無效")
        try:
            validate_definition("evaluationReport", body)
        except Exception as exc:
            raise EvaluationError(str(getattr(exc, "code", "EVALUATION_REPORT_INVALID")), str(exc)) from exc

        def _store(conn: sqlite3.Connection) -> dict[str, Any]:
            return self._insert_immutable(
                conn,
                table="evaluation_reports",
                id_column="evaluation_id",
                record_id=evaluation_id,
                json_column="report_json",
                hash_column="report_hash",
                record=body,
                record_hash_value=expected_hash,
                hash_field="evaluation_report_hash",
                extra_columns={"status": status, "created_at": body["created_at"]},
                tamper_code="EVALUATION_REPORT_HASH_MISMATCH",
            )

        if connection is not None:
            return _store(connection)
        with self.transaction() as tx:
            return _store(tx)

    def get_report(self, evaluation_id: str) -> dict[str, Any]:
        row = self.connection.execute(
            "SELECT report_json, report_hash, status FROM evaluation_reports WHERE evaluation_id = ?",
            (evaluation_id,),
        ).fetchone()
        if row is None:
            raise EvaluationError("EVALUATION_REPORT_NOT_FOUND", f"找不到 evaluation report：{evaluation_id}")
        try:
            report = json.loads(row["report_json"])
        except json.JSONDecodeError as exc:
            raise EvaluationError("EVALUATION_REPORT_HASH_MISMATCH", "report JSON 損壞") from exc
        if not isinstance(report, dict):
            raise EvaluationError("EVALUATION_REPORT_HASH_MISMATCH", "report 格式無效")
        if report.get("updated_at") != report.get("created_at"):
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "immutable EvaluationReport 遭修改")
        actual_hash = record_hash(report, "evaluation_report_hash")
        if report.get("evaluation_report_hash") != actual_hash or actual_hash != row["report_hash"]:
            raise EvaluationError("EVALUATION_REPORT_HASH_MISMATCH", "EvaluationReport hash 驗證失敗")
        if report.get("status") != row["status"]:
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "EvaluationReport status 與儲存索引不一致")
        return report

    def list_reports(self) -> list[dict[str, Any]]:
        rows = self.connection.execute("SELECT evaluation_id FROM evaluation_reports ORDER BY created_at, evaluation_id").fetchall()
        return [self.get_report(row["evaluation_id"]) for row in rows]

    # -- test evaluation usages ----------------------------------------------
    def store_usage(self, usage: Mapping[str, Any], *, connection: sqlite3.Connection | None = None) -> dict[str, Any]:
        body = dict(usage)
        try:
            validate_definition("testEvaluationUsage", body)
        except Exception as exc:
            raise EvaluationError(str(getattr(exc, "code", "TEST_USAGE_INVALID")), str(exc)) from exc
        evaluation_id = body["evaluation_id"]
        purpose = body["purpose"]
        approval_id = body.get("approval_id")
        if purpose == "confirmatory":
            if not isinstance(approval_id, str) or approval_id.strip() == "":
                raise EvaluationError("CONFIRMATORY_APPROVAL_REQUIRED", "confirmatory test evaluation 必須有 approval_id")

        def _store(conn: sqlite3.Connection) -> dict[str, Any]:
            existing = conn.execute(
                "SELECT usage_json FROM test_evaluation_usages WHERE evaluation_id = ?", (evaluation_id,)
            ).fetchone()
            if existing is not None:
                if existing["usage_json"] == canonical_json(body):
                    return body
                raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "TestEvaluationUsage 不可原地修改")
            if purpose == "confirmatory":
                reused = conn.execute(
                    "SELECT evaluation_id FROM test_evaluation_usages WHERE test_split_hash = ? AND purpose = 'confirmatory' AND approval_id = ?",
                    (body["test_split_hash"], approval_id),
                ).fetchone()
                if reused is not None:
                    raise EvaluationError("REPEAT_APPROVAL_REUSED", "同一 test_split_hash 重複 confirmatory 不得重用相同 approval_id")
            conn.execute(
                "INSERT INTO test_evaluation_usages (evaluation_id, usage_json, test_split_hash, purpose, approval_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (
                    evaluation_id,
                    canonical_json(body),
                    body["test_split_hash"],
                    purpose,
                    approval_id,
                    body["created_at"],
                ),
            )
            return body

        if connection is not None:
            return _store(connection)
        with self.transaction() as tx:
            return _store(tx)

    def _usage_from_row(self, row: sqlite3.Row) -> dict[str, Any]:
        try:
            usage = json.loads(row["usage_json"])
        except json.JSONDecodeError as exc:
            raise EvaluationError("TEST_USAGE_INVALID", "usage JSON 損壞") from exc
        validate_definition("testEvaluationUsage", usage)
        return usage

    def get_usage(self, evaluation_id: str) -> dict[str, Any]:
        row = self.connection.execute(
            "SELECT usage_json FROM test_evaluation_usages WHERE evaluation_id = ?", (evaluation_id,)
        ).fetchone()
        if row is None:
            raise EvaluationError("TEST_USAGE_NOT_FOUND", f"找不到 test evaluation usage：{evaluation_id}")
        return self._usage_from_row(row)

    def list_usages(
        self,
        *,
        test_split_hash: str | None = None,
        purpose: str | None = None,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if test_split_hash is not None:
            clauses.append("test_split_hash = ?")
            params.append(test_split_hash)
        if purpose is not None:
            clauses.append("purpose = ?")
            params.append(purpose)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = self.connection.execute(
            f"SELECT usage_json FROM test_evaluation_usages {where} ORDER BY created_at, evaluation_id",
            params,
        ).fetchall()
        return [self._usage_from_row(row) for row in rows]

    # -- template approvals ---------------------------------------------------
    def store_template_approval(self, record: Mapping[str, Any], *, connection: sqlite3.Connection | None = None) -> dict[str, Any]:
        body = dict(record)
        try:
            validate_model_template_approval(body)
        except Exception as exc:
            raise EvaluationError(str(getattr(exc, "code", "APPROVAL_REQUIRED")), str(exc)) from exc
        approval_record_id = body["approval_record_id"]

        def _store(conn: sqlite3.Connection) -> dict[str, Any]:
            existing = conn.execute(
                "SELECT approval_json FROM model_template_approvals WHERE approval_record_id = ?",
                (approval_record_id,),
            ).fetchone()
            if existing is not None:
                if existing["approval_json"] == canonical_json(body):
                    return body
                raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "template approval 不可原地修改")
            active = conn.execute(
                "SELECT approval_record_id FROM model_template_approvals WHERE template_id = ? AND version = ? AND revoked_at IS NULL",
                (body["template_id"], body["template_version"]),
            ).fetchone()
            if active is not None:
                raise EvaluationError("TEMPLATE_ALREADY_APPROVED", "此 template_id/version 已有有效核准紀錄")
            conn.execute(
                """
                INSERT INTO model_template_approvals (
                    approval_record_id, template_id, version, template_sha256, approved_by,
                    approved_at, approval_json, revoked_at, revoke_reason, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
                """,
                (
                    approval_record_id,
                    body["template_id"],
                    body["template_version"],
                    body["template_sha256"],
                    body["approved_by"],
                    body["approved_at"],
                    canonical_json(body),
                    body["created_at"],
                ),
            )
            return body

        if connection is not None:
            return _store(connection)
        with self.transaction() as tx:
            return _store(tx)

    def _template_row(self, row: sqlite3.Row) -> dict[str, Any]:
        try:
            record = json.loads(row["approval_json"])
        except json.JSONDecodeError as exc:
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "template approval JSON 損壞") from exc
        validate_model_template_approval(record)
        if (
            record["approval_record_id"] != row["approval_record_id"]
            or record["template_id"] != row["template_id"]
            or record["template_version"] != row["version"]
            or record["template_sha256"] != row["template_sha256"]
            or record["approved_by"] != row["approved_by"]
            or record["approved_at"] != row["approved_at"]
        ):
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "template approval 索引與不可變紀錄不一致")
        return {
            "approval": record,
            "revoked_at": row["revoked_at"],
            "revoke_reason": row["revoke_reason"],
        }

    def list_template_rows(self, *, include_revoked: bool = True) -> list[dict[str, Any]]:
        where = "" if include_revoked else "WHERE revoked_at IS NULL"
        rows = self.connection.execute(
            f"SELECT * FROM model_template_approvals {where} ORDER BY created_at, approval_record_id"
        ).fetchall()
        return [self._template_row(row) for row in rows]

    def get_template_row(self, approval_record_id: str) -> dict[str, Any]:
        row = self.connection.execute(
            "SELECT * FROM model_template_approvals WHERE approval_record_id = ?", (approval_record_id,)
        ).fetchone()
        if row is None:
            raise EvaluationError("TEMPLATE_NOT_APPROVED", f"找不到 template approval：{approval_record_id}")
        return self._template_row(row)

    def get_active_template_row(self, template_id: str, template_version: str | None = None) -> dict[str, Any]:
        if template_version is None:
            row = self.connection.execute(
                "SELECT * FROM model_template_approvals WHERE template_id = ? AND revoked_at IS NULL ORDER BY approved_at DESC, approval_record_id DESC LIMIT 1",
                (template_id,),
            ).fetchone()
        else:
            row = self.connection.execute(
                "SELECT * FROM model_template_approvals WHERE template_id = ? AND version = ? AND revoked_at IS NULL ORDER BY approved_at DESC, approval_record_id DESC LIMIT 1",
                (template_id, template_version),
            ).fetchone()
        if row is None:
            raise EvaluationError("TEMPLATE_NOT_APPROVED", f"模板未核准或已撤銷：{template_id}")
        return self._template_row(row)

    def revoke_template(
        self,
        approval_record_id: str,
        *,
        revoked_at: str,
        reason: str,
        connection: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        if not reason or not reason.strip():
            raise EvaluationError("APPROVAL_REQUIRED", "撤銷理由不得為空")

        def _revoke(conn: sqlite3.Connection) -> dict[str, Any]:
            row = conn.execute(
                "SELECT * FROM model_template_approvals WHERE approval_record_id = ?", (approval_record_id,)
            ).fetchone()
            if row is None:
                raise EvaluationError("TEMPLATE_NOT_APPROVED", f"找不到 template approval：{approval_record_id}")
            entry = self._template_row(row)
            if entry["revoked_at"] is None:
                conn.execute(
                    "UPDATE model_template_approvals SET revoked_at = ?, revoke_reason = ? WHERE approval_record_id = ?",
                    (revoked_at, reason.strip(), approval_record_id),
                )
            return self.get_template_row(approval_record_id)

        if connection is not None:
            return _revoke(connection)
        with self.transaction() as tx:
            return _revoke(tx)

    # -- candidate model versions --------------------------------------------
    def store_candidate(self, record: Mapping[str, Any], *, connection: sqlite3.Connection | None = None) -> dict[str, Any]:
        body = dict(record)
        try:
            validate_definition("modelVersion", body)
        except Exception as exc:
            raise EvaluationError(str(getattr(exc, "code", "MODEL_VERSION_INVALID")), str(exc)) from exc
        if body.get("status") != "candidate" or body.get("human_review_status") != "pending":
            raise EvaluationError("MODEL_VERSION_INVALID", "此 change 只允許建立 candidate / human_review pending")
        model_version_id = body["model_version_id"]
        serialized = canonical_json(body)

        def _store(conn: sqlite3.Connection) -> dict[str, Any]:
            existing = conn.execute(
                "SELECT record_json FROM model_versions_candidate WHERE model_version_id = ?", (model_version_id,)
            ).fetchone()
            if existing is not None:
                if existing["record_json"] == serialized:
                    return body
                raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "candidate ModelVersion 不可原地修改")
            conn.execute(
                "INSERT INTO model_versions_candidate (model_version_id, record_json, created_at) VALUES (?, ?, ?)",
                (model_version_id, serialized, body["created_at"]),
            )
            return body

        if connection is not None:
            return _store(connection)
        with self.transaction() as tx:
            return _store(tx)

    def get_candidate(self, model_version_id: str) -> dict[str, Any]:
        row = self.connection.execute(
            "SELECT record_json FROM model_versions_candidate WHERE model_version_id = ?", (model_version_id,)
        ).fetchone()
        if row is None:
            raise EvaluationError("MODEL_VERSION_NOT_FOUND", f"找不到 candidate ModelVersion：{model_version_id}")
        record = json.loads(row["record_json"])
        validate_definition("modelVersion", record)
        return record

    def list_candidates(self) -> list[dict[str, Any]]:
        rows = self.connection.execute(
            "SELECT model_version_id FROM model_versions_candidate ORDER BY created_at, model_version_id"
        ).fetchall()
        return [self.get_candidate(row["model_version_id"]) for row in rows]


# Compatibility naming used by some callers/tests.
ControlPlaneEvaluationStore = EvaluationStore

__all__ = [
    "BASE_SCHEMA_VERSION",
    "ControlPlaneEvaluationStore",
    "EvaluationStore",
    "SCHEMA_VERSION",
]
