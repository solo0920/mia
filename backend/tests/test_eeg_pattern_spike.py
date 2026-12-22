"""Phase 1A 2.1 experimental spike tests.

These tests cover the discardable backend-only asynchronous sidecar
scaffolding. They intentionally do not assert any pattern-detection behavior.
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import mne
import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.spike import (
    MAX_SNAPSHOT_BYTES,
    SpikeError,
    acquire_snapshot_from_path,
    build_spike_job_spec,
    ensure_snapshot_fits,
    run_spike_workload,
)

SCRIPT = ROOT / "backend" / "eeg_service.py"
FIXTURE_EDF = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
REAL_EDF = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0" / "S001" / "S001R04.edf"


class _Pending:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: dict[str, Any] | None = None


class SidecarClient:
    """Minimal JSON Lines client with per-id pending responses."""

    def __init__(self) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(SCRIPT)],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self._lock = threading.Lock()
        self._next_id = 0
        self._pending: dict[int, _Pending] = {}
        self._closed = False
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            req_id = message.get("id")
            if not isinstance(req_id, int):
                continue
            with self._lock:
                pending = self._pending.pop(req_id, None)
            if pending is not None:
                pending.result = message
                pending.event.set()

    def send_async(self, command: str, params: dict[str, Any] | None = None) -> tuple[int, _Pending]:
        with self._lock:
            self._next_id += 1
            req_id = self._next_id
            pending = _Pending()
            self._pending[req_id] = pending
        payload = {"id": req_id, "command": command, "params": params or {}}
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        return req_id, pending

    def wait(self, pending: _Pending, timeout: float = 30.0) -> dict[str, Any]:
        assert pending.event.wait(timeout), "sidecar request timed out"
        assert pending.result is not None
        return pending.result

    def request(self, command: str, params: dict[str, Any] | None = None, timeout: float = 30.0) -> dict[str, Any]:
        _, pending = self.send_async(command, params)
        return self.wait(pending, timeout=timeout)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self.proc.poll() is None:
                self.send_async("shutdown", {})
                self.proc.wait(timeout=10.0)
        except Exception:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3.0)
            except Exception:
                self.proc.kill()
        finally:
            self._reader.join(timeout=2.0)
            for stream in (self.proc.stdin, self.proc.stdout):
                try:
                    if stream is not None:
                        stream.close()
                except Exception:
                    pass


def test_snapshot_limit_rejects_before_worker() -> None:
    with pytest.raises(SpikeError) as exc_info:
        ensure_snapshot_fits(64, 1_100_000)
    assert exc_info.value.code == "PATTERN_INPUT_TOO_LARGE"
    assert MAX_SNAPSHOT_BYTES == 256 * 1024 * 1024

    fake_loaded = SimpleNamespace(
        file_id="f1",
        path="/tmp/huge.edf",
        scales=[1e6] * 64,
        meta={"channels": [{"name": f"ch{i}"} for i in range(64)]},
        raw=SimpleNamespace(ch_names=[f"ch{i}" for i in range(64)], n_times=1_100_000),
    )
    with pytest.raises(SpikeError) as exc_info:
        build_spike_job_spec(fake_loaded, {"searchId": "too-large", "mode": "thread"})
    assert exc_info.value.code == "PATTERN_INPUT_TOO_LARGE"


def test_snapshot_from_edf_is_float32_uv_and_cancellable() -> None:
    raw = mne.io.read_raw_edf(str(FIXTURE_EDF), preload=True, verbose="ERROR")
    expected = (np.asarray(raw.get_data(), dtype=np.float64) * 1e6).astype(np.float32)
    scales = [1e6] * len(raw.ch_names)
    raw.close()

    acquired = acquire_snapshot_from_path(str(FIXTURE_EDF), ".edf", scales)
    assert acquired["cancelled"] is False
    snapshot = acquired["snapshot"]
    assert snapshot.dtype == np.float32
    assert snapshot.shape == expected.shape
    assert acquired["snapshotBytes"] == snapshot.nbytes
    assert np.allclose(snapshot, expected, atol=1e-3, rtol=1e-5)
    assert acquired["acquireMs"] > 0

    cancel = threading.Event()
    cancel.set()
    cancelled = acquire_snapshot_from_path(str(FIXTURE_EDF), ".edf", scales, cancel_event=cancel)
    assert cancelled["cancelled"] is True
    assert cancelled["cancelStage"] == "snapshot"
    assert cancelled["snapshotBytes"] == 0
    assert "snapshot" not in cancelled


def test_synthetic_workload_completes_and_respects_cancel_event() -> None:
    rng = np.random.default_rng(7)
    snapshot = rng.standard_normal((8, 1024), dtype=np.float32)
    completed = run_spike_workload(snapshot, iterations=3, heavy_svd_size=0)
    assert completed["status"] == "completed"
    assert completed["iterationsCompleted"] == 3
    assert completed["cancelCheckpoints"] >= 3
    assert np.isfinite(completed["totalMs"])
    assert np.isfinite(completed["checksum"])

    cancel = threading.Event()
    cancel.set()
    cancelled = run_spike_workload(
        snapshot, cancel_event=cancel, iterations=10, heavy_svd_size=0
    )
    assert cancelled["status"] == "cancelled"
    assert cancelled["iterationsCompleted"] < 10
    assert cancelled["cancelObservedStage"] in ("feature_scan", "between_stages", "end")


def test_cancel_during_indivisible_heavy_stage_is_reported_after_operation() -> None:
    snapshot = np.zeros((4, 256), dtype=np.float32)
    cancel = threading.Event()
    timer = threading.Timer(0.01, cancel.set)
    timer.start()
    try:
        result = run_spike_workload(
            snapshot, cancel_event=cancel, iterations=0, heavy_svd_size=768
        )
    finally:
        timer.cancel()
        timer.join(timeout=1.0)
    assert result["status"] == "cancelled"
    assert result["cancelObservedStage"] == "heavy_svd"
    assert result["heavyStageMs"] > 10


def _start_client_and_load(path: Path) -> tuple[SidecarClient, dict[str, Any]]:
    client = SidecarClient()
    try:
        loaded = client.request("load", {"path": str(path)})
        assert loaded.get("ok") is True, loaded
        return client, loaded["result"]
    except Exception:
        client.close()
        raise


def test_sidecar_async_spike_keeps_signal_responsive_and_releases_resources() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    client, meta = _start_client_and_load(REAL_EDF)
    try:
        file_id = meta["fileId"]
        channel_names = [ch["name"] for ch in meta["channels"][:4]]
        signal_params = {
            "fileId": file_id,
            "channels": channel_names,
            "t0": 0,
            "t1": 10,
            "widthPx": 800,
        }

        # Start a representative workload, then send signal while it is active.
        _, spike_pending = client.send_async(
            "spike_detect",
            {
                "searchId": "spike-thread-1",
                "fileId": file_id,
                "mode": "thread",
                "iterations": 240,
                "heavySvdSize": 0,
            },
        )
        time.sleep(0.05)
        assert not spike_pending.event.is_set(), "spike workload finished before responsiveness probe"
        t0 = time.perf_counter()
        signal_response = client.request("signal", signal_params)
        signal_ms = (time.perf_counter() - t0) * 1000.0
        assert signal_response.get("ok") is True, signal_response
        assert signal_ms < 1000.0
        spike_response = client.wait(spike_pending, timeout=30.0)
        assert spike_response.get("ok") is True, spike_response
        assert spike_response["result"]["status"] == "completed"
        assert spike_response["result"]["spike"] is True
        assert spike_response["result"]["snapshot"]["dtype"] == "float32"
        assert spike_response["result"]["snapshot"]["channels"] == 64
        assert spike_response["result"]["snapshot"]["samples"] == 20000

        # Busy rejection while a job is running.
        _, long_pending = client.send_async(
            "spike_detect",
            {
                "searchId": "spike-busy-owner",
                "fileId": file_id,
                "mode": "thread",
                "iterations": 1200,
                "heavySvdSize": 0,
            },
        )
        time.sleep(0.05)
        busy = client.request(
            "spike_detect",
            {
                "searchId": "spike-busy-second",
                "fileId": file_id,
                "mode": "thread",
                "iterations": 1,
                "heavySvdSize": 0,
            },
        )
        assert busy.get("ok") is False
        assert busy["error"]["code"] == "PATTERN_SEARCH_BUSY"

        cancel_ack_t0 = time.perf_counter()
        cancel_ack = client.request("spike_cancel", {"searchId": "spike-busy-owner"})
        cancel_ack_ms = (time.perf_counter() - cancel_ack_t0) * 1000.0
        assert cancel_ack.get("ok") is True, cancel_ack
        assert cancel_ack["result"]["accepted"] is True
        assert cancel_ack_ms < 500.0
        cancelled = client.wait(long_pending, timeout=10.0)
        assert cancelled.get("ok") is True, cancelled
        assert cancelled["result"]["status"] == "cancelled"
        assert cancelled["result"]["cancel"]["requested"] is True

        # The sidecar remains usable and a new job can start after cancel.
        recovered = client.request(
            "spike_detect",
            {
                "searchId": "spike-recovered",
                "fileId": file_id,
                "mode": "thread",
                "iterations": 1,
                "heavySvdSize": 0,
            },
        )
        assert recovered.get("ok") is True, recovered
        assert recovered["result"]["status"] == "completed"
    finally:
        client.close()


def test_sidecar_spike_cancel_unknown_search_is_not_accepted() -> None:
    client = SidecarClient()
    try:
        unknown = client.request("spike_cancel", {"searchId": "stale-search-id"})
        assert unknown.get("ok") is True, unknown
        assert unknown["result"]["accepted"] is False
        assert unknown["result"]["reason"] == "not_found"
        missing = client.request("spike_cancel", {})
        assert missing.get("ok") is False
        assert missing["error"]["code"] == "BAD_REQUEST"
    finally:
        client.close()


def test_sidecar_process_mode_spike_completes() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    client, meta = _start_client_and_load(REAL_EDF)
    try:
        response = client.request(
            "spike_detect",
            {
                "searchId": "spike-process-1",
                "fileId": meta["fileId"],
                "mode": "process",
                "iterations": 1,
                "heavySvdSize": 0,
            },
            timeout=30.0,
        )
        assert response.get("ok") is True, response
        result = response["result"]
        assert result["mode"] == "process"
        assert result["status"] == "completed"
        assert result["snapshot"]["dtype"] == "float32"
        assert result["snapshot"]["channels"] == 64
    finally:
        client.close()
