"""Versioned EEG preprocessing contract schema, canonicalization and helpers.

This module is the single Python implementation for canonical JSON and contract
hashing for the new preprocessing contract. It does not replace the legacy
``EegAnalysisRecipe`` implementation.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import unicodedata
from typing import Any, Mapping

from .errors import PreprocessingContractError

SCHEMA_VERSION = 1
CONTRACT_VERSION = "eeg-preprocessing-contract-1.0.0"
CONTRACT_UNIT = "uV"
DEFAULT_RELATIVE_EIGEN_FLOOR = 1e-6
DEFAULT_RELATIVE_PSD_TOLERANCE = 1e-9
DEFAULT_COVARIANCE_ESTIMATOR = "center_sample"
EA_METADATA_VERSION = "ea-meta-1"

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_TOP_LEVEL_FIELDS = {
    "schema_version",
    "contract_version",
    "unit",
    "source_unit",
    "conversion_factor",
    "sampling_rate_hz",
    "channel_names",
    "channel_count",
    "channel_types",
    "reference",
    "filters",
    "resample",
    "epoch",
    "pipeline_steps",
    "normalization",
    "spatial_alignment",
    "events",
    "model_input",
}
_ALLOWED_OPS = {"filter", "reference", "ea", "resample", "epoch", "normalization"}
_ALLOWED_REFERENCE_TYPES = {"none", "raw", "average_reference"}
_ALLOWED_NORMALIZATION_PROFILES = {"none", "per_trial_zscore", "frozen_train_zscore", "robust_scaler"}
_ALLOWED_EA_ORDER = {"reference_before_ea", "ea_before_reference_experimental"}
_ALLOWED_EIGENVALUE_POLICIES = {"truncate", "floor"}
_ALLOWED_LATE_MARKER_POLICIES = {"pending_next_flush", "late_event_table", "reject_with_error"}
_ALLOWED_FILTER_FIELDS = {
    "kind",
    "stage",
    "family",
    "phase",
    "design",
    "low_hz",
    "high_hz",
    "frequencies_hz",
    "order",
    "q",
    "padding",
    "initial_state",
    "warmup_sec",
}


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _error(code: str, message: str, field: str | None = None, **details: Any) -> PreprocessingContractError:
    if field is not None:
        details["field"] = field
    return PreprocessingContractError(code, message, details)


def _finite(value: Any, field: str, code: str = "INVALID_CONTRACT") -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _error(code, f"{field} 必須是有限數字", field)
    number = float(value)
    if not math.isfinite(number):
        raise _error("NON_FINITE_NUMBER", f"{field} 不可為非有限數", field)
    return 0.0 if number == 0.0 else number


def _string(value: Any, field: str, *, allow_empty: bool = False, code: str = "INVALID_CONTRACT") -> str:
    if not isinstance(value, str):
        raise _error(code, f"{field} 必須是字串", field)
    normalized = _nfc(value)
    if not allow_empty and normalized.strip() == "":
        raise _error(code, f"{field} 不可為空", field)
    return normalized


def _normalize_value(value: Any, field: str = "value") -> Any:
    """Normalize strings to NFC and normalize numeric -0.0; reject non-finite."""
    if isinstance(value, str):
        return _nfc(value)
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if isinstance(value, float):
            if not math.isfinite(value):
                raise _error("NON_FINITE_NUMBER", f"{field} 不可為非有限數", field)
            return 0.0 if value == 0.0 else value
        return value
    if isinstance(value, list):
        return [_normalize_value(item, f"{field}[{index}]") for index, item in enumerate(value)]
    if isinstance(value, dict):
        normalized: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise _error("INVALID_CONTRACT", f"{field} 的 key 必須是字串", field)
            nkey = _nfc(key)
            if nkey in normalized:
                raise _error("DUPLICATE_KEY", f"{field} 含正規化後重複 key：{nkey}", field)
            normalized[nkey] = _normalize_value(item, f"{field}.{nkey}")
        return normalized
    raise _error("INVALID_CONTRACT", f"{field} 不支援的型別：{type(value).__name__}", field)


def _require_keys(
    value: Mapping[str, Any],
    required: set[str],
    allowed: set[str],
    prefix: str,
    *,
    unknown_code: str = "UNKNOWN_FIELD",
) -> None:
    unknown = sorted(set(value.keys()) - allowed)
    if unknown:
        raise _error(unknown_code, f"{prefix} 含未知欄位：{unknown[0]}", f"{prefix}.{unknown[0]}")
    missing = sorted(required - set(value.keys()))
    if missing:
        raise _error("INVALID_CONTRACT", f"{prefix} 缺少必要欄位：{missing[0]}", f"{prefix}.{missing[0]}")


def _round(value: float, digits: int) -> float:
    rounded = round(float(value), digits)
    return 0.0 if rounded == 0.0 else rounded


def canonical_dumps(value: Any) -> str:
    """Canonical JSON used by contract/statistics/metadata hashes."""
    normalized = _normalize_value(value)
    try:
        return json.dumps(
            normalized,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise _error("INVALID_CONTRACT", f"無法產生 canonical JSON：{exc}") from exc


def sha256_canonical(value: Any) -> str:
    return hashlib.sha256(canonical_dumps(value).encode("utf-8")).hexdigest()


def compute_stats_sha256(stats: Any) -> str:
    """Canonical SHA-256 for external preprocessing statistics."""
    if not isinstance(stats, Mapping):
        raise _error("INVALID_STATS", "統計 artifact 必須是物件")
    return sha256_canonical(copy.deepcopy(dict(stats)))


def parse_json_strict(text: str | bytes) -> Any:
    """Strict JSON parser rejecting duplicate keys and non-finite numbers."""
    if isinstance(text, bytes):
        try:
            text = text.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise _error("INVALID_JSON", "JSON 不是有效的 UTF-8") from exc
    if not isinstance(text, str):
        raise _error("INVALID_JSON", "JSON 輸入必須是字串或 bytes")

    def _no_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, item in pairs:
            if key in result:
                raise _error("DUPLICATE_KEY", f"JSON 物件含重複 key：{key}")
            result[key] = item
        return result

    def _bad_constant(token: str) -> Any:
        raise _error("NON_FINITE_NUMBER", f"不允許非有限數值：{token}")

    def _finite_float(token: str) -> float:
        value = float(token)
        if not math.isfinite(value):
            raise _error("NON_FINITE_NUMBER", f"不允許非有限數值：{token}")
        return 0.0 if value == 0.0 else value

    try:
        return json.loads(
            text,
            object_pairs_hook=_no_duplicates,
            parse_constant=_bad_constant,
            parse_float=_finite_float,
        )
    except PreprocessingContractError:
        raise
    except json.JSONDecodeError as exc:
        raise _error("INVALID_JSON", f"JSON 格式無效：{exc.msg}") from exc


def default_contract(
    channel_names: list[str] | None = None,
    sampling_rate_hz: float = 160.0,
) -> dict[str, Any]:
    """Return a complete, valid-ready v1 contract with default settings."""
    channels = list(channel_names) if channel_names is not None else ["Fp1", "Fp2", "C3", "C4"]
    sfreq = _finite(sampling_rate_hz, "sampling_rate_hz")
    if sfreq <= 0:
        raise _error("INVALID_CONTRACT", "sampling_rate_hz 必須大於 0", "sampling_rate_hz")
    tmax = 4.0
    n_times = int(round((tmax - 0.0) * sfreq))
    return {
        "schema_version": SCHEMA_VERSION,
        "contract_version": CONTRACT_VERSION,
        "unit": CONTRACT_UNIT,
        "source_unit": "V",
        "conversion_factor": 1_000_000.0,
        "sampling_rate_hz": sfreq,
        "channel_names": channels,
        "channel_count": len(channels),
        "channel_types": ["eeg"] * len(channels),
        "reference": {"type": "none", "channels": []},
        "filters": [],
        "resample": {"enabled": False, "target_hz": None},
        "epoch": {
            "tmin_sec": 0.0,
            "tmax_sec": tmax,
            "n_times": n_times,
            "endpoint_inclusive": False,
            "stride_sec": 0.0,
            "baseline": None,
        },
        "pipeline_steps": [
            {"id": "step-epoch", "op": "epoch", "op_version": "1"},
            {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        ],
        "normalization": {"profile": "none", "fit_scope": "not_applicable", "stats_sha256": None},
        "spatial_alignment": {
            "enabled": False,
            "order": "reference_before_ea",
            "eigenvalue_policy": "truncate",
            "relative_eigen_floor": DEFAULT_RELATIVE_EIGEN_FLOOR,
            "relative_psd_tolerance": DEFAULT_RELATIVE_PSD_TOLERANCE,
            "covariance_estimator": DEFAULT_COVARIANCE_ESTIMATOR,
            "calibration": None,
        },
        "events": {
            "timebase": "relative_seconds",
            "marker_map": {},
            "late_marker_policy": "pending_next_flush",
        },
        "model_input": {
            "shape": [1, 1, len(channels), n_times],
            "num_classes": 2,
            "class_order": ["T1", "T2"],
        },
    }


def _validate_reference(raw: Any, channels: list[str]) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "reference 必須是物件", "reference")
    _require_keys(raw, {"type"}, {"type", "channels"}, "reference")
    ref_type = _string(raw["type"], "reference.type")
    if ref_type not in _ALLOWED_REFERENCE_TYPES:
        raise _error("INVALID_REFERENCE", f"不支援的 reference.type：{ref_type}", "reference.type")
    ref_channels = raw.get("channels", [])
    if not isinstance(ref_channels, list):
        raise _error("INVALID_CONTRACT", "reference.channels 必須是陣列", "reference.channels")
    normalized_channels: list[str] = []
    for index, item in enumerate(ref_channels):
        name = _string(item, f"reference.channels[{index}]")
        if name not in channels:
            raise _error("INVALID_CONTRACT", f"reference.channels 含未知通道：{name}", f"reference.channels[{index}]")
        normalized_channels.append(name)
    return {"type": ref_type, "channels": normalized_channels}


def _validate_filters(raw: Any, sampling_rate_hz: float) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        raise _error("INVALID_CONTRACT", "filters 必須是陣列", "filters")
    result: list[dict[str, Any]] = []
    nyquist = sampling_rate_hz / 2.0
    for index, item in enumerate(raw):
        prefix = f"filters[{index}]"
        if not isinstance(item, Mapping):
            raise _error("INVALID_FILTER", f"{prefix} 必須是物件", prefix)
        unknown = sorted(set(item.keys()) - _ALLOWED_FILTER_FIELDS)
        if unknown:
            raise _error("UNKNOWN_FIELD", f"{prefix} 含未知欄位：{unknown[0]}", f"{prefix}.{unknown[0]}")
        kind_raw = item.get("kind")
        kind = _string(kind_raw, f"{prefix}.kind") if isinstance(kind_raw, str) else ""
        if kind not in {"notch", "bandpass", "highpass", "lowpass"}:
            raise _error("INVALID_FILTER", f"{prefix}.kind 無效：{kind_raw}", f"{prefix}.kind")
        family_raw = item.get("family")
        family = _string(family_raw, f"{prefix}.family") if isinstance(family_raw, str) else ""
        phase_raw = item.get("phase")
        phase = _string(phase_raw, f"{prefix}.phase") if isinstance(phase_raw, str) else ""
        if family not in {"fir", "iir"}:
            raise _error("INVALID_FILTER", f"{prefix}.family 必須是 fir 或 iir", f"{prefix}.family")
        if phase not in {"zero_phase", "causal"}:
            raise _error("INVALID_FILTER", f"{prefix}.phase 必須是 zero_phase 或 causal", f"{prefix}.phase")
        if family == "fir" and phase != "zero_phase":
            raise _error("INVALID_FILTER", f"{prefix} FIR 僅支援 zero_phase", f"{prefix}.phase")
        if family == "iir" and phase != "causal":
            raise _error("INVALID_FILTER", f"{prefix} IIR 僅支援 causal", f"{prefix}.phase")
        normalized: dict[str, Any] = {"kind": kind, "family": family, "phase": phase}
        for key in ("stage", "design", "initial_state"):
            if key in item and item[key] is not None:
                normalized[key] = _string(item[key], f"{prefix}.{key}", code="INVALID_FILTER")
        if "padding" in item and item["padding"] is not None:
            padding = item["padding"]
            if isinstance(padding, bool):
                raise _error("INVALID_FILTER", f"{prefix}.padding 無效", f"{prefix}.padding")
            if isinstance(padding, (int, float)):
                padding_value = _finite(padding, f"{prefix}.padding", "INVALID_FILTER")
                if padding_value < 0:
                    raise _error("INVALID_FILTER", f"{prefix}.padding 不可為負", f"{prefix}.padding")
                normalized["padding"] = _round(padding_value, 6)
            elif isinstance(padding, str):
                normalized["padding"] = _string(padding, f"{prefix}.padding", code="INVALID_FILTER")
            else:
                raise _error("INVALID_FILTER", f"{prefix}.padding 必須是字串或非負數字", f"{prefix}.padding")
        for key in ("low_hz", "high_hz"):
            if key in item and item[key] is not None:
                value = _finite(item[key], f"{prefix}.{key}", "INVALID_FILTER")
                rounded_value = _round(value, 6)
                if rounded_value <= 0.0 or rounded_value >= nyquist:
                    raise _error("INVALID_FILTER", f"{prefix}.{key} 必須介於 0 與 Nyquist 之間", f"{prefix}.{key}")
                normalized[key] = rounded_value
        if "frequencies_hz" in item and item["frequencies_hz"] is not None:
            freqs = item["frequencies_hz"]
            if not isinstance(freqs, list) or not freqs:
                raise _error("INVALID_FILTER", f"{prefix}.frequencies_hz 必須是非空陣列", f"{prefix}.frequencies_hz")
            vals: list[float] = []
            for f_index, f_value in enumerate(freqs):
                value = _finite(f_value, f"{prefix}.frequencies_hz[{f_index}]", "INVALID_FILTER")
                rounded_value = _round(value, 6)
                if rounded_value <= 0.0 or rounded_value >= nyquist:
                    raise _error("INVALID_FILTER", f"{prefix}.frequencies_hz[{f_index}] 必須介於 0 與 Nyquist 之間", f"{prefix}.frequencies_hz[{f_index}]")
                vals.append(rounded_value)
            normalized["frequencies_hz"] = vals
        if "order" in item and item["order"] is not None:
            order = item["order"]
            if isinstance(order, bool) or not isinstance(order, int) or order < 1:
                raise _error("INVALID_FILTER", f"{prefix}.order 必須是正整數", f"{prefix}.order")
            normalized["order"] = order
        if "q" in item and item["q"] is not None:
            q = _finite(item["q"], f"{prefix}.q", "INVALID_FILTER")
            if q <= 0:
                raise _error("INVALID_FILTER", f"{prefix}.q 必須大於 0", f"{prefix}.q")
            normalized["q"] = _round(q, 3)
        if "warmup_sec" in item and item["warmup_sec"] is not None:
            warmup = _finite(item["warmup_sec"], f"{prefix}.warmup_sec", "INVALID_FILTER")
            if warmup < 0:
                raise _error("INVALID_FILTER", f"{prefix}.warmup_sec 不可為負", f"{prefix}.warmup_sec")
            normalized["warmup_sec"] = _round(warmup, 6)

        if kind == "bandpass" and ("low_hz" not in normalized or "high_hz" not in normalized):
            raise _error("INVALID_FILTER", f"{prefix} bandpass 需要 low_hz 與 high_hz", prefix)
        if kind == "highpass" and "low_hz" not in normalized:
            raise _error("INVALID_FILTER", f"{prefix} highpass 需要 low_hz", prefix)
        if kind == "lowpass" and "high_hz" not in normalized:
            raise _error("INVALID_FILTER", f"{prefix} lowpass 需要 high_hz", prefix)
        if "low_hz" in normalized and "high_hz" in normalized and normalized["low_hz"] >= normalized["high_hz"]:
            raise _error("INVALID_FILTER", f"{prefix}.low_hz 必須小於 high_hz", prefix)
        if kind == "notch" and not normalized.get("frequencies_hz"):
            raise _error("INVALID_FILTER", f"{prefix} notch 需要 frequencies_hz", prefix)
        result.append(normalized)
    return result


def _validate_resample(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "resample 必須是物件", "resample")
    _require_keys(raw, {"enabled"}, {"enabled", "target_hz"}, "resample")
    enabled = raw["enabled"]
    if not isinstance(enabled, bool):
        raise _error("INVALID_CONTRACT", "resample.enabled 必須是布林", "resample.enabled")
    target = raw.get("target_hz")
    if enabled:
        if target is None:
            raise _error("INVALID_CONTRACT", "resample.enabled=true 時需要 target_hz", "resample.target_hz")
        target_value = _round(_finite(target, "resample.target_hz"), 6)
        if target_value <= 0:
            raise _error("INVALID_CONTRACT", "resample.target_hz 必須大於 0", "resample.target_hz")
        return {"enabled": True, "target_hz": target_value}
    if target is not None:
        raise _error("INVALID_CONTRACT", "resample.enabled=false 時 target_hz 必須為 null", "resample.target_hz")
    return {"enabled": False, "target_hz": None}


def _validate_epoch(raw: Any, sampling_rate_hz: float) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_WINDOW", "epoch 必須是物件", "epoch")
    allowed = {"tmin_sec", "tmax_sec", "n_times", "endpoint_inclusive", "stride_sec", "baseline"}
    _require_keys(raw, {"tmin_sec", "tmax_sec", "n_times", "endpoint_inclusive"}, allowed, "epoch")
    tmin = _finite(raw["tmin_sec"], "epoch.tmin_sec", "INVALID_WINDOW")
    tmax = _finite(raw["tmax_sec"], "epoch.tmax_sec", "INVALID_WINDOW")
    if tmax <= tmin:
        raise _error("INVALID_WINDOW", "epoch.tmax_sec 必須大於 tmin_sec", "epoch.tmax_sec")
    inclusive = raw["endpoint_inclusive"]
    if not isinstance(inclusive, bool):
        raise _error("INVALID_WINDOW", "epoch.endpoint_inclusive 必須是布林", "epoch.endpoint_inclusive")
    if inclusive is not False:
        raise _error("INVALID_WINDOW", "新契約不支援 endpoint_inclusive=true（須使用半開區間）", "epoch.endpoint_inclusive")
    n_times = raw["n_times"]
    if isinstance(n_times, bool) or not isinstance(n_times, int) or n_times < 1:
        raise _error("INVALID_WINDOW", "epoch.n_times 必須是正整數", "epoch.n_times")
    product = (tmax - tmin) * sampling_rate_hz
    rounded_product = round(product)
    if abs(product - rounded_product) > 1e-6 or n_times != int(rounded_product):
        raise _error(
            "INVALID_WINDOW",
            "epoch.n_times 必須等於 (tmax_sec - tmin_sec) * sampling_rate_hz 的整數樣本數",
            "epoch.n_times",
        )
    stride = raw.get("stride_sec", 0.0)
    stride_value = _finite(stride, "epoch.stride_sec", "INVALID_WINDOW")
    if stride_value < 0:
        raise _error("INVALID_WINDOW", "epoch.stride_sec 不可為負", "epoch.stride_sec")
    baseline = raw.get("baseline")
    if baseline is not None:
        baseline = _finite(baseline, "epoch.baseline", "INVALID_WINDOW")
    return {
        "tmin_sec": _round(tmin, 6),
        "tmax_sec": _round(tmax, 6),
        "n_times": n_times,
        "endpoint_inclusive": False,
        "stride_sec": _round(stride_value, 6),
        "baseline": baseline,
    }


def _validate_pipeline_steps(raw: Any, spatial_order: str) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or not raw:
        raise _error("INVALID_CONTRACT", "pipeline_steps 必須是非空陣列", "pipeline_steps")
    steps: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for index, item in enumerate(raw):
        prefix = f"pipeline_steps[{index}]"
        if not isinstance(item, Mapping):
            raise _error("INVALID_CONTRACT", f"{prefix} 必須是物件", prefix)
        _require_keys(item, {"id", "op", "op_version"}, {"id", "op", "op_version"}, prefix)
        step_id = _string(item["id"], f"{prefix}.id")
        if step_id in seen_ids:
            raise _error("INVALID_CONTRACT", f"pipeline_steps 含重複 id：{step_id}", f"{prefix}.id")
        seen_ids.add(step_id)
        op = _string(item["op"], f"{prefix}.op")
        if op not in _ALLOWED_OPS:
            raise _error("UNSUPPORTED_OPERATOR", f"{prefix}.op 不支援：{op}", f"{prefix}.op")
        op_version = _string(item["op_version"], f"{prefix}.op_version")
        if op_version != "1":
            raise _error("UNSUPPORTED_OPERATOR_VERSION", f"{prefix}.op_version 不支援：{op_version}", f"{prefix}.op_version")
        steps.append({"id": step_id, "op": op, "op_version": op_version})

    ops = [step["op"] for step in steps]
    filter_indices = [i for i, op in enumerate(ops) if op == "filter"]
    resample_indices = [i for i, op in enumerate(ops) if op == "resample"]
    if filter_indices and resample_indices and max(filter_indices) > min(resample_indices):
        raise _error("INVALID_STEP_ORDER", "filter 必須在 resample 之前", "pipeline_steps")
    epoch_indices = [i for i, op in enumerate(ops) if op == "epoch"]
    norm_indices = [i for i, op in enumerate(ops) if op == "normalization"]
    if epoch_indices and norm_indices and max(epoch_indices) > min(norm_indices):
        raise _error("INVALID_STEP_ORDER", "epoch 必須在 normalization 之前", "pipeline_steps")
    ref_indices = [i for i, op in enumerate(ops) if op == "reference"]
    ea_indices = [i for i, op in enumerate(ops) if op == "ea"]
    if ref_indices and ea_indices:
        if spatial_order == "reference_before_ea" and min(ea_indices) < max(ref_indices):
            raise _error("INVALID_STEP_ORDER", "reference 必須在 EA 之前", "pipeline_steps")
        if spatial_order == "ea_before_reference_experimental" and min(ref_indices) < max(ea_indices):
            raise _error("INVALID_STEP_ORDER", "experimental EA 必須在 reference 之前", "pipeline_steps")
    return steps


def _validate_normalization(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "normalization 必須是物件", "normalization")
    _require_keys(raw, {"profile"}, {"profile", "fit_scope", "stats_sha256"}, "normalization")
    profile = _string(raw["profile"], "normalization.profile")
    if profile not in _ALLOWED_NORMALIZATION_PROFILES:
        raise _error("INVALID_CONTRACT", f"不支援的 normalization.profile：{profile}", "normalization.profile")
    fit_scope = raw.get("fit_scope")
    stats_sha = raw.get("stats_sha256")
    if profile in {"frozen_train_zscore", "robust_scaler"}:
        if fit_scope != "train_only":
            raise _error("INVALID_CONTRACT", "frozen／robust 統計的 fit_scope 必須是 train_only", "normalization.fit_scope")
        if not isinstance(stats_sha, str) or not _SHA256_RE.match(stats_sha):
            raise _error("INVALID_CONTRACT", "需要 64 位小寫 hex 的 stats_sha256", "normalization.stats_sha256")
    else:
        if fit_scope is None:
            fit_scope = "not_applicable"
        fit_scope = _string(fit_scope, "normalization.fit_scope")
        if stats_sha is not None:
            if not isinstance(stats_sha, str) or not _SHA256_RE.match(stats_sha):
                raise _error("INVALID_CONTRACT", "stats_sha256 必須是 64 位小寫 hex 或 null", "normalization.stats_sha256")
    return {"profile": profile, "fit_scope": fit_scope, "stats_sha256": stats_sha}


def _validate_spatial_alignment(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "spatial_alignment 必須是物件", "spatial_alignment")
    allowed = {
        "enabled",
        "order",
        "eigenvalue_policy",
        "relative_eigen_floor",
        "relative_psd_tolerance",
        "covariance_estimator",
        "calibration",
    }
    _require_keys(raw, {"enabled"}, allowed, "spatial_alignment")
    enabled = raw["enabled"]
    if not isinstance(enabled, bool):
        raise _error("INVALID_CONTRACT", "spatial_alignment.enabled 必須是布林", "spatial_alignment.enabled")
    if "order" not in raw or "eigenvalue_policy" not in raw:
        raise _error("EA_POLICY_REQUIRED", "spatial_alignment 需要明確的 order 與 eigenvalue_policy", "spatial_alignment")
    order = _string(raw["order"], "spatial_alignment.order")
    if order not in _ALLOWED_EA_ORDER:
        raise _error("EA_POLICY_REQUIRED", f"不支援的 spatial_alignment.order：{order}", "spatial_alignment.order")
    policy = _string(raw["eigenvalue_policy"], "spatial_alignment.eigenvalue_policy")
    if policy not in _ALLOWED_EIGENVALUE_POLICIES:
        raise _error("EA_POLICY_REQUIRED", f"不支援的 eigenvalue_policy：{policy}", "spatial_alignment.eigenvalue_policy")
    relative_floor = _finite(raw.get("relative_eigen_floor", DEFAULT_RELATIVE_EIGEN_FLOOR), "spatial_alignment.relative_eigen_floor")
    relative_floor = _round(relative_floor, 12)
    if not (0.0 < relative_floor <= 1.0):
        raise _error("INVALID_CONTRACT", "relative_eigen_floor 必須介於 0 與 1", "spatial_alignment.relative_eigen_floor")
    psd_tol = _finite(raw.get("relative_psd_tolerance", DEFAULT_RELATIVE_PSD_TOLERANCE), "spatial_alignment.relative_psd_tolerance")
    psd_tol = _round(psd_tol, 12)
    if not (0.0 <= psd_tol <= 1.0):
        raise _error("INVALID_CONTRACT", "relative_psd_tolerance 必須介於 0 與 1", "spatial_alignment.relative_psd_tolerance")
    estimator = raw.get("covariance_estimator", DEFAULT_COVARIANCE_ESTIMATOR)
    estimator = _string(estimator, "spatial_alignment.covariance_estimator")
    if estimator != DEFAULT_COVARIANCE_ESTIMATOR:
        raise _error("INVALID_CONTRACT", f"不支援的 covariance_estimator：{estimator}", "spatial_alignment.covariance_estimator")
    calibration = raw.get("calibration")
    normalized_calibration: dict[str, Any] | None = None
    if calibration is not None:
        if not isinstance(calibration, Mapping):
            raise _error("INVALID_CONTRACT", "spatial_alignment.calibration 必須是物件或 null", "spatial_alignment.calibration")
        cal_allowed = {"calibration_source", "calibration_sha256", "rbar_sha256", "rbar_dtype", "rbar_frozen"}
        _require_keys(calibration, cal_allowed, cal_allowed, "spatial_alignment.calibration")
        source = calibration["calibration_source"]
        if not isinstance(source, Mapping) or not source:
            raise _error("EA_INVALID_CALIBRATION_SOURCE", "calibration_source 必須是非空物件", "spatial_alignment.calibration.calibration_source")
        if calibration["rbar_dtype"] != "float64":
            raise _error("INVALID_CONTRACT", "rbar_dtype 必須是 float64", "spatial_alignment.calibration.rbar_dtype")
        if calibration["rbar_frozen"] is not True:
            raise _error("INVALID_CONTRACT", "rbar_frozen 必須是 true", "spatial_alignment.calibration.rbar_frozen")
        for key in ("calibration_sha256", "rbar_sha256"):
            value = calibration[key]
            if not isinstance(value, str) or not _SHA256_RE.match(value):
                raise _error("INVALID_CONTRACT", f"{key} 必須是 64 位小寫 hex", f"spatial_alignment.calibration.{key}")
        normalized_calibration = {
            "calibration_source": _normalize_value(dict(source), "spatial_alignment.calibration.calibration_source"),
            "calibration_sha256": calibration["calibration_sha256"],
            "rbar_sha256": calibration["rbar_sha256"],
            "rbar_dtype": "float64",
            "rbar_frozen": True,
        }
    return {
        "enabled": enabled,
        "order": order,
        "eigenvalue_policy": policy,
        "relative_eigen_floor": relative_floor,
        "relative_psd_tolerance": psd_tol,
        "covariance_estimator": estimator,
        "calibration": normalized_calibration,
    }


def _validate_events(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "events 必須是物件", "events")
    allowed = {"timebase", "marker_map", "late_marker_policy"}
    _require_keys(raw, {"timebase", "late_marker_policy"}, allowed, "events")
    timebase = _string(raw["timebase"], "events.timebase")
    late_policy = _string(raw["late_marker_policy"], "events.late_marker_policy")
    if late_policy not in _ALLOWED_LATE_MARKER_POLICIES:
        raise _error("INVALID_CONTRACT", f"不支援的 late_marker_policy：{late_policy}", "events.late_marker_policy")
    marker_map = raw.get("marker_map", {})
    if not isinstance(marker_map, Mapping):
        raise _error("INVALID_CONTRACT", "events.marker_map 必須是物件", "events.marker_map")
    normalized_map: dict[str, Any] = {}
    for key, value in marker_map.items():
        if not isinstance(key, str):
            raise _error("INVALID_CONTRACT", "events.marker_map 的 key 必須是字串", "events.marker_map")
        normalized_map[_nfc(key)] = _normalize_value(value, f"events.marker_map.{key}")
    return {"timebase": timebase, "marker_map": normalized_map, "late_marker_policy": late_policy}


def _validate_model_input(raw: Any, channel_count: int, n_times: int) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "model_input 必須是物件", "model_input")
    allowed = {"shape", "num_classes", "class_order"}
    _require_keys(raw, allowed, allowed, "model_input")
    shape = raw["shape"]
    if not isinstance(shape, list) or len(shape) != 4 or not all(isinstance(v, int) and not isinstance(v, bool) for v in shape):
        raise _error("INVALID_CONTRACT", "model_input.shape 必須是 4 個整數", "model_input.shape")
    expected_shape = [1, 1, channel_count, n_times]
    if shape != expected_shape:
        raise _error("INVALID_CONTRACT", f"model_input.shape 必須是 {expected_shape}", "model_input.shape")
    num_classes = raw["num_classes"]
    if isinstance(num_classes, bool) or not isinstance(num_classes, int) or num_classes < 1:
        raise _error("INVALID_CONTRACT", "model_input.num_classes 必須是正整數", "model_input.num_classes")
    class_order = raw["class_order"]
    if not isinstance(class_order, list) or len(class_order) != num_classes:
        raise _error("INVALID_CONTRACT", "model_input.class_order 長度必須等於 num_classes", "model_input.class_order")
    names: list[str] = []
    for index, item in enumerate(class_order):
        name = _string(item, f"model_input.class_order[{index}]")
        if name in names:
            raise _error("INVALID_CONTRACT", "model_input.class_order 不可重複", "model_input.class_order")
        names.append(name)
    return {"shape": expected_shape, "num_classes": num_classes, "class_order": names}


def validate_contract(raw: Any) -> dict[str, Any]:
    """Validate and return a normalized copy of a v1 PreprocessingContract."""
    if isinstance(raw, (str, bytes)):
        raw = parse_json_strict(raw)
    if not isinstance(raw, Mapping):
        raise _error("INVALID_CONTRACT", "contract 必須是物件")
    normalized_input = _normalize_value(dict(raw), "contract")
    unknown = sorted(set(normalized_input.keys()) - _TOP_LEVEL_FIELDS)
    if unknown:
        raise _error("UNKNOWN_FIELD", f"contract 含未知欄位：{unknown[0]}", unknown[0])
    missing = sorted(_TOP_LEVEL_FIELDS - set(normalized_input.keys()))
    if missing:
        raise _error("INVALID_CONTRACT", f"contract 缺少必要欄位：{missing[0]}", missing[0])

    schema_version = normalized_input["schema_version"]
    if isinstance(schema_version, bool) or not isinstance(schema_version, int) or schema_version != SCHEMA_VERSION:
        raise _error("UNSUPPORTED_CONTRACT_VERSION", f"不支援的 schema_version：{schema_version}", "schema_version")
    contract_version = _string(normalized_input["contract_version"], "contract_version")
    if not contract_version:
        raise _error("INVALID_CONTRACT", "contract_version 不可為空", "contract_version")

    unit = _string(normalized_input["unit"], "unit")
    if unit != CONTRACT_UNIT:
        raise _error("UNIT_MISMATCH", f"契約標準單位必須是 {CONTRACT_UNIT}", "unit")
    source_unit = _string(normalized_input["source_unit"], "source_unit")
    if source_unit not in {"V", "uV"}:
        raise _error("UNIT_MISMATCH", "source_unit 必須是 V 或 uV", "source_unit")
    factor = _finite(normalized_input["conversion_factor"], "conversion_factor")
    expected_factor = 1_000_000.0 if source_unit == "V" else 1.0
    if not math.isclose(factor, expected_factor, rel_tol=0.0, abs_tol=1e-9):
        raise _error("UNIT_MISMATCH", f"{source_unit}→uV 的 conversion_factor 必須是 {expected_factor}", "conversion_factor")

    sampling_rate = _finite(normalized_input["sampling_rate_hz"], "sampling_rate_hz")
    sampling_rate = _round(sampling_rate, 6)
    if sampling_rate <= 0:
        raise _error("INVALID_CONTRACT", "sampling_rate_hz 必須大於 0", "sampling_rate_hz")

    channel_names_raw = normalized_input["channel_names"]
    if not isinstance(channel_names_raw, list) or not channel_names_raw:
        raise _error("INVALID_CONTRACT", "channel_names 必須是非空陣列", "channel_names")
    channel_names: list[str] = []
    for index, item in enumerate(channel_names_raw):
        name = _string(item, f"channel_names[{index}]")
        if name in channel_names:
            raise _error("INVALID_CONTRACT", f"channel_names 不可重複：{name}", f"channel_names[{index}]")
        channel_names.append(name)
    channel_count = normalized_input["channel_count"]
    if isinstance(channel_count, bool) or not isinstance(channel_count, int) or channel_count != len(channel_names):
        raise _error("INVALID_CONTRACT", "channel_count 必須等於 channel_names 長度", "channel_count")
    channel_types_raw = normalized_input["channel_types"]
    if not isinstance(channel_types_raw, list) or len(channel_types_raw) != channel_count:
        raise _error("INVALID_CONTRACT", "channel_types 長度必須等於 channel_count", "channel_types")
    channel_types = [_string(item, f"channel_types[{index}]") for index, item in enumerate(channel_types_raw)]

    reference = _validate_reference(normalized_input["reference"], channel_names)
    filters = _validate_filters(normalized_input["filters"], sampling_rate)
    resample = _validate_resample(normalized_input["resample"])
    epoch = _validate_epoch(normalized_input["epoch"], sampling_rate)
    spatial = _validate_spatial_alignment(normalized_input["spatial_alignment"])
    pipeline_steps = _validate_pipeline_steps(normalized_input["pipeline_steps"], spatial["order"])
    normalization = _validate_normalization(normalized_input["normalization"])
    events = _validate_events(normalized_input["events"])
    model_input = _validate_model_input(normalized_input["model_input"], channel_count, epoch["n_times"])

    return {
        "schema_version": SCHEMA_VERSION,
        "contract_version": contract_version,
        "unit": CONTRACT_UNIT,
        "source_unit": source_unit,
        "conversion_factor": expected_factor,
        "sampling_rate_hz": sampling_rate,
        "channel_names": channel_names,
        "channel_count": channel_count,
        "channel_types": channel_types,
        "reference": reference,
        "filters": filters,
        "resample": resample,
        "epoch": epoch,
        "pipeline_steps": pipeline_steps,
        "normalization": normalization,
        "spatial_alignment": spatial,
        "events": events,
        "model_input": model_input,
    }


def canonical_contract_json(raw: Any) -> str:
    return canonical_dumps(validate_contract(raw))


def contract_sha256(raw: Any) -> str:
    return hashlib.sha256(canonical_contract_json(raw).encode("utf-8")).hexdigest()


def ensure_contracts_match(contract_a: Any, contract_b: Any) -> dict[str, Any]:
    normalized_a = validate_contract(contract_a)
    normalized_b = validate_contract(contract_b)
    hash_a = contract_sha256(normalized_a)
    hash_b = contract_sha256(normalized_b)
    if hash_a != hash_b:
        raise _error(
            "CONTRACT_MISMATCH",
            "兩個 PreprocessingContract 不一致",
            contract_a=hash_a,
            contract_b=hash_b,
        )
    return normalized_a


def contracts_numerically_parity_compatible(contract_a: Any, contract_b: Any) -> bool:
    """Only identical contracts are numerically parity-compatible."""
    try:
        normalized_a = validate_contract(contract_a)
        normalized_b = validate_contract(contract_b)
    except PreprocessingContractError:
        return False
    return contract_sha256(normalized_a) == contract_sha256(normalized_b)


def convert_to_microvolts(data: Any, source_unit: str) -> Any:
    import numpy as np

    if source_unit == "V":
        factor = 1_000_000.0
    elif source_unit == "uV":
        factor = 1.0
    else:
        raise _error("UNIT_MISMATCH", "source_unit 必須是 V 或 uV")
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("INVALID_CONTRACT", f"無法轉換單位：{exc}") from exc
    if not np.all(np.isfinite(array)):
        raise _error("NON_FINITE_NUMBER", "資料含非有限數值")
    return array * factor


def mne_epoch_to_half_open(data: Any, contract: Any) -> Any:
    import numpy as np

    normalized = validate_contract(contract)
    expected = normalized["epoch"]["n_times"]
    array = np.asarray(data, dtype=np.float64)
    if array.ndim == 0:
        raise _error("WINDOW_LENGTH_MISMATCH", "資料必須有時間維度")
    length = int(array.shape[-1])
    if length == expected + 1:
        return array[..., :expected].copy()
    if length == expected:
        return array.copy()
    raise _error(
        "WINDOW_LENGTH_MISMATCH",
        f"視窗長度不符：預期 MNE 端點格式 {expected + 1} 或半開格式 {expected}，實際 {length}",
        expected_n_times=expected,
        actual_n_times=length,
    )


def slice_half_open_window(data: Any, contract: Any, start_sample: int) -> Any:
    import numpy as np

    normalized = validate_contract(contract)
    if isinstance(start_sample, bool) or not isinstance(start_sample, int) or start_sample < 0:
        raise _error("WINDOW_OUT_OF_RANGE", "start_sample 必須是非負整數")
    array = np.asarray(data, dtype=np.float64)
    if array.ndim == 0:
        raise _error("WINDOW_OUT_OF_RANGE", "資料必須有時間維度")
    n_times = normalized["epoch"]["n_times"]
    total = int(array.shape[-1])
    end = start_sample + n_times
    if end > total:
        raise _error(
            "WINDOW_OUT_OF_RANGE",
            f"視窗超出資料範圍：{start_sample}:{end} > {total}",
            start_sample=start_sample,
            n_times=n_times,
            total_samples=total,
        )
    return array[..., start_sample:end].copy()
