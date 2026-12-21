from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend" / "tests"))
from fake_orthanc import FakeOrthanc, FakeOrthancHTTPServer  # noqa: E402

ENV_SUPPORT = ROOT / "scripts" / "demo" / "env_support.py"
RESET_SUPPORT = ROOT / "scripts" / "demo" / "reset_support.py"
UP = ROOT / "scripts" / "demo" / "up.sh"
SEED = ROOT / "scripts" / "demo" / "seed.sh"
VERIFY = ROOT / "scripts" / "demo" / "verify.sh"
STOP = ROOT / "scripts" / "demo" / "stop.sh"
RESET = ROOT / "scripts" / "demo" / "reset.sh"

FAKE_DOCKER_SOURCE = """#!{python}
import json, os, sys
args = sys.argv[1:]
log = os.environ.get("FAKE_DOCKER_LOG")
if log:
    with open(log, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(args) + "\\n")
if args and args[0] == "volume" and "ls" in args:
    value = os.environ.get("FAKE_DOCKER_EXISTING_VOLUME", "")
    if value:
        print(value)
elif args and args[0] == "ps":
    value = os.environ.get("FAKE_DOCKER_EXISTING_CONTAINER", "")
    if value:
        print(value)
elif args and args[0] == "network":
    value = os.environ.get("FAKE_DOCKER_NETWORK", "")
    if value:
        print(value)
elif args and args[0] == "inspect":
    print("healthy")
elif args and args[0] == "compose":
    if "ps" in args and "-q" in args:
        print("fake-orthanc-container")
sys.exit(0)
"""


def install_fake_docker(tmp_path: Path) -> tuple[Path, Path]:
    bin_dir = tmp_path / "fake-bin"
    bin_dir.mkdir()
    log = tmp_path / "docker.log"
    docker = bin_dir / "docker"
    docker.write_text(FAKE_DOCKER_SOURCE.format(python=sys.executable), encoding="utf-8")
    docker.chmod(0o755)
    return bin_dir, log


def read_docker_log(log: Path) -> list[list[str]]:
    if not log.exists():
        return []
    return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines() if line.strip()]


def base_env(tmp_path: Path, bin_dir: Path, log: Path, extra: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    for key in list(env):
        if key.startswith(("ORTHANC_", "MIA_DEMO_", "MIA_DATA_ROOT", "FAKE_DOCKER_")):
            env.pop(key, None)
    env.update(
        {
            "PATH": f"{bin_dir}:{env.get('PATH', '')}",
            "PYTHON": sys.executable,
            "FAKE_DOCKER_LOG": str(log),
            "MIA_DEMO_ENV_FILE": str(tmp_path / ".env"),
            "MIA_DATA_ROOT": str(tmp_path / "data"),
        }
    )
    if extra:
        env.update(extra)
    return env


def run_script(script: Path, env: dict[str, str], *args: str, stdin_devnull: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(script), *args],
        cwd=ROOT,
        env=env,
        stdin=subprocess.DEVNULL if stdin_devnull else None,
        capture_output=True,
        text=True,
        check=False,
    )


def parse_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key] = value
    return values


