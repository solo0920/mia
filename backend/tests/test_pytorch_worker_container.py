from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from backend.pytorch_workbench import WorkbenchError, WorkbenchManager
from backend.pytorch_workbench.container import (
    PyTorchWorkerContainerSpec,
    WorkerRuntimeError,
    build_worker_docker_command,
    map_spec_paths,
    verify_worker_image,
)

DIGEST = "sha256:" + "a" * 64


def _spec(tmp_path: Path, job_dir: Path, data_root: Path) -> dict:
    return {
        "mode": "train",
        "work_dir": str(job_dir),
        "result_path": str(job_dir / "result.json"),
        "source_path": str(job_dir / "source.py"),
        "output_dir": str(job_dir),
        "data_root": str(data_root),
        "config": {"datasetId": "demo"},
    }


def _container_spec(tmp_path: Path) -> PyTorchWorkerContainerSpec:
    job_dir = tmp_path / "job"
    data_root = tmp_path / "data"
    job_dir.mkdir(parents=True, exist_ok=True)
    data_root.mkdir(parents=True, exist_ok=True)
    return PyTorchWorkerContainerSpec(
        image_digest=DIGEST,
        job_dir=job_dir,
        data_root=data_root,
        timeout_seconds=60,
        spec_filename="spec.container.json",
        user="10001:10001",
        container_name="mia-pytorch-test",
    )


def test_map_spec_paths_and_docker_command_security_flags(tmp_path: Path):
    job_dir = tmp_path / "job"
    data_root = tmp_path / "data"
    job_dir.mkdir(parents=True)
    data_root.mkdir(parents=True)
    mapped = map_spec_paths(_spec(tmp_path, job_dir, data_root), job_dir=job_dir, data_root=data_root)
    assert mapped["work_dir"] == "/work/job"
    assert mapped["result_path"] == "/work/job/result.json"
    assert mapped["source_path"] == "/work/job/source.py"
    assert mapped["output_dir"] == "/work/job"
    assert mapped["data_root"] == "/data"
    with pytest.raises(WorkerRuntimeError):
        map_spec_paths({"result_path": "/etc/passwd"}, job_dir=job_dir, data_root=data_root)

    command = build_worker_docker_command(_container_spec(tmp_path), docker_bin="/usr/bin/docker")
    joined = " ".join(command)
    assert command[0] == "/usr/bin/docker"
    assert "--network none" in joined
    assert "--read-only" in joined
    assert "--user 10001:10001" in joined
    assert "--cap-drop ALL" in joined
    assert "--security-opt no-new-privileges" in joined
    assert "--pids-limit 256" in joined
    assert f"src={job_dir.resolve()},dst=/work/job" in joined
    assert f"src={data_root.resolve()},dst=/data,readonly" in joined
    assert DIGEST in command
    assert command[-3:] == ["backend.pytorch_workbench.worker", "--spec", "/work/job/spec.container.json"]
    assert "docker.sock" not in joined

    with pytest.raises(WorkerRuntimeError):
        build_worker_docker_command(
            PyTorchWorkerContainerSpec(
                image_digest="latest",
                job_dir=job_dir,
                data_root=data_root,
                timeout_seconds=60,
                spec_filename="spec.json",
            )
        )


def test_verify_worker_image_requires_digest_match(tmp_path: Path):
    calls: list[list[str]] = []

    def runner(command, **_kwargs):
        calls.append(list(command))
        if command[1] == "info":
            return subprocess.CompletedProcess(command, 0, stdout="29.0\n", stderr="")
        return subprocess.CompletedProcess(command, 0, stdout=DIGEST + "|[]\n", stderr="")

    verify_worker_image(DIGEST, docker_bin="docker", runner=runner)
    assert calls[0][:2] == ["docker", "info"]
    assert calls[1][:4] == ["docker", "image", "inspect", DIGEST]
    with pytest.raises(WorkerRuntimeError):
        verify_worker_image("sha256:" + "b" * 64, docker_bin="docker", runner=runner)
    with pytest.raises(WorkerRuntimeError):
        verify_worker_image("not-a-digest", docker_bin="docker", runner=runner)


def test_worker_docker_command_mounts_job_dir_nested_under_data_root(tmp_path: Path):
    data_root = tmp_path / "data"
    job_dir = data_root / "pytorch-workbench" / "jobs" / "PTJOB-0001"
    job_dir.mkdir(parents=True)
    mapped = map_spec_paths(
        _spec(tmp_path, job_dir, data_root),
        job_dir=job_dir,
        data_root=data_root,
    )
    assert mapped["result_path"] == "/work/job/result.json"
    assert mapped["source_path"] == "/work/job/source.py"
    assert mapped["data_root"] == "/data"
    command = build_worker_docker_command(
        PyTorchWorkerContainerSpec(
            image_digest=DIGEST,
            job_dir=job_dir,
            data_root=data_root,
            timeout_seconds=60,
            spec_filename="spec.json",
            container_name="mia-pytorch-nested",
        )
    )
    joined = " ".join(command)
    assert f"src={job_dir.resolve()},dst=/work/job" in joined
    assert f"src={data_root.resolve()},dst=/data,readonly" in joined
    with pytest.raises(WorkerRuntimeError):
        build_worker_docker_command(
            PyTorchWorkerContainerSpec(
                image_digest=DIGEST,
                job_dir=tmp_path,
                data_root=tmp_path / "nested",
                timeout_seconds=60,
                spec_filename="spec.json",
            )
        )


