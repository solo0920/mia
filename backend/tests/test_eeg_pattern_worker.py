"""Formal Phase 1A 2.2 worker controller tests (backend-only)."""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.contracts import (  # noqa: E402
    AVAILABLE_MEMORY_ENV,
    DEFAULT_TOP_N,
    MAX_SNAPSHOT_BYTES,
    MAX_SNAPSHOT_BYTES_ENV,
    PATTERN_KINDS,
    PATTERN_RESPONSE_MAX_BYTES,
    PatternError,
    admission_check,
    encode_worker_message,
    estimate_loaded_cache_bytes,
    memory_estimate,
    pattern_parameters_hash,
)
from backend.eeg_patterns.controller import _build_job_spec  # noqa: E402
from backend.eeg_patterns.fingerprint import (  # noqa: E402
    SearchResultCache,
    fingerprint_key,
    hash_file_stream,
    search_cache_key,
    stat_fingerprint,
)

SCRIPT = ROOT / "backend" / "eeg_service.py"
FIXTURE_EDF = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
REAL_EDF = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0" / "S001" / "S001R04.edf"


class _Pending:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: dict[str, Any] | None = None


class SidecarClient:
    def __init__(self, env: dict[str, str] | None = None) -> None:
        child_env = os.environ.copy()
        if env:
            child_env.update(env)
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(SCRIPT)],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=child_env,
            text=True,
            bufsize=1,
        )
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self._lock = threading.Lock()
        self._next_id = 0
        self._pending: dict[int, _Pending] = {}
        self.events: list[dict[str, Any]] = []
        self._event_cond = threading.Condition()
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
            if isinstance(message, dict) and message.get("type") == "eeg_pattern_event":
                with self._event_cond:
                    self.events.append(message)
                    self._event_cond.notify_all()
                continue
            req_id = message.get("id")
            if not isinstance(req_id, int):
                continue
            with self._lock:
                pending = self._pending.pop(req_id, None)
            if pending is not None:
                pending.result = message
                pending.event.set()

    def wait_event(
        self,
        event_name: str,
        *,
        timeout: float = 5.0,
        predicate: Any | None = None,
    ) -> dict[str, Any]:
        deadline = time.perf_counter() + timeout
        with self._event_cond:
            while True:
                for event in self.events:
                    if event.get("event") != event_name:
                        continue
                    if predicate is None or predicate(event):
                        return event
                remaining = deadline - time.perf_counter()
                if remaining <= 0:
                    raise AssertionError(
                        f"event {event_name} not received; events={self.events}"
                    )
                self._event_cond.wait(timeout=remaining)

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


def _child_pids(parent_pid: int) -> list[int]:
    output = subprocess.check_output(["ps", "-ax", "-o", "pid=,ppid=,command="], text=True)
    children: list[int] = []
    for line in output.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 2:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        command = parts[2] if len(parts) > 2 else ""
        if ppid == parent_pid and "multiprocessing.spawn" in command:
            children.append(pid)
    return children


def _wait_for_child(parent_pid: int, timeout: float = 10.0) -> int:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        children = _child_pids(parent_pid)
        if children:
            return children[0]
        time.sleep(0.01)
    raise AssertionError("pattern worker process did not appear")


def _wait_no_child(parent_pid: int, timeout: float = 2.0) -> bool:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        if not _child_pids(parent_pid):
            return True
        time.sleep(0.01)
    return not _child_pids(parent_pid)


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        stat = subprocess.check_output(["ps", "-o", "stat=", "-p", str(pid)], text=True).strip()
        return stat != "" and not stat.startswith("Z")
    except subprocess.CalledProcessError:
        return False


def _wait_dead(pid: int, timeout: float = 5.0) -> bool:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        if not _pid_alive(pid):
            return True
        time.sleep(0.01)
    return not _pid_alive(pid)


def _start_client_and_load(path: Path, env: dict[str, str] | None = None) -> tuple[SidecarClient, dict[str, Any]]:
    client = SidecarClient(env=env)
    try:
        loaded = client.request("load", {"path": str(path)})
        assert loaded.get("ok") is True, loaded
        return client, loaded["result"]
    except Exception:
        client.close()
        raise


