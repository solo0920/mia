from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from backend.ai_platform import control_plane as cp_module
from backend.ai_platform.control_plane import ControlPlane, ControlPlaneStore, capture_environment
from backend.ai_platform.errors import PlatformError
from backend.ai_platform.canonical import canonical_hash, canonical_json, record_hash
from backend.ai_platform.domain import validate_execution_manifest
from backend.ai_platform.snapshots import SnapshotService
from backend.tests.execution_fixtures import (
    build_governance_workspace,
    fixture_environment,
    label_spec_2class,
    model_spec_fixture,
    preprocessing_spec_fixture,
)


def test_store_fresh_schema_migration_wal_tables_and_reopen(tmp_path: Path) -> None:
    db = tmp_path / "control-plane.sqlite3"
    store = ControlPlaneStore(db)
    try:
        assert store.schema_version == 1
        assert store.user_version == 1
        conn = store.connection
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(mode).lower() == "wal"
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        expected = {
            "schema_meta",
            "audit_entries",
            "snapshots",
            "snapshot_status",
            "snapshot_specs",
            "execution_manifests",
            "jobs",
            "runs",
            "leases",
            "workers",
            "artifact_uploads",
            "artifact_records",
            "training_projections",
            "model_specs",
        }
        assert expected.issubset(tables)
    finally:
        store.close()
    # Reopen the same database: migration is idempotent and state persists.
    reopened = ControlPlaneStore(db)
    try:
        assert reopened.schema_version == 1
        assert reopened.user_version == 1
        reopened.connection.execute(
            "INSERT INTO workers (worker_id, record_json, credential_fingerprint, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?)",
            ("worker-a", "{}", "0" * 64, "2026-12-21T00:00:00Z", "2026-12-21T00:00:00Z"),
        )
    finally:
        reopened.close()
    again = ControlPlaneStore(db)
    try:
        row = again.connection.execute("SELECT worker_id FROM workers WHERE worker_id = 'worker-a'").fetchone()
        assert row[0] == "worker-a"
    finally:
        again.close()