def test_workbench_manager_docker_runtime_runs_mapped_spec_and_reads_result(tmp_path: Path):
    job_dir = tmp_path / "var" / "job"
    data_root = tmp_path / "var" / "data"
    job_dir.mkdir(parents=True)
    data_root.mkdir(parents=True)
    (job_dir / "source.py").write_text("pass\n", encoding="utf-8")
    manager = WorkbenchManager(
        data_root=data_root,
        workspace_root=tmp_path,
        models_root=tmp_path / "models",
        synchronous=True,
        worker_runtime="docker",
        worker_image_digest=DIGEST,
        docker_bin="docker",
        docker_runner=None,
    )
    commands: list[list[str]] = []

    def runner(command, **_kwargs):
        commands.append(list(command))
        if command[1] == "info":
            return subprocess.CompletedProcess(command, 0, stdout="29.0\n", stderr="")
        if command[1] == "image":
            return subprocess.CompletedProcess(command, 0, stdout=DIGEST + "|[]\n", stderr="")
        if command[1] == "run":
            spec_path_arg = command[command.index("--spec") + 1]
            assert spec_path_arg.startswith("/work/job/")
            container_spec = json.loads(
                (job_dir / Path(spec_path_arg).name).read_text(encoding="utf-8")
            )
            assert container_spec["result_path"] == "/work/job/result.json"
            assert container_spec["source_path"] == "/work/job/source.py"
            assert container_spec["data_root"] == "/data"
            (job_dir / "result.json").write_text(
                json.dumps({"ok": True, "status": "completed", "metrics": []}),
                encoding="utf-8",
            )
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
        raise AssertionError(f"unexpected command: {command}")

    manager._docker_runner = runner
    spec = _spec(tmp_path, job_dir, data_root)
    result, failure = manager._run_worker(spec, job_dir / "spec.json", 60)
    assert failure is None
    assert result and result["status"] == "completed"
    assert len(commands) == 3
    run_command = commands[2]
    assert "--network" in run_command and "none" in run_command
    assert "--read-only" in run_command
    assert f"src={job_dir.resolve()},dst=/work/job" in " ".join(run_command)
    assert f"src={data_root.resolve()},dst=/data,readonly" in " ".join(run_command)


def test_workbench_manager_docker_runtime_rejects_missing_digest_and_cleans_up_timeout(tmp_path: Path):
    job_dir = tmp_path / "job"
    data_root = tmp_path / "data"
    job_dir.mkdir(parents=True)
    data_root.mkdir(parents=True)
    spec = _spec(tmp_path, job_dir, data_root)

    missing = WorkbenchManager(
        data_root=data_root,
        workspace_root=tmp_path,
        models_root=tmp_path / "models",
        synchronous=True,
        worker_runtime="docker",
        worker_image_digest="",
    )
    result, failure = missing._run_worker(spec, job_dir / "spec.json", 60)
    assert failure and "digest" in failure.lower()
    assert result and result["code"] == "WORKER_RUNTIME_UNAVAILABLE"

    timed_out = WorkbenchManager(
        data_root=data_root,
        workspace_root=tmp_path,
        models_root=tmp_path / "models",
        synchronous=True,
        worker_runtime="docker",
        worker_image_digest=DIGEST,
    )
    commands: list[list[str]] = []

    def timeout_runner(command, **_kwargs):
        commands.append(list(command))
        if command[1] == "info":
            return subprocess.CompletedProcess(command, 0, stdout="29.0\n", stderr="")
        if command[1] == "image":
            return subprocess.CompletedProcess(command, 0, stdout=DIGEST + "|[]\n", stderr="")
        if command[1] == "run":
            raise subprocess.TimeoutExpired(command, 60)
        if command[1] == "rm":
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
        raise AssertionError(command)

    timed_out._docker_runner = timeout_runner
    result2, failure2 = timed_out._run_worker(spec, job_dir / "spec2.json", 60)
    assert result2 is None and failure2 and "逾時" in failure2
    assert any(command[1] == "rm" and "-f" in command for command in commands)

    with pytest.raises(WorkbenchError):
        WorkbenchManager(
            data_root=data_root,
            workspace_root=tmp_path,
            worker_runtime="invalid",
        )


def test_pytorch_worker_dockerfile_contains_workbench_and_runtime_modules():
    root = Path(__file__).resolve().parents[2]
    content = (root / "backend" / "Dockerfile.worker").read_text(encoding="utf-8")
    assert "COPY backend/pytorch_workbench /app/backend/pytorch_workbench" in content
    assert "COPY backend/preprocessing_contract /app/backend/preprocessing_contract" in content
    assert "USER mia" in content
    assert "docker.sock" not in content.replace("never mounts the Docker socket", "")
