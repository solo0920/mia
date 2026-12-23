"""Governed external-validation harness for EEG pattern candidates.

This module never downloads data. It only evaluates an explicitly approved,
locally supplied annotation/candidate bundle. Without a complete authorization
record it refuses to produce metrics. Synthetic/fixture data are marked as such
and are not substitutes for approved external validation.
"""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any, Mapping, Sequence

METHOD_VERSION = "eeg-pattern-external-eval-1"
REQUIRED_APPROVAL_FIELDS = (
    "authorization_id",
    "dataset_id",
    "version",
    "license",
    "terms_version",
    "terms_sha256",
    "label_definition",
    "approved_by",
    "approved_at",
    "manifest_sha256",
)
_HEX64 = set("0123456789abcdef")


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(ch in _HEX64 for ch in value.lower())


def _canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load_json(path: Path) -> tuple[Any, str]:
    raw = path.read_bytes()
    return json.loads(raw.decode("utf-8")), hashlib.sha256(raw).hexdigest()


def validate_authorization(
    approval: Any,
    *,
    dataset_id: str,
    version: str,
    manifest_sha256: str | None,
) -> dict[str, Any]:
    if not isinstance(approval, Mapping):
        raise ValueError("授權紀錄必須是 JSON 物件")
    missing = [key for key in REQUIRED_APPROVAL_FIELDS if key not in approval]
    if missing:
        raise ValueError(f"授權紀錄缺少必要欄位：{missing[0]}")
    if approval.get("authorized") is not True or approval.get("approved_for_evaluation") is not True:
        raise ValueError("尚未取得外部評估授權（authorized/approved_for_evaluation 必須為 true）")
    if approval.get("dataset_id") != dataset_id or approval.get("version") != version:
        raise ValueError("授權紀錄的資料集 id／version 不符")
    for key in ("terms_sha256", "manifest_sha256"):
        if not _is_hex64(approval.get(key)):
            raise ValueError(f"授權紀錄的 {key} 必須是 64 位 hex")
    if manifest_sha256 and approval.get("manifest_sha256", "").lower() != manifest_sha256.lower():
        raise ValueError("授權紀錄的 manifest_sha256 與評估輸入不符")
    for key in ("authorization_id", "license", "terms_version", "label_definition", "approved_by", "approved_at"):
        if not isinstance(approval.get(key), str) or approval[key].strip() == "":
            raise ValueError(f"授權紀錄的 {key} 必須是非空字串")
    if approval.get("synthetic_fixture_only") is True:
        # Explicitly allow synthetic harness smoke tests without pretending they
        # are approved external human data.
        pass
    return dict(approval)


def _validate_recording(recording: Any, index: int) -> dict[str, Any]:
    if not isinstance(recording, Mapping):
        raise ValueError(f"recordings[{index}] 必須是物件")
    recording_id = str(recording.get("recording_id") or "")
    subject = str(recording.get("subject") or "")
    if not recording_id or not subject:
        raise ValueError(f"recordings[{index}] 需要 subject 與 recording_id")
    lowered = recording_id.lower()
    if "s001r04" in lowered:
        raise ValueError("S001R04 僅可供 UI／效能／偽影觀察，不得用於準確度驗證")
    duration = recording.get("duration_sec")
    if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not math.isfinite(float(duration)) or float(duration) <= 0:
        raise ValueError(f"recordings[{index}].duration_sec 必須是正數")
    ground_truth = recording.get("ground_truth")
    candidates = recording.get("candidates")
    if not isinstance(ground_truth, list) or not isinstance(candidates, list):
        raise ValueError(f"recordings[{index}] 需要 ground_truth 與 candidates 陣列")
    def check_events(events: list[Any], label: str) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for event_index, event in enumerate(events):
            if not isinstance(event, Mapping):
                raise ValueError(f"{label}[{event_index}] 必須是物件")
            kind = event.get("kind")
            onset = event.get("onset_sec")
            event_duration = event.get("duration_sec", 0.0)
            if not isinstance(kind, str) or not kind:
                raise ValueError(f"{label}[{event_index}].kind 無效")
            if isinstance(onset, bool) or not isinstance(onset, (int, float)) or not math.isfinite(float(onset)) or float(onset) < 0:
                raise ValueError(f"{label}[{event_index}].onset_sec 無效")
            if (
                isinstance(event_duration, bool)
                or not isinstance(event_duration, (int, float))
                or not math.isfinite(float(event_duration))
                or float(event_duration) < 0
            ):
                raise ValueError(f"{label}[{event_index}].duration_sec 無效")
            record = {
                "kind": kind,
                "onset_sec": float(onset),
                "duration_sec": float(event_duration),
            }
            if "score" in event:
                score = event["score"]
                if isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(float(score)):
                    raise ValueError(f"{label}[{event_index}].score 無效")
                record["score"] = float(score)
            quality = event.get("quality")
            if isinstance(quality, str) and quality.strip():
                record["quality"] = quality.strip()
            result.append(record)
        return result
    checked_ground_truth = check_events(ground_truth, f"recordings[{index}].ground_truth")
    checked_candidates = check_events(candidates, f"recordings[{index}].candidates")
    return {
        "subject": subject,
        "recording_id": recording_id,
        "duration_sec": float(duration),
        "ground_truth": checked_ground_truth,
        "candidates": checked_candidates,
    }


