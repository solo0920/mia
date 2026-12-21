from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.input_materialization import load_evaluation_input, materialize_evaluation_input
from backend.ai_platform.evaluation.sandbox import (
    EvaluationSandboxSpec,
    build_docker_command,
    build_sandbox_spec_from_manifest,
    run_sandbox,
    verify_sandbox_available,
)
from backend.tests.evaluation_fixtures import (
    fixture_environment,
    make_model_package,
    paper_exercise_records,
)

IMAGE_DIGEST = "sha256:" + "a" * 64


def _spec(tmp_path: Path, **overrides) -> EvaluationSandboxSpec:
    package = make_model_package(tmp_path / "pkg")
    input_dir = tmp_path / "input"
    input_dir.mkdir(exist_ok=True)
    (input_dir / "evaluation_input.json").write_text("{}", encoding="utf-8")
    output_dir = tmp_path / "output"
    output_dir.mkdir(exist_ok=True)
    values = {
        "image_digest": IMAGE_DIGEST,
        "model_package_dir": tmp_path / "pkg",
        "test_snapshot_dir": input_dir,
        "output_dir": output_dir,
        "resource_limits": {"cpu_cores": 2, "ram_gb": 4, "gpu_memory_gb": 0},
        "timeout_seconds": 120,
        "disk_limit_mb": 256,
        "device": "cpu",
        "gpu_enabled": False,
    }
    values.update(overrides)
    return EvaluationSandboxSpec(**values)


def test_container_spec_has_fixed_digest_isolation_limits_and_test_only_mounts(tmp_path: Path) -> None:
    spec = _spec(tmp_path, gpu_enabled=True, device="cuda", resource_limits={"cpu_cores": 4, "ram_gb": 8, "gpu_memory_gb": 6})
    command = build_docker_command(spec)
    assert command[0:2] == ["docker", "run"]
    assert IMAGE_DIGEST in command
    assert command[command.index("--network") + 1] == "none"
    assert "--read-only" in command
    assert command[command.index("--user") + 1] == "10001:10001"
    assert command[command.index("--cap-drop") + 1] == "ALL"
    assert command[command.index("--cpus") + 1] == "4"
    assert command[command.index("--memory") + 1] == "8g"
    assert command[command.index("--memory-swap") + 1] == "8g"
    assert command[command.index("--gpus") + 1] == "device=0"
    tmpfs = command[command.index("--tmpfs") + 1]
    assert "/tmp:" in tmpfs and "size=256m" in tmpfs and "noexec" in tmpfs and "nosuid" in tmpfs
    assert command.count("--mount") == 3
    mounts = [command[i + 1] for i, token in enumerate(command) if token == "--mount"]
    assert any("dst=/evaluation/model_package,readonly" in item for item in mounts)
    assert any("dst=/evaluation/test_snapshot,readonly" in item for item in mounts)
    assert any("dst=/evaluation/output" in item and "readonly" not in item for item in mounts)
    joined = " ".join(command)
    for forbidden in ("/Library", "train", "validation", "docker.sock", "control-plane", "postgres"):
        assert forbidden not in joined
    env_values = [command[i + 1] for i, token in enumerate(command) if token == "--env"]
    assert f"MIA_EVALUATION_CONTAINER_DIGEST={IMAGE_DIGEST}" in env_values
    assert "MIA_EVALUATION_GPU_MEMORY_GB=6" in env_values
    assert "MIA_EVALUATION_DEVICE=cuda" in env_values


