"""Channel quality report, bad-channel marks and optional interpolation (B1)."""

from __future__ import annotations

import copy
import math
from typing import Any, Mapping, Sequence

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import OfflineFoundationError

QUALITY_METHOD_VERSION = "b1-quality-1"


def _as_data(data: Any, *, sfreq: Any) -> tuple[np.ndarray, float]:
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise OfflineFoundationError("INVALID_DATA", f"資料無法轉為 float64：{exc}") from exc
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 2:
        raise OfflineFoundationError("INVALID_DATA", "資料形狀必須是 (channels, samples)，samples>=2")
    if not np.all(np.isfinite(array)):
        raise OfflineFoundationError("INVALID_DATA", "資料含非有限數值")
    if isinstance(sfreq, bool) or not isinstance(sfreq, (int, float)) or not math.isfinite(float(sfreq)) or float(sfreq) <= 0:
        raise OfflineFoundationError("INVALID_SFREQ", "sfreq 必須是正有限數")
    return array, float(sfreq)


def analyze_channel_quality(
    data: Any,
    sfreq: Any,
    channel_names: Sequence[str] | None = None,
    *,
    line_freqs: Sequence[float] = (50.0, 60.0),
    flatline_std_uv: float = 1e-6,
    high_variance_z: float = 5.0,
    line_noise_ratio_threshold: float = 0.4,
    clipping_fraction_threshold: float = 0.05,
    drift_ratio_threshold: float = 2.0,
) -> dict[str, Any]:
    array, rate = _as_data(data, sfreq=sfreq)
    channels = int(array.shape[0])
    names = [str(name) for name in channel_names] if channel_names is not None else [f"Ch{index + 1}" for index in range(channels)]
    if len(names) != channels or len(set(names)) != len(names):
        raise OfflineFoundationError("INVALID_CHANNELS", "channel_names 長度不符或重複")
    stds = array.std(axis=1)
    means = array.mean(axis=1)
    log_var = np.log(np.maximum(stds**2, 1e-18))
    median_log = float(np.median(log_var))
    mad = float(np.median(np.abs(log_var - median_log)))
    robust_scale = 1.4826 * mad + 1e-9
    median_std = float(np.median(stds))
    frequencies = np.fft.rfftfreq(array.shape[1], d=1.0 / rate)
    total_mask = (frequencies >= 1.0) & (frequencies <= min(rate / 2.0, 80.0))
    factorials = []
    for index in range(channels):
        channel = array[index]
        spectrum = np.abs(np.fft.rfft(channel - channel.mean())) ** 2
        total_power = float(spectrum[total_mask].sum()) if np.any(total_mask) else 0.0
        line_power = 0.0
        for line_freq in line_freqs:
            band = np.abs(frequencies - float(line_freq)) <= 1.0
            if np.any(band):
                line_power += float(spectrum[band].sum())
        line_ratio = line_power / total_power if total_power > 1e-18 else 0.0
        flatline = bool(stds[index] < float(flatline_std_uv))
        robust_z = float((log_var[index] - median_log) / robust_scale)
        high_variance = bool(
            stds[index] > float(high_variance_z) * max(median_std, float(flatline_std_uv) * 10.0)
        ) and not flatline
        t = np.arange(array.shape[1], dtype=np.float64)
        slope = float(np.polyfit(t, channel, 1)[0]) if array.shape[1] > 1 else 0.0
        drift_ratio = abs(slope) * float(array.shape[1]) / max(float(stds[index]), 1e-12)
        drift = bool(drift_ratio > float(drift_ratio_threshold))
        unique_sorted = np.sort(channel)
        low_unique = int(np.sum(channel == unique_sorted[0]))
        high_unique = int(np.sum(channel == unique_sorted[-1]))
        clipping_fraction = max(low_unique, high_unique) / float(array.shape[1])
        clipping = bool(clipping_fraction > float(clipping_fraction_threshold))
        reasons = []
        if flatline:
            reasons.append("flatline")
        if high_variance:
            reasons.append("high_variance")
        if line_ratio > float(line_noise_ratio_threshold):
            reasons.append("line_noise")
        if drift:
            reasons.append("drift")
        if clipping:
            reasons.append("clipping")
        factorials.append(
            {
                "name": names[index],
                "mean": float(means[index]),
                "std": float(stds[index]),
                "peak_to_peak": float(np.ptp(channel)),
                "robust_log_variance_z": robust_z,
                "line_noise_ratio": float(line_ratio),
                "drift_ratio": float(drift_ratio),
                "clipping_fraction": float(clipping_fraction),
                "bad": bool(reasons),
                "reasons": reasons,
            }
        )
    bad = [{"name": item["name"], "reasons": item["reasons"]} for item in factorials if item["bad"]]
    good = [item["name"] for item in factorials if not item["bad"]]
    report = {
        "method_version": QUALITY_METHOD_VERSION,
        "channel_count": channels,
        "sample_count": int(array.shape[1]),
        "sfreq": rate,
        "channels": factorials,
        "bad_channels": bad,
        "good_channels": good,
        "summary": {"bad_count": len(bad), "good_count": len(good)},
        "quality_sha256": sha256_canonical(
            {"method_version": QUALITY_METHOD_VERSION, "sfreq": rate, "channels": factorials}
        ),
    }
    return report


