from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from backend.ai_platform.canonical import canonical_json
from backend.ai_platform.control_plane import ControlPlane
from backend.ai_platform.domain import validate_artifact_record
from backend.ai_platform.errors import PlatformError
from backend.ai_platform.snapshots import SnapshotService
from backend.tests.execution_fixtures import (
    build_governance_workspace,
    fixture_environment,
    label_spec_2class,
    model_spec_fixture,
    preprocessing_spec_fixture,
)
from backend.tests.test_ai_platform_control_plane import _MutableClock


def _artifact_environment(
    tmp_path: Path,
    *,
    allowed_types: list[str] | None = None,
    max_size_bytes: int = 1024 * 1024,
) -> tuple[ControlPlane, _MutableClock, dict[str, Any]]:
    workspace, data_root = build_governance_workspace(tmp_path)
    clock = _MutableClock("2026-12-21T00:00:00Z")
    cp = ControlPlane(
        data_root=data_root,
        workspace_root=workspace,
        clock=clock,
        default_lease_seconds=30,
        default_upload_ttl_seconds=300,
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
        artifact_upload_policy={
            "allowed_artifact_types": allowed_types or ["checkpoint", "model_artifact", "metrics", "log"],
            "max_size_bytes": max_size_bytes,
            "require_approved_workspace": True,
            "checkpoint_access_policy": "restricted",
        },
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
    job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=clock.value)
    claimed = cp.claim_job(worker_id="x570-worker", lease_seconds=30, timestamp=clock.value)
    cp.update_run(
        run_id=claimed["run_id"],
        worker_id="x570-worker",
        lease_id=claimed["lease_id"],
        fencing_token=claimed["fencing_token"],
        status="running",
        timestamp=clock.value,
    )
    return cp, clock, claimed


def test_artifact_authorize_upload_finalize_available_and_audit(tmp_path: Path) -> None:
    cp, clock, claimed = _artifact_environment(tmp_path)
    try:
        content = json.dumps({"validation_accuracy": 0.5}).encode("utf-8")
        auth = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=claimed["fencing_token"],
            artifact_type="metrics",
            filename="metrics.json",
            size_bytes=len(content),
        )
        assert auth["upload_id"] == "UPL-0001"
        assert auth["lease_id"] == claimed["lease_id"]
        assert auth["fencing_token"] == 1
        assert auth["artifact_type"] == "metrics"
        assert auth["filename"] == "metrics.json"
        assert auth["max_size_bytes"] == 1024 * 1024
        assert auth["expires_at"] == "2026-12-21T00:05:00Z"

        upload = cp.artifacts.receive_upload(
            auth["upload_id"],
            content,
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
        )
        assert upload["status"] == "pending_staging"
        pending = upload["artifact"]
        assert pending["status"] == "pending_staging"
        assert pending["privacy_class"] == "internal"
        assert pending["access_policy"] == "project_reviewers"
        assert pending["source_path_class"] == "approved_run_workspace"
        assert pending["fencing_token"] == 1
        assert cp.artifacts.get_upload(auth["upload_id"])["state"] == "pending_staging"
        staged_file = Path(cp.artifacts.get_upload(auth["upload_id"])["staged_path"])
        assert staged_file.is_file()

        sha = hashlib.sha256(content).hexdigest()
        finalized = cp.artifacts.finalize_upload(
            auth["upload_id"],
            job_id=claimed["job_id"],
            run_id=claimed["run_id"],
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
            sha256=sha,
            size_bytes=len(content),
        )
        assert finalized["ok"] is True
        assert finalized["idempotent"] is False
        artifact = finalized["artifact"]
        validate_artifact_record(artifact)
        assert artifact["status"] == "available"
        assert artifact["artifact_id"] == "ART-0001"
        assert artifact["sha256"] == sha
        assert artifact["size_bytes"] == len(content)
        assert artifact["uri"] == f"artifact://{claimed['run_id']}/metrics.json"
        storage_path = Path(finalized["storage_path"])
        assert storage_path.is_file()
        assert hashlib.sha256(storage_path.read_bytes()).hexdigest() == sha
        assert not staged_file.exists()
        assert cp.artifacts.get_upload(auth["upload_id"])["state"] == "available"
        fetched = cp.artifacts.get_artifact(artifact["artifact_id"], role="project_reviewer")
        assert fetched["status"] == "available"
        assert [row["artifact_id"] for row in cp.artifacts.list_artifacts(claimed["run_id"])] == ["ART-0001"]

        # Duplicate finalize is idempotent and does not create another record.
        duplicate = cp.artifacts.finalize_upload(
            auth["upload_id"],
            job_id=claimed["job_id"],
            run_id=claimed["run_id"],
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
            sha256=sha,
            size_bytes=len(content),
        )
        assert duplicate["idempotent"] is True
        assert duplicate["artifact"]["artifact_id"] == artifact["artifact_id"]
        assert cp.store.connection.execute("SELECT COUNT(*) FROM artifact_records").fetchone()[0] == 1

        events = [entry["event_type"] for entry in cp.list_audit_entries()]
        for expected in (
            "artifact_upload_authorized",
            "artifact_upload_pending_staging",
            "artifact_finalized",
        ):
            assert expected in events
        assert cp.verify_audit()["valid"] is True
    finally:
        cp.close()