def test_payload_limit_and_worst_case_candidate_json() -> None:
    kinds = [kind for kind, _ in PATTERN_KINDS]
    groups = []
    for kind in kinds:
        candidates = [
            {
                "id": f"{kind}-{idx}",
                "kind": kind,
                "maturity": "priority" if kind in kinds[:4] else "experimental",
                "onsetSec": round(idx * 1.25, 3),
                "durationSec": 0.5,
                "channels": [f"EEG{i:02d}" for i in range(4)],
                "peakChannel": f"EEG{idx % 4:02d}",
                "peakTimeSec": round(idx * 1.25, 3),
                "peakAmplitudeUv": 42.125,
                "score": 0.87,
                "features": {f"feature_{j}": round(j * 0.1, 3) for j in range(12)},
                "qualityWarnings": ["warning-channel"] if idx == 0 else [],
                "artifactEvidence": ["eye_movement_like"] if idx == 1 else [],
            }
            for idx in range(50)
        ]
        groups.append(
            {
                "kind": kind,
                "maturity": "priority" if kind in kinds[:4] else "experimental",
                "totalCount": 143,
                "returnedCount": 50,
                "truncated": True,
                "candidates": candidates,
            }
        )
    encoded = encode_worker_message({"type": "result", "result": {"results": groups}})
    assert len(encoded) <= PATTERN_RESPONSE_MAX_BYTES
    assert len(json.loads(encoded.decode("utf-8"))["result"]["results"]) == 6
    with pytest.raises(PatternError) as exc_info:
        encode_worker_message({"type": "result", "blob": "x" * (PATTERN_RESPONSE_MAX_BYTES + 1)})
    assert exc_info.value.code == "PATTERN_RESPONSE_TOO_LARGE"


def test_packaged_resource_list_includes_pattern_package() -> None:
    config = (ROOT / "electron-builder.yml").read_text(encoding="utf-8")
    assert "from: backend/eeg_patterns" in config
    assert "to: backend/eeg_patterns" in config
    start = config.index("from: backend/eeg_patterns")
    block = config[start : start + 400]
    assert "!**/__pycache__/**" in block
    assert "!**/*.pyc" in block


def test_memory_estimate_admission_and_loaded_cache_estimate() -> None:
    preloaded = SimpleNamespace(
        raw=SimpleNamespace(preload=True, ch_names=["a", "b"], n_times=1000)
    )
    lazy = SimpleNamespace(raw=SimpleNamespace(preload=False, ch_names=["a"], n_times=1000))
    assert estimate_loaded_cache_bytes([preloaded, lazy]) == 2 * 1000 * 8

    estimate = memory_estimate(
        snapshot_bytes=256 * 1024 * 1024,
        transient_bytes=40 * 1024 * 1024,
        loaded_cache_bytes=16 * 1024 * 1024,
    )
    assert estimate["estimatedRequiredBytes"] > 256 * 1024 * 1024
    with pytest.raises(PatternError) as exc_info:
        admission_check(estimate, available_bytes=128 * 1024 * 1024)
    assert exc_info.value.code == "PATTERN_MEMORY_INSUFFICIENT"
    assert exc_info.value.details["availableBytes"] == 128 * 1024 * 1024
    assert admission_check(estimate, available_bytes=None)["checked"] is False
    assert admission_check(estimate, available_bytes=estimate["estimatedRequiredBytes"] + 1)["checked"] is True


def test_build_job_spec_plans_overlapping_segments_for_large_file() -> None:
    fake_loaded = SimpleNamespace(
        file_id="f1",
        path="/tmp/huge.edf",
        scales=[1e6] * 64,
        meta={"sfreq": 128.0, "channels": [{"name": f"ch{i}"} for i in range(64)]},
        raw=SimpleNamespace(ch_names=[f"ch{i}" for i in range(64)], n_times=1_100_000),
    )
    fake_service = SimpleNamespace(
        _get_loaded=lambda file_id: fake_loaded,
        cache={"f1": fake_loaded},
    )
    spec = _build_job_spec(fake_service, {"searchId": "large-segmented", "fileId": "f1"})
    segmentation = spec["segmentation"]
    assert segmentation["mode"] == "overlapping-segments"
    assert segmentation["fullSnapshotBytes"] > MAX_SNAPSHOT_BYTES
    assert segmentation["maxSnapshotBytes"] == MAX_SNAPSHOT_BYTES
    assert spec["snapshotBytes"] <= MAX_SNAPSHOT_BYTES
    assert segmentation["segmentSamples"] * 64 * 4 <= MAX_SNAPSHOT_BYTES
    assert segmentation["overlapSamples"] == 256
    assert segmentation["segmentCount"] >= 2
    assert spec["parameters"]["segmentation"] == segmentation
    assert spec["parametersHash"] == pattern_parameters_hash(spec["parameters"])