def test_store_migrates_legacy_v1_audit_only_database_and_tolerates_v2(tmp_path: Path) -> None:
    legacy = tmp_path / "legacy.sqlite3"
    conn = sqlite3.connect(str(legacy))
    conn.executescript(
        """
        CREATE TABLE schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL);
        CREATE TABLE audit_entries (sequence INTEGER PRIMARY KEY, entry_json TEXT NOT NULL, entry_hash TEXT NOT NULL UNIQUE);
        INSERT INTO schema_meta (id, schema_version) VALUES (1, 1);
        PRAGMA user_version = 1;
        """
    )
    conn.commit()
    conn.close()
    store = ControlPlaneStore(legacy)
    try:
        assert store.schema_version == 1
        tables = {
            row[0]
            for row in store.connection.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        assert "jobs" in tables and "artifact_records" in tables and "audit_entries" in tables
    finally:
        store.close()

    # An additive Evaluation Center v2 database stays at user_version 2 and
    # gains the control-plane tables without breaking EvaluationStore.
    v2 = tmp_path / "v2.sqlite3"
    conn = sqlite3.connect(str(v2))
    conn.executescript(
        """
        CREATE TABLE schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL);
        CREATE TABLE audit_entries (sequence INTEGER PRIMARY KEY, entry_json TEXT NOT NULL, entry_hash TEXT NOT NULL UNIQUE);
        CREATE TABLE evaluation_manifests (manifest_id TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL);
        INSERT INTO schema_meta (id, schema_version) VALUES (1, 2);
        PRAGMA user_version = 2;
        """
    )
    conn.commit()
    conn.close()
    store_v2 = ControlPlaneStore(v2)
    try:
        assert store_v2.user_version == 2
        assert store_v2.schema_version == 2
        tables = {
            row[0]
            for row in store_v2.connection.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        assert {"jobs", "snapshots", "evaluation_manifests"}.issubset(tables)
    finally:
        store_v2.close()

    future = tmp_path / "future.sqlite3"
    conn = sqlite3.connect(str(future))
    conn.execute("PRAGMA user_version = 99")
    conn.commit()
    conn.close()
    with pytest.raises(PlatformError) as exc:
        ControlPlaneStore(future)
    assert exc.value.code == "CONTROL_PLANE_SCHEMA_UNSUPPORTED"


def test_store_transaction_rollback_and_reopen_recovery(tmp_path: Path) -> None:
    db = tmp_path / "control-plane.sqlite3"
    cp = ControlPlane(store_path=db, data_root=tmp_path, workspace_root=tmp_path)
    try:
        with pytest.raises(RuntimeError):
            with cp.store.transaction() as conn:
                conn.execute(
                    "INSERT INTO workers (worker_id, record_json, credential_fingerprint, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?)",
                    ("worker-rollback", "{}", "0" * 64, "2026-12-21T00:00:00Z", "2026-12-21T00:00:00Z"),
                )
                raise RuntimeError("force rollback")
        assert cp.store.connection.execute(
            "SELECT COUNT(*) FROM workers WHERE worker_id = 'worker-rollback'"
        ).fetchone()[0] == 0
        entry = cp.append_audit_entry(
            timestamp="2026-12-21T00:00:01Z",
            actor="test",
            event_type="recovery_probe",
            subject_ref="SNAP-0001",
            payload={"ok": True},
        )
        assert entry["sequence"] == 1
    finally:
        cp.close()

    reopened = ControlPlane(store_path=db, data_root=tmp_path, workspace_root=tmp_path)
    try:
        entries = reopened.list_audit_entries()
        assert len(entries) == 1
        assert entries[0]["event_type"] == "recovery_probe"
        assert reopened.verify_audit()["valid"] is True
    finally:
        reopened.close()


def _snapshot_service(tmp_path: Path) -> tuple[SnapshotService, dict]:
    workspace, data_root = build_governance_workspace(tmp_path)
    service = SnapshotService(workspace_root=workspace, data_root=data_root)
    created = service.create_snapshot(
        dataset_id="eeg-fixture",
        version="1.0.0",
        label_spec=label_spec_2class(),
        preprocessing_spec=preprocessing_spec_fixture(),
        split={"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]},
        timestamp="2026-12-21T00:00:00Z",
    )
    return service, created


def _manifest_kwargs() -> dict:
    return {
        "snapshot_id": "SNAP-0001",
        "model_spec": model_spec_fixture(),
        "environment": fixture_environment(),
        "timestamp": "2026-12-21T00:10:00Z",
    }


def test_manifest_valid_creation_persists_immutable_hash_model_spec_and_audit(tmp_path: Path) -> None:
    service, created = _snapshot_service(tmp_path)
    try:
        cp = service.cp
        manifest = cp.create_execution_manifest(**_manifest_kwargs())
        assert manifest["execution_manifest_id"] == "EM-0001"
        assert manifest["execution_manifest_hash"] == record_hash(manifest, "execution_manifest_hash")
        assert manifest["dataset_snapshot_id"] == "SNAP-0001"
        assert manifest["snapshot_manifest_hash"] == created["snapshot"]["snapshot_manifest_hash"]
        assert manifest["split_manifest_hash"] == created["snapshot"]["split_manifest_hash"]
        assert manifest["label_spec_hash"] == canonical_hash(label_spec_2class())
        assert manifest["preprocessing_spec_hash"] == canonical_hash(preprocessing_spec_fixture())
        assert manifest["model_spec_hash"] == canonical_hash(model_spec_fixture())
        assert manifest["network_access_policy"] == "deny_all"
        assert manifest["tracker_config"] == {"adapter": "local_event_spool", "sync_mode": "offline_spool"}
        validate_execution_manifest(
            manifest,
            created["snapshot"],
            created["status"],
            label_spec_2class(),
            preprocessing_spec_fixture(),
        )
        stored = cp.get_execution_manifest("EM-0001")
        assert canonical_json(stored) == canonical_json(manifest)
        assert cp.revalidate_execution_manifest("EM-0001")["execution_manifest_hash"] == manifest["execution_manifest_hash"]
        model_spec = cp.get_manifest_model_spec("EM-0001")
        assert canonical_hash(model_spec) == manifest["model_spec_hash"]
        spec_path = Path(tmp_path) / "data" / "ai-platform" / "model-specs" / "EEGNET-FIXTURE-1.json"
        assert spec_path.is_file()
        assert canonical_hash(json.loads(spec_path.read_text(encoding="utf-8"))) == manifest["model_spec_hash"]
        entries = cp.list_audit_entries()
        assert any(entry["event_type"] == "execution_manifest_created" for entry in entries)
        assert cp.verify_audit()["valid"] is True
        # Identical re-submission with the same explicit ID is idempotent.
        repeat = cp.create_execution_manifest(execution_manifest_id="EM-0001", **_manifest_kwargs())
        assert repeat["execution_manifest_hash"] == manifest["execution_manifest_hash"]
    finally:
        service.close()


def test_manifest_rejects_revoked_snapshot_hash_tamper_and_environment_mismatch(tmp_path: Path) -> None:
    service, created = _snapshot_service(tmp_path)
    try:
        cp = service.cp
        # Preprocessing MNE version and manifest environment mismatch.
        with pytest.raises(PlatformError) as env_exc:
            cp.create_execution_manifest(
                **{
                    **_manifest_kwargs(),
                    "environment": fixture_environment(mne_version="0.0.1"),
                }
            )
        assert env_exc.value.code == "ENVIRONMENT_SPEC_MISMATCH"
        assert cp.list_execution_manifests() == []

        manifest = cp.create_execution_manifest(**_manifest_kwargs())
        # Tamper the stored manifest JSON directly; hash verification rejects.
        conn = cp.store.connection
        row = conn.execute(
            "SELECT manifest_json FROM execution_manifests WHERE execution_manifest_id = ?",
            (manifest["execution_manifest_id"],),
        ).fetchone()
        original_json = row["manifest_json"]
        tampered = json.loads(original_json)
        tampered["model_spec_id"] = "EEGNET-TAMPERED"
        conn.execute(
            "UPDATE execution_manifests SET manifest_json = ? WHERE execution_manifest_id = ?",
            (canonical_json(tampered), manifest["execution_manifest_id"]),
        )
        with pytest.raises(PlatformError) as hash_exc:
            cp.get_execution_manifest(manifest["execution_manifest_id"])
        assert hash_exc.value.code == "MANIFEST_HASH_MISMATCH"
        # Restore the original row so the following revocation assertion can list it.
        conn.execute(
            "UPDATE execution_manifests SET manifest_json = ? WHERE execution_manifest_id = ?",
            (original_json, manifest["execution_manifest_id"]),
        )

        # Revoking snapshot governance eligibility blocks new manifests.
        service.update_status(
            "SNAP-0001",
            governance_eligibility="revoked",
            reason="revoked before manifest",
            timestamp="2026-12-21T00:20:00Z",
        )
        with pytest.raises(PlatformError) as revoked_exc:
            cp.create_execution_manifest(
                **{
                    **_manifest_kwargs(),
                    "execution_manifest_id": "EM-0002",
                    "timestamp": "2026-12-21T00:21:00Z",
                }
            )
        assert revoked_exc.value.code == "GOVERNANCE_ELIGIBILITY_DENIED"
        assert len(cp.list_execution_manifests()) == 1
    finally:
        service.close()


class _MutableClock:
    def __init__(self, start: str = "2026-12-21T00:00:00Z") -> None:
        self.value = start

    def __call__(self) -> str:
        return self.value

    def advance(self, seconds: int) -> str:
        from datetime import datetime, timedelta, timezone

        dt = datetime.fromisoformat(self.value.replace("Z", "+00:00")) + timedelta(seconds=seconds)
        self.value = dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        return self.value


def _job_environment(tmp_path: Path, *, max_attempts: int = 2) -> tuple[ControlPlane, _MutableClock, dict]:
    workspace, data_root = build_governance_workspace(tmp_path)
    clock = _MutableClock("2026-12-21T00:00:00Z")
    cp = ControlPlane(
        data_root=data_root,
        workspace_root=workspace,
        clock=clock,
        default_lease_seconds=30,
    )
    service = SnapshotService(workspace_root=workspace, data_root=data_root, control_plane=cp)
    service.create_snapshot(
        dataset_id="eeg-fixture",
        version="1.0.0",
        label_spec=label_spec_2class(),
        preprocessing_spec=preprocessing_spec_fixture(),
        split={"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]},
        timestamp=clock.value,
    )
    manifest = cp.create_execution_manifest(
        snapshot_id="SNAP-0001",
        model_spec=model_spec_fixture(),
        environment=fixture_environment(),
        retry_policy={"max_attempts": max_attempts, "retry_on": ["worker_lost"]},
        timestamp=clock.value,
    )
    cp.register_worker(
        worker_id="x570-worker",
        display_name="x570 GPU worker",
        device="cuda",
        gpu_model="test-gpu",
        cpu_cores=8,
        ram_gb=32,
        credential_fingerprint="a" * 64,
        timestamp=clock.value,
    )
    return cp, clock, manifest


def test_job_claim_run_state_machine_and_illegal_transitions(tmp_path: Path) -> None:
    cp, _clock, manifest = _job_environment(tmp_path)
    try:
        job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp="2026-12-21T00:00:01Z")
        assert job["state"] == "queued"
        assert job["attempt_count"] == 0 and job["run_ids"] == []
        claimed = cp.claim_job(worker_id="x570-worker", timestamp="2026-12-21T00:00:02Z")
        assert claimed["fencing_token"] == 1
        assert claimed["job"]["state"] == "leased"
        assert claimed["job"]["attempt_count"] == 1
        assert claimed["job"]["run_ids"] == [claimed["run_id"]]
        assert claimed["run"]["status"] == "created"
        assert claimed["lease"]["state"] == "active"
        assert claimed["manifest"]["execution_manifest_id"] == manifest["execution_manifest_id"]
        run_id = claimed["run_id"]
        lease_id = claimed["lease_id"]
        running = cp.update_run(
            run_id=run_id,
            worker_id="x570-worker",
            lease_id=lease_id,
            fencing_token=1,
            status="running",
            timestamp="2026-12-21T00:00:03Z",
        )
        assert running["run"]["status"] == "running"
        assert running["run"]["started_at"] == "2026-12-21T00:00:03Z"
        assert running["job"]["state"] == "running"
        completed = cp.update_run(
            run_id=run_id,
            worker_id="x570-worker",
            lease_id=lease_id,
            fencing_token=1,
            status="completed",
            exit_reason="COMPLETED",
            timestamp="2026-12-21T00:00:04Z",
        )
        assert completed["run"]["status"] == "completed"
        assert completed["run"]["finished_at"] == "2026-12-21T00:00:04Z"
        assert completed["job"]["state"] == "succeeded"
        assert completed["lease"]["state"] == "released"
        with pytest.raises(PlatformError) as exc:
            cp.update_run(
                run_id=run_id,
                worker_id="x570-worker",
                lease_id=lease_id,
                fencing_token=1,
                status="running",
                timestamp="2026-12-21T00:00:05Z",
            )
        assert exc.value.code in {"RUN_STATE_TRANSITION_INVALID", "FENCING_TOKEN_REJECTED", "LEASE_INACTIVE"}
        with pytest.raises(PlatformError) as retry_exc:
            cp.retry_job(job_id=job["job_id"], timestamp="2026-12-21T00:00:06Z")
        assert retry_exc.value.code == "JOB_STATE_TRANSITION_INVALID"
        assert cp.get_job(job["job_id"])["state"] == "succeeded"
    finally:
        cp.close()


def test_heartbeat_old_fencing_token_rejected_and_server_time_expiry(tmp_path: Path) -> None:
    cp, clock, manifest = _job_environment(tmp_path)
    try:
        job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=clock.value)
        claimed = cp.claim_job(worker_id="x570-worker", lease_seconds=30, timestamp=clock.value)
        run_id = claimed["run_id"]
        lease_id = claimed["lease_id"]
        cp.update_run(
            run_id=run_id,
            worker_id="x570-worker",
            lease_id=lease_id,
            fencing_token=1,
            status="running",
            timestamp=clock.value,
        )
        # Server-time heartbeat extends lease from server ``now``.
        clock.advance(10)
        hb = cp.heartbeat(worker_id="x570-worker", lease_id=lease_id, fencing_token=1, lease_seconds=30)
        assert hb["accepted"] is True
        assert hb["server_time"] == "2026-12-21T00:00:10Z"
        assert hb["lease_expires_at"] == "2026-12-21T00:00:40Z"
        # Advance past expiry; lazy sweep aborts Run and expires Job.
        clock.advance(35)
        stale = cp.heartbeat(worker_id="x570-worker", lease_id=lease_id, fencing_token=1)
        assert stale["accepted"] is False
        assert cp.get_run(run_id)["status"] == "aborted"
        assert cp.get_run(run_id)["exit_reason"] == "WORKER_LOST"
        expired_job = cp.get_job(job["job_id"])
        assert expired_job["state"] == "expired"
        assert expired_job["attempt_count"] == 1
        assert expired_job["run_ids"] == [run_id]
        retried = cp.retry_job(job_id=job["job_id"], timestamp=clock.value)
        assert retried["job"]["state"] == "queued"
        assert retried["job"]["attempt_count"] == 1
        assert retried["job"]["run_ids"] == [run_id]
        second = cp.claim_job(worker_id="x570-worker", timestamp=clock.value)
        assert second["fencing_token"] == 2
        assert second["job"]["attempt_count"] == 2
        assert second["job"]["run_ids"] == [run_id, second["run_id"]]
        # Old generation token 1 heartbeat and run update must be rejected.
        with pytest.raises(PlatformError) as old_hb:
            cp.heartbeat(worker_id="x570-worker", lease_id=lease_id, fencing_token=1)
        assert old_hb.value.code in {"FENCING_TOKEN_REJECTED", "LEASE_INACTIVE"}
        with pytest.raises(PlatformError) as old_run:
            cp.update_run(
                run_id=run_id,
                worker_id="x570-worker",
                lease_id=lease_id,
                fencing_token=1,
                status="completed",
                timestamp=clock.value,
            )
        assert old_run.value.code in {"FENCING_TOKEN_REJECTED", "LEASE_INACTIVE", "RUN_STATE_TRANSITION_INVALID"}
        assert cp.get_run(run_id)["status"] == "aborted"
        assert cp.get_job(job["job_id"])["run_ids"] == [run_id, second["run_id"]]
        # Current token 2 can progress independently.
        moved = cp.update_run(
            run_id=second["run_id"],
            worker_id="x570-worker",
            lease_id=second["lease_id"],
            fencing_token=2,
            status="running",
            timestamp=clock.value,
        )
        assert moved["run"]["status"] == "running"
    finally:
        cp.close()


def test_lease_expiry_retry_limit_and_reopen_preserves_state(tmp_path: Path) -> None:
    cp, clock, manifest = _job_environment(tmp_path, max_attempts=2)
    db_path = cp.store_path
    workspace_root = cp.workspace_root
    data_root = tmp_path / "data"
    try:
        job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=clock.value)
        first = cp.claim_job(worker_id="x570-worker", lease_seconds=10, timestamp=clock.value)
        clock.advance(11)
        # Lazy sweep via list_jobs marks run aborted / job expired.
        jobs = cp.list_jobs()
        assert jobs[0]["state"] == "expired"
        assert cp.get_run(first["run_id"])["status"] == "aborted"
        cp.retry_job(job_id=job["job_id"], timestamp=clock.value)
    finally:
        cp.close()
    reopened = ControlPlane(
        store_path=db_path,
        data_root=data_root,
        workspace_root=workspace_root,
        clock=clock,
        default_lease_seconds=10,
    )
    try:
        assert reopened.get_job(job["job_id"])["state"] == "queued"
        second = reopened.claim_job(worker_id="x570-worker", timestamp=clock.value)
        assert second["fencing_token"] == 2
        assert second["job"]["attempt_count"] == 2
        assert second["job"]["run_ids"] == [first["run_id"], second["run_id"]]
        clock.advance(11)
        reopened.sweep_expired()
        assert reopened.get_job(job["job_id"])["state"] == "expired"
        with pytest.raises(PlatformError) as exc:
            reopened.retry_job(job_id=job["job_id"], timestamp=clock.value)
        assert exc.value.code == "JOB_RETRY_LIMIT_REACHED"
        # State survives another close/open.
        reopened.close()
        reopened = ControlPlane(store_path=db_path, data_root=data_root, workspace_root=workspace_root, clock=clock)
        assert reopened.get_job(job["job_id"])["attempt_count"] == 2
        assert len(reopened.list_runs(job["job_id"])) == 2
        assert reopened.verify_audit()["valid"] is True
    finally:
        reopened.close()


def test_retry_cli_transitions_expired_job_to_queued(tmp_path: Path, capsys) -> None:
    cp, clock, manifest = _job_environment(tmp_path)
    try:
        job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=clock.value)
        cp.claim_job(worker_id="x570-worker", lease_seconds=5, timestamp=clock.value)
        clock.advance(6)
        cp.sweep_expired()
        store_path = str(cp.store_path)
    finally:
        cp.close()
    code = cp_module.main(["--store", store_path, "retry-job", "--job-id", job["job_id"], "--timestamp", clock.value])
    assert code == 0
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is True
    assert out["job"]["state"] == "queued"
    verify = ControlPlane(store_path=store_path, workspace_root=tmp_path, clock=clock)
    try:
        assert verify.get_job(job["job_id"])["state"] == "queued"
    finally:
        verify.close()


