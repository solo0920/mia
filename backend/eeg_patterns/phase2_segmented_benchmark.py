"""Phase 2 5.8 benchmark for large-file overlapping segmented pattern search.

Generates a synthetic 64-channel EDF whose float32 snapshot exceeds the
256 MiB snapshot budget (default ~1.1M samples), runs the real per-job worker
through the sidecar, and measures memory plus signal latency during search.

Run from the repository root:

  .venv/bin/python backend/eeg_patterns/phase2_segmented_benchmark.py \
      --json-out /tmp/phase2-segmented-benchmark.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.phase1a_benchmark import (  # noqa: E402
    BenchmarkSidecarClient,
    _latency_summary,
    collect_environment,
)

_CHANNEL_NAMES = [
    "Fp1", "Fp2", "F7", "F3", "Fz", "F4", "F8", "T3", "C3", "Cz", "C4", "T4",
    "T5", "P3", "Pz", "P4", "T6", "O1", "O2", "Fpz", "Fp1-2", "Fp2-2",
    "F7-2", "F3-2", "Fz-2", "F4-2", "F8-2", "T3-2", "C3-2", "Cz-2", "C4-2",
    "T4-2", "T5-2", "P3-2", "Pz-2", "P4-2", "T6-2", "O1-2", "O2-2", "AF3",
    "AF4", "FC1", "FC2", "CP1", "CP2", "PO3", "PO4", "FT7", "FT8", "TP7",
    "TP8", "FC5", "FC6", "CP5", "CP6", "C1", "C2", "C5", "C6", "F1", "F2",
    "P1", "P2",
]


def _field(text: str, width: int) -> bytes:
    raw = text.encode("ascii", errors="replace")[:width]
    return raw + b" " * (width - len(raw))


def _write_large_edf(path: Path, *, channels: int, sfreq: int, samples: int) -> None:
    ns = channels
    samples_per_record = sfreq  # 1-second records
    records = int(math.ceil(samples / samples_per_record))
    labels = _CHANNEL_NAMES[:ns] if ns <= len(_CHANNEL_NAMES) else [f"EEG{i+1:02d}" for i in range(ns)]
    header = bytearray()
    header += _field("0", 8)
    header += _field("MIA Segmented Benchmark", 80)
    header += _field("Startdate 22-DEC-2026 MIA Segmented Benchmark", 80)
    header += _field("22.12.26", 8)
    header += _field("08.00.00", 8)
    header += _field(str(256 + 256 * ns), 8)
    header += _field("EDF+C", 44)
    header += _field(str(records), 8)
    header += _field("1", 8)
    header += _field(str(ns), 4)

    def signal_block(values: list[str], width: int) -> bytes:
        out = bytearray()
        for value in values:
            out += _field(value, width)
        return bytes(out)

    header += signal_block(labels, 16)
    header += signal_block([""] * ns, 80)
    header += signal_block(["uV"] * ns, 8)
    header += signal_block(["-500"] * ns, 8)
    header += signal_block(["500"] * ns, 8)
    header += signal_block(["-32768"] * ns, 8)
    header += signal_block(["32767"] * ns, 8)
    header += signal_block([""] * ns, 80)
    header += signal_block([str(samples_per_record)] * ns, 8)
    header += signal_block([""] * ns, 32)
    assert len(header) == 256 + 256 * ns
    rng = np.random.default_rng(20261222)
    with path.open("wb") as handle:
        handle.write(bytes(header))
        for record_index in range(records):
            # 10 microvolt-scale smooth-ish noise; deterministic across reruns.
            block = rng.normal(0.0, 10.0, (ns, samples_per_record))
            digital = np.clip(np.rint(block * 10.0), -32768, 32767).astype("<i2")
            handle.write(digital.tobytes())


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_benchmark(
    *,
    channels: int = 64,
    sfreq: int = 128,
    samples: int = 1_100_000,
    idle_samples: int = 50,
    signal_target: int = 50,
    keep_fixture: bool | None = None,
) -> dict[str, Any]:
    temp_dir = Path(tempfile.mkdtemp(prefix="mia-pattern-segmented-"))
    fixture_path = temp_dir / "segmented_large.edf"
    try:
        _write_large_edf(fixture_path, channels=channels, sfreq=sfreq, samples=samples)
        fixture_sha = _sha256_file(fixture_path)
        full_snapshot_bytes = channels * (samples + sfreq) * 4
        environment = collect_environment()
        client = BenchmarkSidecarClient()
        try:
            loaded = client.request("load", {"path": str(fixture_path)})
            if loaded.get("ok") is not True:
                raise RuntimeError(f"load failed: {loaded}")
            meta = loaded["result"]
            file_id = meta["fileId"]
            signal_channels = [channel["name"] for channel in meta["channels"][:4]]
            signal_params = {
                "fileId": file_id,
                "channels": signal_channels,
                "t0": 0.0,
                "t1": 10.0,
                "widthPx": 800,
            }
            idle_latencies: list[float] = []
            for _ in range(max(0, idle_samples)):
                started = time.perf_counter()
                response = client.request("signal", dict(signal_params), timeout=30.0)
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                if response.get("ok") is not True:
                    raise RuntimeError(f"idle signal failed: {response}")
                idle_latencies.append(elapsed_ms)

            search_started = time.perf_counter()
            _, search_pending = client.send_async(
                "detect_patterns",
                {"searchId": "segmented-benchmark", "fileId": file_id, "topN": 50},
            )
            during_latencies: list[float] = []
            while not search_pending.event.is_set():
                started = time.perf_counter()
                response = client.request("signal", dict(signal_params), timeout=30.0)
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                if response.get("ok") is not True:
                    raise RuntimeError(f"search signal failed: {response}")
                during_latencies.append(elapsed_ms)
                if len(during_latencies) >= 2000:
                    break
            search_elapsed_ms = (time.perf_counter() - search_started) * 1000.0
            search_response = client.wait(search_pending, timeout=180.0)
            if search_response.get("ok") is not True:
                raise RuntimeError(f"search failed: {search_response}")
            result = search_response["result"]
            snapshot = result["snapshot"]
            memory = result["memory"]
            return {
                "environment": environment,
                "fixture": {
                    "channels": channels,
                    "sfreq": sfreq,
                    "requestedSamples": samples,
                    "actualSamples": int(meta.get("durationSec", 0.0) * sfreq),
                    "fileSizeBytes": fixture_path.stat().st_size,
                    "sha256": fixture_sha,
                    "fullFloat32SnapshotBytes": full_snapshot_bytes,
                },
                "segmentation": result["parameters"]["segmentation"],
                "snapshot": snapshot,
                "memory": memory,
                "timingMs": result["timingMs"],
                "searchElapsedMs": round(search_elapsed_ms, 3),
                "status": result["status"],
                "resultGroupCounts": {
                    group["kind"]: {
                        "totalCount": group["totalCount"],
                        "returnedCount": group["returnedCount"],
                    }
                    for group in result["results"]
                },
                "signalLatency": {
                    "idle": _latency_summary(idle_latencies),
                    "duringSearch": _latency_summary(during_latencies),
                },
                "signalLatencyThresholdMs": 200.0,
            }
        finally:
            client.close()
    finally:
        if keep_fixture:
            print(f"kept fixture: {fixture_path}", file=sys.stderr)
        else:
            for child in temp_dir.glob("*"):
                child.unlink(missing_ok=True)
            temp_dir.rmdir()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channels", type=int, default=64)
    parser.add_argument("--sfreq", type=int, default=128)
    parser.add_argument("--samples", type=int, default=1_100_000)
    parser.add_argument("--idle-samples", type=int, default=50)
    parser.add_argument("--signal-target", type=int, default=50)
    parser.add_argument("--json-out", default=None)
    parser.add_argument("--keep-fixture", action="store_true")
    args = parser.parse_args()
    result = run_benchmark(
        channels=args.channels,
        sfreq=args.sfreq,
        samples=args.samples,
        idle_samples=args.idle_samples,
        signal_target=args.signal_target,
        keep_fixture=args.keep_fixture,
    )
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