def test_artifact_policy_rejections_checkpoint_restriction_and_private_get(tmp_path: Path) -> None:
    cp, clock, claimed = _artifact_environment(tmp_path)
    try:
        common = {
            "worker_id": "x570-worker",
            "run_id": claimed["run_id"],
            "lease_id": claimed["lease_id"],
            "fencing_token": 1,
            "size_bytes": 10,
        }
        with pytest.raises(PlatformError) as e1:
            cp.artifacts.authorize_upload(artifact_type="metrics", filename="../metrics.json", **common)
        assert e1.value.code == "INVALID_ARTIFACT_FILENAME"
        with pytest.raises(PlatformError) as e2:
            cp.artifacts.authorize_upload(artifact_type="metrics", filename="raw.edf", **common)
        assert e2.value.code == "ARTIFACT_EXTENSION_NOT_ALLOWED"
        with pytest.raises(PlatformError) as e3:
            cp.artifacts.authorize_upload(artifact_type="metrics", filename="metrics.json", **{**common, "size_bytes": 2 * 1024 * 1024})
        assert e3.value.code == "ARTIFACT_TOO_LARGE"
        with pytest.raises(PlatformError) as e4:
            cp.artifacts.authorize_upload(artifact_type="plot", filename="plot.png", **common)
        assert e4.value.code == "ARTIFACT_TYPE_NOT_ALLOWED"
        assert cp.store.connection.execute("SELECT COUNT(*) FROM artifact_uploads").fetchone()[0] == 0

        # Checkpoint is allowed but must be restricted/restricted_governance.
        weights = b"checkpoint-bytes"
        auth = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=1,
            artifact_type="checkpoint",
            filename="fold-0.pt",
            size_bytes=len(weights),
        )
        cp.artifacts.receive_upload(auth["upload_id"], weights, worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1)
        result = cp.artifacts.finalize_upload(
            auth["upload_id"],
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
            sha256=hashlib.sha256(weights).hexdigest(),
            size_bytes=len(weights),
        )
        record = result["artifact"]
        assert record["status"] == "available"
        assert record["privacy_class"] == "restricted"
        assert record["access_policy"] == "restricted_governance"
        with pytest.raises(PlatformError) as denied:
            cp.artifacts.get_artifact(record["artifact_id"], role="project_reviewer")
        assert denied.value.code == "ARTIFACT_ACCESS_DENIED"
        assert cp.artifacts.get_artifact(record["artifact_id"], role="restricted_governance")["artifact_id"] == record["artifact_id"]
        # Direct semantic contract rejects relaxed checkpoint privacy/access.
        with pytest.raises(Exception) as priv_exc:
            validate_artifact_record({**record, "privacy_class": "internal"})
        assert getattr(priv_exc.value, "code", None) == "ARTIFACT_PRIVACY_POLICY_VIOLATION"
        with pytest.raises(Exception) as access_exc:
            validate_artifact_record({**record, "access_policy": "project_reviewers"})
        assert getattr(access_exc.value, "code", None) == "ARTIFACT_ACCESS_POLICY_VIOLATION"
    finally:
        cp.close()

    # Manifest artifact allowlist can exclude checkpoint entirely.
    cp2, _clock2, claimed2 = _artifact_environment(tmp_path / "limited", allowed_types=["metrics", "log"])
    try:
        with pytest.raises(PlatformError) as not_allowed:
            cp2.artifacts.authorize_upload(
                worker_id="x570-worker",
                run_id=claimed2["run_id"],
                lease_id=claimed2["lease_id"],
                fencing_token=1,
                artifact_type="checkpoint",
                filename="fold-0.pt",
                size_bytes=10,
            )
        assert not_allowed.value.code == "ARTIFACT_TYPE_NOT_ALLOWED"
    finally:
        cp2.close()


