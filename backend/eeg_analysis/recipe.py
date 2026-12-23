"""EegAnalysisRecipe schema, strict parsing, canonicalization and hashing.

This module is the single source of truth for recipe validation and
``recipe_sha256``. Electron main and renderer must never re-implement the
canonicalization or hashing.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
from typing import Any, Callable

from .errors import EegAnalysisError

RECIPE_SCHEMA_VERSION = 1
OPERATOR_CATALOG_VERSION = "eeg-analysis-foundation-1"
OPERATOR_CATALOG_VERSION_V2 = "eeg-analysis-foundation-2"
OPERATOR_CATALOG_VERSIONS = (OPERATOR_CATALOG_VERSION, OPERATOR_CATALOG_VERSION_V2)

# Reserved hook for future ordering constraints (e.g. bipolar reference
# followed by raw-electrode interpolation). Each rule receives the list of
# normalized step dicts and may raise EegAnalysisError.
StepOrderRule = Callable[[list[dict[str, Any]]], None]
STEP_ORDER_RULES: list[StepOrderRule] = []

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_RECIPE_FIELDS = {
    "schema_version",
    "operator_catalog_version",
    "input",
    "excluded_channels",
    "steps",
}
_INPUT_FIELDS = {"sha256", "format", "kind", "dataset_id", "dataset_version", "relative_path"}
_STEP_FIELDS = {"id", "op", "op_version", "params"}
_FILTER_FIELDS = {"high_pass_hz", "low_pass_hz", "notch_hz"}
_INPUT_KINDS = {"governance-dataset", "local-file"}

# Operator catalog: the only operators allowed in the foundation phase.
OPERATOR_CATALOG: dict[str, dict[str, Any]] = {
    "filter": {
        "versions": ("1",),
        "params": _FILTER_FIELDS,
    },
    "average_reference": {
        "versions": ("1",),
        "params": set(),
    },
}
OPERATOR_CATALOG_V2: dict[str, dict[str, Any]] = {
    **OPERATOR_CATALOG,
    "resample": {"versions": ("1",), "params": {"target_sfreq_hz"}},
    "reference": {"versions": ("1",), "params": {"type", "channels", "pairs"}},
    "interpolate_bads": {"versions": ("1",), "params": {"channels", "method"}},
    "wavelet_denoise": {"versions": ("1",), "params": {"level", "threshold"}},
    "regress_reference": {"versions": ("1",), "params": {"references"}},
}


def _validate_v2_params(op: str, raw: dict[str, Any], prefix: str, nyquist_hz: float | None) -> dict[str, Any]:
    allowed = OPERATOR_CATALOG_V2[op]["params"]
    unknown = sorted(set(raw.keys()) - allowed)
    if unknown:
        raise _error("UNKNOWN_FIELD", f"{prefix} 含未知欄位：{unknown[0]}", f"{prefix}.{unknown[0]}")
    if op == "filter":
        return _validate_filter_params(raw, prefix, nyquist_hz)
    if op == "average_reference":
        return {}
    if op == "resample":
        if "target_sfreq_hz" not in raw:
            raise _error("INVALID_PARAMS", f"{prefix}.target_sfreq_hz 為必要欄位", f"{prefix}.target_sfreq_hz")
        value = _require_finite_number(raw["target_sfreq_hz"], f"{prefix}.target_sfreq_hz")
        if value <= 0:
            raise _error("INVALID_PARAMS", f"{prefix}.target_sfreq_hz 必須大於 0", f"{prefix}.target_sfreq_hz")
        return {"target_sfreq_hz": value}
    if op == "reference":
        ref_type = _require_string(raw.get("type", "average"), f"{prefix}.type")
        if ref_type not in {"average", "channels", "bipolar"}:
            raise _error("INVALID_PARAMS", f"{prefix}.type 無效", f"{prefix}.type")
        channels = raw.get("channels", [])
        if not isinstance(channels, list) or not all(isinstance(item, str) and item.strip() for item in channels):
            raise _error("INVALID_PARAMS", f"{prefix}.channels 必須是字串陣列", f"{prefix}.channels")
        pairs = raw.get("pairs", [])
        if not isinstance(pairs, list):
            raise _error("INVALID_PARAMS", f"{prefix}.pairs 必須是陣列", f"{prefix}.pairs")
        normalized_pairs: list[list[str]] = []
        for index, pair in enumerate(pairs):
            if not isinstance(pair, (list, tuple)) or len(pair) != 2 or not all(isinstance(item, str) and item.strip() for item in pair):
                raise _error("INVALID_PARAMS", f"{prefix}.pairs[{index}] 必須是兩個通道名稱", f"{prefix}.pairs[{index}]")
            normalized_pairs.append([_nfc(pair[0]), _nfc(pair[1])])
        if ref_type == "bipolar" and not normalized_pairs:
            raise _error("INVALID_PARAMS", f"{prefix}.pairs bipolar 需要非空 pairs", f"{prefix}.pairs")
        return {"type": ref_type, "channels": [_nfc(item) for item in channels], "pairs": normalized_pairs}
    if op == "interpolate_bads":
        channels = raw.get("channels")
        if not isinstance(channels, list) or not channels or not all(isinstance(item, str) and item.strip() for item in channels):
            raise _error("INVALID_PARAMS", f"{prefix}.channels 必須是非空字串陣列", f"{prefix}.channels")
        method = _require_string(raw.get("method", "regression"), f"{prefix}.method")
        if method not in {"regression", "nearest_mean"}:
            raise _error("INVALID_PARAMS", f"{prefix}.method 無效", f"{prefix}.method")
        return {"channels": [_nfc(item) for item in channels], "method": method}
    if op == "wavelet_denoise":
        level = raw.get("level", 3)
        if isinstance(level, bool) or not isinstance(level, int) or not (1 <= level <= 16):
            raise _error("INVALID_PARAMS", f"{prefix}.level 必須是 1–16 整數", f"{prefix}.level")
        threshold = raw.get("threshold")
        if threshold is not None:
            threshold = _require_finite_number(threshold, f"{prefix}.threshold")
            if threshold < 0:
                raise _error("INVALID_PARAMS", f"{prefix}.threshold 不可為負", f"{prefix}.threshold")
        return {"level": level, "threshold": threshold}
    if op == "regress_reference":
        references = raw.get("references")
        if not isinstance(references, list) or not references or not all(isinstance(item, str) and item.strip() for item in references):
            raise _error("INVALID_PARAMS", f"{prefix}.references 必須是非空字串陣列", f"{prefix}.references")
        return {"references": [_nfc(item) for item in references]}
    raise _error("UNSUPPORTED_OPERATOR", f"不支援的 V2 operator：{op}", prefix)


def _nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def _reject_constant(token: str) -> Any:
    raise EegAnalysisError(
        "NON_FINITE_NUMBER",
        f"不允許非有限數值：{token}",
        {"value": token},
    )


def _pairs_no_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise EegAnalysisError(
                "DUPLICATE_KEY",
                f"JSON 物件含重複 key：{key}",
                {"key": key},
            )
        if not isinstance(key, str):
            raise EegAnalysisError("INVALID_JSON", "JSON key 必須是字串")
        result[key] = value
    return result


def parse_json_strict(text: str | bytes) -> Any:
    """Parse JSON rejecting duplicate keys and non-finite numbers."""
    if isinstance(text, bytes):
        try:
            text = text.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise EegAnalysisError("INVALID_JSON", "JSON 不是有效的 UTF-8") from exc
    if not isinstance(text, str):
        raise EegAnalysisError("INVALID_JSON", "JSON 輸入必須是字串或 bytes")
    try:
        return json.loads(
            text,
            object_pairs_hook=_pairs_no_duplicates,
            parse_constant=_reject_constant,
        )
    except EegAnalysisError:
        raise
    except json.JSONDecodeError as exc:
        raise EegAnalysisError("INVALID_JSON", f"JSON 格式無效：{exc.msg}") from exc


def _error(code: str, message: str, field: str | None = None, **extra: Any) -> EegAnalysisError:
    details: dict[str, Any] = {}
    if field is not None:
        details["field"] = field
    details.update(extra)
    return EegAnalysisError(code, message, details)


def _require_string(value: Any, field: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise _error("INVALID_RECIPE", f"{field} 必須是字串", field)
    normalized = _nfc(value)
    if not allow_empty and normalized.strip() == "":
        raise _error("INVALID_RECIPE", f"{field} 不可為空", field)
    return normalized


def _require_finite_number(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _error("INVALID_FILTER_PARAMS", f"{field} 必須是數字", field)
    number = float(value)
    if not math.isfinite(number):
        raise _error("NON_FINITE_NUMBER", f"{field} 不可為非有限數", field)
    if number == 0.0:
        number = 0.0  # normalize -0.0
    return number


def _normalize_number(value: Any) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise EegAnalysisError("NON_FINITE_NUMBER", "不允許非有限數值")
        return 0.0 if value == 0.0 else value
    return value


def _normalize_value(value: Any) -> Any:
    if isinstance(value, str):
        return _nfc(value)
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return _normalize_number(value)
    if isinstance(value, list):
        return [_normalize_value(item) for item in value]
    if isinstance(value, dict):
        normalized: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise EegAnalysisError("INVALID_RECIPE", "物件 key 必須是字串")
            nkey = _nfc(key)
            if nkey in normalized:
                raise EegAnalysisError("DUPLICATE_KEY", f"正規化後出現重複 key：{nkey}")
            normalized[nkey] = _normalize_value(item)
        return normalized
    raise EegAnalysisError("INVALID_RECIPE", f"不支援的 JSON 值型別：{type(value).__name__}")


def _validate_input(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise _error("INVALID_RECIPE", "input 必須是物件", "input")
    unknown = sorted(set(raw.keys()) - _INPUT_FIELDS)
    if unknown:
        raise _error("UNKNOWN_FIELD", f"input 含未知欄位：{unknown[0]}", f"input.{unknown[0]}")
    if "sha256" not in raw:
        raise _error("INVALID_RECIPE", "input.sha256 為必要欄位", "input.sha256")
    sha = raw["sha256"]
    if not isinstance(sha, str) or not _SHA256_RE.match(sha):
        raise _error("INVALID_INPUT_SHA256", "input.sha256 必須是 64 位小寫十六進位", "input.sha256")
    if "format" not in raw:
        raise _error("INVALID_RECIPE", "input.format 為必要欄位", "input.format")
    fmt = _require_string(raw["format"], "input.format")
    normalized: dict[str, Any] = {"sha256": sha, "format": fmt}
    if "kind" in raw and raw["kind"] is not None:
        kind = raw["kind"]
        if not isinstance(kind, str) or kind not in _INPUT_KINDS:
            raise _error("INVALID_RECIPE", "input.kind 無效", "input.kind")
        normalized["kind"] = kind
    for key in ("dataset_id", "dataset_version", "relative_path"):
        if key in raw and raw[key] is not None:
            normalized[key] = _require_string(raw[key], f"input.{key}")
    return normalized


def _validate_filter_params(raw: Any, field_prefix: str, nyquist_hz: float | None) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise _error("INVALID_FILTER_PARAMS", f"{field_prefix} 必須是物件", field_prefix)
    unknown = sorted(set(raw.keys()) - _FILTER_FIELDS)
    if unknown:
        raise _error(
            "UNKNOWN_FIELD",
            f"{field_prefix} 含未知欄位：{unknown[0]}",
            f"{field_prefix}.{unknown[0]}",
        )
    high_pass: float | None = None
    low_pass: float | None = None
    if raw.get("high_pass_hz") is not None:
        high_pass = _require_finite_number(raw["high_pass_hz"], f"{field_prefix}.high_pass_hz")
    if raw.get("low_pass_hz") is not None:
        low_pass = _require_finite_number(raw["low_pass_hz"], f"{field_prefix}.low_pass_hz")
    notch_raw = raw.get("notch_hz", [])
    if notch_raw is None:
        notch_raw = []
    if not isinstance(notch_raw, list):
        raise _error("INVALID_FILTER_PARAMS", f"{field_prefix}.notch_hz 必須是陣列", f"{field_prefix}.notch_hz")
    notch_values: list[float] = []
    for index, item in enumerate(notch_raw):
        notch_values.append(_require_finite_number(item, f"{field_prefix}.notch_hz[{index}]"))
    for value_label, value in (
        ("high_pass_hz", high_pass),
        ("low_pass_hz", low_pass),
    ):
        if value is not None and value <= 0:
            raise _error(
                "INVALID_FILTER_PARAMS",
                f"{field_prefix}.{value_label} 必須大於 0",
                f"{field_prefix}.{value_label}",
            )
    for index, value in enumerate(notch_values):
        if value <= 0:
            raise _error(
                "INVALID_FILTER_PARAMS",
                f"{field_prefix}.notch_hz[{index}] 必須大於 0",
                f"{field_prefix}.notch_hz[{index}]",
            )
    if len(set(notch_values)) != len(notch_values):
        raise _error(
            "INVALID_FILTER_PARAMS",
            f"{field_prefix}.notch_hz 不可有重複頻率",
            f"{field_prefix}.notch_hz",
        )
    if high_pass is not None and low_pass is not None and high_pass >= low_pass:
        raise _error(
            "INVALID_FILTER_PARAMS",
            f"{field_prefix} high_pass_hz 必須小於 low_pass_hz",
            f"{field_prefix}.high_pass_hz",
        )
    if high_pass is None and low_pass is None and not notch_values:
        raise _error(
            "INVALID_FILTER_PARAMS",
            f"{field_prefix} 至少需要一個有效頻率參數",
            field_prefix,
        )
    if nyquist_hz is not None and nyquist_hz > 0:
        if high_pass is not None and high_pass >= nyquist_hz:
            raise _error(
                "INVALID_FILTER_PARAMS",
                f"{field_prefix}.high_pass_hz 必須低於 Nyquist 頻率",
                f"{field_prefix}.high_pass_hz",
            )
        if low_pass is not None and low_pass >= nyquist_hz:
            raise _error(
                "INVALID_FILTER_PARAMS",
                f"{field_prefix}.low_pass_hz 必須低於 Nyquist 頻率",
                f"{field_prefix}.low_pass_hz",
            )
        for index, value in enumerate(notch_values):
            if value >= nyquist_hz:
                raise _error(
                    "INVALID_FILTER_PARAMS",
                    f"{field_prefix}.notch_hz[{index}] 必須低於 Nyquist 頻率",
                    f"{field_prefix}.notch_hz[{index}]",
                )
    notch_values.sort()
    return {
        "high_pass_hz": high_pass,
        "low_pass_hz": low_pass,
        "notch_hz": notch_values,
    }


def _validate_step(
    raw: Any,
    index: int,
    nyquist_hz: float | None,
    catalog_version: str = OPERATOR_CATALOG_VERSION,
) -> dict[str, Any]:
    prefix = f"steps[{index}]"
    if not isinstance(raw, dict):
        raise _error("INVALID_RECIPE", f"{prefix} 必須是物件", prefix)
    unknown = sorted(set(raw.keys()) - _STEP_FIELDS)
    if unknown:
        raise _error("UNKNOWN_FIELD", f"{prefix} 含未知欄位：{unknown[0]}", f"{prefix}.{unknown[0]}")
    if "id" not in raw:
        raise _error("INVALID_RECIPE", f"{prefix}.id 為必要欄位", f"{prefix}.id")
    step_id = _require_string(raw["id"], f"{prefix}.id")
    if "op" not in raw:
        raise _error("INVALID_RECIPE", f"{prefix}.op 為必要欄位", f"{prefix}.op")
    op = _require_string(raw["op"], f"{prefix}.op")
    catalog = OPERATOR_CATALOG_V2 if catalog_version == OPERATOR_CATALOG_VERSION_V2 else OPERATOR_CATALOG
    catalog_entry = catalog.get(op)
    if catalog_entry is None:
        raise _error("UNSUPPORTED_OPERATOR", f"不支援的分析 operator：{op}", f"{prefix}.op", op=op)
    if "op_version" not in raw:
        raise _error("INVALID_RECIPE", f"{prefix}.op_version 為必要欄位", f"{prefix}.op_version")
    op_version = raw["op_version"]
    if not isinstance(op_version, str):
        raise _error("INVALID_RECIPE", f"{prefix}.op_version 必須是字串", f"{prefix}.op_version")
    op_version = _nfc(op_version)
    if op_version not in catalog_entry["versions"]:
        raise _error(
            "UNSUPPORTED_OPERATOR_VERSION",
            f"不支援的 {op} 版本：{op_version}",
            f"{prefix}.op_version",
            op=op,
            op_version=op_version,
        )
    params_raw = raw.get("params", {})
    if params_raw is None:
        params_raw = {}
    if not isinstance(params_raw, dict):
        raise _error("INVALID_RECIPE", f"{prefix}.params 必須是物件", f"{prefix}.params")
    if catalog_version == OPERATOR_CATALOG_VERSION_V2:
        params = _validate_v2_params(op, params_raw, f"{prefix}.params", nyquist_hz)
    elif op == "filter":
        params = _validate_filter_params(params_raw, f"{prefix}.params", nyquist_hz)
    else:
        unknown_params = sorted(params_raw.keys())
        if unknown_params:
            raise _error(
                "UNKNOWN_FIELD",
                f"{prefix}.params 含未知欄位：{unknown_params[0]}",
                f"{prefix}.params.{unknown_params[0]}",
            )
        params = {}
    return {
        "id": step_id,
        "op": op,
        "op_version": op_version,
        "params": params,
    }


def run_step_order_rules(steps: list[dict[str, Any]]) -> None:
    """Reserved hook for future cross-step ordering constraints."""
    for rule in STEP_ORDER_RULES:
        rule(steps)


def validate_recipe(
    raw: Any,
    *,
    nyquist_hz: float | None = None,
    sfreq: float | None = None,
    channel_types: dict[str, str] | None = None,
    sample_rate_hz: float | None = None,
) -> dict[str, Any]:
    """Validate and return a normalized recipe dictionary.

    ``raw`` may be a JSON string/bytes or an already-parsed mapping. Strings are
    parsed strictly (duplicate keys and non-finite numbers rejected).
    """
    if isinstance(raw, (str, bytes, bytearray)):
        raw = parse_json_strict(bytes(raw) if isinstance(raw, bytearray) else raw)
    if not isinstance(raw, dict):
        raise _error("INVALID_RECIPE", "Recipe 必須是 JSON 物件", "")
    normalized = _normalize_value(raw)
    unknown = sorted(set(normalized.keys()) - _RECIPE_FIELDS)
    if unknown:
        raise _error("UNKNOWN_FIELD", f"Recipe 含未知欄位：{unknown[0]}", unknown[0])
    if "schema_version" not in normalized:
        raise _error("INVALID_RECIPE", "schema_version 為必要欄位", "schema_version")
    schema_version = normalized["schema_version"]
    if isinstance(schema_version, bool) or not isinstance(schema_version, int):
        raise _error("INVALID_RECIPE", "schema_version 必須是整數", "schema_version")
    if schema_version != RECIPE_SCHEMA_VERSION:
        raise _error(
            "UNSUPPORTED_RECIPE_VERSION",
            f"不支援的 Recipe schema 版本：{schema_version}",
            "schema_version",
        )
    if "operator_catalog_version" not in normalized:
        raise _error(
            "INVALID_RECIPE",
            "operator_catalog_version 為必要欄位",
            "operator_catalog_version",
        )
    catalog_version = _require_string(
        normalized["operator_catalog_version"], "operator_catalog_version"
    )
    if catalog_version not in OPERATOR_CATALOG_VERSIONS:
        raise _error(
            "UNSUPPORTED_OPERATOR_CATALOG_VERSION",
            f"不支援的 operator catalog 版本：{catalog_version}",
            "operator_catalog_version",
        )
    if "input" not in normalized:
        raise _error("INVALID_RECIPE", "input 為必要欄位", "input")
    input_norm = _validate_input(normalized["input"])

    excluded_raw = normalized.get("excluded_channels", [])
    if not isinstance(excluded_raw, list):
        raise _error(
            "INVALID_EXCLUDED_CHANNEL",
            "excluded_channels 必須是字串陣列",
            "excluded_channels",
        )
    excluded: list[str] = []
    for index, item in enumerate(excluded_raw):
        if not isinstance(item, str) or _nfc(item).strip() == "":
            raise _error(
                "INVALID_EXCLUDED_CHANNEL",
                f"excluded_channels[{index}] 必須是非空字串",
                f"excluded_channels[{index}]",
            )
        excluded.append(_nfc(item))
    # Validate channel existence/type when channel metadata is available.
    if channel_types is not None:
        for name in excluded:
            channel_type = channel_types.get(name)
            if channel_type is None:
                raise _error(
                    "INVALID_EXCLUDED_CHANNEL",
                    f"排除通道不存在：{name}",
                    "excluded_channels",
                    channel=name,
                )
            if str(channel_type).lower() != "eeg":
                raise _error(
                    "INVALID_EXCLUDED_CHANNEL",
                    f"排除通道不是 EEG 類型：{name}",
                    "excluded_channels",
                    channel=name,
                )
    excluded = sorted(set(excluded))

    if "steps" not in normalized:
        raise _error("INVALID_RECIPE", "steps 為必要欄位", "steps")
    steps_raw = normalized["steps"]
    if not isinstance(steps_raw, list) or len(steps_raw) == 0:
        raise _error("INVALID_RECIPE", "steps 必須是非空陣列", "steps")
    effective_nyquist = nyquist_hz
    if effective_nyquist is None:
        rate = sfreq if sfreq is not None else sample_rate_hz
        if rate is not None:
            effective_nyquist = float(rate) / 2.0
    steps: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for index, raw_step in enumerate(steps_raw):
        step = _validate_step(raw_step, index, effective_nyquist, catalog_version)
        if step["id"] in seen_ids:
            raise _error(
                "DUPLICATE_STEP_ID",
                f"step id 重複：{step['id']}",
                f"steps[{index}].id",
            )
        seen_ids.add(step["id"])
        steps.append(step)
    run_step_order_rules(steps)

    return {
        "schema_version": schema_version,
        "operator_catalog_version": catalog_version,
        "input": input_norm,
        "excluded_channels": excluded,
        "steps": steps,
    }


def canonicalize_recipe(
    raw: Any,
    *,
    nyquist_hz: float | None = None,
    sfreq: float | None = None,
    channel_types: dict[str, str] | None = None,
    sample_rate_hz: float | None = None,
) -> dict[str, Any]:
    return validate_recipe(
        raw,
        nyquist_hz=nyquist_hz,
        sfreq=sfreq,
        channel_types=channel_types,
        sample_rate_hz=sample_rate_hz,
    )


def canonical_dumps(value: Any) -> str:
    """Serialize a normalized value to canonical UTF-8 JSON text."""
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
        raise EegAnalysisError("INVALID_RECIPE", f"無法產生 canonical JSON：{exc}") from exc


def canonical_recipe_json(
    raw: Any,
    *,
    nyquist_hz: float | None = None,
    sfreq: float | None = None,
    channel_types: dict[str, str] | None = None,
    sample_rate_hz: float | None = None,
) -> str:
    recipe = canonicalize_recipe(
        raw,
        nyquist_hz=nyquist_hz,
        sfreq=sfreq,
        channel_types=channel_types,
        sample_rate_hz=sample_rate_hz,
    )
    return canonical_dumps(recipe)


def canonical_recipe_sha256(
    raw: Any,
    *,
    nyquist_hz: float | None = None,
    sfreq: float | None = None,
    channel_types: dict[str, str] | None = None,
    sample_rate_hz: float | None = None,
) -> str:
    canonical = canonical_recipe_json(
        raw,
        nyquist_hz=nyquist_hz,
        sfreq=sfreq,
        channel_types=channel_types,
        sample_rate_hz=sample_rate_hz,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def recipe_sha256(
    raw: Any,
    *,
    nyquist_hz: float | None = None,
    sfreq: float | None = None,
    channel_types: dict[str, str] | None = None,
    sample_rate_hz: float | None = None,
) -> str:
    """Canonical recipe SHA-256 (lowercase 64 hex)."""
    return canonical_recipe_sha256(
        raw,
        nyquist_hz=nyquist_hz,
        sfreq=sfreq,
        channel_types=channel_types,
        sample_rate_hz=sample_rate_hz,
    )


def canonical_recipe_document(raw: Any, **kwargs: Any) -> dict[str, Any]:
    """Return canonical recipe plus hash and canonical JSON text."""
    recipe = canonicalize_recipe(raw, **kwargs)
    canonical = canonical_dumps(recipe)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return {"recipe": recipe, "canonical_json": canonical, "recipe_sha256": digest}

# Common aliases for external callers.
canonical_json = canonical_recipe_json
canonical_sha256 = canonical_recipe_sha256
hash_recipe = recipe_sha256