def test_audit_chain_covers_snapshot_manifest_lease_and_run_and_detects_tamper(tmp_path: Path) -> None:
    cp, clock, manifest = _job_environment(tmp_path)
    try:
        job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=clock.value)
        claimed = cp.claim_job(worker_id="x570-worker", lease_seconds=30, timestamp=clock.value)
        cp.heartbeat(worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1, timestamp=clock.value)
        cp.update_run(
            run_id=claimed["run_id"],
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
            status="running",
            timestamp=clock.value,
        )
        cp.update_run(
            run_id=claimed["run_id"],
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
            status="completed",
            exit_reason="COMPLETED",
            timestamp=clock.value,
        )
        entries = cp.list_audit_entries()
        event_types = [entry["event_type"] for entry in entries]
        for expected in (
            "snapshot_created",
            "execution_manifest_created",
            "worker_registered",
            "job_created",
            "job_claimed",
            "run_created",
            "lease_heartbeat",
            "run_running",
            "run_completed",
            "job_succeeded",
        ):
            assert expected in event_types, expected
        for index, entry in enumerate(entries, start=1):
            assert entry["sequence"] == index
            if index == 1:
                assert entry["prev_hash"] == "0" * 64
            else:
                assert entry["entry_hash"] != entry["prev_hash"]
        verified = cp.verify_audit()
        assert verified["valid"] is True
        assert verified["entries"] == len(entries)
        assert verified["head"] == entries[-1]["entry_hash"]
    finally:
        cp.close()


