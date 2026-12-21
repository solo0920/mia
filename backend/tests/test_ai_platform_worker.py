from __future__ import annotations

import hashlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from backend.ai_platform.canonical import sha256_file
from backend.ai_platform.control_plane import ControlPlane
from backend.ai_platform.errors import PlatformError
from backend.ai_platform.snapshots import SnapshotService
from backend.ai_platform.worker import (
    LocalControlPlaneClient,
    TrainingWorker,
    worker_credential_fingerprint,
)
from backend.tests.execution_fixtures import (
    build_governance_workspace,
    cleanup_readonly_tree,
    fixture_environment,
    label_spec_4class_run_conditioned,
    make_fixture_files,
    make_tree_writable,
    model_spec_fixture,
    preprocessing_spec_fixture,
)
from backend.tests.test_ai_platform_control_plane import _MutableClock


def _worker_case(
    tmp_path: Path,
    *,
    clock: _MutableClock | None = None,
) -> tuple[ControlPlane, Path, dict[str, Any]]:
    workspace, data_root = build_governance_workspace(
        tmp_path,
        files=make_fixture_files(("S001", "S002", "S003", "S004"), ("04", "06")),
    )
    cp = ControlPlane(
        data_root=data_root,
        workspace_root=workspace,
        clock=clock,
        default_lease_seconds=60,
    )
    now = cp.now()
    service = SnapshotService(workspace_root=workspace, data_root=data_root, control_plane=cp)
    service.create_snapshot(
        dataset_id="eeg-fixture",
        version="1.0.0",
        label_spec=label_spec_4class_run_conditioned(),
        preprocessing_spec=preprocessing_spec_fixture(),
        split={"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]},
        timestamp=now,
    )
    service.materialize("SNAP-0001", timestamp=now)
    manifest = cp.create_execution_manifest(
        snapshot_id="SNAP-0001",
        model_spec=model_spec_fixture(
            channels=2,
            samples=65,
            n_classes=4,
            epochs=1,
            batch_size=8,
            max_epochs_per_recording=2,
        ),
        environment=fixture_environment(),
        timestamp=now,
    )
    job = cp.create_job(execution_manifest_id=manifest["execution_manifest_id"], timestamp=now)
    return cp, data_root, job


def _make_worker(
    cp: ControlPlane,
    data_root: Path,
    *,
    runtime_command=None,
    heartbeat_interval: float = 0.1,
    lease_seconds: int = 60,
    worker_id: str = "x570-worker",
) -> TrainingWorker:
    return TrainingWorker(
        LocalControlPlaneClient(cp, token=None),
        worker_id=worker_id,
        display_name="x570 test worker",
        device="cpu",
        gpu_model="cpu",
        cpu_cores=4,
        ram_gb=16.0,
        data_root=data_root,
        runtime="local",
        runtime_command=runtime_command,
        heartbeat_interval=heartbeat_interval,
        lease_seconds=lease_seconds,
        training_device="cpu",
    )


def test_worker_polling_local_training_staging_finalize_and_no_job(tmp_path: Path) -> None:
    cp, data_root, job = _worker_case(tmp_path)
    try:
        worker = _make_worker(cp, data_root)
        result = worker.run_once()
        assert result["ok"] is True
        assert result["claimed"] is True
        assert result["status"] == "completed"
        run_id = result["run_id"]
        final_job = cp.get_job(job["job_id"])
        assert final_job["state"] == "succeeded"
        assert final_job["attempt_count"] == 1
        run = cp.get_run(run_id)
        assert run["status"] == "completed"
        assert run["exit_reason"] == "COMPLETED"
        artifacts = cp.artifacts.list_artifacts(run_id, role="restricted_governance")
        assert artifacts
        assert all(record["status"] == "available" for record in artifacts)
        types = {record["artifact_type"] for record in artifacts}
        assert {"checkpoint", "model_artifact", "metrics", "log"}.issubset(types)
        checkpoint = next(record for record in artifacts if record["artifact_type"] == "checkpoint")
        model_artifact = next(record for record in artifacts if record["artifact_type"] == "model_artifact")
        assert checkpoint["privacy_class"] == "restricted"
        assert checkpoint["access_policy"] == "restricted_governance"
        assert model_artifact["privacy_class"] == "restricted"
        output_run = Path(result["workspace"]) / "output" / "run"
        # Every available artifact hash matches the run workspace output.
        for record in artifacts:
            assert record["sha256"] in {sha256_file(path) for path in output_run.iterdir() if path.is_file()}

        # Staged files and metadata remain in the controlled worker staging root.
        staging_root = Path(result["staging_root"])
        assert staging_root.is_dir()
        staged_metadata = list(staging_root.glob("*/metadata.json"))
        assert len(staged_metadata) == len(artifacts)

        # Tracker spool recorded each stage and finished event.
        tracker_dir = data_root / "ai-platform" / "tracker" / f"worker-{run_id}"
        spool = tracker_dir / "events.sqlite3"
        assert spool.is_file()
        from backend.ai_platform.tracker import LocalTracker

        tracker = LocalTracker(spool_path=spool)
        try:
            events = tracker.get_events(run_id=run_id)
            event_types = [event["event_type"] for event in events]
            for expected in (
                "run_started",
                "params_logged",
                "tags_logged",
                "metrics_logged",
                "artifact_staged",
                "artifact_registered",
                "run_finished",
            ):
                assert expected in event_types, expected
            assert [event["sequence_number"] for event in events] == list(range(1, len(events) + 1))
        finally:
            tracker.close()

        # Polling when no job is queued returns claimed=false without error.
        second = worker.run_once()
        assert second == {"ok": True, "claimed": False}
        audit = cp.verify_audit()
        assert audit["valid"] is True
        events = [entry["event_type"] for entry in cp.list_audit_entries()]
        assert "artifact_finalized" in events
        assert "run_completed" in events
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        cp.close()


def test_worker_lease_invalid_during_training_aborts_process_and_does_not_complete(tmp_path: Path) -> None:
    clock = _MutableClock("2026-12-21T00:00:00Z")
    cp, data_root, job = _worker_case(tmp_path, clock=clock)
    try:
        def blocking_command(context: dict[str, Any]) -> list[str]:
            return [sys.executable, "-c", "import time; time.sleep(30)"]

        worker = _make_worker(
            cp,
            data_root,
            runtime_command=blocking_command,
            heartbeat_interval=0.05,
            lease_seconds=60,
        )
        outcome: dict[str, Any] = {}

        def run_worker() -> None:
            try:
                outcome["result"] = worker.run_once()
            except Exception as exc:  # noqa: BLE001 - captured for assertion
                outcome["error"] = exc

        thread = threading.Thread(target=run_worker, daemon=True)
        thread.start()
        # Wait until claim created the run and worker launched its training process.
        deadline = time.time() + 5
        while time.time() < deadline:
            if cp.list_runs(job["job_id"]) and worker._active_process is not None:
                break
            time.sleep(0.02)
        assert worker._active_process is not None
        pid = worker._active_process.pid

        # Expire the lease from the control-plane clock; next heartbeat must
        # detect it, kill the training process and abort without completion.
        clock.advance(120)
        cp.sweep_expired()
        thread.join(timeout=8)
        assert not thread.is_alive()
        assert "error" in outcome
        assert isinstance(outcome["error"], PlatformError)
        assert outcome["error"].code in {"LEASE_INACTIVE", "LEASE_EXPIRED", "FENCING_TOKEN_REJECTED"}
        assert worker._active_process is None
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
        run = cp.get_run(cp.list_runs(job["job_id"])[0]["run_id"])
        assert run["status"] == "aborted"
        assert run["exit_reason"] == "WORKER_LOST"
        assert cp.get_job(job["job_id"])["state"] == "expired"
        assert cp.artifacts.list_artifacts(run["run_id"], role="restricted_governance") == []
        # Staged workspace/lock is cleaned by worker cleanup on exit.
        assert not (Path(data_root) / "ai-platform" / "workers" / "x570-worker.lock").exists()
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        cp.close()


_CHILD_SCRIPT = r"""
import json, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from backend.ai_platform.control_plane import ControlPlane
from backend.ai_platform.worker import LocalControlPlaneClient, TrainingWorker

store_path = sys.argv[2]
data_root = sys.argv[3]
workspace_root = sys.argv[4]
marker = sys.argv[5]
token = sys.argv[6]
cp = ControlPlane(store_path=store_path, data_root=data_root, workspace_root=workspace_root)
client = LocalControlPlaneClient(cp, token=token)
worker = TrainingWorker(
    client,
    worker_id="x570-worker",
    display_name="x570 child worker",
    device="cpu",
    gpu_model="cpu",
    cpu_cores=4,
    ram_gb=16.0,
    data_root=data_root,
    runtime="local",
    runtime_command=lambda context: [
        sys.executable,
        "-c",
        f"import time, os; open({marker!r}, 'w').write(str(os.getpid())); time.sleep(30)",
    ],
    heartbeat_interval=0.1,
    lease_seconds=int(sys.argv[7]),
    training_device="cpu",
)
worker.install_signal_handlers()
try:
    worker.run_once()
except Exception as exc:
    print(json.dumps({"code": getattr(exc, "code", type(exc).__name__), "message": str(exc)}))
    raise SystemExit(2)
"""


def _wait_for_file(path: Path, timeout: float = 5.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if path.is_file() and path.read_text(encoding="utf-8").strip():
            return path.read_text(encoding="utf-8").strip()
        time.sleep(0.02)
    raise AssertionError(f"timeout waiting for {path}")


def _wait_for_process_exit(pid: int, timeout: float = 5.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.02)
    raise AssertionError(f"process {pid} still alive after {timeout}s")


def _spawn_child_worker(tmp_path: Path, cp: ControlPlane, data_root: Path, marker: Path, token: str, lease_seconds: int = 60) -> subprocess.Popen:
    script = tmp_path / "child_worker.py"
    script.write_text(_CHILD_SCRIPT, encoding="utf-8")
    return subprocess.Popen(
        [
            sys.executable,
            str(script),
            str(Path(__file__).resolve().parents[2]),
            str(cp.store_path),
            str(data_root),
            str(cp.workspace_root),
            str(marker),
            token,
            str(lease_seconds),
        ],
        cwd=str(Path(__file__).resolve().parents[2]),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )


def test_worker_process_group_cleanup_sigterm_and_sigkill(tmp_path: Path) -> None:
    cp, data_root, job = _worker_case(tmp_path)
    try:
        # --- SIGTERM: worker handler kills child and reports aborted run ---
        marker = tmp_path / "child.pid"
        token = "child-secret-token"
        expected_fp = worker_credential_fingerprint("x570-worker", token)
        proc = _spawn_child_worker(tmp_path, cp, data_root, marker, token)
        try:
            child_pid = int(_wait_for_file(marker))
        except AssertionError:
            if proc.poll() is not None:
                out, err = proc.communicate(timeout=2)
                raise AssertionError(f"child exited rc={proc.returncode} out={out} err={err}")
            raise
        # Wait until claim/Run exists and worker update_run running.
        deadline = time.time() + 5
        while time.time() < deadline:
            runs = cp.list_runs(job["job_id"])
            if runs and runs[0]["status"] == "running":
                break
            time.sleep(0.02)
        assert cp.list_runs(job["job_id"])[0]["status"] == "running"
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=8)
        assert proc.returncode == 2
        _wait_for_process_exit(child_pid)
        runs = cp.list_runs(job["job_id"])
        assert runs[0]["status"] == "aborted"
        assert runs[0]["exit_reason"] == "WORKER_TERMINATED"
        assert cp.get_job(job["job_id"])["state"] == "failed"
        assert not (Path(data_root) / "ai-platform" / "workers" / "x570-worker.lock").exists()

        # --- Retry then SIGKILL: process group dies, stale lock cleaned on next register ---
        cp.retry_job(job_id=job["job_id"])
        marker2 = tmp_path / "child2.pid"
        proc2 = _spawn_child_worker(tmp_path, cp, data_root, marker2, token, lease_seconds=1)
        child_pid2 = int(_wait_for_file(marker2))
        deadline = time.time() + 5
        while time.time() < deadline:
            runs = cp.list_runs(job["job_id"])
            if len(runs) == 2 and runs[1]["status"] == "running":
                break
            time.sleep(0.02)
        assert len(cp.list_runs(job["job_id"])) == 2
        os.killpg(proc2.pid, signal.SIGKILL)
        proc2.wait(timeout=5)
        _wait_for_process_exit(child_pid2)
        lock_file = Path(data_root) / "ai-platform" / "workers" / "x570-worker.lock"
        assert lock_file.exists()  # SIGKILL leaves stale lock...
        # ...which the next Worker registration cleans up.
        next_worker = _make_worker(cp, data_root)
        next_worker.register()
        assert not lock_file.exists()
        time.sleep(1.2)
        cp.sweep_expired()
        runs = cp.list_runs(job["job_id"])
        assert runs[1]["status"] == "aborted"
        assert runs[1]["exit_reason"] == "WORKER_LOST"
        assert cp.get_job(job["job_id"])["state"] == "expired"
        assert cp.verify_audit()["valid"] is True
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        cp.close()
