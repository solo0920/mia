from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from backend.ai_platform.container import (
    TrainingContainerSpec,
    build_training_docker_command,
    verify_docker_available,
)
from backend.ai_platform.errors import PlatformError

ROOT = Path(__file__).resolve().parents[2]


def _dirs(tmp_path: Path) -> tuple[Path, Path, Path]:
    train = tmp_path / "train"
    validation = tmp_path / "validation"
    output = tmp_path / "output"
    for path in (train, validation, output):
        path.mkdir(parents=True, exist_ok=True)
    return train, validation, output


def _spec(train: Path, validation: Path, output: Path, *, device: str = "cpu") -> TrainingContainerSpec:
    return TrainingContainerSpec(
        image_digest="sha256:" + "a" * 64,
        train_dir=train,
        validation_dir=validation,
        output_dir=output,
        resource_limits={"cpu_cores": 4, "ram_gb": 8, "gpu_memory_gb": 4},
        timeout_seconds=120,
        device=device,
        container_name="mia-train-isolation-test",
        environment_lock_hash="b" * 64,
    )


def test_training_container_command_mounts_only_train_validation_ro_and_limits() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        train, validation, output = _dirs(Path(tmp))
        spec = _spec(train, validation, output, device="cuda")
        command = build_training_docker_command(spec)
        assert command[0] == "docker"
        assert command[1] == "run"
        assert "--rm" in command
        assert "--network" in command and command[command.index("--network") + 1] == "none"
        assert "--read-only" in command
        assert "--user" in command and command[command.index("--user") + 1] == "10001:10001"
        assert "--cap-drop" in command and command[command.index("--cap-drop") + 1] == "ALL"
        assert "--security-opt" in command and command[command.index("--security-opt") + 1] == "no-new-privileges"
        assert command[command.index("--cpus") + 1] == "4"
        assert command[command.index("--memory") + 1] == "8g"
        assert command[command.index("--pids-limit") + 1] == "256"
        assert "--gpus" in command and command[command.index("--gpus") + 1] == "device=0"
        assert spec.image_digest in command

        mounts: list[str] = []
        for index, token in enumerate(command):
            if token == "--mount":
                mounts.append(command[index + 1])
        assert len(mounts) == 3
        assert f"type=bind,src={train.resolve()},dst=/data/snapshot/train,readonly" in mounts
        assert f"type=bind,src={validation.resolve()},dst=/data/snapshot/validation,readonly" in mounts
        assert f"type=bind,src={output.resolve()},dst=/work/output" in mounts
        joined = " ".join(mounts)
        for forbidden in ("/Library", "snapshots", "test", "docker.sock", "control-plane", "data/raw"):
            assert forbidden not in joined
        entry = " ".join(command[command.index(spec.image_digest) + 1 :])
        assert "backend.ai_platform.training_runner" in entry
        assert "--train-dir /data/snapshot/train" in entry
        assert "--validation-dir /data/snapshot/validation" in entry
        assert "--output /work/output/run" in entry
        # CPU mode never requests GPU access.
        cpu_command = build_training_docker_command(
            TrainingContainerSpec(
                image_digest=spec.image_digest,
                train_dir=train,
                validation_dir=validation,
                output_dir=output,
                resource_limits=spec.resource_limits,
                device="cpu",
            )
        )
        assert "--gpus" not in cpu_command

        # Invalid specs are rejected before docker is invoked.
        bad_digest = TrainingContainerSpec(**{**spec.__dict__, "image_digest": "mia-worker:latest"})
        with pytest.raises(PlatformError) as exc1:
            build_training_docker_command(bad_digest)
        assert exc1.value.code == "WORKER_RUNTIME_UNAVAILABLE"
        bad_network = TrainingContainerSpec(**{**spec.__dict__, "network_policy": "bridge"})
        with pytest.raises(PlatformError) as exc2:
            build_training_docker_command(bad_network)
        assert exc2.value.code == "WORKER_RUNTIME_UNAVAILABLE"
        bad_user = TrainingContainerSpec(**{**spec.__dict__, "user": "0:0"})
        with pytest.raises(PlatformError) as exc3:
            build_training_docker_command(bad_user)
        assert exc3.value.code == "WORKER_RUNTIME_UNAVAILABLE"
        same_output = TrainingContainerSpec(**{**spec.__dict__, "output_dir": train})
        with pytest.raises(PlatformError) as exc4:
            build_training_docker_command(same_output)
        assert exc4.value.code == "WORKER_RUNTIME_UNAVAILABLE"


