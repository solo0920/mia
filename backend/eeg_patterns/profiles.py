"""Sensitivity profiles and effective threshold/NMS parameters (Phase 2 5.4).

Profiles are deterministic presets calibrated against the available synthetic
Phase 1A/1B precision and benchmark fixtures while the Phase 1D annotated-data
baseline remains gated in its separate backlog. Every effective threshold and
NMS value is written into result ``parameters`` and hashed into
``parametersHash`` so a search result is fully reproducible and traceable.

Profiles are candidate-search heuristics only; they do not diagnose disease.
"""

from __future__ import annotations

import math
from typing import Any

PROFILE_VERSION = "pattern-profiles-1"
DEFAULT_PROFILE = "balanced"
DEFAULT_SENSITIVITY = 1.0
MIN_SENSITIVITY = 0.5
MAX_SENSITIVITY = 1.5

POINT_LIKE_KINDS = ("spike_sharp",)
INTERVAL_LIKE_KINDS = (
    "focal_delta",
    "generalized_slow",
    "low_voltage_flat",
    "spike_wave_3hz",
    "burst_suppression",
)

PROFILE_DEFINITIONS: dict[str, dict[str, Any]] = {
    "high_specificity": {
        "label": "高特異度",
        "description": "較嚴格偵測門檻與較積極的同類事件合併，候選較少。",
        "thresholdScale": 1.25,
        "nms": {
            "pointLikeMaxOnsetDiffSec": 0.12,
            "timeOverlapRatio": 0.45,
            "channelOverlapRatio": 0.45,
        },
    },
    "balanced": {
        "label": "平衡",
        "description": "預設偵測門檻與 NMS 設定。",
        "thresholdScale": 1.0,
        "nms": {
            "pointLikeMaxOnsetDiffSec": 0.10,
            "timeOverlapRatio": 0.5,
            "channelOverlapRatio": 0.5,
        },
    },
    "high_sensitivity": {
        "label": "高敏感度",
        "description": "較寬鬆偵測門檻與較保守的同類事件合併，保留較多候選。",
        "thresholdScale": 0.8,
        "nms": {
            "pointLikeMaxOnsetDiffSec": 0.08,
            "timeOverlapRatio": 0.55,
            "channelOverlapRatio": 0.55,
        },
    },
}


def profile_catalog() -> list[dict[str, Any]]:
    """Return stable profile metadata for UI/contract consumers."""

    return [
        {
            "profile": profile_id,
            "label": definition["label"],
            "description": definition["description"],
            "thresholdScale": definition["thresholdScale"],
        }
        for profile_id, definition in PROFILE_DEFINITIONS.items()
    ]


def normalize_profile(raw: Any) -> str:
    if raw is None or raw == "":
        return DEFAULT_PROFILE
    if not isinstance(raw, str) or raw not in PROFILE_DEFINITIONS:
        raise ValueError(
            "不支援的 pattern profile，必須是 high_specificity、balanced 或 high_sensitivity"
        )
    return raw


def normalize_sensitivity(raw: Any) -> float:
    if raw is None:
        return DEFAULT_SENSITIVITY
    if (
        isinstance(raw, bool)
        or not isinstance(raw, (int, float))
        or not math.isfinite(float(raw))
    ):
        raise ValueError("sensitivity 必須是介於 0.5–1.5 的有限數字")
    value = float(raw)
    if value < MIN_SENSITIVITY or value > MAX_SENSITIVITY:
        raise ValueError("sensitivity 必須介於 0.5–1.5")
    return round(value, 4)


def _clamp(value: float, low: float, high: float) -> float:
    return min(high, max(low, value))


def _rounded(value: float) -> float:
    return round(float(value), 6)


def effective_threshold_scale(profile: Any = None, sensitivity: Any = None) -> float:
    resolved_profile = normalize_profile(profile)
    resolved_sensitivity = normalize_sensitivity(sensitivity)
    base = float(PROFILE_DEFINITIONS[resolved_profile]["thresholdScale"])
    return _rounded(base / resolved_sensitivity)


def effective_nms_parameters(
    profile: Any = None, sensitivity: Any = None
) -> dict[str, Any]:
    resolved_profile = normalize_profile(profile)
    resolved_sensitivity = normalize_sensitivity(sensitivity)
    base = PROFILE_DEFINITIONS[resolved_profile]["nms"]
    shift = resolved_sensitivity - 1.0
    point_diff = _clamp(float(base["pointLikeMaxOnsetDiffSec"]) - 0.02 * shift, 0.05, 0.3)
    time_ratio = _clamp(float(base["timeOverlapRatio"]) + 0.1 * shift, 0.25, 0.75)
    channel_ratio = _clamp(
        float(base["channelOverlapRatio"]) + 0.1 * shift, 0.25, 0.75
    )
    return {
        "pointLikeMaxOnsetDiffSec": _rounded(point_diff),
        "timeOverlapRatio": _rounded(time_ratio),
        "channelOverlapRatio": _rounded(channel_ratio),
        "pointLikeKinds": list(POINT_LIKE_KINDS),
        "intervalLikeKinds": list(INTERVAL_LIKE_KINDS),
    }


def resolve_profile(profile: Any = None, sensitivity: Any = None) -> dict[str, Any]:
    resolved_profile = normalize_profile(profile)
    resolved_sensitivity = normalize_sensitivity(sensitivity)
    definition = PROFILE_DEFINITIONS[resolved_profile]
    return {
        "profile": resolved_profile,
        "sensitivity": resolved_sensitivity,
        "profileVersion": PROFILE_VERSION,
        "profileLabel": definition["label"],
        "thresholdScale": effective_threshold_scale(resolved_profile, resolved_sensitivity),
        "nms": effective_nms_parameters(resolved_profile, resolved_sensitivity),
    }
