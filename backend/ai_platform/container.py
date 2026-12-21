"""Per-job Docker container specification for isolated Training Workers.

The training container mounts ONLY the projection train/validation directories
(read-only) and the controlled run output workspace (writable). It runs with
``--network none``, non-root user, read-only rootfs and CPU/RAM/pids/resource
limits. Docker unavailability is a hard refusal (no host training fallback).
"""

from __future__ import annotations

import json
import re
import subprocess
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from .errors import PlatformError

_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
RunCommand = Callable[..., subprocess.CompletedProcess[str]]


@dataclass(frozen=True)
class TrainingContainerSpec:
    image_digest: str
    train_dir: Path
    validation_dir: Path
    output_dir: Path
    resource_limits: Mapping[str, Any]
    timeout_seconds: int = 3600
    device: str = "cpu"
    worker_requirements: Mapping[str, Any] | None = None
    disk_limit_mb: int = 4096
    user: str = "10001:10001"
    pids_limit: int = 256
    container_name: str | None = None
    network_policy: str = "deny_all"
    environment_lock_hash: str | None = None
    extra_env: Mapping[str, str] = field(default_factory=dict)


def _positive_int(value: Any, name: str) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{name} 無效") from exc
    if number <= 0:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{name} 必須大於 0")
    return number


def _positive_float(value: Any, name: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{name} 無效") from exc
    if number <= 0:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{name} 必須大於 0")
    return number


def build_training_docker_command(
    spec: TrainingContainerSpec,
    *,
    docker_bin: str = "docker",
    entry_command: Sequence[str] | None = None,
) -> list[str]:
    if not isinstance(spec.image_digest, str) or not _DIGEST_RE.match(spec.image_digest):
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "training image 必須為固定 sha256 digest")
    if spec.network_policy != "deny_all":
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "training container network policy 必須為 deny_all")
    if spec.user in {"", "0", "0:0", "root"}:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "training container 必須以非 root 使用者執行")
    if spec.device not in {"cpu", "cuda"}:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"不支援的 training device：{spec.device}")
    cpu_cores = _positive_int(spec.resource_limits.get("cpu_cores"), "cpu_cores")
    ram_gb = _positive_float(spec.resource_limits.get("ram_gb"), "ram_gb")
    gpu_memory_gb = float(spec.resource_limits.get("gpu_memory_gb", 0) or 0)
    if gpu_memory_gb < 0:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "gpu_memory_gb 不得為負")
    disk_mb = _positive_int(spec.disk_limit_mb, "disk_limit_mb")
    pids_limit = _positive_int(spec.pids_limit, "pids_limit")
    timeout_seconds = _positive_int(spec.timeout_seconds, "timeout_seconds")
    train_dir = Path(spec.train_dir).resolve()
    validation_dir = Path(spec.validation_dir).resolve()
    output_dir = Path(spec.output_dir).resolve()
    for label, path in (("train", train_dir), ("validation", validation_dir), ("output", output_dir)):
        if not path.exists():
            raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{label} 目錄不存在")
        if not path.is_dir():
            raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{label} 必須為目錄")
        if path.is_symlink():
            raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"{label} 不得為 symlink")
        if path == Path("/"):
            raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"不得掛載根目錄作為 {label}")
    paths = [train_dir, validation_dir, output_dir]
    if len(set(paths)) != 3:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "train/validation/output 掛載路徑必須互不相同")
    name = spec.container_name or f"mia-train-{uuid.uuid4().hex[:12]}"
    command: list[str] = [
        docker_bin,
        "run",
        "--rm",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--user",
        spec.user,
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        str(pids_limit),
        "--cpus",
        str(cpu_cores),
        "--memory",
        f"{ram_gb:g}g",
        "--memory-swap",
        f"{ram_gb:g}g",
        "--tmpfs",
        f"/tmp:rw,noexec,nosuid,nodev,size={disk_mb}m,mode=1777",
    ]
    if spec.device == "cuda":
        command.extend(["--gpus", "device=0"])
    command.extend(
        [
            "--mount",
            f"type=bind,src={train_dir},dst=/data/snapshot/train,readonly",
            "--mount",
            f"type=bind,src={validation_dir},dst=/data/snapshot/validation,readonly",
            "--mount",
            f"type=bind,src={output_dir},dst=/work/output",
            "--workdir",
            "/app",
            "--env",
            f"MIA_TRAINING_CONTAINER_DIGEST={spec.image_digest}",
            "--env",
            f"MIA_TRAINING_DEVICE={spec.device}",
            "--env",
            f"MIA_TRAINING_TIMEOUT_SECONDS={timeout_seconds}",
            "--env",
            f"MIA_TRAINING_CPU_CORES={cpu_cores}",
            "--env",
            f"MIA_TRAINING_RAM_GB={ram_gb:g}",
            "--env",
            f"MIA_TRAINING_GPU_MEMORY_GB={gpu_memory_gb:g}",
        ]
    )
    if spec.environment_lock_hash:
        command.extend(["--env", f"MIA_TRAINING_ENVIRONMENT_LOCK_HASH={spec.environment_lock_hash}"])
    for key, value in sorted(spec.extra_env.items()):
        command.extend(["--env", f"{key}={value}"])
    command.append(spec.image_digest)
    if entry_command is not None:
        command.extend(entry_command)
    else:
        command.extend(
            [
                "python",
                "-m",
                "backend.ai_platform.training_runner",
                "--manifest",
                "/work/output/job/manifest.json",
                "--projection",
                "/work/output/job/projection.json",
                "--label-spec",
                "/work/output/job/label_spec.json",
                "--preprocessing-spec",
                "/work/output/job/preprocessing_spec.json",
                "--model-spec",
                "/work/output/job/model_spec.json",
                "--train-dir",
                "/data/snapshot/train",
                "--validation-dir",
                "/data/snapshot/validation",
                "--output",
                "/work/output/run",
                "--device",
                spec.device,
            ]
        )
    return command


def verify_docker_available(
    spec: TrainingContainerSpec,
    *,
    docker_bin: str = "docker",
    runner: RunCommand = subprocess.run,
) -> None:
    if not isinstance(spec.image_digest, str) or not _DIGEST_RE.match(spec.image_digest):
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "training image 必須為固定 sha256 digest")
    try:
        info = runner(
            [docker_bin, "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "Docker daemon 不可用") from exc
    if info.returncode != 0:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "Docker daemon 不可用")
    try:
        inspect = runner(
            [docker_bin, "image", "inspect", spec.image_digest, "--format", "{{.Id}}|{{json .RepoDigests}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "無法檢查 training image") from exc
    if inspect.returncode != 0:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "找不到固定 digest 的 training image")
    output = (inspect.stdout or "").strip()
    image_id, _, repo_digests_raw = output.partition("|")
    matches = image_id.strip() == spec.image_digest
    if not matches and repo_digests_raw:
        try:
            digests = json.loads(repo_digests_raw)
        except json.JSONDecodeError:
            digests = []
        matches = any(str(item) == spec.image_digest or str(item).endswith(spec.image_digest) for item in digests)
    if not matches:
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", "training image digest 不符")


__all__ = [
    "TrainingContainerSpec",
    "build_training_docker_command",
    "verify_docker_available",
]