def _match_events(
    ground_truth: Sequence[Mapping[str, Any]],
    candidates: Sequence[Mapping[str, Any]],
    *,
    tolerance_sec: float,
) -> dict[str, Any]:
    by_kind: dict[str, dict[str, Any]] = {}
    for kind in sorted({str(item["kind"]) for item in ground_truth} | {str(item["kind"]) for item in candidates}):
        gt = [item for item in ground_truth if item["kind"] == kind]
        cand = [item for item in candidates if item["kind"] == kind]
        used: set[int] = set()
        matches: list[tuple[int, int]] = []
        duration_errors: list[float] = []
        overlap_ratios: list[float] = []
        for gt_index, target in enumerate(gt):
            best_index = -1
            best_distance = float("inf")
            for cand_index, candidate in enumerate(cand):
                if cand_index in used:
                    continue
                gt_start = float(target["onset_sec"])
                gt_end = gt_start + max(float(target["duration_sec"]), 0.0)
                cand_start = float(candidate["onset_sec"])
                cand_end = cand_start + max(float(candidate["duration_sec"]), 0.0)
                onset_distance = abs(cand_start - gt_start)
                if target["duration_sec"] > 0 and candidate["duration_sec"] > 0:
                    overlap = max(0.0, min(gt_end, cand_end) - max(gt_start, cand_start))
                    union = max(gt_end, cand_end) - min(gt_start, cand_start)
                    overlaps = overlap > 0 or onset_distance <= tolerance_sec
                else:
                    overlaps = onset_distance <= tolerance_sec
                if overlaps and onset_distance < best_distance:
                    best_distance = onset_distance
                    best_index = cand_index
            if best_index >= 0:
                used.add(best_index)
                matches.append((gt_index, best_index))
                matched = cand[best_index]
                duration_errors.append(abs(float(matched["duration_sec"]) - float(target["duration_sec"])))
                gt_start = float(target["onset_sec"])
                gt_end = gt_start + max(float(target["duration_sec"]), 0.0)
                cand_start = float(matched["onset_sec"])
                cand_end = cand_start + max(float(matched["duration_sec"]), 0.0)
                union = max(gt_end, cand_end) - min(gt_start, cand_start)
                if union > 0:
                    overlap_ratios.append(max(0.0, min(gt_end, cand_end) - max(gt_start, cand_start)) / union)
        tp = len(matches)
        fp = len(cand) - tp
        fn = len(gt) - tp
        by_kind[kind] = {
            "ground_truth_count": len(gt),
            "candidate_count": len(cand),
            "true_positive": tp,
            "false_positive": fp,
            "false_negative": fn,
            "sensitivity": (tp / (tp + fn)) if (tp + fn) > 0 else None,
            "precision": (tp / (tp + fp)) if (tp + fp) > 0 else None,
            "duration_abs_error_mean_sec": (sum(duration_errors) / len(duration_errors)) if duration_errors else None,
            "interval_overlap_mean": (sum(overlap_ratios) / len(overlap_ratios)) if overlap_ratios else None,
        }
    return {"by_kind": by_kind}