def test_artifact_finalize_hash_and_size_mismatch_or_orphan_cleanup(tmp_path: Path) -> None:
    cp, clock, claimed = _artifact_environment(tmp_path)
    try:
        content = b'{"metric": 1}'
        auth = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=1,
            artifact_type="metrics",
            filename="metrics.json",
            size_bytes=len(content),
        )
        upload = cp.artifacts.receive_upload(
            auth["upload_id"], content, worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1
        )
        staged = Path(cp.artifacts.get_upload(auth["upload_id"])["staged_path"])
        assert staged.exists()
        with pytest.raises(PlatformError) as exc:
            cp.artifacts.finalize_upload(
                auth["upload_id"],
                worker_id="x570-worker",
                lease_id=claimed["lease_id"],
                fencing_token=1,
                sha256="0" * 64,
                size_bytes=len(content),
            )
        assert exc.value.code == "ARTIFACT_HASH_MISMATCH"
        assert cp.artifacts.get_upload(auth["upload_id"])["state"] == "orphaned"
        assert not staged.exists()
        assert cp.store.connection.execute(
            "SELECT status FROM artifact_records WHERE artifact_id = ?", (upload["artifact"]["artifact_id"],)
        ).fetchone()[0] == "orphaned"
        assert cp.artifacts.list_artifacts(claimed["run_id"], role="service")[0]["status"] == "orphaned"

        # Size mismatch path
        auth2 = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=1,
            artifact_type="metrics",
            filename="metrics2.json",
            size_bytes=len(content),
        )
        cp.artifacts.receive_upload(auth2["upload_id"], content, worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1)
        with pytest.raises(PlatformError) as exc2:
            cp.artifacts.finalize_upload(
                auth2["upload_id"],
                worker_id="x570-worker",
                lease_id=claimed["lease_id"],
                fencing_token=1,
                sha256=hashlib.sha256(content).hexdigest(),
                size_bytes=len(content) + 5,
            )
        assert exc2.value.code == "ARTIFACT_SIZE_MISMATCH"
        assert cp.artifacts.get_upload(auth2["upload_id"])["state"] == "orphaned"
        events = [entry["event_type"] for entry in cp.list_audit_entries()]
        assert "artifact_finalize_rejected" in events
        assert "artifact_orphaned" in events
        assert all(
            record["status"] != "available"
            for record in cp.artifacts.list_artifacts(claimed["run_id"], role="service")
        )
        assert cp.verify_audit()["valid"] is True
    finally:
        cp.close()


