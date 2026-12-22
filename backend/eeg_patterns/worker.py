"""Formal per-job detection worker process entry point (Phase 1A 2.2).

This worker owns snapshot acquisition and the JSON-only worker protocol. No
pattern detectors are implemented yet; results intentionally contain six empty
groups until later Phase 1A tasks add quality/features/detectors/ranking.
"""

from __future__ import annotations

import os
import platform
import sys
import threading
import time
from typing import Any

from .contracts import (
    DETECTOR_VERSIONS,
    PATTERN_ALGORITHM_VERSION,
    PATTERN_PROTOCOL_VERSION,
    PATTERN_WORKER_MODE,
    PatternError,
    empty_groups_payload,
    encode_worker_message,
    pattern_parameters,
    pattern_parameters_hash,
    utc_now_iso,
)
from .quality import (
    build_channel_quality,
    detect_artifact_evidence,
    extract_channel_features,
)
from .snapshot import acquire_snapshot, maxrss_bytes
from .spike_sharp import detect_spike_sharp


def _watch_parent(death_conn: Any) -> None:
    try:
        death_conn.recv_bytes()
    except BaseException:
        os._exit(1)
    os._exit(1)


def build_empty_result(
    spec: dict[str, Any],
    *,
    status: str,
    timing: dict[str, float],
    snapshot_info: dict[str, Any],
    memory: dict[str, int],
    quality_report: dict[str, Any] | None = None,
    results_payload: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    parameters = pattern_parameters(spec)
    return {
        "spike": False,
        "protocol": PATTERN_PROTOCOL_VERSION,
        "searchId": spec["searchId"],
        "fileId": spec["fileId"],
        "dataFingerprint": spec.get("dataFingerprint"),
        "loadGeneration": spec.get("loadGeneration"),
        "mode": PATTERN_WORKER_MODE,
        "status": status,
        "cacheHit": False,
        "algorithmVersion": PATTERN_ALGORITHM_VERSION,
        "detectorVersions": DETECTOR_VERSIONS,
        "parametersHash": pattern_parameters_hash(parameters),
        "parameters": parameters,
        "searchedAt": utc_now_iso(),
        "quality": quality_report or {"channels": [], "warnings": []},
        "results": results_payload if results_payload is not None else empty_groups_payload(),
        "timingMs": {
            "total": round(float(timing.get("totalMs", 0.0)), 3),
            "snapshotAcquire": round(float(timing.get("snapshotAcquireMs", 0.0)), 3),
            "workload": round(float(timing.get("workloadMs", 0.0)), 3),
        },
        "snapshot": {
            "dtype": "float32",
            "channels": snapshot_info.get("channels"),
            "samples": snapshot_info.get("samples"),
            "bytes": snapshot_info.get("bytes", 0),
            "maxBytes": snapshot_info.get("maxBytes"),
            "blockChannels": snapshot_info.get("blockChannels"),
            "blockChannelsRequested": snapshot_info.get("blockChannelsRequested"),
            "estimatedTransientBytes": snapshot_info.get("estimatedTransientBytes"),
            "transientBudgetBytes": snapshot_info.get("transientBudgetBytes"),
        },
        "memory": memory,
        "environment": {
            "platform": platform.platform(),
            "python": sys.version.split()[0],
        },
        "cancel": {
            "requested": status == "cancelled",
            "observedStage": "snapshot" if status == "cancelled" else None,
            "stopMs": None,
        },
    }


def worker_entry(result_conn: Any, death_conn: Any, spec: dict[str, Any]) -> None:
    threading.Thread(target=_watch_parent, name="pattern-parent-watch", args=(death_conn,), daemon=True).start()
    stage = "queued"

    def send_message(payload: dict[str, Any]) -> None:
        try:
            result_conn.send_bytes(encode_worker_message(payload))
        except PatternError as exc:
            if payload.get("type") == "result":
                try:
                    fallback = encode_worker_message(
                        {
                            "type": "error",
                            "code": exc.code,
                            "message": exc.message,
                        }
                    )
                    result_conn.send_bytes(fallback)
                except Exception:
                    pass
        except Exception:
            pass

    def stage_callback(next_stage: str) -> None:
        nonlocal stage
        stage = next_stage
        send_message({"type": "stage", "stage": next_stage})

    try:
        stage_callback("snapshot")
        t0 = time.perf_counter()
        acquired = acquire_snapshot(
            spec["path"],
            spec["ext"],
            spec.get("scales", []),
            block_channels=int(spec.get("blockChannels", 2)),
            stage_callback=None,
        )
        snapshot = acquired.pop("snapshot")
        context = acquired.get("context") or {"sfreq": 0.0, "channels": []}
        stage_callback("quality")
        features = extract_channel_features(snapshot, context)
        quality_report = build_channel_quality(context, features)
        artifact_evidence = detect_artifact_evidence(features, context)
        quality_report["artifactEvidence"] = artifact_evidence
        stage_callback("detect:spike_sharp")
        spike_group = detect_spike_sharp(
            snapshot,
            context,
            quality_report,
            artifact_evidence=artifact_evidence,
            top_n=int(spec.get("topN", 50)),
        )
        results_payload = [
            spike_group if group["kind"] == "spike_sharp" else group
            for group in empty_groups_payload()
        ]
        del snapshot
        acquired_ms = acquired["acquireMs"]
        stage_callback("finalize")
        snapshot_info = {
            "channels": acquired["channels"],
            "samples": acquired["samples"],
            "bytes": acquired["snapshotBytes"],
            "maxBytes": spec.get("maxSnapshotBytes"),
            "blockChannels": acquired["blockChannels"],
            "blockChannelsRequested": acquired["blockChannelsRequested"],
            "estimatedTransientBytes": acquired["estimatedTransientBytes"],
            "transientBudgetBytes": acquired["transientBudgetBytes"],
        }
        worker_rss = max(int(acquired.get("maxRssBytes") or 0), maxrss_bytes())
        memory = {
            "maxRssBytes": worker_rss,
            "workerMaxRssBytes": worker_rss,
        }
        total_ms = (time.perf_counter() - t0) * 1000.0
        result = build_empty_result(
            spec,
            status="completed",
            timing={
                "totalMs": total_ms,
                "snapshotAcquireMs": acquired_ms,
                "workloadMs": 0.0,
            },
            snapshot_info=snapshot_info,
            memory=memory,
            quality_report=quality_report,
            results_payload=results_payload,
        )
        send_message({"type": "result", "result": result})
    except PatternError as exc:
        send_message(
            {
                "type": "error",
                "code": exc.code,
                "message": exc.message,
                "details": exc.details,
            }
        )
    except Exception as exc:  # pragma: no cover - defensive
        send_message(
            {
                "type": "error",
                "code": "INTERNAL_ERROR",
                "message": f"pattern worker 錯誤：{str(exc)[:300]}",
            }
        )
    finally:
        try:
            result_conn.close()
        except Exception:
            pass
