"""Candidate ranking and same-kind NMS for the pattern worker (Phase 1A 2.10).

Different kinds are never merged. Merge representatives retain the highest
score candidate's peak/features; intervals/channels/warnings/artifact evidence
are combined deterministically. Results remain review candidates only.
"""

from __future__ import annotations

from typing import Any

from . import profiles

NMS_POINT_MAX_ONSET_DIFF_SEC = 0.10
NMS_TIME_OVERLAP_RATIO = 0.5
NMS_CHANNEL_OVERLAP_RATIO = 0.5
POINT_LIKE_KINDS = profiles.POINT_LIKE_KINDS
INTERVAL_LIKE_KINDS = profiles.INTERVAL_LIKE_KINDS
DEFAULT_TOP_N = 50

_EPS = 1e-9


def nms_parameters(
    profile: Any = None, sensitivity: Any = None
) -> dict[str, Any]:
    return profiles.effective_nms_parameters(profile, sensitivity)


def _channel_overlap_ratio(
    first: set[str], second: set[str]
) -> float:
    if not first or not second:
        return 0.0
    return len(first & second) / float(min(len(first), len(second)))


def _interval_overlap_ratio(
    first_onset: float,
    first_end: float,
    second_onset: float,
    second_end: float,
) -> float:
    first_duration = max(0.0, first_end - first_onset)
    second_duration = max(0.0, second_end - second_onset)
    min_duration = min(first_duration, second_duration)
    if min_duration <= 0.0:
        return 1.0 if abs(first_onset - second_onset) <= _EPS else 0.0
    overlap = max(0.0, min(first_end, second_end) - max(first_onset, second_onset))
    return overlap / min_duration


def _interval(candidate: dict[str, Any]) -> tuple[float, float]:
    onset = float(candidate.get("onsetSec", 0.0) or 0.0)
    duration = max(0.0, float(candidate.get("durationSec", 0.0) or 0.0))
    return onset, onset + duration


def _channels(candidate: dict[str, Any]) -> set[str]:
    return {
        str(channel)
        for channel in candidate.get("channels", []) or []
        if channel is not None
    }


def _string_set(value: Any) -> set[str]:
    if not isinstance(value, list):
        return set()
    return {str(item) for item in value if item is not None}