def evaluate_validation_bundle(
    bundle: Any,
    *,
    approval: Any,
    input_sha256: str,
    tolerance_sec: float = 0.5,
) -> dict[str, Any]:
    if not isinstance(bundle, Mapping):
        raise ValueError("評估輸入必須是 JSON 物件")
    if bundle.get("schema_version") != 1:
        raise ValueError("評估輸入 schema_version 必須是 1")
    dataset = bundle.get("dataset")
    if not isinstance(dataset, Mapping):
        raise ValueError("評估輸入需要 dataset")
    dataset_id = str(dataset.get("id") or "")
    version = str(dataset.get("version") or "")
    manifest_sha = dataset.get("manifest_sha256")
    if not dataset_id or not version:
        raise ValueError("dataset.id／version 必要")
    if manifest_sha is not None and not _is_hex64(manifest_sha):
        raise ValueError("dataset.manifest_sha256 必須是 64 位 hex")
    validated_approval = validate_authorization(
        approval,
        dataset_id=dataset_id,
        version=version,
        manifest_sha256=str(manifest_sha) if manifest_sha else None,
    )
    if bundle.get("authorization_id") != validated_approval.get("authorization_id"):
        raise ValueError("評估輸入 authorization_id 與授權紀錄不符")
    recordings_raw = bundle.get("recordings")
    if not isinstance(recordings_raw, list) or not recordings_raw:
        raise ValueError("recordings 必須是非空陣列")
    recordings = [_validate_recording(item, index) for index, item in enumerate(recordings_raw)]
    total_hours = sum(item["duration_sec"] for item in recordings) / 3600.0
    if total_hours <= 0:
        raise ValueError("總錄製時長必須大於 0")

    aggregate: dict[str, dict[str, Any]] = {}
    per_recording: list[dict[str, Any]] = []
    quality_groups: dict[str, dict[str, int]] = {}
    for recording in recordings:
        matched = _match_events(recording["ground_truth"], recording["candidates"], tolerance_sec=tolerance_sec)
        per_recording.append(
            {
                "subject": recording["subject"],
                "recording_id": recording["recording_id"],
                "duration_sec": recording["duration_sec"],
                "by_kind": matched["by_kind"],
            }
        )
        for kind, metrics in matched["by_kind"].items():
            bucket = aggregate.setdefault(
                kind,
                {
                    "ground_truth_count": 0,
                    "candidate_count": 0,
                    "true_positive": 0,
                    "false_positive": 0,
                    "false_negative": 0,
                    "duration_errors": [],
                    "overlap_ratios": [],
                },
            )
            for key in ("ground_truth_count", "candidate_count", "true_positive", "false_positive", "false_negative"):
                bucket[key] += int(metrics[key])
            if metrics["duration_abs_error_mean_sec"] is not None:
                # Reconstruct weighted mean from counts is impossible after
                # per-kind reduction, so keep additive approximation by TP.
                bucket["duration_errors"].append(
                    (float(metrics["duration_abs_error_mean_sec"]), int(metrics["true_positive"]))
                )
            if metrics["interval_overlap_mean"] is not None:
                bucket["overlap_ratios"].append((float(metrics["interval_overlap_mean"]), int(metrics["true_positive"])))
        for candidate in recording["candidates"]:
            quality = str(candidate.get("quality") or "unspecified")
            group = quality_groups.setdefault(quality, {"ground_truth_count": 0, "candidate_count": 0})
            group["candidate_count"] += 1
        for truth in recording["ground_truth"]:
            quality = str(truth.get("quality") or "unspecified")
            group = quality_groups.setdefault(quality, {"ground_truth_count": 0, "candidate_count": 0})
            group["ground_truth_count"] += 1

    by_kind: dict[str, Any] = {}
    for kind, bucket in sorted(aggregate.items()):
        tp = bucket["true_positive"]
        fp = bucket["false_positive"]
        fn = bucket["false_negative"]
        def weighted(entries: list[tuple[float, int]]) -> float | None:
            weight = sum(entry[1] for entry in entries)
            return (sum(value * count for value, count in entries) / weight) if weight > 0 else None
        by_kind[kind] = {
            "ground_truth_count": bucket["ground_truth_count"],
            "candidate_count": bucket["candidate_count"],
            "true_positive": tp,
            "false_positive": fp,
            "false_negative": fn,
            "sensitivity": (tp / (tp + fn)) if (tp + fn) > 0 else None,
            "precision": (tp / (tp + fp)) if (tp + fp) > 0 else None,
            "fp_per_hour": fp / total_hours,
            "duration_abs_error_mean_sec": weighted(bucket["duration_errors"]),
            "interval_overlap_mean": weighted(bucket["overlap_ratios"]),
        }
    report: dict[str, Any] = {
        "method_version": METHOD_VERSION,
        "synthetic_fixture_only": bool(bundle.get("synthetic_fixture_only") is True),
        "input_sha256": input_sha256,
        "authorization": {
            "authorization_id": validated_approval["authorization_id"],
            "dataset_id": dataset_id,
            "version": version,
            "license": validated_approval["license"],
            "terms_version": validated_approval["terms_version"],
            "terms_sha256": validated_approval["terms_sha256"],
            "manifest_sha256": validated_approval["manifest_sha256"],
            "label_definition": validated_approval["label_definition"],
            "approved_by": validated_approval["approved_by"],
            "approved_at": validated_approval["approved_at"],
        },
        "dataset": {"id": dataset_id, "version": version},
        "recordings_total": len(recordings),
        "subjects": sorted({item["subject"] for item in recordings}),
        "total_hours": total_hours,
        "matching_tolerance_sec": tolerance_sec,
        "by_kind": by_kind,
        "quality_groups": quality_groups,
        "disclaimer": "研究驗證用途；非臨床診斷，不宣稱臨床準確度。S001R04 不得用於本報告。",
    }
    report["report_sha256"] = _sha256_text(_canonical_json(report))
    return report


def evaluate_validation_files(
    input_path: Path | str,
    approval_path: Path | str,
    *,
    tolerance_sec: float = 0.5,
) -> dict[str, Any]:
    input_file = Path(input_path)
    approval_file = Path(approval_path)
    if not input_file.is_file():
        raise ValueError("找不到評估輸入檔")
    if not approval_file.is_file():
        raise ValueError("找不到授權紀錄檔")
    bundle, input_sha = _load_json(input_file)
    approval, _ = _load_json(approval_file)
    return evaluate_validation_bundle(
        bundle,
        approval=approval,
        input_sha256=input_sha,
        tolerance_sec=tolerance_sec,
    )
