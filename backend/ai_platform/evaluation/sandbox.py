"""Restricted Docker sandbox for independent evaluation inference."""

from __future__ import annotations

import json
import os
import re
import subprocess
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from .errors import EvaluationError

_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
RunCommand = Callable[..., subprocess.CompletedProcess[str]]


@dataclass(frozen=True)
class EvaluationSandboxSpec:
    image_digest: str
    model_package_dir: Path
    test_snapshot_dir: Path
    output_dir: Path
    resource_limits: Mapping[str, Any]
    timeout_seconds: int = 300
    disk_limit_mb: int = 1024
    user: str = "10001:10001"
    pids_limit: int = 256
    mode: str = "evaluation"
    gpu_enabled: bool = True
    device: str | None = None
    container_name: str | None = None
    network_policy: str = "deny_all"
    extra_env: Mapping[str, str] = field(default_factory=dict)


def _require_digest(image_digest: str) -> str:
    if not isinstance(image_digest, str) or not _DIGEST_RE.match(image_digest):
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "evaluation image 必須為固定 sha256 digest")
    return image_digest


def _positive_float(value: Any, name: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"resource limit {name} 無效") from exc
    if number <= 0:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"resource limit {name} 必須大於 0")
    return number


def _positive_int(value: Any, name: str) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"{name} 無效") from exc
    if number <= 0:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"{name} 必須大於 0")
    return number


def build_docker_command(
    spec: EvaluationSandboxSpec,
    *,
    docker_bin: str = "docker",
    entry_command: Sequence[str] | None = None,
) -> list[str]:
    image_digest = _require_digest(spec.image_digest)
    if spec.network_policy != "deny_all":
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "network policy 必須為 deny_all")
    cpu_cores = _positive_int(spec.resource_limits.get("cpu_cores"), "cpu_cores")
    ram_gb = _positive_float(spec.resource_limits.get("ram_gb"), "ram_gb")
    gpu_memory_gb = float(spec.resource_limits.get("gpu_memory_gb", 0) or 0)
    if gpu_memory_gb < 0:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "gpu_memory_gb 不得為負")
    disk_mb = _positive_int(spec.disk_limit_mb, "disk_limit_mb")
    pids_limit = _positive_int(spec.pids_limit, "pids_limit")
    timeout_seconds = _positive_int(spec.timeout_seconds, "timeout_seconds")
    if spec.user in {"", "0", "0:0", "root"}:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "sandbox 必須以非 root 使用者執行")

    model_dir = Path(spec.model_package_dir).resolve()
    test_dir = Path(spec.test_snapshot_dir).resolve()
    output_dir = Path(spec.output_dir).resolve()
    for label, path in (("model package", model_dir), ("test snapshot", test_dir), ("output", output_dir)):
        if not path.exists():
            raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"{label} 目錄不存在")
        if path == Path("/"):
            raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"不得掛載根目錄作為 {label}")

    name = spec.container_name or f"mia-eval-{uuid.uuid4().hex[:12]}"
    device = spec.device or ("cuda" if spec.gpu_enabled and gpu_memory_gb > 0 else "cpu")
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
    if device == "cuda":
        command.extend(["--gpus", "device=0"])
    command.extend(
        [
            "--mount",
            f"type=bind,src={model_dir},dst=/evaluation/model_package,readonly",
            "--mount",
            f"type=bind,src={test_dir},dst=/evaluation/test_snapshot,readonly",
            "--mount",
            f"type=bind,src={output_dir},dst=/evaluation/output",
            "--env",
            f"MIA_EVALUATION_CONTAINER_DIGEST={image_digest}",
            "--env",
            f"MIA_EVALUATION_GPU_MEMORY_GB={gpu_memory_gb:g}",
            "--env",
            f"MIA_EVALUATION_DEVICE={device}",
            "--env",
            "MIA_EVALUATION_TIMEOUT_SECONDS=" + str(timeout_seconds),
        ]
    )
    for key, value in sorted(spec.extra_env.items()):
        command.extend(["--env", f"{key}={value}"])
    command.extend(["--workdir", "/app", image_digest])
    if entry_command is not None:
        command.extend(entry_command)
    else:
        command.extend(
            [
                "python",
                "-m",
                "backend.ai_platform.evaluation.worker_entry",
                "--input-dir",
                "/evaluation/test_snapshot",
                "--model-package",
                "/evaluation/model_package",
                "--output",
                "/evaluation/output",
                "--mode",
                spec.mode,
            ]
        )
    return command