def write_env(path: Path, values: dict[str, str], mode: int = 0o600) -> None:
    path.write_text("".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8")
    path.chmod(mode)


def test_env_support_creates_0600_random_credentials_and_validates(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    created = subprocess.run(
        [sys.executable, str(ENV_SUPPORT), "write", str(env_file)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert created.returncode == 0, created.stderr
    assert created.stdout == ""
    assert stat.S_IMODE(env_file.stat().st_mode) == 0o600
    values = parse_env_file(env_file)
    assert set(values) == {"ORTHANC_PASSWORD", "MIA_BACKEND_API_TOKEN"}
    assert values["ORTHANC_PASSWORD"] != values["MIA_BACKEND_API_TOKEN"]
    for value in values.values():
        assert len(value) >= 32
        assert "dev-token" not in value
        assert value not in (created.stdout + created.stderr)

    original = env_file.read_bytes()
    second_write = subprocess.run(
        [sys.executable, str(ENV_SUPPORT), "write", str(env_file)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert second_write.returncode != 0
    assert env_file.read_bytes() == original

    validated = subprocess.run(
        [sys.executable, str(ENV_SUPPORT), "validate", str(env_file)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert validated.returncode == 0, validated.stderr
    assert validated.stdout == ""
    assert values["ORTHANC_PASSWORD"] not in validated.stderr

    env_file.chmod(0o644)
    bad_mode = subprocess.run(
        [sys.executable, str(ENV_SUPPORT), "validate", str(env_file)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert bad_mode.returncode != 0
    assert "0600" in bad_mode.stderr
    assert values["ORTHANC_PASSWORD"] not in bad_mode.stderr


def test_env_support_rejects_missing_and_weak_values_without_printing_secrets(tmp_path: Path) -> None:
    missing = tmp_path / "missing.env"
    write_env(missing, {"ORTHANC_PASSWORD": "strong-password-value"})
    result = subprocess.run(
        [sys.executable, str(ENV_SUPPORT), "validate", str(missing)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert "MIA_BACKEND_API_TOKEN" in result.stderr

    weak = tmp_path / "weak.env"
    write_env(weak, {"ORTHANC_PASSWORD": "dev-token", "MIA_BACKEND_API_TOKEN": "strong-token-value"})
    result = subprocess.run(
        [sys.executable, str(ENV_SUPPORT), "validate", str(weak)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert "ORTHANC_PASSWORD" in result.stderr
    assert "dev-token" not in result.stderr


def test_up_sh_creates_env_runs_seed_and_is_idempotent(tmp_path: Path) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    server = FakeOrthancHTTPServer().start()
    try:
        env_file = tmp_path / ".env"
        env = base_env(tmp_path, bin_dir, log, {"MIA_DEMO_ORTHANC_URL": server.url})
        first = run_script(UP, env)
        assert first.returncode == 0, first.stdout + first.stderr
        assert env_file.is_file()
        assert stat.S_IMODE(env_file.stat().st_mode) == 0o600
        values = parse_env_file(env_file)
        assert set(values) == {"ORTHANC_PASSWORD", "MIA_BACKEND_API_TOKEN"}
        assert "dev-token" not in values.values()
        combined = first.stdout + first.stderr
        for secret in values.values():
            assert secret not in combined
        assert "Created .env" in combined
        assert "MIA Demo Orthanc is ready." in combined
        assert server.fake.statistics() == {"CountStudies": 3, "CountSeries": 5, "CountInstances": 53}
        assert server.fake.post_instance_count() == 53

        calls = read_docker_log(log)
        assert ["compose", "-p", "mia-demo", "--env-file", str(env_file), "-f", str(ROOT / "docker-compose.demo.yml"), "up", "-d", "orthanc"] in calls
        assert not any("demo-cstore" in arg for call in calls for arg in call)

        env_bytes = env_file.read_bytes()
        second = run_script(UP, env)
        assert second.returncode == 0, second.stdout + second.stderr
        assert env_file.read_bytes() == env_bytes
        second_combined = second.stdout + second.stderr
        for secret in values.values():
            assert secret not in second_combined
        assert '"imported": 0' in second_combined
        assert '"skipped": 53' in second_combined
        assert server.fake.post_instance_count() == 53
        assert server.fake.statistics() == {"CountStudies": 3, "CountSeries": 5, "CountInstances": 53}
    finally:
        server.close()


def test_up_sh_refuses_to_generate_env_when_existing_volume_exists(tmp_path: Path) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    env_file = tmp_path / ".env"
    env = base_env(tmp_path, bin_dir, log, {"FAKE_DOCKER_EXISTING_VOLUME": "mia-demo_mia-demo-orthanc-data"})
    result = run_script(UP, env)
    assert result.returncode != 0
    assert not env_file.exists()
    assert ".env" in result.stderr
    assert "reset.sh --yes" in result.stderr
    calls = read_docker_log(log)
    assert any(call[:2] == ["volume", "ls"] for call in calls)
    assert not any(call and call[0] == "compose" and "up" in call for call in calls)


@pytest.mark.parametrize(
    "values,mode,expected_key",
    [
        ({"ORTHANC_PASSWORD": "strong-password-value"}, 0o600, "MIA_BACKEND_API_TOKEN"),
        (
            {"ORTHANC_PASSWORD": "dev-token", "MIA_BACKEND_API_TOKEN": "strong-token-value"},
            0o600,
            "ORTHANC_PASSWORD",
        ),
        (
            {"ORTHANC_PASSWORD": "strong-password-value", "MIA_BACKEND_API_TOKEN": "strong-token-value"},
            0o644,
            "0600",
        ),
    ],
)
def test_up_sh_rejects_invalid_env_without_overwriting_or_leaking(
    tmp_path: Path,
    values: dict[str, str],
    mode: int,
    expected_key: str,
) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    env_file = tmp_path / ".env"
    write_env(env_file, values, mode=mode)
    original = env_file.read_bytes()
    env = base_env(tmp_path, bin_dir, log)
    result = run_script(UP, env)
    assert result.returncode != 0
    assert env_file.read_bytes() == original
    output = result.stdout + result.stderr
    assert expected_key in output
    for value in values.values():
        if value not in ("dev-token",):
            assert value not in output
    assert read_docker_log(log) == []


def test_seed_and_stop_scripts_use_fixed_project_and_preserve_volumes(tmp_path: Path) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    env_file = tmp_path / ".env"
    values = {"ORTHANC_PASSWORD": "strong-password-value", "MIA_BACKEND_API_TOKEN": "strong-token-value"}
    write_env(env_file, values)
    server = FakeOrthancHTTPServer().start()
    try:
        env = base_env(tmp_path, bin_dir, log, {"MIA_DEMO_ORTHANC_URL": server.url})
        seeded = run_script(SEED, env)
        assert seeded.returncode == 0, seeded.stdout + seeded.stderr
        summary = json.loads(seeded.stdout)
        assert summary["imported"] == 53
        assert summary["skipped"] == 0
        assert summary["study_count"] == 3
        assert summary["series_count"] == 5
        assert summary["instance_count"] == 53
        for secret in values.values():
            assert secret not in seeded.stdout + seeded.stderr

        stopped = run_script(STOP, env)
        assert stopped.returncode == 0, stopped.stdout + stopped.stderr
        calls = read_docker_log(log)
        stop_calls = [
            call
            for call in calls
            if call and call[0] == "compose" and "stop" in call
        ]
        assert stop_calls == [
            [
                "compose",
                "-p",
                "mia-demo",
                "--env-file",
                str(env_file),
                "-f",
                str(ROOT / "docker-compose.demo.yml"),
                "stop",
            ]
        ]
        assert not any("-v" in call or "down" in call for call in calls)
        for secret in values.values():
            assert secret not in stopped.stdout + stopped.stderr
    finally:
        server.close()


def make_reset_fixture(tmp_path: Path) -> tuple[Path, dict[str, Path]]:
    data_root = tmp_path / "data"
    targets = {
        "raw": data_root / "raw" / "t0-pacs-demo" / "1.0.0",
        "lockfile": data_root / "lockfiles" / "t0-pacs-demo" / "1.0.0.json",
        "quarantine": data_root / "quarantine" / "t0-pacs-demo" / "1.0.0",
    }
    targets["raw"].mkdir(parents=True)
    (targets["raw"] / "file.dcm").write_bytes(b"raw")
    targets["lockfile"].parent.mkdir(parents=True)
    targets["lockfile"].write_text('{"files":[]}\n', encoding="utf-8")
    targets["quarantine"].mkdir(parents=True)
    (targets["quarantine"] / "partial.dcm").write_bytes(b"partial")
    (data_root / "audit").mkdir()
    (data_root / "audit" / "audit-2026-12.jsonl").write_text('{"event":"gate_decision"}\n', encoding="utf-8")
    other_raw = data_root / "raw" / "other-dataset" / "1.0.0" / "file.dcm"
    other_raw.parent.mkdir(parents=True)
    other_raw.write_bytes(b"other")
    other_lock = data_root / "lockfiles" / "other-dataset" / "1.0.0.json"
    other_lock.parent.mkdir(parents=True)
    other_lock.write_text('{"files":["other"]}\n', encoding="utf-8")
    other_version = data_root / "raw" / "t0-pacs-demo" / "0.9.0" / "keep.dcm"
    other_version.parent.mkdir(parents=True)
    other_version.write_bytes(b"keep")
    downloads = data_root / "downloads" / "t0-pacs-demo" / "1.0.0" / "keep.bin"
    downloads.parent.mkdir(parents=True)
    downloads.write_bytes(b"keep")
    targets["other_raw"] = other_raw
    targets["other_lock"] = other_lock
    targets["other_version"] = other_version
    targets["downloads"] = downloads
    targets["audit"] = data_root / "audit" / "audit-2026-12.jsonl"
    return data_root, targets


def test_reset_sh_requires_confirmation_and_lists_targets(tmp_path: Path) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    data_root, targets = make_reset_fixture(tmp_path)
    env = base_env(
        tmp_path,
        bin_dir,
        log,
        {
            "MIA_DATA_ROOT": str(data_root),
            "FAKE_DOCKER_EXISTING_VOLUME": "mia-demo_mia-demo-orthanc-data",
            "FAKE_DOCKER_EXISTING_CONTAINER": "mia-demo-orthanc-1",
            "FAKE_DOCKER_NETWORK": "mia-demo_default",
        },
    )
    result = run_script(RESET, env)
    assert result.returncode != 0
    assert "--yes" in result.stderr
    output = result.stdout
    assert "mia-demo_mia-demo-orthanc-data" in output
    assert "raw_dir=" in output and str(targets["raw"]) in output
    assert str(targets["lockfile"]) in output
    assert str(targets["quarantine"]) in output
    for key in ("raw", "lockfile", "quarantine", "other_raw", "other_lock", "other_version", "downloads", "audit"):
        assert targets[key].exists()
    calls = read_docker_log(log)
    assert not any("down" in call or "rm" in call for call in calls if call)


def test_reset_sh_with_yes_removes_only_t0_pacs_demo_and_volume(tmp_path: Path) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    data_root, targets = make_reset_fixture(tmp_path)
    env_file = tmp_path / ".env"
    write_env(env_file, {"ORTHANC_PASSWORD": "strong-password-value", "MIA_BACKEND_API_TOKEN": "strong-token-value"})
    env_bytes = env_file.read_bytes()
    approval_path = ROOT / "datasets" / "approvals" / "t0-pacs-demo" / "1.0.0.json"
    approval_before = approval_path.read_bytes()
    env = base_env(
        tmp_path,
        bin_dir,
        log,
        {
            "MIA_DATA_ROOT": str(data_root),
            "FAKE_DOCKER_EXISTING_VOLUME": "mia-demo_mia-demo-orthanc-data",
            "FAKE_DOCKER_EXISTING_CONTAINER": "mia-demo-orthanc-1",
            "FAKE_DOCKER_NETWORK": "mia-demo_default",
        },
    )
    result = run_script(RESET, env, "--yes")
    assert result.returncode == 0, result.stdout + result.stderr
    assert not targets["raw"].exists()
    assert not targets["lockfile"].exists()
    assert not targets["quarantine"].exists()
    for key in ("other_raw", "other_lock", "other_version", "downloads", "audit"):
        assert targets[key].exists(), key
    assert targets["audit"].read_text(encoding="utf-8") == '{"event":"gate_decision"}\n'
    assert env_file.read_bytes() == env_bytes
    assert approval_path.read_bytes() == approval_before
    calls = read_docker_log(log)
    down_calls = [call for call in calls if call and call[0] == "compose" and "down" in call]
    assert down_calls == [
        [
            "compose",
            "-p",
            "mia-demo",
            "-f",
            str(ROOT / "docker-compose.demo.yml"),
            "down",
            "--remove-orphans",
        ]
    ]
    assert not any("-v" in call for call in down_calls)
    assert ["volume", "rm", "mia-demo_mia-demo-orthanc-data"] in calls
    assert RESET.read_text(encoding="utf-8").count("prune") == 0


@pytest.mark.parametrize("unsafe_root", ["/", "   ", "relative-data-root"])
def test_reset_sh_rejects_unsafe_data_root_before_any_action(tmp_path: Path, unsafe_root: str) -> None:
    bin_dir, log = install_fake_docker(tmp_path)
    env = base_env(
        tmp_path,
        bin_dir,
        log,
        {
            "MIA_DATA_ROOT": unsafe_root,
            "FAKE_DOCKER_EXISTING_VOLUME": "mia-demo_mia-demo-orthanc-volume",
        },
    )
    result = run_script(RESET, env, "--yes")
    assert result.returncode != 0
    assert "MIA_DATA_ROOT" in result.stderr
    assert read_docker_log(log) == []
    assert RESET_SUPPORT.is_file()


def test_verify_sh_fails_without_leaking_secrets_when_orthanc_unreachable(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    values = {"ORTHANC_PASSWORD": "strong-password-value", "MIA_BACKEND_API_TOKEN": "strong-token-value"}
    write_env(env_file, values)
    env = dict(os.environ)
    for key in list(env):
        if key.startswith(("ORTHANC_", "MIA_DEMO_", "MIA_DATA_ROOT")):
            env.pop(key, None)
    env.update(
        {
            "PYTHON": sys.executable,
            "MIA_DEMO_ENV_FILE": str(env_file),
            "MIA_DATA_ROOT": str(tmp_path / "data"),
            "MIA_DEMO_ORTHANC_URL": "http://127.0.0.1:1",
        }
    )
    result = run_script(VERIFY, env)
    assert result.returncode != 0
    assert "VERIFY_FAILED" in result.stderr
    combined = result.stdout + result.stderr
    for secret in values.values():
        assert secret not in combined


def test_verify_and_seed_baseline_lists_match_single_source() -> None:
    import importlib.util

    spec = importlib.util.spec_from_file_location("verify_demo_module", ROOT / "scripts" / "demo" / "verify_demo.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    payload = module.baseline_payload()

    from backend.governance.t0 import (
        PACS_DEMO_BASELINE,
        PACS_DEMO_SERIES_INSTANCE_UIDS,
        PACS_DEMO_SOP_INSTANCE_UIDS,
        PACS_DEMO_STUDY_INSTANCE_UIDS,
    )

    assert payload["study_instance_uids"] == list(PACS_DEMO_STUDY_INSTANCE_UIDS)
    assert payload["series_instance_uids"] == list(PACS_DEMO_SERIES_INSTANCE_UIDS)
    assert payload["sop_instance_uids"] == list(PACS_DEMO_SOP_INSTANCE_UIDS)
    assert len(payload["studies"]) == 3
    assert sum(len(study["series"]) for study in payload["studies"]) == 5
    assert {
        series["series_instance_uid"]
        for study in payload["studies"]
        for series in study["series"]
    } == set(PACS_DEMO_SERIES_INSTANCE_UIDS)
    assert {
        sop
        for study in payload["studies"]
        for series in study["series"]
        for sop in series["sop_instance_uids"]
    } == {spec.sop_instance_uid for spec in PACS_DEMO_BASELINE}
    assert len({spec.sop_instance_uid for spec in PACS_DEMO_BASELINE}) == 53