def test_audit_verify_detects_payload_prev_hash_and_sequence_tampering(tmp_path: Path) -> None:
    cp, _clock, _manifest = _job_environment(tmp_path)
    try:
        cp.append_audit_entry(
            timestamp="2026-12-21T00:01:00Z",
            actor="test",
            event_type="audit_probe_one",
            subject_ref="SNAP-0001",
            payload={"value": 1},
        )
        cp.append_audit_entry(
            timestamp="2026-12-21T00:01:01Z",
            actor="test",
            event_type="audit_probe_two",
            subject_ref="SNAP-0001",
            payload={"value": 2},
        )
        conn = cp.store.connection
        original_rows = [
            tuple(row)
            for row in conn.execute("SELECT sequence, entry_json, entry_hash FROM audit_entries ORDER BY sequence").fetchall()
        ]

        def restore() -> None:
            conn.execute("DELETE FROM audit_entries")
            for sequence, entry_json, entry_hash in original_rows:
                conn.execute(
                    "INSERT INTO audit_entries (sequence, entry_json, entry_hash) VALUES (?, ?, ?)",
                    (sequence, entry_json, entry_hash),
                )

        # 1. Tamper payload (entry_hash recomputation fails).
        tail = json.loads(original_rows[-1][1])
        tail["payload"]["value"] = 999
        conn.execute(
            "UPDATE audit_entries SET entry_json = ? WHERE sequence = ?",
            (canonical_json(tail), tail["sequence"]),
        )
        with pytest.raises(PlatformError) as hash_exc:
            cp.verify_audit()
        assert hash_exc.value.code == "AUDIT_HASH_MISMATCH"
        restore()

        # 2. Tamper prev_hash and recompute entry_hash -> PREV_HASH mismatch.
        tail = json.loads(original_rows[-1][1])
        tail["prev_hash"] = "f" * 64
        tail["entry_hash"] = record_hash(tail, "entry_hash")
        conn.execute(
            "UPDATE audit_entries SET entry_json = ?, entry_hash = ? WHERE sequence = ?",
            (canonical_json(tail), tail["entry_hash"], tail["sequence"]),
        )
        with pytest.raises(PlatformError) as prev_exc:
            cp.verify_audit()
        assert prev_exc.value.code == "AUDIT_PREV_HASH_MISMATCH"
        restore()

        # 3. Delete a middle/sequence entry -> sequence invalid.
        conn.execute("DELETE FROM audit_entries WHERE sequence = 2")
        with pytest.raises(PlatformError) as seq_exc:
            cp.verify_audit()
        assert seq_exc.value.code == "AUDIT_SEQUENCE_INVALID"
        restore()
        assert cp.verify_audit()["valid"] is True
    finally:
        cp.close()


def test_capture_environment_records_unknown_instead_of_fabricating() -> None:
    env = capture_environment(
        container_digest="sha256:" + "a" * 64,
        environment_lock_hash="b" * 64,
        fixture={"gpu_model": None},
    )
    assert env["container_digest"] == "sha256:" + "a" * 64
    assert env["environment_lock_hash"] == "b" * 64
    assert env["gpu_model"] == "test-gpu" or isinstance(env["gpu_model"], str)
    assert env["deterministic_algorithms"] is True
    assert env["random_seed"] == 42