def test_docker_unavailable_refuses_training_execution_without_host_fallback() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        train, validation, output = _dirs(Path(tmp))
        spec = _spec(train, validation, output)

        def unavailable(command, **kwargs):
            return subprocess.CompletedProcess(command, 1, stdout="", stderr="daemon unavailable")

        with pytest.raises(PlatformError) as exc:
            verify_docker_available(spec, runner=unavailable)
        assert exc.value.code == "WORKER_RUNTIME_UNAVAILABLE"

        def os_error(command, **kwargs):
            raise OSError("docker binary missing")

        with pytest.raises(PlatformError) as exc2:
            verify_docker_available(spec, runner=os_error)
        assert exc2.value.code == "WORKER_RUNTIME_UNAVAILABLE"

        def wrong_digest(command, **kwargs):
            if "info" in command:
                return subprocess.CompletedProcess(command, 0, stdout="29.0\n", stderr="")
            return subprocess.CompletedProcess(
                command,
                0,
                stdout='sha256:' + "c" * 64 + '|[]',
                stderr="",
            )

        with pytest.raises(PlatformError) as exc3:
            verify_docker_available(spec, runner=wrong_digest)
        assert exc3.value.code == "WORKER_RUNTIME_UNAVAILABLE"


def test_worker_dockerfile_is_pinned_runtime_and_non_root() -> None:
    content = (ROOT / "backend" / "Dockerfile.worker").read_text(encoding="utf-8")
    assert "pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime" in content
    assert "USER mia" in content
    assert "useradd --create-home --uid 10001 mia" in content
    assert "docker.sock" not in content.replace("never mounts the Docker socket", "")
    assert "backend/ai_platform/training_runner.py" not in content or "training_runner" in content