def verify_sandbox_available(
    spec: EvaluationSandboxSpec,
    *,
    docker_bin: str = "docker",
    runner: RunCommand = subprocess.run,
) -> None:
    _require_digest(spec.image_digest)
    try:
        info = runner(
            [docker_bin, "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "Docker daemon 不可用") from exc
    if info.returncode != 0:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "Docker daemon 不可用")
    try:
        inspect = runner(
            [docker_bin, "image", "inspect", spec.image_digest, "--format", "{{.Id}}|{{json .RepoDigests}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "無法檢查 evaluation image") from exc
    if inspect.returncode != 0:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "找不到固定 digest 的 evaluation image")
    output = (inspect.stdout or "").strip()
    image_id, _, repo_digests_raw = output.partition("|")
    matches = image_id.strip() == spec.image_digest
    if not matches and repo_digests_raw:
        try:
            digests = json.loads(repo_digests_raw)
        except json.JSONDecodeError:
            digests = []
        matches = any(str(item).endswith(spec.image_digest) or str(item) == spec.image_digest for item in digests)
    if not matches:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "evaluation image digest 不符")


def run_sandbox(
    spec: EvaluationSandboxSpec,
    *,
    docker_bin: str = "docker",
    runner: RunCommand = subprocess.run,
    entry_command: Sequence[str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    verify_sandbox_available(spec, docker_bin=docker_bin, runner=runner)
    output_dir = Path(spec.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    # The controlled output directory is the only writable mount. The
    # container runs as a fixed non-root UID (10001), so ensure it can write
    # this dedicated directory without granting write access anywhere else.
    try:
        os.chmod(output_dir, 0o777)
    except OSError:
        pass
    command = build_docker_command(spec, docker_bin=docker_bin, entry_command=entry_command)
    try:
        completed = runner(
            command,
            capture_output=True,
            text=True,
            check=False,
            timeout=int(spec.timeout_seconds),
        )
    except subprocess.TimeoutExpired as exc:
        raise EvaluationError("EVALUATION_TIMEOUT", "evaluation container 逾時") from exc
    except OSError as exc:
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "無法啟動 evaluation container") from exc
    metadata: dict[str, Any] = {
        "image_digest": spec.image_digest,
        "network_policy": "deny_all",
        "read_only_rootfs": True,
        "user": spec.user,
        "resource_limits": {
            "cpu_cores": int(spec.resource_limits["cpu_cores"]),
            "ram_gb": float(spec.resource_limits["ram_gb"]),
            "gpu_memory_gb": float(spec.resource_limits.get("gpu_memory_gb", 0) or 0),
            "disk_limit_mb": int(spec.disk_limit_mb),
        },
        "mounts": [
            {"source": str(Path(spec.model_package_dir).resolve()), "target": "/evaluation/model_package", "read_only": True},
            {"source": str(Path(spec.test_snapshot_dir).resolve()), "target": "/evaluation/test_snapshot", "read_only": True},
            {"source": str(output_dir.resolve()), "target": "/evaluation/output", "read_only": False},
        ],
        "exit_code": int(completed.returncode),
    }
    if completed.returncode != 0:
        stderr_tail = (completed.stderr or "").strip().splitlines()[-3:]
        # Do not echo arbitrary stdout/stderr; only structured safe error lines.
        code = "EVALUATION_SANDBOX_FAILED"
        message = "evaluation container 執行失敗"
        for line in reversed(stderr_tail):
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(payload, dict) and isinstance(payload.get("code"), str):
                code = payload["code"]
                message = str(payload.get("message") or message)[:300]
                break
        raise EvaluationError(code, message, details={"exit_code": int(completed.returncode)})
    result_path = output_dir / "result.json"
    if not result_path.is_file():
        raise EvaluationError("EVALUATION_SANDBOX_FAILED", "evaluation container 未產生 result.json")
    try:
        result = json.loads(result_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise EvaluationError("EVALUATION_SANDBOX_FAILED", "result.json 無法解析") from exc
    if not isinstance(result, dict):
        raise EvaluationError("EVALUATION_SANDBOX_FAILED", "result.json 格式無效")
    return result, metadata


def build_sandbox_spec_from_manifest(
    manifest: Mapping[str, Any],
    *,
    model_package_dir: Path | str,
    test_snapshot_dir: Path | str,
    output_dir: Path | str,
    disk_limit_mb: int = 1024,
    mode: str = "evaluation",
    device: str | None = None,
    gpu_enabled: bool = True,
) -> EvaluationSandboxSpec:
    if manifest.get("network_access_policy") != "deny_all":
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "manifest network policy 必須為 deny_all")
    environment = manifest.get("environment") or {}
    return EvaluationSandboxSpec(
        image_digest=str(environment.get("container_digest", "")),
        model_package_dir=Path(model_package_dir),
        test_snapshot_dir=Path(test_snapshot_dir),
        output_dir=Path(output_dir),
        resource_limits=dict(manifest.get("resource_limits") or {}),
        timeout_seconds=int((manifest.get("timeout_policy") or {}).get("timeout_seconds", 300)),
        disk_limit_mb=disk_limit_mb,
        mode=mode,
        gpu_enabled=gpu_enabled,
        device=device,
    )


__all__ = [
    "EvaluationSandboxSpec",
    "build_docker_command",
    "build_sandbox_spec_from_manifest",
    "run_sandbox",
    "verify_sandbox_available",
]