def test_large_file_uses_overlapping_segments_and_keeps_boundary_event(tmp_path: Path) -> None:
    import mne
    import numpy as np

    sfreq = 160.0
    n_times = int(10 * sfreq)
    channels = ["C3", "C4", "Cz", "Pz"]
    rng = np.random.default_rng(11)
    data = np.zeros((4, n_times), dtype=np.float64)
    kernel = np.ones(7) / 7.0
    for index in range(4):
        data[index] = np.convolve(rng.normal(0, 1, n_times), kernel, mode="same") * 4.0
    # Put a spike right on the 4-second segment boundary (overlap must keep it).
    start = int(round(4.0 * sfreq))
    width = max(4, int(round(0.04 * sfreq)))
    up = max(2, width // 2)
    down = width - up
    pulse = np.concatenate(
        [np.linspace(0, 100.0, up, endpoint=False), np.linspace(100.0, 0.0, down)]
    )
    data[0, start : start + width] += pulse
    data[1, start : start + width] += pulse * 0.95
    info = mne.create_info(channels, sfreq, ch_types="eeg")
    raw = mne.io.RawArray(data * 1e-6, info, verbose="ERROR")
    fif_path = tmp_path / "large_segmented.fif"
    raw.save(str(fif_path), overwrite=True, verbose="ERROR")

    # 4 channels * 640 samples * 4 bytes = 4s segments at 160 Hz with 2s overlap.
    max_bytes = 4 * 640 * 4
    client, meta = _start_client_and_load(
        fif_path, env={MAX_SNAPSHOT_BYTES_ENV: str(max_bytes)}
    )
    try:
        response = client.request(
            "detect_patterns",
            {"searchId": "segmented-1", "fileId": meta["fileId"], "topN": 50},
            timeout=30.0,
        )
        assert response.get("ok") is True, response
        result = response["result"]
        snapshot = result["snapshot"]
        assert snapshot["segmented"] is True
        assert snapshot["bytes"] <= max_bytes
        assert snapshot["segmentSamples"] == 640
        assert snapshot["overlapSamples"] == 320
        assert snapshot["overlapSeconds"] == 2.0
        assert snapshot["segmentCount"] >= 2
        assert snapshot["processedSegments"] == snapshot["segmentCount"]
        segmentation = result["parameters"]["segmentation"]
        assert segmentation["mode"] == "overlapping-segments"
        assert segmentation["maxSnapshotBytes"] == max_bytes
        groups = {group["kind"]: group for group in result["results"]}
        spike_candidates = groups["spike_sharp"]["candidates"]
        assert any(
            abs(candidate["onsetSec"] - 4.0) <= 0.25
            and ("C3" in candidate["channels"] or "C4" in candidate["channels"])
            for candidate in spike_candidates
        ), spike_candidates
    finally:
        client.close()


def test_sidecar_memory_admission_insufficient_rejects_before_spawn() -> None:
    client, meta = _start_client_and_load(
        FIXTURE_EDF, env={AVAILABLE_MEMORY_ENV: str(1024 * 1024)}
    )
    try:
        response = client.request(
            "detect_patterns",
            {"searchId": "mem-fail", "fileId": meta["fileId"]},
        )
        assert response.get("ok") is False, response
        error = response["error"]
        assert error["code"] == "PATTERN_MEMORY_INSUFFICIENT"
        assert error["availableBytes"] == 1024 * 1024
        assert error["estimatedRequiredBytes"] > 1024 * 1024
        assert error["snapshotBytes"] > 0
        assert error["transientBudgetBytes"] > 0
        assert _child_pids(client.proc.pid) == []
    finally:
        client.close()


def test_sidecar_process_search_contract_and_memory() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    client, meta = _start_client_and_load(REAL_EDF)
    try:
        response = client.request(
            "detect_patterns",
            {"searchId": "formal-1", "fileId": meta["fileId"], "topN": 50},
            timeout=30.0,
        )
        assert response.get("ok") is True, response
        result = response["result"]
        assert result["mode"] == "per-job-process"
        assert result["status"] == "completed"
        assert result["searchId"] == "formal-1"
        assert result["fileId"] == meta["fileId"]
        assert result["algorithmVersion"] == "2.2.0-worker"
        assert set(result["detectorVersions"]) == {kind for kind, _ in PATTERN_KINDS}
        assert all(
            version.endswith("-1.0.0") for version in result["detectorVersions"].values()
        )
        assert result["detectorVersions"]["spike_sharp"] == "spike_sharp-1.0.0"
        assert result["parameters"]["topN"] == 50
        assert set(result["parameters"]["detectors"]) == {
            kind for kind, _ in PATTERN_KINDS
        }
        assert result["parameters"]["detectors"]["spike_sharp"]["spikeDurationMs"] == [
            20.0,
            70.0,
        ]
        assert result["parameters"]["quality"]["lowVoltageMinGoodChannels"] == 2
        assert result["parameters"]["nms"]["pointLikeMaxOnsetDiffSec"] == 0.1
        assert result["parameters"]["nms"]["timeOverlapRatio"] == 0.5
        assert result["parameters"]["nms"]["channelOverlapRatio"] == 0.5
        assert result["parametersHash"] == pattern_parameters_hash(result["parameters"])
        assert result["timingMs"]["workload"] > 0
        assert len(result["results"]) == 6
        groups = {group["kind"]: group for group in result["results"]}
        assert set(groups) == {kind for kind, _ in PATTERN_KINDS}
        for kind, maturity in PATTERN_KINDS:
            group = groups[kind]
            assert group["maturity"] == maturity
            assert isinstance(group["candidates"], list)
            assert group["returnedCount"] == len(group["candidates"])
            assert group["truncated"] == (
                group["totalCount"] > group["returnedCount"]
            )
            assert group["returnedCount"] <= 50
            scores = [candidate["score"] for candidate in group["candidates"]]
            assert scores == sorted(scores, reverse=True)
            for index, candidate in enumerate(group["candidates"]):
                assert candidate["id"] == f"{kind}-{index + 1}"
                assert {
                    "id",
                    "kind",
                    "maturity",
                    "onsetSec",
                    "durationSec",
                    "channels",
                    "peakChannel",
                    "peakTimeSec",
                    "peakAmplitudeUv",
                    "score",
                    "features",
                    "qualityWarnings",
                    "artifactEvidence",
                } <= set(candidate)
                assert candidate["kind"] == kind
                assert candidate["maturity"] == maturity
                assert candidate["peakChannel"] in candidate["channels"]
                assert 0.0 <= candidate["score"] <= 1.0
                assert isinstance(candidate["features"], dict)
                assert isinstance(candidate["qualityWarnings"], list)
                assert isinstance(candidate["artifactEvidence"], list)
        assert result["snapshot"]["dtype"] == "float32"
        assert result["snapshot"]["channels"] == 64
        assert result["snapshot"]["samples"] == 20000
        assert result["snapshot"]["bytes"] == 64 * 20000 * 4
        assert result["snapshot"]["blockChannels"] == 2
        assert result["memory"]["workerMaxRssBytes"] > 0
        assert result["memory"]["parentMaxRssBytes"] > 0
        assert result["memory"]["admission"]["checked"] is True
        quality = result["quality"]
        assert quality["settings"]["sfreq"] == 160.0
        assert quality["settings"]["reference"] == "raw"
        assert quality["settings"]["unit"] == "µV"
        assert len(quality["channels"]) == 64
        assert all(
            {"channel", "status", "reasons", "features"} <= set(channel)
            for channel in quality["channels"]
        )
        assert isinstance(quality["artifactEvidence"], list)
        assert all("tag" in item and "note" in item for item in quality["artifactEvidence"])
        # Completed per-job process is terminated and reaped (snapshot released).
        assert _wait_no_child(client.proc.pid)
    finally:
        client.close()


def test_sidecar_busy_cancel_and_restart() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    client, meta = _start_client_and_load(REAL_EDF)
    try:
        _, pending = client.send_async(
            "detect_patterns",
            {"searchId": "formal-cancel-1", "fileId": meta["fileId"]},
        )
        time.sleep(0.02)
        busy = client.request(
            "detect_patterns",
            {"searchId": "formal-busy", "fileId": meta["fileId"]},
        )
        assert busy.get("ok") is False, busy
        assert busy["error"]["code"] == "PATTERN_SEARCH_BUSY"
        ack = client.request("cancel_search", {"searchId": "formal-cancel-1"})
        assert ack.get("ok") is True, ack
        assert ack["result"]["accepted"] is True
        cancelled = client.wait(pending, timeout=15.0)
        assert cancelled.get("ok") is True, cancelled
        assert cancelled["result"]["status"] == "cancelled"
        assert cancelled["result"]["cancel"]["requested"] is True
        assert _wait_no_child(client.proc.pid)
        restarted = client.request(
            "detect_patterns",
            {"searchId": "formal-restart-1", "fileId": meta["fileId"]},
            timeout=30.0,
        )
        assert restarted.get("ok") is True, restarted
        assert restarted["result"]["status"] == "completed"
        assert _wait_no_child(client.proc.pid)
    finally:
        client.close()


def test_sidecar_worker_crash_recovery() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    client, meta = _start_client_and_load(REAL_EDF)
    try:
        _, pending = client.send_async(
            "detect_patterns",
            {"searchId": "formal-crash-1", "fileId": meta["fileId"]},
        )
        child_pid = _wait_for_child(client.proc.pid)
        os.kill(child_pid, signal.SIGKILL)
        response = client.wait(pending, timeout=15.0)
        assert response.get("ok") is False, response
        assert response["error"]["code"] == "PATTERN_WORKER_CRASHED"
        recovered = client.request(
            "detect_patterns",
            {"searchId": "formal-crash-recovered", "fileId": meta["fileId"]},
            timeout=30.0,
        )
        assert recovered.get("ok") is True, recovered
        assert recovered["result"]["status"] == "completed"
    finally:
        client.close()


def test_sidecar_sigkill_exits_worker_orphan_repeated() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    latencies: list[float] = []
    for index in range(5):
        client, meta = _start_client_and_load(REAL_EDF)
        child_pid: int | None = None
        try:
            client.send_async(
                "detect_patterns",
                {"searchId": f"formal-orphan-{index}", "fileId": meta["fileId"]},
            )
            child_pid = _wait_for_child(client.proc.pid)
            started = time.perf_counter()
            os.kill(client.proc.pid, signal.SIGKILL)
            client.proc.wait(timeout=5.0)
            assert _wait_dead(child_pid, timeout=5.0), "worker remained alive after sidecar SIGKILL"
            latencies.append((time.perf_counter() - started) * 1000.0)
        finally:
            if child_pid is not None and _pid_alive(child_pid):
                try:
                    os.kill(child_pid, signal.SIGKILL)
                except Exception:
                    pass
            client.close()
    assert len(latencies) == 5
    assert max(latencies) < 5000.0


def test_sidecar_snapshot_failure_recovers(tmp_path: Path) -> None:
    temp_file = tmp_path / "fixture.edf"
    shutil.copyfile(FIXTURE_EDF, temp_file)
    client, meta = _start_client_and_load(temp_file)
    try:
        # chmod does not change size/mtime, so this exercises snapshot failure
        # rather than the G8 pre-search stat-change invalidation path.
        os.chmod(temp_file, 0)
        failed = client.request(
            "detect_patterns",
            {"searchId": "formal-snapshot-fail", "fileId": meta["fileId"]},
            timeout=30.0,
        )
        assert failed.get("ok") is False, failed
        assert failed["error"]["code"] == "SNAPSHOT_FAILED"
        os.chmod(temp_file, 0o644)
        recovered = client.request(
            "detect_patterns",
            {"searchId": "formal-snapshot-recovered", "fileId": meta["fileId"]},
            timeout=30.0,
        )
        assert recovered.get("ok") is True, recovered
        assert recovered["result"]["status"] == "completed"
    finally:
        try:
            os.chmod(temp_file, 0o644)
        except Exception:
            pass
        client.close()


def test_fingerprint_helpers_cache_rekey_and_fallback() -> None:
    old_fp = {
        "sha256": None,
        "sizeBytes": 10,
        "mtimeMs": 1000,
        "source": "stat-fallback",
    }
    new_fp = {
        "sha256": "a" * 64,
        "sizeBytes": 10,
        "mtimeMs": 1000,
        "source": "sha256",
    }
    old_key = fingerprint_key(old_fp)
    new_key = fingerprint_key(new_fp)
    assert old_key == "stat:10:1000"
    assert new_key == "sha256:" + "a" * 64
    old_cache_key = search_cache_key("f1", old_fp, "alg", {"k": "v"}, "params")
    new_cache_key = search_cache_key("f1", new_fp, "alg", {"k": "v"}, "params")
    cache = SearchResultCache()
    cache.put(old_cache_key, {"searchId": "s1", "dataFingerprint": old_fp, "x": 1})
    assert cache.rekey_file("f1", old_key, new_key, new_fp) == 1
    assert cache.get(old_cache_key) is None
    moved = cache.get(new_cache_key)
    assert moved is not None
    assert moved["dataFingerprint"] == new_fp
    assert moved["x"] == 1
    assert cache.invalidate_file("f1") == 1
    assert len(cache) == 0
    assert hash_file_stream("/definitely/missing/file.edf", None) is None


def test_sidecar_fingerprint_upgrade_rekeys_cache_without_redetect(tmp_path: Path) -> None:
    temp_file = tmp_path / "fixture.edf"
    shutil.copyfile(FIXTURE_EDF, temp_file)
    env = {
        "MIA_PATTERN_HASH_CHUNK_BYTES": "512",
        "MIA_PATTERN_HASH_CHUNK_DELAY_MS": "30",
    }
    client, meta = _start_client_and_load(temp_file, env=env)
    try:
        fp = meta["dataFingerprint"]
        assert fp["source"] == "stat-fallback"
        assert fp["sha256"] is None
        assert meta["loadGeneration"] >= 1
        first = client.request(
            "detect_patterns",
            {"searchId": "fp-cache-1", "fileId": meta["fileId"]},
            timeout=30.0,
        )
        assert first.get("ok") is True, first
        assert first["result"]["cacheHit"] is False
        assert first["result"]["dataFingerprint"]["source"] == "stat-fallback"

        upgraded = client.wait_event("fingerprint_upgraded", timeout=10.0)
        assert upgraded["fileId"] == meta["fileId"]
        assert upgraded["dataFingerprint"]["source"] == "sha256"
        assert len(upgraded["dataFingerprint"]["sha256"]) == 64
        assert upgraded["rekeyedCacheEntries"] >= 1

        current = client.request("get_file_fingerprint", {"fileId": meta["fileId"]})
        assert current.get("ok") is True, current
        assert current["result"]["dataFingerprint"]["source"] == "sha256"
        assert current["result"]["pendingHash"] is False

        cached = client.request(
            "detect_patterns",
            {"searchId": "fp-cache-2", "fileId": meta["fileId"]},
            timeout=10.0,
        )
        assert cached.get("ok") is True, cached
        assert cached["result"]["cacheHit"] is True
        assert cached["result"]["searchId"] == "fp-cache-2"
        assert cached["result"]["cachedSearchId"] == "fp-cache-1"
        assert cached["result"]["dataFingerprint"]["source"] == "sha256"
        assert _child_pids(client.proc.pid) == []
    finally:
        client.close()


def test_sidecar_unload_mid_hash_leaves_no_orphan_cache(tmp_path: Path) -> None:
    temp_file = tmp_path / "fixture.edf"
    shutil.copyfile(FIXTURE_EDF, temp_file)
    env = {
        "MIA_PATTERN_HASH_CHUNK_BYTES": "512",
        "MIA_PATTERN_HASH_CHUNK_DELAY_MS": "25",
    }
    client, meta = _start_client_and_load(temp_file, env=env)
    try:
        assert meta["dataFingerprint"]["source"] == "stat-fallback"
        unloaded = client.request("unload", {"fileId": meta["fileId"]})
        assert unloaded.get("ok") is True, unloaded
        time.sleep(0.8)
        assert not any(
            event.get("event") == "fingerprint_upgraded"
            and event.get("fileId") == meta["fileId"]
            for event in client.events
        )
        missing = client.request("get_file_fingerprint", {"fileId": meta["fileId"]})
        assert missing.get("ok") is False
        assert missing["error"]["code"] == "FILE_NOT_LOADED"
    finally:
        client.close()


def test_sidecar_fingerprint_change_on_load_reloads_and_invalidates_cache(tmp_path: Path) -> None:
    temp_file = tmp_path / "fixture.edf"
    shutil.copyfile(FIXTURE_EDF, temp_file)
    client, meta = _start_client_and_load(temp_file)
    try:
        fp = meta["dataFingerprint"]
        assert client.request(
            "detect_patterns",
            {"searchId": "reload-cache-1", "fileId": meta["fileId"]},
            timeout=30.0,
        ).get("ok") is True
        # Change stat fingerprint without corrupting the EDF content.
        stat = os.stat(temp_file)
        os.utime(temp_file, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10_000_000_000))
        reloaded = client.request("load", {"path": str(temp_file)})
        assert reloaded.get("ok") is True, reloaded
        new_meta = reloaded["result"]
        assert new_meta["fileId"] != meta["fileId"]
        assert new_meta["loadGeneration"] > meta["loadGeneration"]
        assert new_meta["dataFingerprint"]["sizeBytes"] == fp["sizeBytes"]
        changed_event = client.wait_event(
            "file_changed",
            timeout=5.0,
            predicate=lambda event: event.get("newFileId") == new_meta["fileId"],
        )
        assert changed_event["oldFileId"] == meta["fileId"]
        assert "原搜尋結果已清除" in changed_event["message"]
        old_fp = client.request("get_file_fingerprint", {"fileId": meta["fileId"]})
        assert old_fp.get("ok") is False
        assert old_fp["error"]["code"] == "FILE_NOT_LOADED"
        fresh = client.request(
            "detect_patterns",
            {"searchId": "reload-cache-2", "fileId": new_meta["fileId"]},
            timeout=30.0,
        )
        assert fresh.get("ok") is True, fresh
        assert fresh["result"]["cacheHit"] is False
    finally:
        client.close()


