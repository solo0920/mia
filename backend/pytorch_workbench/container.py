"""Optional fixed-digest Docker runtime for PyTorch workbench workers.

The Docker runtime is opt-in via ``MIA_PYTORCH_WORKER_RUNTIME=docker`` and
requires an explicit sha256 image digest. Only the job directory (writable)
and the data root (read-only) are mounted; the container has no network,
read-only rootfs, non-root user, dropped capabilities and resource limits.
"""

from __future__ import annotations

import copy
import json
import os
import re
import subprocess
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
RunCommand = Callable[..., subprocess.CompletedProcess[str]]


class WorkerRuntimeError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 503) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def require_image_digest(value: Any) -> str:
    if not isinstance(value, str) or not _DIGEST_RE.match(value.strip()):
        raise WorkerRuntimeError(
            "WORKER_RUNTIME_UNAVAILABLE",
            "Docker worker 需要固定 sha256 image digest（MIA_PYTORCH_WORKER_IMAGE_DIGEST）",
        )
    return value.strip()


def _positive_float(value: Any, field: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", f"{field} 無效") from exc
    if number <= 0:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", f"{field} 必須大於 0")
    return number


def _positive_int(value: Any, field: str) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", f"{field} 無效") from exc
    if number <= 0:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", f"{field} 必須大於 0")
    return number


@dataclass(frozen=True)
class PyTorchWorkerContainerSpec:
    image_digest: str
    job_dir: Path
    data_root: Path
    timeout_seconds: int
    spec_filename: str
    device: str = "cpu"
    cpu_cores: float = 2.0
    ram_gb: float = 4.0
    disk_limit_mb: int = 2048
    pids_limit: int = 256
    user: str = "10001:10001"
    container_name: str | None = None
    network_policy: str = "deny_all"
    extra_env: Mapping[str, str] = field(default_factory=dict)


def _host_user() -> str:
    try:
        uid = os.getuid()
        gid = os.getgid()
    except (AttributeError, OSError):
        return "10001:10001"
    if uid == 0:
        return "10001:10001"
    return f"{uid}:{gid}"


def map_spec_paths(spec: Mapping[str, Any], *, job_dir: Path, data_root: Path) -> dict[str, Any]:
    """Map host paths in a worker spec to the fixed container mount points."""
    job_resolved = Path(job_dir).resolve()
    data_resolved = Path(data_root).resolve()

    def map_one(value: Any) -> Any:
        if not isinstance(value, str) or value.strip() == "":
            return value
        candidate = Path(value).expanduser().resolve()
        try:
            rel = candidate.relative_to(job_resolved)
            return str(Path("/work/job") / rel).replace("\\", "/")
        except ValueError:
            pass
        try:
            rel = candidate.relative_to(data_resolved)
            return str(Path("/data") / rel).replace("\\", "/")
        except ValueError:
            pass
        raise WorkerRuntimeError(
            "WORKER_RUNTIME_UNAVAILABLE",
            f"worker spec path 不在允許掛載的 job_dir／data_root：{value}",
        )

    mapped = copy.deepcopy(dict(spec))
    for key in ("work_dir", "result_path", "source_path", "output_dir", "job_dir"):
        if key in mapped:
            mapped[key] = map_one(mapped[key])
    if "data_root" in mapped:
        mapped["data_root"] = "/data"
    return mapped


def build_worker_docker_command(
    spec: PyTorchWorkerContainerSpec,
    *,
    docker_bin: str = "docker",
) -> list[str]:
    image_digest = require_image_digest(spec.image_digest)
    if spec.network_policy != "deny_all":
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "network policy 必須為 deny_all")
    if spec.user in {"", "0", "0:0", "root"}:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "worker container 必須以非 root 使用者執行")
    if spec.device not in {"cpu", "cuda"}:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", f"不支援的 worker device：{spec.device}")
    job_dir = Path(spec.job_dir).resolve()
    data_root = Path(spec.data_root).resolve()
    if not job_dir.is_dir():
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "job_dir 不存在")
    if not data_root.is_dir():
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "data_root 不存在")
    for label, path in (("job_dir", job_dir), ("data_root", data_root)):
        if path == Path("/") or path.is_symlink():
            raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", f"{label} 不得為根目錄或 symlink")
    if job_dir.is_symlink() or data_root.is_symlink():
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "job_dir／data_root 不得為 symlink")
    # The data root normally contains the job directory (e.g.
    # <data_root>/pytorch-workbench/jobs/<id>). Docker can mount the data root
    # read-only at /data and the job directory read-write at /work/job.
    if data_root == job_dir or job_dir in data_root.parents:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "job_dir 不可等於或包含 data_root")
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", spec.spec_filename):
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "spec filename 無效")
    cpu_cores = _positive_float(spec.cpu_cores, "cpu_cores")
    ram_gb = _positive_float(spec.ram_gb, "ram_gb")
    disk_mb = _positive_int(spec.disk_limit_mb, "disk_limit_mb")
    pids_limit = _positive_int(spec.pids_limit, "pids_limit")
    timeout = _positive_int(spec.timeout_seconds, "timeout_seconds")
    name = spec.container_name or f"mia-pytorch-{uuid.uuid4().hex[:12]}"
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
            f"type=bind,src={job_dir},dst=/work/job",
            "--mount",
            f"type=bind,src={data_root},dst=/data,readonly",
            "--workdir",
            "/app",
            "--env",
            f"MIA_PYTORCH_WORKER_CONTAINER_DIGEST={image_digest}",
            "--env",
            f"MIA_PYTORCH_WORKBENCH_DEVICE={spec.device}",
            "--env",
            "PYTHONDONTWRITEBYTECODE=1",
            "--env",
            "OMP_NUM_THREADS=2",
            "--env",
            "MKL_NUM_THREADS=2",
        ]
    )
    for key, value in sorted(spec.extra_env.items()):
        if not re.match(r"^[A-Z][A-Z0-9_]{0,127}$", key):
            raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "container env key 無效")
        command.extend(["--env", f"{key}={value}"])
    command.extend(
        [
            image_digest,
            "python",
            "-m",
            "backend.pytorch_workbench.worker",
            "--spec",
            f"/work/job/{spec.spec_filename}",
        ]
    )
    return command


def verify_worker_image(
    image_digest: str,
    *,
    docker_bin: str = "docker",
    runner: RunCommand = subprocess.run,
) -> None:
    digest = require_image_digest(image_digest)
    try:
        info = runner(
            [docker_bin, "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "Docker daemon 不可用") from exc
    if info.returncode != 0:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "Docker daemon 不可用")
    try:
        inspect = runner(
            [docker_bin, "image", "inspect", digest, "--format", "{{.Id}}|{{json .RepoDigests}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "無法檢查 PyTorch worker image") from exc
    if inspect.returncode != 0:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "找不到固定 digest 的 PyTorch worker image")
    image_id, _, repo_digests_raw = (inspect.stdout or "").strip().partition("|")
    matches = image_id.strip() == digest
    if not matches and repo_digests_raw:
        try:
            digests = json.loads(repo_digests_raw)
        except json.JSONDecodeError:
            digests = []
        if isinstance(digests, list):
            matches = any(str(item) == digest or str(item).endswith(digest) for item in digests)
    if not matches:
        raise WorkerRuntimeError("WORKER_RUNTIME_UNAVAILABLE", "PyTorch worker image digest 不符")


def default_worker_user() -> str:
    return _host_user()
