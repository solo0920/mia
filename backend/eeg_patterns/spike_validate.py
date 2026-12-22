"""PHASE 1A 2.2 PREREQUISITE VALIDATION SPIKE (experimental, discardable).

Validates the near-256 MiB snapshot memory path and worst-case JSON candidate
payload size against the real sidecar subprocess. This is not a detector and
must be deleted/triaged together with the other spike scaffolding after the
formal per-job process worker replaces it.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.spike import (  # noqa: E402
    MAX_SNAPSHOT_BYTES,
    PATTERN_RESPONSE_MAX_BYTES,
    encode_worker_message,
)
from backend.eeg_patterns.spike_benchmark import (  # noqa: E402
    SidecarClient,
    environment_info,
)


def _fixed(text: str, length: int) -> bytes:
    raw = text.encode("ascii", "replace")[:length]
    return raw + b" " * (length - len(raw))


def write_near_cap_edf(
    path: Path,
    *,
    n_channels: int = 64,
    samples_per_record: int = 1024,
    n_records: int = 1024,
    sfreq: float = 128.0,
) -> dict[str, Any]:
    """Write a valid all-zero EDF whose float32 snapshot is exactly 256 MiB."""

    duration = samples_per_record / sfreq
    labels = [f"EEG{i + 1:02d}" for i in range(n_channels)]
    header_size = 256 + 256 * n_channels
    header = b"".join(
        [
            _fixed("0", 8),
            _fixed("X X X X", 80),
            _fixed("Startdate 01-JAN-2026 X X X mia-near-cap", 80),
            _fixed("01.01.26", 8),
            _fixed("00.00.00", 8),
            _fixed(str(header_size), 8),
            _fixed("EDF+C", 44),
            _fixed(str(n_records), 8),
            _fixed(f"{duration:g}", 8),
            _fixed(str(n_channels), 4),
            b"".join(_fixed(label, 16) for label in labels),
            b"".join(_fixed("", 80) for _ in labels),
            b"".join(_fixed("uV", 8) for _ in labels),
            b"".join(_fixed("-3276.7", 8) for _ in labels),
            b"".join(_fixed("3276.7", 8) for _ in labels),
            b"".join(_fixed("-32768", 8) for _ in labels),
            b"".join(_fixed("32767", 8) for _ in labels),
            b"".join(_fixed("", 80) for _ in labels),
            b"".join(_fixed(str(samples_per_record), 8) for _ in labels),
            b"".join(_fixed("", 32) for _ in labels),
        ]
    )
    assert len(header) == header_size, (len(header), header_size)
    record_bytes = n_channels * samples_per_record * 2
    zero_record = b"\x00" * record_bytes
    with path.open("wb") as fh:
        fh.write(header)
        for _ in range(n_records):
            fh.write(zero_record)
    n_times = n_records * samples_per_record
    return {
        "path": str(path),
        "sizeBytes": path.stat().st_size,
        "channels": n_channels,
        "sfreq": sfreq,
        "samplesPerRecord": samples_per_record,
        "records": n_records,
        "nTimes": n_times,
        "durationSec": n_times / sfreq,
        "snapshotBytes": n_channels * n_times * 4,
        "snapshotMiB": n_channels * n_times * 4 / (1024 * 1024),
        "maxSnapshotMiB": MAX_SNAPSHOT_BYTES / (1024 * 1024),
    }


def worst_case_candidate_payload() -> dict[str, Any]:
    kinds = [
        "spike_sharp",
        "focal_delta",
        "generalized_slow",
        "low_voltage_flat",
        "spike_wave_3hz",
        "burst_suppression",
    ]
    groups = []
    for kind in kinds:
        candidates = []
        for idx in range(50):
            candidates.append(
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
            )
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
    return {
        "type": "result",
        "result": {
            "searchId": "validation",
            "fileId": "f1",
            "status": "completed",
            "results": groups,
            "quality": {"channels": [], "warnings": []},
        },
    }


def measure_near_cap() -> dict[str, Any]:
    temp_dir = Path(
        tempfile.mkdtemp(
            prefix="mia-pattern-near-cap-",
            dir="/private/var/folders/hc/08rvznf10hs9qqp1qjvfz9z00000gn/T/opencode"
            if Path("/private/var/folders/hc/08rvznf10hs9qqp1qjvfz9z00000gn/T/opencode").is_dir()
            else None,
        )
    )
    edf_path = temp_dir / "near_cap_64ch_128hz_128MiB.edf"
    try:
        file_meta = write_near_cap_edf(edf_path)
        client = SidecarClient()
        try:
            load_t0 = time.perf_counter()
            loaded = client.request("load", {"path": str(edf_path)})
            load_ms = (time.perf_counter() - load_t0) * 1000.0
            if not loaded.get("ok"):
                raise RuntimeError(f"load failed: {loaded}")
            meta = loaded["result"]
            channel_names = [ch["name"] for ch in meta["channels"]]
            job_t0 = time.perf_counter()
            response = client.request(
                "spike_detect",
                {
                    "searchId": "near-cap-snapshot-validation",
                    "fileId": meta["fileId"],
                    "mode": "process",
                    "iterations": 0,
                    "heavySvdSize": 0,
                },
                timeout=180.0,
            )
            client_ms = (time.perf_counter() - job_t0) * 1000.0
            if not response.get("ok"):
                raise RuntimeError(f"spike job failed: {response}")
            result = response["result"]
            return {
                "file": file_meta,
                "metadata": {
                    "channels": len(channel_names),
                    "sfreq": meta.get("sfreq"),
                    "durationSec": meta.get("durationSec"),
                    "path": meta.get("path"),
                },
                "loadMs": round(load_ms, 3),
                "clientElapsedMs": round(client_ms, 3),
                "result": result,
                "spawnAndIpcOverheadMs": round(
                    max(0.0, client_ms - float(result.get("timingMs", {}).get("total", 0.0))),
                    3,
                ),
            }
        finally:
            client.close()
    finally:
        try:
            edf_path.unlink(missing_ok=True)
        except Exception:
            pass
        try:
            temp_dir.rmdir()
        except Exception:
            pass


def measure_payload() -> dict[str, Any]:
    payload = worst_case_candidate_payload()
    t0 = time.perf_counter()
    encoded = encode_worker_message(payload)
    encode_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "payloadBytes": len(encoded),
        "payloadMiB": round(len(encoded) / (1024 * 1024), 4),
        "maxBytes": PATTERN_RESPONSE_MAX_BYTES,
        "withinLimit": len(encoded) <= PATTERN_RESPONSE_MAX_BYTES,
        "encodeMs": round(encode_ms, 3),
        "kinds": len(payload["result"]["results"]),
        "candidatesPerKind": 50,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Phase 1A 2.2 prerequisite validation spike (near-cap + payload)"
    )
    parser.add_argument("--skip-near-cap", action="store_true")
    args = parser.parse_args(argv)
    report: dict[str, Any] = {
        "spikeSchemaVersion": "phase-1a-2.2-prerequisite-validation",
        "environment": environment_info(),
        "payload": measure_payload(),
    }
    if not args.skip_near_cap:
        report["nearCap"] = measure_near_cap()
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