def test_sidecar_g8_external_modification_during_search_invalidates_result(tmp_path: Path) -> None:
    temp_file = tmp_path / "fixture.edf"
    shutil.copyfile(FIXTURE_EDF, temp_file)
    client, meta = _start_client_and_load(temp_file)
    try:
        _, pending = client.send_async(
            "detect_patterns",
            {"searchId": "g8-search", "fileId": meta["fileId"]},
        )
        _wait_for_child(client.proc.pid)
        stat = os.stat(temp_file)
        os.utime(temp_file, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10_000_000_000))
        response = client.wait(pending, timeout=30.0)
        assert response.get("ok") is False, response
        assert response["error"]["code"] == "PATTERN_FILE_CHANGED"
        changed = client.wait_event(
            "file_changed",
            timeout=5.0,
            predicate=lambda event: event.get("fileId") == meta["fileId"],
        )
        assert changed["reason"] == "fingerprint-changed-during-search"
        old_fp = client.request("get_file_fingerprint", {"fileId": meta["fileId"]})
        assert old_fp.get("ok") is False
        assert old_fp["error"]["code"] == "FILE_NOT_LOADED"
        reloaded = client.request("load", {"path": str(temp_file)})
        assert reloaded.get("ok") is True, reloaded
        new_meta = reloaded["result"]
        assert new_meta["fileId"] != meta["fileId"]
        fresh = client.request(
            "detect_patterns",
            {"searchId": "g8-search-after-reload", "fileId": new_meta["fileId"]},
            timeout=30.0,
        )
        assert fresh.get("ok") is True, fresh
        assert fresh["result"]["cacheHit"] is False
    finally:
        client.close()


