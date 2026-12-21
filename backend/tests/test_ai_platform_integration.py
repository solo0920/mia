from __future__ import annotations

import json
from pathlib import Path

from backend.ai_platform.canonical import sha256_file
from backend.ai_platform.control_plane import ControlPlane
from backend.ai_platform.snapshots import SnapshotService
from backend.ai_platform.worker import LocalControlPlaneClient, TrainingWorker
from backend.tests.execution_fixtures import (
    build_governance_workspace,
    cleanup_readonly_tree,
    fixture_environment,
    label_spec_4class_run_conditioned,
    make_fixture_files,
    model_spec_fixture,
    preprocessing_spec_fixture,
)
from backend.tests.test_ai_platform_control_plane import _MutableClock


def test_execution_manifest_end_to_end_aborted_retry_artifacts_and_audit(tmp_path: Path) -> None:
    workspace, data_root = build_governance_workspace(
        tmp_path,
        files=make_fixture_files(("S001", "S002", "S003", "S004"), ("04", "06")),
    )
    clock = _MutableClock("2026-12-21T00:00:00Z")
    cp = ControlPlane(
        data_root=data_root,
        workspace_root=workspace,
        clock=clock,
        default_lease_seconds=30,
        default_upload_ttl_seconds=300,
    )
    try:
        svc = SnapshotService(workspace_root=workspace, data_root=data_root, control_plane=cp)
        created = svc.create_snapshot(
            dataset_id="eeg-fixture",
            version="1.0.0",
            label_spec=label_spec_4class_run_conditioned(),
            preprocessing_spec=preprocessing_spec_fixture(),
            split={"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]},
            timestamp=clock.value,
        )
        snapshot_id = created["snapshot_id"]
        svc.materialize(snapshot_id, timestamp=clock.value)
        svc.verify_for_confirmatory(snapshot_id, timestamp=clock.value)
        manifest = cp.create_execution_manifest(
            snapshot_id=snapshot_id,
            model_spec=model_spec_fixture(
                channels=2,
                samples=65,
                n_classes=4,
                epochs=1,
                batch_size=8,
                max_epochs_per_recording=2,
            ),
            environment=fixture_environment(),
            retry_policy={"max_attempts": 2, "retry_on": ["worker_lost"]},
            timestamp=clock.value,
        )
        projection = svc.build_training_projection(manifest["execution_manifest_id"], timestamp=clock.value)
        assert projection["dataset_snapshot_id"] == snapshot_id
        cp.register_worker(
            worker_id="x570-worker",
            display_name="integration worker",
            device="cpu",
            gpu_model="cpu",
            cpu_cores=4,
            ram_gb=16,
            credential_fingerprint="a" * 64,
            timestamp=clock.value,
        )
        job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=clock.value)
        assert job["state"] == "queued"

        # First attempt: claim token 1, run starts, then worker lost / lease expiry.
        first = cp.claim_job(worker_id="x570-worker", lease_seconds=30, timestamp=clock.value)
        assert first["fencing_token"] == 1
        assert first["job"]["attempt_count"] == 1
        first_run_id = first["run_id"]
        cp.update_run(
            run_id=first_run_id,
            worker_id="x570-worker",
            lease_id=first["lease_id"],
            fencing_token=1,
            status="running",
            timestamp=clock.value,
        )
        clock.advance(31)
        sweep = cp.sweep_expired()
        assert sweep["ok"] is True
        aborted_run = cp.get_run(first_run_id)
        assert aborted_run["status"] == "aborted"
        assert aborted_run["exit_reason"] == "WORKER_LOST"
        expired_job = cp.get_job(job["job_id"])
        assert expired_job["state"] == "expired"
        assert expired_job["attempt_count"] == 1
        assert expired_job["run_ids"] == [first_run_id]

        # Retry creates a new Run with monotonic token 2; Worker performs training
        # and fenced artifact upload/finalize.
        retried = cp.retry_job(job_id=job["job_id"], timestamp=clock.value)
        assert retried["job"]["state"] == "queued"
        assert retried["job"]["attempt_count"] == 1
        assert retried["job"]["run_ids"] == [first_run_id]
        worker = TrainingWorker(
            LocalControlPlaneClient(cp, token=None),
            worker_id="x570-worker",
            display_name="integration worker",
            device="cpu",
            gpu_model="cpu",
            cpu_cores=4,
            ram_gb=16.0,
            data_root=data_root,
            runtime="local",
            heartbeat_interval=0.1,
            lease_seconds=30,
            training_device="cpu",
        )
        result = worker.run_once()
        assert result["ok"] is True and result["claimed"] is True
        assert result["status"] == "completed"
        second_run_id = result["run_id"]
        assert second_run_id != first_run_id
        assert result["fencing_token"] == 2
        completed_job = cp.get_job(job["job_id"])
        assert completed_job["state"] == "succeeded"
        assert completed_job["attempt_count"] == 2
        assert completed_job["run_ids"] == [first_run_id, second_run_id]
        assert cp.get_run(first_run_id)["status"] == "aborted"
        assert cp.get_run(second_run_id)["status"] == "completed"
        assert cp.get_run(second_run_id)["attempt"] == 2
        assert cp.get_run(second_run_id)["fencing_token"] == 2

        # ArtifactRecord available and hashes match the Worker output workspace.
        artifacts = cp.artifacts.list_artifacts(second_run_id, role="restricted_governance")
        assert artifacts
        assert all(record["status"] == "available" for record in artifacts)
        assert {"checkpoint", "model_artifact", "metrics", "log"}.issubset(
            {record["artifact_type"] for record in artifacts}
        )
        output_run = Path(result["workspace"]) / "output" / "run"
        output_hashes = {sha256_file(path) for path in output_run.iterdir() if path.is_file()}
        for record in artifacts:
            assert record["sha256"] in output_hashes
            assert record["fencing_token"] == 2
        assert cp.artifacts.list_artifacts(first_run_id, role="restricted_governance") == []

        # Tracker spool exists for the completed attempt.
        from backend.ai_platform.tracker import LocalTracker

        tracker = LocalTracker(
            spool_path=data_root / "ai-platform" / "tracker" / f"worker-{second_run_id}" / "events.sqlite3"
        )
        try:
            event_types = [event["event_type"] for event in tracker.get_events(run_id=second_run_id)]
            assert "run_finished" in event_types
            assert "artifact_registered" in event_types
        finally:
            tracker.close()

        # Audit chain contains the full lifecycle and verifies.
        events = [entry["event_type"] for entry in cp.list_audit_entries()]
        for expected in (
            "snapshot_created",
            "snapshot_materialized",
            "snapshot_verified",
            "execution_manifest_created",
            "job_created",
            "job_claimed",
            "run_running",
            "lease_expired",
            "run_aborted",
            "job_expired",
            "job_retried",
            "artifact_upload_authorized",
            "artifact_upload_pending_staging",
            "artifact_finalized",
            "run_completed",
            "job_succeeded",
        ):
            assert expected in events, expected
        verified = cp.verify_audit()
        assert verified["valid"] is True
        assert verified["entries"] == len(cp.list_audit_entries())
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        cp.close()
