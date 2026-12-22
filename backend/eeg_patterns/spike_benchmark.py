"""PHASE 1A 2.1 EXPERIMENTAL SPIKE benchmark harness (discardable).

Launches the real sidecar subprocess over JSON Lines and measures:

* idle signal latency and signal latency during the synthetic spike workload
  (closed-loop, fixed payload, nearest-rank p95, N >= min samples);
* cancel ACK latency vs worker actual stop latency during an indivisible
  heavy NumPy stage, separately for thread and process modes;
* snapshot acquisition timing, snapshot byte size, peak RSS, and snapshot
  strategy comparison across worker thread / worker process.

No pattern detector is implemented here. Results are benchmark scaffolding
only and may be discarded after Phase 1A 2.1.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_FILE = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0" / "S001" / "S001R04.edf"
SIDECAR = ROOT / "backend" / "eeg_service.py"
WORKLOAD_LABEL = "synthetic-spectral-scan-placeholder"


class _Pending:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: dict[str, Any] | None = None
        self.sent_perf = 0.0
        self.received_perf: float | None = None


class SidecarClient:
    def __init__(self) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(SIDECAR)],
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self._lock = threading.Lock()
        self._next_id = 0
        self._pending: dict[int, _Pending] = {}
        self._stderr: list[str] = []
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        self._stderr_reader = threading.Thread(target=self._stderr_loop, daemon=True)
        self._stderr_reader.start()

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
                pending.received_perf = time.perf_counter()
                pending.result = message
                pending.event.set()

    def _stderr_loop(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self._stderr.append(line.rstrip())
            if len(self._stderr) > 200:
                self._stderr = self._stderr[-200:]

    def send_async(self, command: str, params: dict[str, Any] | None = None) -> tuple[int, _Pending]:
        with self._lock:
            self._next_id += 1
            req_id = self._next_id
            pending = _Pending()
            self._pending[req_id] = pending
        pending.sent_perf = time.perf_counter()
        payload = {"id": req_id, "command": command, "params": params or {}}
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        return req_id, pending

    def wait(self, pending: _Pending, timeout: float = 60.0) -> dict[str, Any]:
        assert pending.event.wait(timeout), "sidecar request timed out"
        assert pending.result is not None
        return pending.result

    def request(
        self, command: str, params: dict[str, Any] | None = None, timeout: float = 60.0
    ) -> dict[str, Any]:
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
            self._stderr_reader.join(timeout=2.0)
            for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
                try:
                    if stream is not None:
                        stream.close()
                except Exception:
                    pass


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil((p / 100.0) * len(ordered)))
    return ordered[min(len(ordered), rank) - 1]


def summarize(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"n": 0, "min": None, "p50": None, "p95": None, "max": None}
    return {
        "n": len(values),
        "min": round(min(values), 3),
        "p50": round(percentile(values, 50) or 0.0, 3),
        "p95": round(percentile(values, 95) or 0.0, 3),
        "max": round(max(values), 3),
    }


def file_info(path: Path) -> dict[str, Any]:
    stat = path.stat()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    return {
        "path": str(path),
        "name": path.name,
        "sizeBytes": stat.st_size,
        "sha256": digest,
    }


def environment_info() -> dict[str, Any]:
    def sysctl(name: str) -> str | None:
        try:
            out = subprocess.check_output(["sysctl", "-n", name], text=True, timeout=2.0).strip()
            return out or None
        except Exception:
            return None

    info: dict[str, Any] = {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "processor": platform.processor(),
        "python": platform.python_version(),
        "cpuBrand": sysctl("machdep.cpu.brand_string"),
        "memoryBytes": int(sysctl("hw.memsize") or 0) or None,
    }
    try:
        import mne

        info["mne"] = mne.__version__
    except Exception:
        info["mne"] = None
    try:
        import numpy as np

        info["numpy"] = np.__version__
    except Exception:
        info["numpy"] = None
    try:
        import scipy

        info["scipy"] = scipy.__version__
    except Exception:
        info["scipy"] = None
    return info


def measure_idle_signal(client: SidecarClient, file_id: str, channels: list[str], width_px: int) -> list[float]:
    payload = {"fileId": file_id, "channels": channels[:4], "t0": 0, "t1": 10, "widthPx": width_px}
    latencies: list[float] = []
    for _ in range(50):
        started = time.perf_counter()
        response = client.request("signal", payload)
        if not response.get("ok"):
            raise RuntimeError(f"signal failed: {response}")
        latencies.append((time.perf_counter() - started) * 1000.0)
    return latencies


def run_signal_during_search(
    client: SidecarClient,
    *,
    mode: str,
    file_id: str,
    channels: list[str],
    iterations: int,
    width_px: int,
    min_samples: int = 50,
    max_requests: int = 100000,
) -> dict[str, Any]:
    payload = {"fileId": file_id, "channels": channels[:4], "t0": 0, "t1": 10, "widthPx": width_px}
    latencies: list[float] = []
    attempts: list[dict[str, Any]] = []
    attempt = 0
    while len(latencies) < min_samples and attempt < 5:
        attempt += 1
        search_id = f"bench-{mode}-signal-{attempt}"
        _, spike_pending = client.send_async(
            "spike_detect",
            {
                "searchId": search_id,
                "fileId": file_id,
                "mode": mode,
                "iterations": iterations,
                "heavySvdSize": 0,
            },
        )
        started = time.perf_counter()
        sample_count = 0
        while not spike_pending.event.is_set() and len(latencies) < max_requests:
            t0 = time.perf_counter()
            response = client.request("signal", payload)
            if not response.get("ok"):
                raise RuntimeError(f"signal during search failed: {response}")
            latencies.append((time.perf_counter() - t0) * 1000.0)
            sample_count += 1
        spike_response = client.wait(spike_pending, timeout=120.0)
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        if not spike_response.get("ok"):
            raise RuntimeError(f"spike failed: {spike_response}")
        result = spike_response["result"]
        attempts.append(
            {
                "searchId": search_id,
                "elapsedMs": round(elapsed_ms, 3),
                "signalSamples": sample_count,
                "status": result.get("status"),
                "snapshotAcquireMs": result.get("timingMs", {}).get("snapshotAcquire"),
                "workloadMs": result.get("timingMs", {}).get("workload"),
                "snapshotBytes": result.get("snapshot", {}).get("bytes"),
                "maxRssBytes": result.get("memory", {}).get("maxRssBytes"),
                "mode": result.get("mode"),
            }
        )
        # Avoid spinning if a finished search somehow produced no sample.
        if sample_count == 0:
            break
    return {
        "samples": summarize(latencies),
        "attempts": attempts,
        "latenciesMs": [round(v, 3) for v in latencies],
    }


def run_cancel_benchmark(
    client: SidecarClient,
    *,
    mode: str,
    file_id: str,
    iterations: int,
    heavy_svd_size: int,
    trials: int,
    width_px: int,
) -> dict[str, Any]:
    # Warm timing reference for this mode (also warms OS page cache).
    warm_id = f"bench-{mode}-cancel-warm"
    t0 = time.perf_counter()
    warm = client.request(
        "spike_detect",
        {
            "searchId": warm_id,
            "fileId": file_id,
            "mode": mode,
            "iterations": 0,
            "heavySvdSize": heavy_svd_size,
        },
        timeout=120.0,
    )
    warm_client_ms = (time.perf_counter() - t0) * 1000.0
    if not warm.get("ok"):
        raise RuntimeError(f"cancel warm failed: {warm}")
    warm_result = warm["result"]
    warm_snapshot_ms = float(warm_result.get("timingMs", {}).get("snapshotAcquire") or 0.0)
    warm_workload_ms = float(warm_result.get("timingMs", {}).get("workload") or 0.0)
    warm_heavy_ms = float((warm_result.get("workload") or {}).get("heavyStageMs") or 0.0)
    # Estimate the time from request dispatch to the start of heavy SVD.
    if mode == "process":
        pre_heavy_ms = max(0.0, warm_client_ms - warm_heavy_ms)
    else:
        pre_heavy_ms = max(0.0, warm_snapshot_ms)
    delay_ms = pre_heavy_ms + max(120.0, warm_heavy_ms * 0.25)

    ack_latencies: list[float] = []
    stop_latencies: list[float] = []
    trial_results: list[dict[str, Any]] = []
    for index in range(trials):
        search_id = f"bench-{mode}-cancel-{index + 1}"
        _, spike_pending = client.send_async(
            "spike_detect",
            {
                "searchId": search_id,
                "fileId": file_id,
                "mode": mode,
                "iterations": 0,
                "heavySvdSize": heavy_svd_size,
            },
        )
        time.sleep(delay_ms / 1000.0)
        if spike_pending.event.is_set():
            trial_results.append(
                {
                    "searchId": search_id,
                    "missed": True,
                    "reason": "search finished before scheduled cancel",
                    "delayMs": round(delay_ms, 3),
                }
            )
            continue
        cancel_sent = time.perf_counter()
        ack_response = client.request("spike_cancel", {"searchId": search_id})
        ack_received = time.perf_counter()
        ack_ms = (ack_received - cancel_sent) * 1000.0
        if not ack_response.get("ok"):
            raise RuntimeError(f"cancel ack failed: {ack_response}")
        result_response = client.wait(spike_pending, timeout=30.0)
        stop_received = time.perf_counter()
        stop_ms = (stop_received - cancel_sent) * 1000.0
        accepted = bool(ack_response["result"].get("accepted"))
        result = result_response.get("result") or {}
        cancel_info = result.get("cancel") or {}
        worker_stop_ms = cancel_info.get("stopMs")
        trial_results.append(
            {
                "searchId": search_id,
                "accepted": accepted,
                "status": result.get("status"),
                "observedStage": cancel_info.get("observedStage"),
                "ackMs": round(ack_ms, 3),
                "stopMs": round(stop_ms, 3),
                "workerStopMs": worker_stop_ms,
                "workerStopSource": "manager" if worker_stop_ms is not None else None,
            }
        )
        if accepted:
            ack_latencies.append(ack_ms)
            stop_latencies.append(stop_ms)

    # Confirm the sidecar is still healthy and can start a new job afterward.
    recovery = client.request(
        "spike_detect",
        {
            "searchId": f"bench-{mode}-cancel-recovery",
            "fileId": file_id,
            "mode": mode,
            "iterations": 1,
            "heavySvdSize": 0,
        },
        timeout=120.0,
    )
    return {
        "delayMs": round(delay_ms, 3),
        "warm": {
            "clientMs": round(warm_client_ms, 3),
            "snapshotAcquireMs": warm_snapshot_ms,
            "workloadMs": warm_workload_ms,
            "heavyStageMs": warm_heavy_ms,
            "snapshotBytes": warm_result.get("snapshot", {}).get("bytes"),
            "maxRssBytes": warm_result.get("memory", {}).get("maxRssBytes"),
            "snapshotStrategy": warm_result.get("snapshotStrategy"),
        },
        "trials": trial_results,
        "ackMs": summarize(ack_latencies),
        "stopMs": summarize(stop_latencies),
        "recoveryOk": bool(recovery.get("ok") and recovery.get("result", {}).get("status") == "completed"),
    }


def measure_main_thread_snapshot_reference(path: Path) -> dict[str, Any]:
    """Reference timing for the rejected 'prepare snapshot on main loop' option."""

    import mne
    import numpy as np

    mne.set_log_level("ERROR")
    t0 = time.perf_counter()
    raw = mne.io.read_raw_edf(str(path), preload=False, verbose="ERROR")
    open_ms = (time.perf_counter() - t0) * 1000.0
    try:
        t1 = time.perf_counter()
        data = np.asarray(raw.get_data(), dtype=np.float64)
        data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
        snapshot = data.astype(np.float32, copy=True)
        del data
        read_ms = (time.perf_counter() - t1) * 1000.0
        result = {
            "openMs": round(open_ms, 3),
            "snapshotReadAndConvertMs": round(read_ms, 3),
            "blockingTotalMs": round(open_ms + read_ms, 3),
            "channels": snapshot.shape[0],
            "samples": snapshot.shape[1],
            "bytes": int(snapshot.nbytes),
        }
        del snapshot
        return result
    finally:
        try:
            raw.close()
        except Exception:
            pass


def benchmark_mode(
    mode: str,
    *,
    path: Path,
    iterations: int,
    heavy_svd_size: int,
    trials: int,
    width_px: int,
    min_samples: int,
) -> dict[str, Any]:
    client = SidecarClient()
    try:
        loaded = client.request("load", {"path": str(path)})
        if not loaded.get("ok"):
            raise RuntimeError(f"load failed: {loaded}")
        meta = loaded["result"]
        file_id = meta["fileId"]
        channel_names = [ch["name"] for ch in meta["channels"]]
        idle_latencies = measure_idle_signal(client, file_id, channel_names, width_px)
        signal_during = run_signal_during_search(
            client,
            mode=mode,
            file_id=file_id,
            channels=channel_names,
            iterations=iterations,
            width_px=width_px,
            min_samples=min_samples,
        )
        cancel = run_cancel_benchmark(
            client,
            mode=mode,
            file_id=file_id,
            iterations=iterations,
            heavy_svd_size=heavy_svd_size,
            trials=trials,
            width_px=width_px,
        )
        return {
            "mode": mode,
            "idleSignalMs": summarize(idle_latencies),
            "searchSignal": signal_during,
            "cancel": cancel,
        }
    finally:
        client.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Phase 1A 2.1 experimental EEG pattern spike benchmark")
    parser.add_argument("--file", default=str(DEFAULT_FILE), help="EEG file path (default: S001R04.edf)")
    parser.add_argument("--modes", default="thread,process", help="comma-separated modes")
    parser.add_argument("--iterations", type=int, default=80, help="synthetic feature-scan iterations")
    parser.add_argument("--heavy-svd-size", type=int, default=1536, help="indivisible heavy SVD dimension")
    parser.add_argument("--cancel-trials", type=int, default=5, help="cancel trials per mode")
    parser.add_argument("--width-px", type=int, default=800, help="signal widthPx")
    parser.add_argument("--min-samples", type=int, default=50, help="minimum signal samples during search")
    args = parser.parse_args(argv)

    path = Path(args.file)
    if not path.is_absolute():
        path = (ROOT / path).resolve()
    if not path.is_file():
        print(f"找不到 EEG 檔案：{path}", file=sys.stderr)
        return 2
    modes = [item.strip() for item in args.modes.split(",") if item.strip()]
    report: dict[str, Any] = {
        "spike": True,
        "spikeSchemaVersion": "phase-1a-2.1-benchmark",
        "workloadLabel": WORKLOAD_LABEL,
        "file": file_info(path),
        "environment": environment_info(),
        "parameters": {
            "modes": modes,
            "iterations": args.iterations,
            "heavySvdSize": args.heavy_svd_size,
            "cancelTrials": args.cancel_trials,
            "widthPx": args.width_px,
            "minSamples": args.min_samples,
        },
        "mainThreadSnapshotReference": measure_main_thread_snapshot_reference(path),
        "modes": {},
    }
    for mode in modes:
        report["modes"][mode] = benchmark_mode(
            mode,
            path=path,
            iterations=args.iterations,
            heavy_svd_size=args.heavy_svd_size,
            trials=args.cancel_trials,
            width_px=args.width_px,
            min_samples=args.min_samples,
        )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