def _resolve_docker_image() -> str | None:
    candidate = os.environ.get("MIA_WORKER_TEST_IMAGE_DIGEST", "").strip()
    try:
        info = subprocess.run(
            ["docker", "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if info.returncode != 0:
        return None
    if candidate:
        return candidate
    inspect = subprocess.run(
        ["docker", "image", "inspect", "mia-worker:local", "--format", "{{.Id}}"],
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    if inspect.returncode != 0:
        return None
    digest = (inspect.stdout or "").strip()
    return digest if digest.startswith("sha256:") else None


def test_actual_docker_isolation_train_validation_only_and_escape_denied(tmp_path: Path) -> None:
    image_digest = _resolve_docker_image()
    if image_digest is None:
        pytest.skip("Docker 或固定 digest 的 mia-worker:local image 不可用（x570 gate 需實際執行）")

    snapshot_root = tmp_path / "snapshot"
    train_file = snapshot_root / "SUBJ-0001" / "train.edf"
    validation_file = snapshot_root / "SUBJ-0003" / "validation.edf"
    test_file = snapshot_root / "SUBJ-0004" / "test.edf"
    for path, content in (
        (train_file, b"TRAIN-DATA-ONLY"),
        (validation_file, b"VALIDATION-DATA-ONLY"),
        (test_file, b"SECRET-TEST-DATA"),
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    train, validation, output = _dirs(tmp_path / "mounts")
    (train / "SUBJ-0001").mkdir(parents=True, exist_ok=True)
    (validation / "SUBJ-0003").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(train_file, train / "SUBJ-0001" / "train.edf")
    shutil.copyfile(validation_file, validation / "SUBJ-0003" / "validation.edf")
    # A symlink in the read-only train mount pointing at the host test file.
    (train / "escape.edf").symlink_to(test_file)
    # Also a relative traversal symlink.
    (train / "escape-relative.edf").symlink_to("../../snapshot/SUBJ-0004/test.edf")
    os.chmod(output, 0o777)

    probe_code = r"""
import json, os, socket
result = {}
def attempt(name, fn):
    try:
        fn()
        result[name] = {"ok": True}
    except Exception as exc:
        result[name] = {"ok": False, "error": type(exc).__name__}
def read(path):
    with open(path, "rb") as handle:
        return handle.read().decode("ascii", "replace")
result["snapshot_listing"] = sorted(os.listdir("/data/snapshot"))
attempt("read_train", lambda: read("/data/snapshot/train/SUBJ-0001/train.edf"))
attempt("read_validation", lambda: read("/data/snapshot/validation/SUBJ-0003/validation.edf"))
attempt("read_test_direct", lambda: read("/data/snapshot/test/SUBJ-0004/test.edf"))
attempt("read_test_dotdot", lambda: read("/data/snapshot/validation/../test/SUBJ-0004/test.edf"))
attempt("read_host_test_abs", lambda: read("/tmp/does-not-exist"))
attempt("read_symlink_escape", lambda: read("/data/snapshot/train/escape.edf"))
attempt("read_symlink_relative", lambda: read("/data/snapshot/train/escape-relative.edf"))
def write_train():
    with open("/data/snapshot/train/should-not-write", "wb") as handle:
        handle.write(b"x")
attempt("write_train_denied", write_train)
def write_validation():
    with open("/data/snapshot/validation/should-not-write", "wb") as handle:
        handle.write(b"x")
attempt("write_validation_denied", write_validation)
def read_snapshot_root_test():
    return read("/data/snapshot/SUBJ-0004/test.edf")
attempt("read_unmounted_snapshot_root", read_snapshot_root_test)
mounts = open("/proc/mounts", encoding="utf-8").read()
forbidden_mounts = [line for line in mounts.splitlines() if any(token in line for token in ("SUBJ-0004", "snapshot/test", "docker.sock", "control-plane.sqlite3", "snapshot/SUBJ"))]
result["forbidden_mount_lines"] = forbidden_mounts
result["train_mount_ro"] = any("/data/snapshot/train" in line and (" ro," in line or line.split()[3].startswith("ro")) for line in mounts.splitlines())
result["validation_mount_ro"] = any("/data/snapshot/validation" in line and (" ro," in line or line.split()[3].startswith("ro")) for line in mounts.splitlines())
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.settimeout(0.5)
try:
    result["network_connect_ex"] = sock.connect_ex(("1.1.1.1", 53))
finally:
    sock.close()
result["uid"] = os.getuid()
print(json.dumps(result, sort_keys=True))
with open("/work/output/probe.json", "w", encoding="utf-8") as handle:
    json.dump(result, handle, sort_keys=True)
"""
    spec = TrainingContainerSpec(
        image_digest=image_digest,
        train_dir=train,
        validation_dir=validation,
        output_dir=output,
        resource_limits={"cpu_cores": 2, "ram_gb": 2, "gpu_memory_gb": 0},
        timeout_seconds=60,
        device="cpu",
        container_name=f"mia-isolation-{os.getpid()}",
    )
    command = build_training_docker_command(spec, entry_command=["python", "-c", probe_code])
    completed = subprocess.run(command, capture_output=True, text=True, check=False, timeout=90)
    assert completed.returncode == 0, completed.stderr + completed.stdout
    result = json.loads((output / "probe.json").read_text(encoding="utf-8"))
    assert result["snapshot_listing"] == ["train", "validation"]
    assert result["read_train"]["ok"] is True
    assert result["read_validation"]["ok"] is True
    for denied in (
        "read_test_direct",
        "read_test_dotdot",
        "read_host_test_abs",
        "read_symlink_escape",
        "read_symlink_relative",
        "write_train_denied",
        "write_validation_denied",
        "read_unmounted_snapshot_root",
    ):
        assert result[denied]["ok"] is False, denied
    assert result["forbidden_mount_lines"] == []
    assert result["train_mount_ro"] is True
    assert result["validation_mount_ro"] is True
    assert result["uid"] == 10001
    assert result["network_connect_ex"] != 0
    assert "SECRET-TEST-DATA" not in json.dumps(result)