def test_sandbox_spec_from_manifest_and_policy_validation(tmp_path: Path) -> None:
    manifest = {
        "network_access_policy": "deny_all",
        "environment": {"container_digest": IMAGE_DIGEST},
        "resource_limits": {"cpu_cores": 2, "ram_gb": 4, "gpu_memory_gb": 0},
        "timeout_policy": {"timeout_seconds": 90, "on_timeout": "fail_evaluation"},
    }
    spec = build_sandbox_spec_from_manifest(
        manifest,
        model_package_dir=tmp_path,
        test_snapshot_dir=tmp_path,
        output_dir=tmp_path,
        device="cpu",
        gpu_enabled=False,
    )
    assert spec.image_digest == IMAGE_DIGEST
    assert spec.timeout_seconds == 90
    bad = dict(manifest, network_access_policy="allow_all")
    with pytest.raises(EvaluationError) as network_exc:
        build_sandbox_spec_from_manifest(
            bad,
            model_package_dir=tmp_path,
            test_snapshot_dir=tmp_path,
            output_dir=tmp_path,
        )
    assert network_exc.value.code == "EVALUATION_SANDBOX_UNAVAILABLE"
    with pytest.raises(EvaluationError) as digest_exc:
        build_docker_command(_spec(tmp_path, image_digest="latest"))
    assert digest_exc.value.code == "EVALUATION_SANDBOX_UNAVAILABLE"
    with pytest.raises(EvaluationError) as root_exc:
        build_docker_command(_spec(tmp_path, user="0:0"))
    assert root_exc.value.code == "EVALUATION_SANDBOX_UNAVAILABLE"


def test_sandbox_unavailable_does_not_fallback_to_host(tmp_path: Path) -> None:
    spec = _spec(tmp_path)

    class DownRunner:
        def __call__(self, *args, **kwargs):
            return subprocess.CompletedProcess(args[0], 1, "", "daemon down")

    with pytest.raises(EvaluationError) as exc:
        verify_sandbox_available(spec, docker_bin="docker-missing", runner=DownRunner())
    assert exc.value.code == "EVALUATION_SANDBOX_UNAVAILABLE"

    class WrongDigestRunner:
        def __call__(self, command, **kwargs):
            if "info" in command:
                return subprocess.CompletedProcess(command, 0, "29.0\n", "")
            return subprocess.CompletedProcess(command, 0, "sha256:" + "b" * 64 + "|[]", "")

    with pytest.raises(EvaluationError) as digest_exc:
        verify_sandbox_available(spec, runner=WrongDigestRunner())
    assert digest_exc.value.code == "EVALUATION_SANDBOX_UNAVAILABLE"


