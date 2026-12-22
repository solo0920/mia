from __future__ import annotations

import hashlib
import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

import mne
import pytest

from backend.eeg_analysis.recipe import OPERATOR_CATALOG_VERSION

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
PYTHON = ROOT / ".venv" / "bin" / "python"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def recipe_for(path: Path, *, excluded=None, steps=None, input_extra=None):
    return {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": sha(path), "format": "EDF", **(input_extra or {})},
        "excluded_channels": list(excluded or []),
        "steps": steps
        or [
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": []},
            },
            {
                "id": "step-2",
                "op": "average_reference",
                "op_version": "1",
                "params": {},
            },
        ],
    }


class WorkerProc:
    def __init__(self, *, cwd: Path = ROOT):
        self.proc = subprocess.Popen(
            [str(PYTHON), "-u", "-m", "backend.eeg_analysis.worker"],
            cwd=str(cwd),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env={**os.environ, "PYTHONUNBUFFERED": "1"},
        )
        self.messages: "queue.Queue[dict]" = queue.Queue()
        self._reader = threading.Thread(target=self._read_stdout, daemon=True)
        self._reader.start()
        self.stderr_chunks: list[str] = []
        self._stderr_reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._stderr_reader.start()

    def _read_stdout(self):
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                self.messages.put(json.loads(line))
            except json.JSONDecodeError:
                self.messages.put({"type": "NON_JSON", "raw": line})

    def _read_stderr(self):
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr_chunks.append(line)

    def send(self, payload: dict | str) -> None:
        assert self.proc.stdin is not None
        if isinstance(payload, str):
            self.proc.stdin.write(payload + "\n")
        else:
            self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def send_raw_no_newline(self, raw: str) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(raw)
        self.proc.stdin.flush()

    def read_until_result(self, timeout: float = 30.0) -> list[dict]:
        found: list[dict] = []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                message = self.messages.get(timeout=max(0.05, deadline - time.monotonic()))
            except queue.Empty:
                break
            found.append(message)
            if message.get("type") in ("result", "error"):
                return found
        raise AssertionError(f"worker did not produce result/error; got {found!r}")

    def close_stdin(self) -> None:
        if self.proc.stdin and not self.proc.stdin.closed:
            try:
                self.proc.stdin.close()
            except Exception:
                pass

    def wait(self, timeout: float = 10.0) -> int:
        return self.proc.wait(timeout=timeout)

    def close(self) -> None:
        self.close_stdin()
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(timeout=5)

    @property
    def stderr_text(self) -> str:
        return "".join(self.stderr_chunks)