def dedupe_and_rank_group(
    group: dict[str, Any],
    *,
    top_n: int | None = DEFAULT_TOP_N,
    nms_params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Apply same-kind NMS, deterministic ranking and Top-N truncation."""

    point_max_onset_diff_sec = float(
        (nms_params or {}).get(
            "pointLikeMaxOnsetDiffSec", NMS_POINT_MAX_ONSET_DIFF_SEC
        )
    )
    time_overlap_ratio = float(
        (nms_params or {}).get("timeOverlapRatio", NMS_TIME_OVERLAP_RATIO)
    )
    channel_overlap_ratio = float(
        (nms_params or {}).get("channelOverlapRatio", NMS_CHANNEL_OVERLAP_RATIO)
    )
    kind = str(group.get("kind", ""))
    maturity = str(group.get("maturity", ""))
    raw_candidates = group.get("candidates", []) or []
    items: list[tuple[int, dict[str, Any]]] = []
    for index, candidate in enumerate(raw_candidates):
        if not isinstance(candidate, dict):
            continue
        items.append((index, candidate))
    # Highest score first; deterministic tie-break before clustering so the
    # representative (peak/features) is stable across repeated executions.
    items.sort(
        key=lambda pair: (
            -float(pair[1].get("score", 0.0) or 0.0),
            float(pair[1].get("onsetSec", 0.0) or 0.0),
            kind,
            str(pair[1].get("peakChannel") or ""),
            pair[0],
        )
    )
    point_like = kind in POINT_LIKE_KINDS
    clusters: list[dict[str, Any]] = []
    for source_index, candidate in items:
        onset, end = _interval(candidate)
        channels = _channels(candidate)
        score = float(candidate.get("score", 0.0) or 0.0)
        peak_channel = str(candidate.get("peakChannel") or "")
        quality_warnings = _string_set(candidate.get("qualityWarnings"))
        artifact_evidence = _string_set(candidate.get("artifactEvidence"))
        matched: dict[str, Any] | None = None
        for cluster in clusters:
            if point_like:
                time_ok = (
                    abs(onset - cluster["onset"])
                    <= point_max_onset_diff_sec + _EPS
                )
                channel_ok = (
                    _channel_overlap_ratio(channels, cluster["channels"])
                    >= channel_overlap_ratio - _EPS
                )
                same_peak = bool(peak_channel) and peak_channel == cluster["peak_channel"]
                compatible = time_ok and (channel_ok or same_peak)
            else:
                time_ok = (
                    _interval_overlap_ratio(
                        onset, end, cluster["onset"], cluster["end"]
                    )
                    >= time_overlap_ratio - _EPS
                )
                channel_ok = (
                    _channel_overlap_ratio(channels, cluster["channels"])
                    >= channel_overlap_ratio - _EPS
                )
                compatible = time_ok and channel_ok
            if compatible:
                matched = cluster
                break
        if matched is None:
            clusters.append(
                {
                    "onset": onset,
                    "end": end,
                    "channels": set(channels),
                    "representative": candidate,
                    "score": score,
                    "peak_channel": peak_channel,
                    "stable_index": source_index,
                    "qualityWarnings": set(quality_warnings),
                    "artifactEvidence": set(artifact_evidence),
                }
            )
            continue
        matched["onset"] = min(matched["onset"], onset)
        matched["end"] = max(matched["end"], end)
        matched["channels"].update(channels)
        matched["stable_index"] = min(matched["stable_index"], source_index)
        matched["qualityWarnings"].update(quality_warnings)
        matched["artifactEvidence"].update(artifact_evidence)
        if score > matched["score"]:
            matched["score"] = score
            matched["representative"] = candidate
            matched["peak_channel"] = peak_channel

    ranked: list[tuple[tuple[Any, ...], dict[str, Any]]] = []
    for cluster in clusters:
        representative = cluster["representative"]
        candidate = dict(representative)
        duration = max(0.0, cluster["end"] - cluster["onset"])
        candidate["onsetSec"] = round(cluster["onset"], 6)
        candidate["durationSec"] = round(duration, 6)
        candidate["channels"] = sorted(cluster["channels"])
        candidate["kind"] = kind
        candidate["maturity"] = maturity
        candidate["peakChannel"] = representative.get("peakChannel")
        candidate["peakTimeSec"] = representative.get("peakTimeSec")
        candidate["peakAmplitudeUv"] = representative.get("peakAmplitudeUv")
        candidate["score"] = representative.get("score")
        candidate["features"] = dict(representative.get("features", {}) or {})
        candidate["qualityWarnings"] = sorted(cluster["qualityWarnings"])
        candidate["artifactEvidence"] = sorted(cluster["artifactEvidence"])
        sort_key = (
            -float(representative.get("score", 0.0) or 0.0),
            float(candidate["onsetSec"]),
            kind,
            str(candidate.get("peakChannel") or ""),
            cluster["stable_index"],
        )
        ranked.append((sort_key, candidate))
    ranked.sort(key=lambda item: item[0])
    merged = [candidate for _, candidate in ranked]
    total_count = len(merged)
    if top_n is None:
        limited = list(merged)
    else:
        limited = merged[: max(0, int(top_n))]
    for index, candidate in enumerate(limited):
        candidate["id"] = f"{kind}-{index + 1}"
    return {
        "kind": kind,
        "maturity": maturity,
        "totalCount": total_count,
        "returnedCount": len(limited),
        "truncated": total_count > len(limited),
        "candidates": limited,
    }


def rank_and_dedupe_groups(
    groups: list[dict[str, Any]],
    *,
    top_n: int | None = DEFAULT_TOP_N,
    nms_params: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Rank/dedupe each kind independently, preserving input group order."""

    return [
        dedupe_and_rank_group(group, top_n=top_n, nms_params=nms_params)
        for group in groups
        if isinstance(group, dict)
    ]