@pytest.mark.skipif(
    not os.environ.get("MIA_EVALUATION_TEST_IMAGE_DIGEST"),
    reason="需要設定 MIA_EVALUATION_TEST_IMAGE_DIGEST 以執行實際 Docker evaluation sandbox 整合測試",
)
def test_actual_docker_sandbox_isolation_test_only_view_limits_and_environment(tmp_path: Path) -> None:
    image_digest = os.environ["MIA_EVALUATION_TEST_IMAGE_DIGEST"]
    device = os.environ.get("MIA_EVALUATION_TEST_DEVICE", "cpu")
    records = paper_exercise_records()
    snapshot = records["dataset-snapshot.json"]
    label_spec = records["label-spec.json"]
    preprocessing_spec = records["preprocessing-spec.json"]
    source_root = Path("var/mia-data/raw/eegmmidb/1.0.0")
    if not source_root.is_dir():
        pytest.skip("本機沒有 EEGMMIDB raw fixtures")
    # Materialize only test split files; train/validation paths must not appear.
    selected = snapshot["split_manifest"]["test"][:1]
    filtered = dict(snapshot)
    filtered["file_manifest"] = [
        item for item in sorted(snapshot["file_manifest"], key=lambda row: row["path"]) if item["subject_id"] in selected
    ]
    input_dir = tmp_path / "test_snapshot"
    payload = materialize_evaluation_input(
        snapshot=filtered,
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        source_data_root=source_root,
        output_dir=input_dir,
        selected_subjects=selected,
        split="test",
    )
    package = make_model_package(tmp_path / "package", environment=fixture_environment(container_digest=image_digest))
    output_dir = tmp_path / "output"
    spec = EvaluationSandboxSpec(
        image_digest=image_digest,
        model_package_dir=tmp_path / "package",
        test_snapshot_dir=input_dir,
        output_dir=output_dir,
        resource_limits={"cpu_cores": 2, "ram_gb": 4, "gpu_memory_gb": 0},
        timeout_seconds=180,
        disk_limit_mb=256,
        device=device,
        gpu_enabled=device == "cuda",
        mode="probe",
    )
    # 1) Actual sandbox worker run records environment fields.
    result, metadata = run_sandbox(spec)
    environment = result["environment"]
    for key in (
        "container_digest",
        "container_platform",
        "pytorch_version",
        "mne_version",
        "cuda_runtime_version",
        "cudnn_version",
        "deterministic_algorithms",
        "cudnn_deterministic",
        "cudnn_benchmark",
        "random_seed",
    ):
        assert key in environment, key
    assert environment["container_digest"] == image_digest
    assert metadata["network_policy"] == "deny_all"
    assert metadata["read_only_rootfs"] is True
    assert metadata["user"] == "10001:10001"
    assert metadata["resource_limits"]["cpu_cores"] == 2
    assert metadata["resource_limits"]["ram_gb"] == 4.0
    assert result["n_epochs"] > 0

    # 2) Run a probe in the same container spec to verify non-root UID, no
    # network, read-only rootfs, cgroup limits, test-only mount and absent
    # docker socket/database paths.
    probe_code = r"""
import json, os, socket
from pathlib import Path
root_write = False
try:
    (Path('/app') / '.write-probe').write_text('x')
    root_write = True
except OSError:
    root_write = False
network_blocked = False
try:
    socket.create_connection(('1.1.1.1', 53), timeout=2)
except OSError:
    network_blocked = True
output_write = False
try:
    Path('/evaluation/output/probe.txt').write_text('ok')
    output_write = True
except OSError:
    output_write = False
files = sorted(str(p.relative_to('/evaluation/test_snapshot/files')) for p in Path('/evaluation/test_snapshot/files').rglob('*') if p.is_file())
mem = Path('/sys/fs/cgroup/memory.max').read_text().strip() if Path('/sys/fs/cgroup/memory.max').exists() else 'unknown'
cpu = Path('/sys/fs/cgroup/cpu.max').read_text().strip() if Path('/sys/fs/cgroup/cpu.max').exists() else 'unknown'
print(json.dumps({
    'uid': os.getuid(),
    'root_write': root_write,
    'network_blocked': network_blocked,
    'output_write': output_write,
    'files': files,
    'memory_max': mem,
    'cpu_max': cpu,
    'docker_socket': Path('/var/run/docker.sock').exists(),
    'library_dir': Path('/data/library').exists(),
    'device': os.environ.get('MIA_EVALUATION_DEVICE'),
    'digest': os.environ.get('MIA_EVALUATION_CONTAINER_DIGEST'),
}))
"""
    command = build_docker_command(spec, entry_command=["python", "-c", probe_code])
    completed = subprocess.run(command, capture_output=True, text=True, check=False, timeout=120)
    assert completed.returncode == 0, completed.stderr[-500:]
    probe = json.loads(completed.stdout.strip().splitlines()[-1])
    assert probe["uid"] != 0
    assert probe["root_write"] is False
    assert probe["network_blocked"] is True
    assert probe["output_write"] is True
    assert probe["docker_socket"] is False
    assert probe["library_dir"] is False
    assert probe["digest"] == image_digest
    assert probe["device"] == device
    assert probe["files"], "test-only mount 應包含 test 檔案"
    train_paths = {
        item["path"]
        for item in snapshot["file_manifest"]
        if item["subject_id"] not in set(snapshot["split_manifest"]["test"])
    }
    assert not (set(probe["files"]) & train_paths)
    assert all("SUBJ-0009" in item or "SUBJ-0010" in item for item in probe["files"])
    if probe["memory_max"] != "unknown":
        assert int(probe["memory_max"]) <= 4 * 1024 * 1024 * 1024
    if probe["cpu_max"] != "unknown":
        assert probe["cpu_max"].split()[0] != "max"
    # The materialized input JSON must not contain train/validation source paths.
    raw = (input_dir / "evaluation_input.json").read_text(encoding="utf-8")
    assert "source_path" not in raw
    for item in snapshot["file_manifest"]:
        if item["subject_id"] not in set(snapshot["split_manifest"]["test"]):
            assert item["path"] not in raw