def test_sidecar_signal_responsive_during_detection() -> None:
    if not REAL_EDF.is_file():
        pytest.skip("S001R04.edf 不存在")
    client, meta = _start_client_and_load(REAL_EDF)
    try:
        channels = [ch["name"] for ch in meta["channels"][:4]]
        _, pending = client.send_async(
            "detect_patterns",
            {"searchId": "formal-responsive", "fileId": meta["fileId"]},
        )
        time.sleep(0.02)
        started = time.perf_counter()
        signal_response = client.request(
            "signal",
            {"fileId": meta["fileId"], "channels": channels, "t0": 0, "t1": 10, "widthPx": 800},
        )
        signal_ms = (time.perf_counter() - started) * 1000.0
        assert signal_response.get("ok") is True, signal_response
        assert signal_ms < 500.0
        response = client.wait(pending, timeout=30.0)
        assert response.get("ok") is True, response
        assert response["result"]["status"] == "completed"
    finally:
        client.close()


def test_sidecar_profiles_sensitivity_cache_and_traceability() -> None:
    client, meta = _start_client_and_load(FIXTURE_EDF)
    try:
        balanced = client.request(
            "detect_patterns",
            {
                "searchId": "profile-balanced-1",
                "fileId": meta["fileId"],
                "profile": "balanced",
                "sensitivity": 1.0,
            },
            timeout=30.0,
        )
        assert balanced.get("ok") is True, balanced
        balanced_result = balanced["result"]
        assert balanced_result["cacheHit"] is False
        assert balanced_result["parameters"]["profile"] == "balanced"
        assert balanced_result["parameters"]["sensitivity"] == 1.0
        assert balanced_result["parameters"]["detectors"]["spike_sharp"][
            "minAmplitudeUv"
        ] == 20.0
        assert balanced_result["parameters"]["nms"]["timeOverlapRatio"] == 0.5
        balanced_hash = balanced_result["parametersHash"]
        assert balanced_hash == pattern_parameters_hash(
            balanced_result["parameters"]
        )

        sensitive = client.request(
            "detect_patterns",
            {
                "searchId": "profile-sensitive-1",
                "fileId": meta["fileId"],
                "profile": "high_sensitivity",
                "sensitivity": 1.0,
            },
            timeout=30.0,
        )
        assert sensitive.get("ok") is True, sensitive
        sensitive_result = sensitive["result"]
        assert sensitive_result["cacheHit"] is False
        assert sensitive_result["parameters"]["profile"] == "high_sensitivity"
        assert sensitive_result["parameters"]["detectors"]["spike_sharp"][
            "minAmplitudeUv"
        ] == 16.0
        assert sensitive_result["parameters"]["nms"]["timeOverlapRatio"] == 0.55
        sensitive_hash = sensitive_result["parametersHash"]
        assert sensitive_hash != balanced_hash
        assert sensitive_hash == pattern_parameters_hash(
            sensitive_result["parameters"]
        )

        cached_sensitive = client.request(
            "detect_patterns",
            {
                "searchId": "profile-sensitive-2",
                "fileId": meta["fileId"],
                "profile": "high_sensitivity",
                "sensitivity": 1.0,
            },
            timeout=30.0,
        )
        assert cached_sensitive.get("ok") is True, cached_sensitive
        cached_sensitive_result = cached_sensitive["result"]
        assert cached_sensitive_result["cacheHit"] is True
        assert cached_sensitive_result["searchId"] == "profile-sensitive-2"
        assert cached_sensitive_result["cachedSearchId"] == "profile-sensitive-1"
        assert cached_sensitive_result["parametersHash"] == sensitive_hash

        cached_balanced = client.request(
            "detect_patterns",
            {
                "searchId": "profile-balanced-2",
                "fileId": meta["fileId"],
                "profile": "balanced",
                "sensitivity": 1.0,
            },
            timeout=30.0,
        )
        assert cached_balanced.get("ok") is True, cached_balanced
        assert cached_balanced["result"]["cacheHit"] is True
        assert cached_balanced["result"]["cachedSearchId"] == "profile-balanced-1"
        assert cached_balanced["result"]["parametersHash"] == balanced_hash

        tuned = client.request(
            "detect_patterns",
            {
                "searchId": "profile-tuned-1",
                "fileId": meta["fileId"],
                "profile": "balanced",
                "sensitivity": 1.25,
            },
            timeout=30.0,
        )
        assert tuned.get("ok") is True, tuned
        tuned_result = tuned["result"]
        assert tuned_result["cacheHit"] is False
        assert tuned_result["parameters"]["profile"] == "balanced"
        assert tuned_result["parameters"]["sensitivity"] == 1.25
        assert tuned_result["parameters"]["thresholdScale"] == 0.8
        assert tuned_result["parameters"]["detectors"]["spike_sharp"][
            "minAmplitudeUv"
        ] == 16.0
        assert tuned_result["parameters"]["nms"]["timeOverlapRatio"] == 0.525
        assert tuned_result["parametersHash"] not in {
            balanced_hash,
            sensitive_hash,
        }
        assert tuned_result["parametersHash"] == pattern_parameters_hash(
            tuned_result["parameters"]
        )

        invalid_profile = client.request(
            "detect_patterns",
            {
                "searchId": "profile-invalid-1",
                "fileId": meta["fileId"],
                "profile": "ultra",
            },
            timeout=30.0,
        )
        assert invalid_profile.get("ok") is False
        assert invalid_profile["error"]["code"] == "BAD_REQUEST"
        invalid_sensitivity = client.request(
            "detect_patterns",
            {
                "searchId": "profile-invalid-2",
                "fileId": meta["fileId"],
                "sensitivity": 1.6,
            },
            timeout=30.0,
        )
        assert invalid_sensitivity.get("ok") is False
        assert invalid_sensitivity["error"]["code"] == "BAD_REQUEST"
        assert _wait_no_child(client.proc.pid)
    finally:
        client.close()