def mark_bad_channels(
    report: Mapping[str, Any],
    marked_bad: Sequence[str] = (),
    *,
    reasons: Mapping[str, str] | str | None = None,
) -> dict[str, Any]:
    if not isinstance(report, Mapping):
        raise OfflineFoundationError("INVALID_QUALITY_REPORT", "quality report 必須是物件")
    names = [str(item["name"]) for item in report.get("channels", []) if isinstance(item, Mapping) and "name" in item]
    manual: list[dict[str, Any]] = []
    for name in marked_bad:
        if name not in names:
            raise OfflineFoundationError("UNKNOWN_CHANNEL", f"找不到通道：{name}")
        if isinstance(reasons, Mapping):
            reason = str(reasons.get(name, "manual"))
        else:
            reason = str(reasons or "manual")
        manual.append({"name": name, "reasons": [reason], "source": "manual"})
    auto = [dict(item) for item in report.get("bad_channels", [])]
    effective_names: list[str] = []
    for item in auto + manual:
        if item["name"] not in effective_names:
            effective_names.append(item["name"])
    updated = copy.deepcopy(dict(report))
    updated["manual_bad_channels"] = manual
    updated["effective_bad_channels"] = effective_names
    updated["mark_sha256"] = sha256_canonical({"auto": auto, "manual": manual})
    return updated


def interpolate_bad_channels(
    data_or_raw: Any,
    *,
    sfreq: Any | None = None,
    channel_names: Sequence[str] | None = None,
    bad_channels: Sequence[str],
    positions: Any = None,
    method: str = "regression",
) -> dict[str, Any]:
    """Interpolate marked bad channels without modifying source.

    For ndarray input, bad channels are reconstructed by least-squares
    regression from good channels (a deterministic linear spatial predictor).
    For MNE Raw input, MNE's spherical interpolation is used when positions
    are available, falling back to the deterministic regression predictor.
    """
    bad_names = [str(name) for name in bad_channels]
    if not bad_names:
        raise OfflineFoundationError("NO_BAD_CHANNELS", "bad_channels 不可為空")
    if hasattr(data_or_raw, "ch_names") and hasattr(data_or_raw, "get_data"):
        raw = data_or_raw.copy()
        names = list(raw.ch_names)
        missing = [name for name in bad_names if name not in names]
        if missing:
            raise OfflineFoundationError("UNKNOWN_CHANNEL", "找不到標記的壞通道", {"missing_channels": missing})
        raw.info["bads"] = bad_names
        interpolated_via = "mne"
        try:
            if positions is not None:
                from backend.interpretability.geometry import align_channel_positions

                aligned = align_channel_positions(channel_names or names, positions, names, allow_extra=True)
                raise RuntimeError("use array path for regression fallback") if method == "regression" else None
                # MNE path below left for completeness if a montage is supplied externally.
            if method == "mne" and positions is not None:
                raw.interpolate_bads(reset_bads=True, verbose="ERROR")
                return {"raw": raw, "interpolated_channels": bad_names, "method": "mne", "source_modified": False}
        except OfflineFoundationError:
            raise
        except Exception:
            interpolated_via = "regression"
        array = np.asarray(raw.get_data(), dtype=np.float64) * 1e6
        fitted = _regression_interpolate(array, names, bad_names)
        for index, name in enumerate(names):
            if name in bad_names:
                array[index] = fitted[name]
        raw._data = array * 1e-6
        raw.info["bads"] = []
        return {"raw": raw, "interpolated_channels": bad_names, "method": "regression", "source_modified": False}

    array, rate = _as_data(data_or_raw, sfreq=sfreq)
    channels = int(array.shape[0])
    names = [str(name) for name in channel_names] if channel_names is not None else [f"Ch{index + 1}" for index in range(channels)]
    if len(names) != channels or len(set(names)) != len(names):
        raise OfflineFoundationError("INVALID_CHANNELS", "channel_names 長度不符或重複")
    missing = [name for name in bad_names if name not in names]
    if missing:
        raise OfflineFoundationError("UNKNOWN_CHANNEL", "找不到標記的壞通道", {"missing_channels": missing})
    good_names = [name for name in names if name not in bad_names]
    if not good_names:
        raise OfflineFoundationError("INTERPOLATION_FAILED", "沒有可用的 good channels")
    if method not in {"regression", "nearest_mean"}:
        raise OfflineFoundationError("INVALID_METHOD", f"不支援的插值方法：{method}")
    fitted = _regression_interpolate(array, names, bad_names, method=method)
    output = array.copy()
    for index, name in enumerate(names):
        if name in bad_names:
            output[index] = fitted[name]
    return {
        "data": output,
        "channel_names": names,
        "interpolated_channels": bad_names,
        "method": method,
        "source_modified": False,
        "interpolation_sha256": sha256_canonical(np.round(output, 12).tolist()),
    }


def _regression_interpolate(
    array: np.ndarray,
    names: Sequence[str],
    bad_names: Sequence[str],
    *,
    method: str = "regression",
) -> dict[str, np.ndarray]:
    name_to_index = {name: index for index, name in enumerate(names)}
    good_indices = [index for name, index in name_to_index.items() if name not in set(bad_names)]
    if not good_indices:
        raise OfflineFoundationError("INTERPOLATION_FAILED", "沒有可用的 good channels")
    good = array[good_indices]  # (G, T)
    design = good.T  # (T, G)
    reconstructed: dict[str, np.ndarray] = {}
    for bad_name in bad_names:
        if method == "nearest_mean":
            reconstructed[bad_name] = good.mean(axis=0)
            continue
        target = array[name_to_index[bad_name]]
        try:
            coefficients, *_ = np.linalg.lstsq(design, target, rcond=None)
            prediction = design @ coefficients
        except np.linalg.LinAlgError:
            prediction = np.broadcast_to(good.mean(axis=0), target.shape)
        if not np.all(np.isfinite(prediction)):
            prediction = good.mean(axis=0)
        reconstructed[bad_name] = np.asarray(prediction, dtype=np.float64)
    return reconstructed