def test_artifact_lease_takeover_rejects_old_token_finalize_and_preserves_orphan(tmp_path: Path) -> None:
    cp, clock, claimed = _artifact_environment(tmp_path)
    try:
        content = b'{"metric": 2}'
        old_auth = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=1,
            artifact_type="metrics",
            filename="metrics.json",
            size_bytes=len(content),
        )
        cp.artifacts.receive_upload(
            old_auth["upload_id"], content, worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1
        )
        staged = Path(cp.artifacts.get_upload(old_auth["upload_id"])["staged_path"])
        assert staged.exists()

        # Lease expires; lazy sweep aborts Run 1 and expires the Job.
        clock.advance(31)
        cp.sweep_expired()
        assert cp.get_run(claimed["run_id"])["status"] == "aborted"
        assert cp.get_job(claimed["job_id"])["state"] == "expired"
        cp.retry_job(job_id=claimed["job_id"], timestamp=clock.value)
        second = cp.claim_job(worker_id="x570-worker", lease_seconds=30, timestamp=clock.value)
        assert second["fencing_token"] == 2
        cp.update_run(
            run_id=second["run_id"],
            worker_id="x570-worker",
            lease_id=second["lease_id"],
            fencing_token=2,
            status="running",
            timestamp=clock.value,
        )

        # Old token 1 finalize is rejected by the second fencing check.
        with pytest.raises(PlatformError) as exc:
            cp.artifacts.finalize_upload(
                old_auth["upload_id"],
                worker_id="x570-worker",
                lease_id=claimed["lease_id"],
                fencing_token=1,
                sha256=hashlib.sha256(content).hexdigest(),
                size_bytes=len(content),
                timestamp=clock.value,
            )
        assert exc.value.code in {"FENCING_TOKEN_REJECTED", "LEASE_INACTIVE"}
        assert cp.artifacts.get_upload(old_auth["upload_id"])["state"] == "orphaned"
        record_row = cp.store.connection.execute(
            "SELECT record_json, status FROM artifact_records WHERE upload_id = ?", (old_auth["upload_id"],)
        ).fetchone()
        assert record_row["status"] == "orphaned"
        record = json.loads(record_row["record_json"])
        assert record["status"] == "orphaned"
        assert not staged.exists()
        assert cp.artifacts.list_artifacts(claimed["run_id"], role="service")[0]["status"] == "orphaned"
        # Old token cannot authorize new uploads either.
        with pytest.raises(PlatformError) as auth_exc:
            cp.artifacts.authorize_upload(
                worker_id="x570-worker",
                run_id=claimed["run_id"],
                lease_id=claimed["lease_id"],
                fencing_token=1,
                artifact_type="metrics",
                filename="late.json",
                size_bytes=len(content),
                timestamp=clock.value,
            )
        assert auth_exc.value.code in {"FENCING_TOKEN_REJECTED", "LEASE_INACTIVE"}
        assert cp.verify_audit()["valid"] is True
    finally:
        cp.close()


def test_artifact_upload_expiry_orphan_recovery_keeps_available_artifacts(tmp_path: Path) -> None:
    cp, clock, claimed = _artifact_environment(tmp_path)
    try:
        good = b'{"ok": true}'
        auth_good = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=1,
            artifact_type="metrics",
            filename="metrics-good.json",
            size_bytes=len(good),
        )
        cp.artifacts.receive_upload(auth_good["upload_id"], good, worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1)
        finalized = cp.artifacts.finalize_upload(
            auth_good["upload_id"],
            worker_id="x570-worker",
            lease_id=claimed["lease_id"],
            fencing_token=1,
            sha256=hashlib.sha256(good).hexdigest(),
            size_bytes=len(good),
        )
        assert finalized["artifact"]["status"] == "available"

        orphan_content = b'{"abandoned": true}'
        auth_orphan = cp.artifacts.authorize_upload(
            worker_id="x570-worker",
            run_id=claimed["run_id"],
            lease_id=claimed["lease_id"],
            fencing_token=1,
            artifact_type="log",
            filename="training.log",
            size_bytes=len(orphan_content),
            ttl_seconds=10,
        )
        cp.artifacts.receive_upload(
            auth_orphan["upload_id"], orphan_content, worker_id="x570-worker", lease_id=claimed["lease_id"], fencing_token=1
        )
        orphan_staged = Path(cp.artifacts.get_upload(auth_orphan["upload_id"])["staged_path"])
        assert orphan_staged.exists()
        clock.advance(11)
        cp.sweep_expired()
        assert cp.artifacts.get_upload(auth_orphan["upload_id"])["state"] == "orphaned"
        orphan_record = cp.artifacts.get_artifact(
            cp.artifacts.get_upload(auth_orphan["upload_id"])["artifact_id"],
            role="service",
        )
        assert orphan_record["status"] == "orphaned"
        assert cp.artifacts.get_artifact(finalized["artifact"]["artifact_id"], role="project_reviewer")["status"] == "available"
        cleanup = cp.artifacts.cleanup_orphaned_uploads()
        assert cleanup["cleaned"] == [auth_orphan["upload_id"]]
        assert not orphan_staged.exists()
        assert cp.artifacts.get_upload(auth_orphan["upload_id"])["state"] == "orphaned"
        assert cp.artifacts.get_artifact(finalized["artifact"]["artifact_id"], role="project_reviewer")["status"] == "available"
        assert cp.verify_audit()["valid"] is True
    finally:
        cp.close()
