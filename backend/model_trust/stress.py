"""Raw-first A1 frequency stress preprocessing (skip contract bandpass, keep 60 Hz notch)."""

from __future__ import annotations

import copy
import hashlib
from fractions import Fraction
from pathlib import Path
from typing import Any, Mapping

import numpy as np
from scipy.signal import resample_poly

from backend.preprocessing_contract import (
    PreprocessingContractError,
    apply_reference,
    contract_sha256,
    design_causal_sos,
    filter_full_stream_causal,
    slice_half_open_window,
    validate_contract,
)

from .errors import ModelTrustError
from .policy import (
    STRESS_HIGH_BRANCH,
    STRESS_HIGH_CUTOFF_HZ,
    STRESS_LOW_BRANCH,
    STRESS_LOW_CUTOFF_HZ,
    STRESS_NOTCH_HZ,
    STRESS_NOTCH_Q,
)


def _error(code: str, message: str, **details: Any) -> ModelTrustError:
    return ModelTrustError(code, message, details)


def build_stress_filter_plan(contract: Mapping[str, Any], branch: str) -> dict[str, Any]:
    if branch not in {STRESS_HIGH_BRANCH, STRESS_LOW_BRANCH}:
        raise _error("INVALID_STRESS_BRANCH", f"不支援的壓力測試分支：{branch}")
    normalized = validate_contract(contract)
    skipped: list[dict[str, Any]] = []
    contract_notches: list[dict[str, Any]] = []
    for item in normalized["filters"]:
        if item["kind"] in {"bandpass", "highpass", "lowpass"}:
            skipped.append(copy.deepcopy(item))
        elif item["kind"] == "notch":
            contract_notches.append(copy.deepcopy(item))
    if branch == STRESS_HIGH_BRANCH:
        notch_frequencies = [STRESS_NOTCH_HZ]
        for item in contract_notches:
            for frequency in item.get("frequencies_hz") or []:
                if abs(float(frequency) - STRESS_NOTCH_HZ) > 1e-6 and float(frequency) not in notch_frequencies:
                    notch_frequencies.append(float(frequency))
        notch = {
            "frequencies_hz": notch_frequencies,
            "q": STRESS_NOTCH_Q,
            "retained": True,
            "position": "before_highpass",
        }
        applied = [
            {
                "kind": "notch",
                "family": "iir",
                "phase": "causal",
                "frequencies_hz": notch_frequencies,
                "q": STRESS_NOTCH_Q,
            },
            {
                "kind": "highpass",
                "family": "iir",
                "phase": "causal",
                "low_hz": STRESS_HIGH_CUTOFF_HZ,
                "order": 4,
            },
        ]
    else:
        notch = {"frequencies_hz": [], "q": None, "retained": False, "position": None}
        applied = [
            {
                "kind": "lowpass",
                "family": "iir",
                "phase": "causal",
                "high_hz": STRESS_LOW_CUTOFF_HZ,
                "order": 4,
            }
        ]
        for item in contract_notches:
            applied.insert(0, copy.deepcopy(item))
            notch["frequencies_hz"] = list(notch["frequencies_hz"]) + list(item.get("frequencies_hz") or [])
            notch["q"] = item.get("q")
            notch["retained"] = True
    return {
        "branch": branch,
        "skipped_steps": skipped,
        "applied_filters": applied,
        "notch": notch,
    }


