"""Formal per-job detection worker process entry point (Phase 1A 2.2).

This worker owns snapshot acquisition, channel quality/features, the six
pattern candidate detectors, and the JSON-only worker protocol. Large files
that exceed the per-snapshot byte limit are processed with overlapping time
segments so each snapshot allocation stays within bounds.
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
    PATTERN_KINDS,
    PATTERN_PROTOCOL_VERSION,
    PATTERN_WORKER_MODE,
    PatternError,
    empty_groups_payload,
    encode_worker_message,
    max_snapshot_bytes,
    pattern_parameters,
    pattern_parameters_hash,
    utc_now_iso,
)
from .detectors import (
    detect_burst_suppression,
    detect_focal_delta,
    detect_generalized_slow,
    detect_low_voltage_flat,
    detect_spike_wave_3hz,
)
from .quality import (
    build_channel_quality,
    detect_artifact_evidence,
    extract_channel_features,
    low_voltage_support_warnings,
)
from .ranking import rank_and_dedupe_groups
from .snapshot import (
    acquire_snapshot,
    acquire_snapshot_window,
    close_raw,
    maxrss_bytes,
    open_raw_for_snapshot,
)
from . import pytorch_ranker
from .spike_sharp import detect_spike_sharp

_STATUS_RANK = {"good": 0, "warning": 1, "bad": 2}


def _watch_parent(death_conn: Any) -> None:
    try:
        death_conn.recv_bytes()
    except BaseException:
        os._exit(1)
    os._exit(1)


def _merge_quality_reports(reports: list[dict[str, Any]]) -> dict[str, Any]:
    if not reports:
        return {"channels": [], "warnings": []}
    if len(reports) == 1:
        return reports[0]
    channels: dict[str, dict[str, Any]] = {}
    channel_order: list[str] = []
    warnings: list[str] = []
    warning_seen: set[str] = set()
    artifacts: list[dict[str, Any]] = []
    artifact_seen: set[tuple[str, tuple[str, ...]]] = set()
    for report in reports:
        for item in report.get("channels", []) or []:
            if not isinstance(item, dict):
                continue
            name = str(item.get("channel", ""))
            if not name:
                continue
            if name not in channels:
                channels[name] = {
                    **item,
                    "reasons": sorted({str(reason) for reason in item.get("reasons", []) or []}),
                }
                channel_order.append(name)
                continue
            existing = channels[name]
            old_status = str(existing.get("status", "good"))
            new_status = str(item.get("status", "good"))
            if _STATUS_RANK.get(new_status, 0) > _STATUS_RANK.get(old_status, 0):
                existing["status"] = new_status
            existing["reasons"] = sorted(
                set(existing.get("reasons", []) or [])
                | {str(reason) for reason in item.get("reasons", []) or []}
            )
            if not existing.get("features") and item.get("features"):
                existing["features"] = item.get("features")
        for warning in report.get("warnings", []) or []:
            text = str(warning)
            if text not in warning_seen:
                warning_seen.add(text)
                warnings.append(text)
        for artifact in report.get("artifactEvidence", []) or []:
            if not isinstance(artifact, dict):
                continue
            key = (
                str(artifact.get("tag", "")),
                tuple(sorted(str(channel) for channel in artifact.get("channels", []) or [])),
            )
            if key not in artifact_seen:
                artifact_seen.add(key)
                artifacts.append(artifact)
    merged: dict[str, Any] = {
        "channels": [channels[name] for name in channel_order],
        "warnings": warnings,
    }
    settings = next((report.get("settings") for report in reports if report.get("settings")), None)
    if settings is not None:
        merged["settings"] = settings
    if artifacts:
        merged["artifactEvidence"] = artifacts
    return merged


def _shift_candidates(candidates: list[dict[str, Any]], offset_sec: float) -> list[dict[str, Any]]:
    if offset_sec == 0.0:
        return candidates
    for candidate in candidates:
        candidate["onsetSec"] = round(float(candidate.get("onsetSec", 0.0)) + offset_sec, 6)
        candidate["peakTimeSec"] = round(float(candidate.get("peakTimeSec", 0.0)) + offset_sec, 6)
    return candidates


def _detect_segment(
    snapshot: Any,
    context: dict[str, Any],
    detector_thresholds: dict[str, Any],
    *,
    stage_callback: Any | None = None,
    emit_stages: bool = True,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    if emit_stages and stage_callback is not None:
        stage_callback("quality")
    features = extract_channel_features(snapshot, context)
    quality_report = build_channel_quality(context, features)
    low_voltage_thresholds = detector_thresholds["low_voltage_flat"]
    quality_report["warnings"].extend(
        low_voltage_support_warnings(
            quality_report,
            min_good_channels=int(low_voltage_thresholds.get("minGoodChannels", 2)),
        )
    )
    artifact_evidence = detect_artifact_evidence(features, context)
    quality_report["artifactEvidence"] = artifact_evidence
    if emit_stages and stage_callback is not None:
        stage_callback("detect:spike_sharp")
    spike_detection = detect_spike_sharp(
        snapshot,
        context,
        quality_report,
        artifact_evidence=artifact_evidence,
        top_n=None,
        thresholds=detector_thresholds["spike_sharp"],
    )
    if emit_stages and stage_callback is not None:
        stage_callback("detect:focal_delta")
    focal_group = detect_focal_delta(
        snapshot,
        context,
        quality_report,
        artifact_evidence=artifact_evidence,
        top_n=None,
        thresholds=detector_thresholds["focal_delta"],
    )
    if emit_stages and stage_callback is not None:
        stage_callback("detect:generalized_slow")
    generalized_group = detect_generalized_slow(
        snapshot,
        context,
        quality_report,
        artifact_evidence=artifact_evidence,
        top_n=None,
        thresholds=detector_thresholds["generalized_slow"],
    )
    if emit_stages and stage_callback is not None:
        stage_callback("detect:low_voltage_flat")
    low_voltage_group = detect_low_voltage_flat(
        snapshot,
        context,
        quality_report,
        artifact_evidence=artifact_evidence,
        top_n=None,
        thresholds=low_voltage_thresholds,
    )
    if emit_stages and stage_callback is not None:
        stage_callback("detect:spike_wave_3hz")
    spike_wave_group = detect_spike_wave_3hz(
        snapshot,
        context,
        quality_report,
        artifact_evidence=artifact_evidence,
        spike_group=spike_detection,
        top_n=None,
        thresholds=detector_thresholds["spike_wave_3hz"],
        spike_thresholds=detector_thresholds["spike_sharp"],
    )
    if emit_stages and stage_callback is not None:
        stage_callback("detect:burst_suppression")
    burst_group = detect_burst_suppression(
        snapshot,
        context,
        quality_report,
        artifact_evidence=artifact_evidence,
        top_n=None,
        thresholds=detector_thresholds["burst_suppression"],
    )
    return quality_report, {
        "spike_sharp": spike_detection,
        "focal_delta": focal_group,
        "generalized_slow": generalized_group,
        "low_voltage_flat": low_voltage_group,
        "spike_wave_3hz": spike_wave_group,
        "burst_suppression": burst_group,
    }


def build_empty_result(
    spec: dict[str, Any],
    *,
    status: str,
    timing: dict[str, float],
    snapshot_info: dict[str, Any],
    memory: dict[str, int],
    quality_report: dict[str, Any] | None = None,
    results_payload: list[dict[str, Any]] | None = None,
    model_metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    parameters = pattern_parameters(spec)
    engine = pytorch_ranker.normalize_engine(spec.get("engine"))
    metadata = model_metadata
    if metadata is None:
        if engine == pytorch_ranker.HEURISTIC_ENGINE:
            metadata = pytorch_ranker.heuristic_metadata()
        else:
            metadata = {
                **pytorch_ranker.static_metadata(engine),
                "torchVersion": None,
                "device": "cpu",
                "fallbackToHeuristic": False,
                "fallbackReason": None,
            }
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
        "engine": engine,
        "modelMetadata": metadata,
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
            **(
                {
                    key: snapshot_info[key]
                    for key in (
                        "segmented",
                        "fullSamples",
                        "fullBytes",
                        "segmentSamples",
                        "overlapSamples",
                        "overlapSeconds",
                        "segmentCount",
                        "processedSegments",
                    )
                    if key in snapshot_info
                }
            ),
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
        parameters = pattern_parameters(spec)
        detector_thresholds = parameters["detectors"]
        nms_params = parameters["nms"]
        top_n = int(spec.get("topN", 50))
        segmentation = spec.get("segmentation")
        segmented_mode = (
            isinstance(segmentation, dict)
            and segmentation.get("mode") == "overlapping-segments"
        )
        snapshot_limit = int(spec.get("maxSnapshotBytes", max_snapshot_bytes()))
        block_channels = int(spec.get("blockChannels", 2))
        scales = spec.get("scales", [])
        path = spec["path"]
        ext = spec["ext"]
        quality_reports: list[dict[str, Any]] = []
        accumulated: dict[str, list[dict[str, Any]]] = {
            kind: [] for kind, _maturity in PATTERN_KINDS
        }
        total_acquire_ms = 0.0
        peak_snapshot_bytes = 0
        max_worker_rss = 0
        processed_segments = 0
        first_metadata: dict[str, Any] | None = None
        raw: Any | None = None
        try:
            if segmented_mode:
                assert isinstance(segmentation, dict)
                n_times = int(spec.get("nTimes", 0))
                segment_samples = int(segmentation.get("segmentSamples", 0))
                step_samples = max(1, int(segmentation.get("stepSamples", segment_samples or 1)))
                raw = open_raw_for_snapshot(path, ext)
                def iter_segments():
                    for start_sample in range(0, n_times, step_samples):
                        stop_sample = min(n_times, start_sample + segment_samples)
                        yield acquire_snapshot_window(
                            raw,
                            path,
                            ext,
                            scales,
                            start_sample=start_sample,
                            stop_sample=stop_sample,
                            block_channels=block_channels,
                            max_snapshot_bytes=snapshot_limit,
                        )
                segment_iter = iter_segments()
            else:
                segment_iter = iter(
                    [
                        acquire_snapshot(
                            path,
                            ext,
                            scales,
                            block_channels=block_channels,
                            max_snapshot_bytes=snapshot_limit,
                        )
                    ]
                )
            for index, acquired in enumerate(segment_iter):
                snapshot = acquired.pop("snapshot")
                context = acquired.get("context") or {"sfreq": 0.0, "channels": []}
                sfreq = float(context.get("sfreq", 0.0) or 0.0)
                start_sample = int(acquired.get("startSample", 0) or 0)
                offset_sec = start_sample / sfreq if sfreq > 0 else 0.0
                total_acquire_ms += float(acquired.get("acquireMs", 0.0))
                peak_snapshot_bytes = max(
                    peak_snapshot_bytes, int(acquired.get("snapshotBytes", 0))
                )
                max_worker_rss = max(max_worker_rss, int(acquired.get("maxRssBytes", 0)))
                if first_metadata is None:
                    first_metadata = dict(acquired)
                segment_quality, groups = _detect_segment(
                    snapshot,
                    context,
                    detector_thresholds,
                    stage_callback=stage_callback,
                    emit_stages=index == 0,
                )
                quality_reports.append(segment_quality)
                for kind, group in groups.items():
                    accumulated.setdefault(kind, []).extend(
                        _shift_candidates(group.get("candidates", []), offset_sec)
                    )
                processed_segments += 1
                del snapshot
                acquired.pop("context", None)
        finally:
            close_raw(raw)

        stage_callback("ranking")
        ordered_groups = [
            {
                "kind": kind,
                "maturity": maturity,
                "candidates": accumulated.get(kind, []),
            }
            for kind, maturity in PATTERN_KINDS
        ]
        engine = pytorch_ranker.normalize_engine(spec.get("engine"))
        model_metadata = pytorch_ranker.heuristic_metadata()
        if engine == pytorch_ranker.PYTORCH_ENGINE:
            stage_callback("ranking:pytorch")
            try:
                ordered_groups, model_metadata = pytorch_ranker.apply_pytorch_ranker(
                    ordered_groups
                )
            except Exception as exc:
                model_metadata = pytorch_ranker.fallback_metadata(str(exc))
        results_payload = rank_and_dedupe_groups(
            ordered_groups, top_n=top_n, nms_params=nms_params
        )
        quality_report = _merge_quality_reports(quality_reports)
        acquired_ms = total_acquire_ms
        stage_callback("finalize")
        if segmented_mode and isinstance(segmentation, dict):
            snapshot_info = {
                "channels": int(
                    spec.get("nChannels")
                    or (first_metadata or {}).get("channels")
                    or 0
                ),
                "samples": int(segmentation.get("segmentSamples") or 0),
                "bytes": peak_snapshot_bytes,
                "maxBytes": snapshot_limit,
                "blockChannels": (first_metadata or {}).get("blockChannels"),
                "blockChannelsRequested": (first_metadata or {}).get(
                    "blockChannelsRequested"
                ),
                "estimatedTransientBytes": (first_metadata or {}).get(
                    "estimatedTransientBytes"
                ),
                "transientBudgetBytes": (first_metadata or {}).get("transientBudgetBytes"),
                "segmented": True,
                "fullSamples": int(spec.get("nTimes", 0)),
                "fullBytes": int(segmentation.get("fullSnapshotBytes") or 0),
                "segmentSamples": int(segmentation.get("segmentSamples") or 0),
                "overlapSamples": int(segmentation.get("overlapSamples") or 0),
                "overlapSeconds": float(segmentation.get("overlapSeconds") or 0.0),
                "segmentCount": int(segmentation.get("segmentCount") or processed_segments),
                "processedSegments": processed_segments,
            }
        else:
            metadata = first_metadata or {}
            snapshot_info = {
                "channels": metadata.get("channels"),
                "samples": metadata.get("samples"),
                "bytes": peak_snapshot_bytes,
                "maxBytes": snapshot_limit,
                "blockChannels": metadata.get("blockChannels"),
                "blockChannelsRequested": metadata.get("blockChannelsRequested"),
                "estimatedTransientBytes": metadata.get("estimatedTransientBytes"),
                "transientBudgetBytes": metadata.get("transientBudgetBytes"),
                "segmented": False,
            }
        worker_rss = max(max_worker_rss, maxrss_bytes())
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
                "workloadMs": max(0.0, total_ms - acquired_ms),
            },
            snapshot_info=snapshot_info,
            memory=memory,
            quality_report=quality_report,
            results_payload=results_payload,
            model_metadata=model_metadata,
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