def test_worker_protocol_preview_and_progress(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    data_root = tmp_path / "data"
    worker = WorkerProc()
    try:
        worker.send(
            {
                "kind": "preview",
                "operation_id": "op-preview-1",
                "input_path": str(source),
                "recipe": recipe_for(source),
                "target_range": {"t0": 4.0, "t1": 6.0},
                "workspace_root": str(tmp_path),
                "data_root": str(data_root),
            }
        )
        messages = worker.read_until_result()
        assert messages[0]["type"] == "progress"
        assert any(m["type"] == "progress" and m["percent"] == 100 for m in messages)
        result_msg = messages[-1]
        assert result_msg["type"] == "result"
        assert result_msg["operation_id"] == "op-preview-1"
        assert result_msg["kind"] == "preview"
        result = result_msg["result"]
        assert result["formal"] is False
        assert result["boundary_limited"] is False
        assert result["padding_before_samples"] > 0
        assert result["padding_after_samples"] > 0
        assert len(result["recipe_sha256"]) == 64
        for key in ("target_range", "read_range", "recipe_sha256", "input_sha256"):
            assert key in result
        assert worker.wait(timeout=10) == 0
    finally:
        worker.close()
    # Preview created no formal store, staging, manifest or audit.
    assert not (data_root / "eeg-analysis").exists()
    assert not (data_root / "audit").exists()


def test_worker_run_writes_only_staging(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    data_root = tmp_path / "data"
    staging = data_root / "eeg-analysis" / "staging" / "run-worker-1"
    source_sha_before = sha(source)
    worker = WorkerProc()
    try:
        worker.send(
            {
                "kind": "run",
                "operation_id": "op-run-1",
                "job_id": "job-1",
                "run_id": "run-worker-1",
                "input_path": str(source),
                "recipe": recipe_for(source, excluded=["Cz"]),
                "staging_dir": str(staging),
                "app_version": "0.2.4",
                "workspace_root": str(tmp_path),
                "data_root": str(data_root),
            }
        )
        messages = worker.read_until_result(timeout=45)
        result_msg = messages[-1]
        assert result_msg["type"] == "result", result_msg
        assert result_msg["job_id"] == "job-1"
        result = result_msg["result"]
        assert (staging / "derived.fif").is_file()
        assert (staging / "manifest.json").is_file()
        manifest = json.loads((staging / "manifest.json").read_text(encoding="utf-8"))
        assert manifest["run_id"] == "run-worker-1"
        assert manifest["recipe_sha256"] == result["manifest"]["recipe_sha256"]
        assert manifest["environment"]["mne"]
        assert manifest["channels"]["excluded"] == ["Cz"]
        assert not (data_root / "eeg-analysis" / "runs").exists()
        derived = mne.io.read_raw_fif(str(staging / "derived.fif"), preload=True, verbose="ERROR")
        assert derived.orig_format == "double"
        assert worker.wait(timeout=10) == 0
    finally:
        worker.close()
    assert sha(source) == source_sha_before


def test_worker_malformed_and_oversized_messages(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    base = {
        "kind": "preview",
        "operation_id": "op-bad",
        "input_path": str(source),
        "recipe": recipe_for(source),
        "target_range": {"t0": 4.0, "t1": 6.0},
    }

    # Unknown fields rejected
    worker = WorkerProc()
    try:
        bad = {**base, "unexpected": 1}
        worker.send(bad)
        messages = worker.read_until_result()
        assert messages[-1]["type"] == "error"
        assert messages[-1]["error"]["code"] == "UNKNOWN_FIELD"
        assert "unexpected" not in worker.stderr_text or "UNKNOWN_FIELD" in worker.stderr_text
    finally:
        worker.close()

    # Duplicate key / nonfinite JSON rejected
    for raw in (
        '{"kind":"preview","kind":"run"}',
        '{"kind":"preview","operation_id":"x","input_path":"/tmp/a","recipe":{"value":NaN},"target_range":{"t0":0,"t1":1}}',
    ):
        worker = WorkerProc()
        try:
            worker.send(raw)
            messages = worker.read_until_result()
            assert messages[-1]["type"] == "error"
            assert messages[-1]["error"]["code"] in ("DUPLICATE_KEY", "NON_FINITE_NUMBER")
        finally:
            worker.close()

    # Oversized request line rejected
    worker = WorkerProc()
    try:
        worker.send_raw_no_newline('{"kind":"preview","pad":"' + "a" * 1_000_100 + '"}')
        messages = worker.read_until_result(timeout=10)
        assert messages[-1]["type"] == "error"
        assert messages[-1]["error"]["code"] == "MESSAGE_TOO_LARGE"
    finally:
        worker.close()


def test_worker_error_staging_cleanup_and_sanitized_response(tmp_path: Path):
    source = tmp_path / "secret-PHI-PATIENT-123.edf"
    source.write_bytes(FIXTURE.read_bytes())
    staging = tmp_path / "staging" / "bad-run"
    recipe = recipe_for(source)
    recipe["excluded_channels"] = ["NoSuchChannel"]
    worker = WorkerProc()
    try:
        worker.send(
            {
                "kind": "run",
                "operation_id": "op-bad-run",
                "job_id": "job-bad",
                "run_id": "bad-run",
                "input_path": str(source),
                "recipe": recipe,
                "staging_dir": str(staging),
                "app_version": "0.2.4",
            }
        )
        messages = worker.read_until_result()
        error_msg = messages[-1]
        assert error_msg["type"] == "error"
        assert error_msg["error"]["code"] == "INVALID_EXCLUDED_CHANNEL"
        assert "Traceback" not in json.dumps(error_msg)
        assert str(tmp_path) not in json.dumps(error_msg)
        assert not staging.exists()
        worker.wait(timeout=10)
    finally:
        worker.close()


def test_worker_stdin_eof_and_parent_disappearance(tmp_path: Path):
    source = tmp_path / "fixture.edf"
    source.write_bytes(FIXTURE.read_bytes())
    staging = tmp_path / "staging" / "eof-run"
    worker = WorkerProc()
    try:
        worker.send(
            {
                "kind": "run",
                "operation_id": "op-eof",
                "job_id": "job-eof",
                "run_id": "eof-run",
                "input_path": str(source),
                "recipe": recipe_for(source),
                "staging_dir": str(staging),
                "app_version": "0.2.4",
            }
        )
        # Closing stdin immediately simulates parent disappearance / pipe EOF.
        started = time.monotonic()
        worker.close_stdin()
        returncode = worker.wait(timeout=1.5)
        elapsed = time.monotonic() - started
        assert elapsed < 1.0
        assert returncode != 0
        assert not (staging / "manifest.json").exists()
        assert not staging.exists()
    finally:
        worker.close()


def test_worker_audit_logs_and_errors_redact_phi_annotation_and_secrets(tmp_path: Path):
    source = tmp_path / "annotated.edf"
    source.write_bytes(FIXTURE.read_bytes())
    data_root = tmp_path / "data"
    staging = data_root / "eeg-analysis" / "staging" / "audit-run"
    worker = WorkerProc()
    try:
        # Preview with fixture annotations (blink/stim/marker) must not log text.
        worker.send(
            {
                "kind": "preview",
                "operation_id": "op-audit-preview",
                "input_path": str(source),
                "recipe": recipe_for(source),
                "target_range": {"t0": 4.0, "t1": 6.0},
                "workspace_root": str(tmp_path),
                "data_root": str(data_root),
            }
        )
        messages = worker.read_until_result(timeout=30)
        assert messages[-1]["type"] == "result"
        worker.wait(timeout=10)
    finally:
        worker.close()
    logs = worker.stderr_text
    for forbidden in ("blink", "marker", "Traceback", str(tmp_path), "SECRET", "password"):
        assert forbidden not in logs
    # Preview does not write formal audit or run store.
    assert not (data_root / "audit").exists()
    assert not (data_root / "eeg-analysis").exists()

    # Failed run error response also avoids secrets/paths/stack traces.
    recipe = recipe_for(source)
    recipe["steps"] = [
        {"id": "s", "op": "filter", "op_version": "1", "params": {"low_pass_hz": 999.0}}
    ]
    worker2 = WorkerProc()
    try:
        worker2.send(
            {
                "kind": "run",
                "operation_id": "op-audit-error",
                "job_id": "job-audit",
                "run_id": "audit-run",
                "input_path": str(source),
                "recipe": recipe,
                "staging_dir": str(staging),
                "app_version": "0.2.4",
            }
        )
        messages = worker2.read_until_result()
        err = messages[-1]
        assert err["type"] == "error"
        text = json.dumps(err)
        for forbidden in ("blink", "Traceback", str(tmp_path), "SECRET"):
            assert forbidden not in text
        assert not staging.exists()
        worker2.wait(timeout=10)
    finally:
        worker2.close()
    for line in worker2.stderr_text.splitlines():
        if line.strip():
            parsed = json.loads(line)
            assert "event" in parsed
            serialized = json.dumps(parsed)
            for forbidden in ("blink", str(tmp_path), "Traceback"):
                assert forbidden not in serialized