def _read_raw_array(source: Any, contract: Mapping[str, Any]) -> tuple[np.ndarray, float, str, str]:
    if isinstance(source, (str, Path)):
        path = Path(source)
        if not path.is_file() or path.is_symlink():
            raise _error("RAW_NOT_FOUND", "找不到 raw EEG 檔案", component="raw")
        try:
            raw_bytes = path.read_bytes()
            raw_sha256 = hashlib.sha256(raw_bytes).hexdigest()
        except OSError as exc:
            raise _error("RAW_UNREADABLE", f"無法讀取 raw EEG：{type(exc).__name__}") from exc
        try:
            import mne

            mne.set_log_level("ERROR")
            suffix = path.suffix.lower()
            if suffix == ".edf":
                raw = mne.io.read_raw_edf(str(path), preload=True, verbose="ERROR")
            elif suffix == ".bdf":
                raw = mne.io.read_raw_bdf(str(path), preload=True, verbose="ERROR")
            elif suffix == ".fif":
                raw = mne.io.read_raw_fif(str(path), preload=True, verbose="ERROR")
            else:
                raise _error("UNSUPPORTED_FORMAT", f"不支援的 raw 格式：{suffix}")
            sfreq = float(raw.info["sfreq"])
            data = np.asarray(raw.get_data(), dtype=np.float64) * 1_000_000.0
        except ModelTrustError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _error("RAW_UNREADABLE", f"無法解析 raw EEG：{type(exc).__name__}") from exc
        if not np.all(np.isfinite(data)):
            raise _error("RAW_INVALID", "raw EEG 含非有限數值")
        return data, sfreq, raw_sha256, "file"
    try:
        array = np.asarray(source, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("RAW_INVALID", f"raw 資料無法轉為 float64：{exc}") from exc
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 1:
        raise _error("RAW_INVALID", "raw 資料形狀必須是 (channels, samples)")
    if not np.all(np.isfinite(array)):
        raise _error("RAW_INVALID", "raw 資料含非有限數值")
    raw_sha256 = hashlib.sha256(np.ascontiguousarray(array, dtype=np.float64).tobytes()).hexdigest()
    return array, float(contract["sampling_rate_hz"]), raw_sha256, "array"


def apply_stress_preprocessing(
    raw_source: Any,
    contract: Mapping[str, Any],
    branch: str,
    *,
    normalization_stats: Mapping[str, Any] | None = None,
    source_sfreq: float | None = None,
) -> dict[str, Any]:
    normalized = validate_contract(contract)
    plan = build_stress_filter_plan(normalized, branch)
    data, raw_sfreq, raw_sha256, raw_source_kind = _read_raw_array(raw_source, normalized)
    if source_sfreq is not None:
        if isinstance(source_sfreq, bool) or not isinstance(source_sfreq, (int, float)) or float(source_sfreq) <= 0:
            raise _error("RAW_INVALID", "source_sfreq 必須是正數")
        raw_sfreq = float(source_sfreq)
    sfreq = float(raw_sfreq)
    applied_steps: list[str] = ["filter"]
    try:
        for applied_filter in plan["applied_filters"]:
            kind = applied_filter["kind"]
            if kind == "notch":
                for frequency in applied_filter["frequencies_hz"]:
                    sos = design_causal_sos(
                        sfreq,
                        notch_hz=float(frequency),
                        notch_q=float(applied_filter.get("q", STRESS_NOTCH_Q)),
                    )
                    data = filter_full_stream_causal(sos, data)
            elif kind == "highpass":
                sos = design_causal_sos(
                    sfreq,
                    low_hz=float(applied_filter["low_hz"]),
                    order=int(applied_filter.get("order", 4)),
                )
                data = filter_full_stream_causal(sos, data)
            elif kind == "lowpass":
                sos = design_causal_sos(
                    sfreq,
                    high_hz=float(applied_filter["high_hz"]),
                    order=int(applied_filter.get("order", 4)),
                )
                data = filter_full_stream_causal(sos, data)
        if normalized["reference"]["type"] == "average_reference":
            data = apply_reference(data, normalized)
            applied_steps.append("reference")
        resample_cfg = normalized["resample"]
        if resample_cfg["enabled"] and resample_cfg["target_hz"] is not None:
            target = float(resample_cfg["target_hz"])
            if abs(target - sfreq) > 1e-9:
                fraction = Fraction(target / sfreq).limit_denominator(1000)
                data = resample_poly(data, fraction.numerator, fraction.denominator, axis=-1)
                sfreq = target
                applied_steps.append("resample")
        epoch_start = int(round(float(normalized["epoch"]["tmin_sec"]) * sfreq))
        data = slice_half_open_window(data, normalized, epoch_start)
        applied_steps.append("epoch")
        profile = normalized["normalization"]["profile"]
        if profile == "per_trial_zscore":
            mean = data.mean(axis=-1, keepdims=True)
            std = data.std(axis=-1, keepdims=True)
            std = np.where(std < 1e-12, 1.0, std)
            data = (data - mean) / std
            applied_steps.append("normalization")
        elif profile in {"frozen_train_zscore", "robust_scaler"}:
            if not isinstance(normalization_stats, Mapping):
                raise _error("STATS_REQUIRED", "此 normalization profile 需要凍結統計 normalization_stats")
            if profile == "frozen_train_zscore":
                means_raw = normalization_stats.get("channel_means")
                stds_raw = normalization_stats.get("channel_stds")
            else:
                means_raw = normalization_stats.get("channel_medians")
                stds_raw = normalization_stats.get("channel_iqrs")
                if means_raw is None or stds_raw is None:
                    means_raw = normalization_stats.get("channel_means")
                    stds_raw = normalization_stats.get("channel_stds")
            try:
                means = np.asarray(means_raw, dtype=np.float64)
                stds = np.asarray(stds_raw, dtype=np.float64)
            except (TypeError, ValueError) as exc:
                raise _error("INVALID_NORMALIZATION_STATS", f"正規化統計無效：{exc}") from exc
            if means.shape != (data.shape[0],) or stds.shape != (data.shape[0],):
                raise _error("INVALID_NORMALIZATION_STATS", "正規化統計長度與通道數不符")
            if not (np.all(np.isfinite(means)) and np.all(np.isfinite(stds))):
                raise _error("INVALID_NORMALIZATION_STATS", "正規化統計含非有限數值")
            stds = np.where(np.abs(stds) < 1e-12, 1.0, stds)
            data = (data - means[:, None]) / stds[:, None]
            applied_steps.append("normalization")
    except PreprocessingContractError as exc:
        raise _error(exc.code, exc.message, **exc.details) from exc

    if not np.all(np.isfinite(data)):
        raise _error("STRESS_OUTPUT_INVALID", "壓力測試輸出含非有限數值")
    metadata = {
        "branch": branch,
        "raw_sha256": raw_sha256,
        "raw_source": raw_source_kind,
        "source_sfreq": raw_sfreq,
        "sampling_rate_hz": sfreq,
        "contract_sha256": contract_sha256(normalized),
        "skipped_steps": plan["skipped_steps"],
        "applied_filters": plan["applied_filters"],
        "notch": plan["notch"],
        "applied_steps": applied_steps,
        "output_shape": [int(data.shape[0]), int(data.shape[1])],
        "normalization_profile": normalized["normalization"]["profile"],
    }
    return {"data": np.asarray(data, dtype=np.float64), "metadata": metadata}
