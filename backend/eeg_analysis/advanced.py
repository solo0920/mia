"""Advanced research-only EEG operators executed inside the analysis worker.

Includes ERP averaging, STFT time-frequency power, band topography, ICA
component application, deterministic minimum-norm source localization preview,
causal IIR preprocessing, SNIRF research export and fNIRS summaries. Every
function returns compact, JSON-serialisable summaries with explicit research
disclaimers and never modifies source files.
"""

from __future__ import annotations

import base64
import hashlib
import io
import math
from typing import Any, Mapping, Sequence

import numpy as np

from .errors import EegAnalysisError

BANDS: dict[str, tuple[float, float]] = {
    "delta": (0.5, 4.0),
    "theta": (4.0, 8.0),
    "alpha": (8.0, 13.0),
    "beta": (13.0, 30.0),
    "gamma": (30.0, 45.0),
}


def _number(value: Any, default: float, field: str, *, minimum: float | None = None, maximum: float | None = None) -> float:
    if value is None:
        return float(default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須是有限數字")
    number = float(value)
    if minimum is not None and number < minimum:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須大於等於 {minimum}")
    if maximum is not None and number > maximum:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須小於等於 {maximum}")
    return number


def _integer(value: Any, default: int, field: str, *, minimum: int = 1, maximum: int = 10000) -> int:
    if value is None:
        return int(default)
    if isinstance(value, bool) or not isinstance(value, int) or not (minimum <= value <= maximum):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須是 {minimum}–{maximum} 的整數")
    return int(value)


def _unknown(params: Mapping[str, Any], allowed: set[str], label: str) -> None:
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{label} 不支援參數：{unknown[0]}")


def _round_matrix(values: np.ndarray, digits: int = 4) -> list[Any]:
    return np.round(np.asarray(values, dtype=np.float64), digits).tolist()


def _downsample_1d(values: np.ndarray, max_points: int) -> tuple[list[int], list[float]]:
    array = np.asarray(values, dtype=np.float64)
    if array.size <= max_points:
        indices = list(range(array.size))
    else:
        indices = sorted({int(round(i * (array.size - 1) / max(1, max_points - 1))) for i in range(max_points)})
    return indices, [round(float(array[index]), 5) for index in indices]


def _downsample_matrix(matrix: np.ndarray, max_points: int) -> np.ndarray:
    array = np.asarray(matrix, dtype=np.float64)
    if array.ndim != 2:
        return array
    n = array.shape[1]
    if n <= max_points:
        return array
    indices = sorted({int(round(i * (n - 1) / max(1, max_points - 1))) for i in range(max_points)})
    return array[:, indices]


def _band_mask(freqs: np.ndarray, fmin: float, fmax: float) -> np.ndarray:
    return (freqs >= fmin) & (freqs <= fmax)


def _welch_band_power(data: np.ndarray, sfreq: float, fmin: float, fmax: float) -> np.ndarray:
    from scipy.signal import welch

    segment = np.asarray(data, dtype=np.float64)
    if segment.shape[1] < 4:
        raise EegAnalysisError("INSUFFICIENT_DATA", "計算頻帶功率需要至少 4 個樣本")
    nperseg = min(segment.shape[1], max(16, int(round(min(4.0, segment.shape[1] / sfreq) * sfreq))))
    freqs, psd = welch(segment, fs=sfreq, nperseg=nperseg, noverlap=nperseg // 2, axis=-1)
    mask = _band_mask(freqs, fmin, fmax)
    if not np.any(mask):
        raise EegAnalysisError("INVALID_BAND", "頻帶不在 Welch 頻率解析度範圍內")
    if hasattr(np, "trapezoid"):
        return np.trapezoid(psd[:, mask], freqs[mask], axis=-1)
    return np.trapz(psd[:, mask], freqs[mask], axis=-1)


def _segment_window(data: np.ndarray, sfreq: float, tmin: float, tmax: float) -> tuple[np.ndarray, int, int]:
    n_samples = data.shape[1]
    duration = n_samples / sfreq
    if tmin < 0 or tmax <= tmin or tmin >= duration:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "時間範圍超出錄製或無效")
    end = min(n_samples, int(round(tmax * sfreq)))
    start = max(0, int(round(tmin * sfreq)))
    if end - start < 4:
        raise EegAnalysisError("INSUFFICIENT_DATA", "所選時間範圍樣本不足")
    return data[:, start:end], start, end


def _resolve_band(params: Mapping[str, Any], sfreq: float, *, default_band: str = "alpha") -> tuple[str, float, float]:
    band_raw = params.get("band")
    if band_raw is not None:
        if not isinstance(band_raw, str) or band_raw not in BANDS:
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "band 必須是 delta、theta、alpha、beta 或 gamma")
        fmin, fmax = BANDS[band_raw]
    else:
        fmin = _number(params.get("fminHz"), BANDS[default_band][0], "fminHz", minimum=0.1, maximum=sfreq / 2 - 0.01)
        fmax = _number(params.get("fmaxHz"), BANDS[default_band][1], "fmaxHz", minimum=fmin + 0.01, maximum=sfreq / 2 - 0.01)
        band_raw = "custom"
    if fmax >= sfreq / 2:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "fmaxHz 必須低於 Nyquist")
    return str(band_raw), float(fmin), float(fmax)


def run_erp(
    data: np.ndarray,
    names: list[str],
    sfreq: float,
    working: Any,
    params: Mapping[str, Any],
) -> dict[str, Any]:
    _unknown(params, {"tminSec", "tmaxSec", "baseline", "maxEvents", "labels", "maxChannels", "maxPoints"}, "erp")
    tmin = _number(params.get("tminSec"), -0.2, "tminSec", minimum=-10.0, maximum=10.0)
    tmax = _number(params.get("tmaxSec"), 0.8, "tmaxSec", minimum=tmin + 0.01, maximum=20.0)
    max_events = _integer(params.get("maxEvents"), 300, "maxEvents", minimum=1, maximum=2000)
    max_channels = _integer(params.get("maxChannels"), 8, "maxChannels", minimum=1, maximum=64)
    max_points = _integer(params.get("maxPoints"), 160, "maxPoints", minimum=8, maximum=1000)
    baseline_raw = params.get("baseline")
    baseline: tuple[float, float] | None = None
    if baseline_raw is not None:
        if (
            not isinstance(baseline_raw, (list, tuple))
            or len(baseline_raw) != 2
            or any(isinstance(item, bool) or not isinstance(item, (int, float)) for item in baseline_raw)
        ):
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "baseline 必須是兩個數字")
        baseline = (float(baseline_raw[0]), float(baseline_raw[1]))
    requested_labels = params.get("labels")
    if requested_labels is not None:
        if not isinstance(requested_labels, list) or not requested_labels or any(not isinstance(item, str) or not item.strip() for item in requested_labels):
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "labels 必須是非空字串陣列")
        requested_set = {item.strip() for item in requested_labels}
    else:
        requested_set = None
    annotations = getattr(working, "annotations", None)
    if annotations is None or len(annotations) == 0:
        raise EegAnalysisError("NO_EVENTS", "來源沒有可用的 annotation 事件可供 ERP 平均")
    label_to_index: dict[str, int] = {}
    label_names: list[str] = []
    events: list[dict[str, int]] = []
    for onset, description in zip(annotations.onset, annotations.description):
        label_text = str(description or "event")
        if requested_set is not None and label_text not in requested_set:
            continue
        if label_text not in label_to_index:
            label_to_index[label_text] = len(label_to_index)
            label_names.append(label_text)
        events.append({"sample": int(round(float(onset) * sfreq)), "label": label_to_index[label_text]})
        if len(events) >= max_events:
            break
    if not events:
        raise EegAnalysisError("NO_EVENTS", "找不到符合條件的 annotation 事件")
    from backend.eeg_offline_foundation import extract_epochs_half_open

    result = extract_epochs_half_open(
        data,
        sfreq=sfreq,
        events=events,
        tmin_sec=tmin,
        tmax_sec=tmax,
        baseline=baseline,
    )
    epochs = result["epochs"]
    if epochs.shape[0] == 0:
        raise EegAnalysisError("NO_EPOCHS", "事件皆落在邊界外，無法建立 epochs")
    labels = result["labels"]
    n_times = int(result["n_times"])
    times = tmin + np.arange(n_times, dtype=np.float64) / sfreq
    time_indices = sorted({int(round(i * (n_times - 1) / max(1, max_points - 1))) for i in range(min(max_points, n_times))})
    channel_limit = min(max_channels, len(names))
    label_summaries: list[dict[str, Any]] = []
    for label_index, label_name in enumerate(label_names):
        mask = labels == label_index
        count = int(np.sum(mask))
        if count == 0:
            continue
        label_epochs = epochs[mask][:, :channel_limit, :]
        mean_epoch = label_epochs.mean(axis=0)
        std_epoch = label_epochs.std(axis=0)
        channels_out = []
        for channel_index in range(channel_limit):
            mean_row = mean_epoch[channel_index]
            peak_idx = int(np.argmax(np.abs(mean_row)))
            channels_out.append(
                {
                    "name": names[channel_index],
                    "mean": _round_matrix(mean_row[time_indices], 4),
                    "std": _round_matrix(std_epoch[channel_index, time_indices], 4),
                    "mean_amplitude_uv": round(float(np.mean(mean_row)), 5),
                    "peak_amplitude_uv": round(float(mean_row[peak_idx]), 5),
                    "peak_latency_sec": round(float(times[peak_idx]), 6),
                }
            )
        label_summaries.append({"label": label_name, "trialCount": count, "channels": channels_out})
    return {
        "tmin_sec": tmin,
        "tmax_sec": tmax,
        "n_times": n_times,
        "times": _round_matrix(times[time_indices], 5),
        "baseline": list(baseline) if baseline is not None else None,
        "skipped_edges": int(result["skipped_edges"]),
        "epochs_sha256": result["epochs_sha256"],
        "labels": label_summaries,
        "research_note": "ERP 波形為研究用事件平均；通道數依 montage 與實驗設計而異，非臨床診斷或認知功能宣稱。",
    }


def run_tfr(data: np.ndarray, names: list[str], sfreq: float, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"channel", "tminSec", "tmaxSec", "fminHz", "fmaxHz", "windowSec", "stepSec", "maxPoints", "maxFreqs"}, "tfr")
    channel = params.get("channel")
    if channel is None:
        channel_index = 0
    elif isinstance(channel, str) and channel in names:
        channel_index = names.index(channel)
    else:
        raise EegAnalysisError("UNKNOWN_CHANNEL", "tfr channel 必須是來源 EEG 通道名稱")
    duration = data.shape[1] / sfreq
    tmin = _number(params.get("tminSec"), 0.0, "tminSec", minimum=0.0, maximum=max(0.0, duration - 0.01))
    tmax = _number(params.get("tmaxSec"), min(duration, 20.0), "tmaxSec", minimum=tmin + 0.1, maximum=duration)
    window_sec = _number(params.get("windowSec"), 0.5, "windowSec", minimum=0.05, maximum=5.0)
    step_sec = _number(params.get("stepSec"), max(0.05, window_sec / 4.0), "stepSec", minimum=0.01, maximum=5.0)
    max_points = _integer(params.get("maxPoints"), 48, "maxPoints", minimum=4, maximum=400)
    max_freqs = _integer(params.get("maxFreqs"), 24, "maxFreqs", minimum=4, maximum=128)
    fmin = _number(params.get("fminHz"), 1.0, "fminHz", minimum=0.1, maximum=sfreq / 2 - 0.02)
    fmax = _number(params.get("fmaxHz"), min(40.0, sfreq / 2 - 0.02), "fmaxHz", minimum=fmin + 0.1, maximum=sfreq / 2 - 0.01)
    segment, _, _ = _segment_window(data[channel_index : channel_index + 1], sfreq, tmin, tmax)
    from scipy.signal import stft

    nperseg = max(8, min(segment.shape[1], int(round(window_sec * sfreq))))
    noverlap = max(0, min(nperseg - 1, int(round(nperseg - step_sec * sfreq))))
    freqs, times_rel, zxx = stft(
        segment[0],
        fs=sfreq,
        window="hann",
        nperseg=nperseg,
        noverlap=noverlap,
        boundary=None,
        padded=False,
    )
    power = np.abs(zxx) ** 2
    mask = _band_mask(freqs, fmin, fmax)
    if not np.any(mask):
        raise EegAnalysisError("INVALID_BAND", "TFR 頻率範圍沒有可用頻率 bin")
    freqs_sel = freqs[mask]
    power_sel = power[mask]
    times_abs = times_rel + tmin + (nperseg / 2.0) / sfreq
    freq_indices = sorted({int(round(i * (len(freqs_sel) - 1) / max(1, min(max_freqs, len(freqs_sel)) - 1))) for i in range(min(max_freqs, len(freqs_sel)))})
    time_indices = sorted({int(round(i * (len(times_abs) - 1) / max(1, min(max_points, len(times_abs)) - 1))) for i in range(min(max_points, len(times_abs)))})
    power_db = 10.0 * np.log10(np.maximum(power_sel, 1e-20))
    matrix = power_db[np.ix_(freq_indices, time_indices)]
    peak_flat = int(np.argmax(power_db))
    peak_freq_idx, peak_time_idx = np.unravel_index(peak_flat, power_db.shape)
    tfr_sha = hashlib.sha256(np.round(matrix, 5).tobytes()).hexdigest()
    return {
        "channel": names[channel_index],
        "freqs_hz": [round(float(freqs_sel[index]), 4) for index in freq_indices],
        "times_sec": [round(float(times_abs[index]), 4) for index in time_indices],
        "power_db": _round_matrix(matrix, 4),
        "unit": "dB (10*log10(µV²/Hz))",
        "peak_frequency_hz": round(float(freqs_sel[peak_freq_idx]), 4),
        "peak_time_sec": round(float(times_abs[peak_time_idx]), 4),
        "peak_power_db": round(float(power_db[peak_freq_idx, peak_time_idx]), 4),
        "method": "stft_hann",
        "window_sec": window_sec,
        "step_sec": step_sec,
        "tfr_sha256": tfr_sha,
        "research_note": "時頻圖為研究視覺化摘要，非臨床診斷或神經回饋療效宣稱。",
    }


def run_topomap(data: np.ndarray, names: list[str], sfreq: float, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"band", "fminHz", "fmaxHz", "montage", "gridResolution", "maxSeconds"}, "topomap")
    band, fmin, fmax = _resolve_band(params, sfreq, default_band="alpha")
    montage_name = params.get("montage")
    if montage_name is not None and (not isinstance(montage_name, str) or not montage_name.strip()):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "montage 必須是非空字串")
    montage = montage_name.strip() if isinstance(montage_name, str) else "standard_1005"
    resolution = _integer(params.get("gridResolution"), 24, "gridResolution", minimum=4, maximum=64)
    max_seconds = _number(params.get("maxSeconds"), 30.0, "maxSeconds", minimum=0.5, maximum=600.0)
    segment = data[:, : max(4, min(data.shape[1], int(round(max_seconds * sfreq))))]
    channel_power = _welch_band_power(segment, sfreq, fmin, fmax)
    from backend.interpretability import InterpretabilityError
    from backend.interpretability.geometry import resolve_montage_positions_partial
    from backend.interpretability.methods import compute_topomap

    try:
        resolved = resolve_montage_positions_partial(names, montage_name=montage)
    except InterpretabilityError as exc:
        raise EegAnalysisError(exc.code, exc.message) from exc
    available = list(resolved["available_channels"])
    if len(available) < 3:
        raise EegAnalysisError("COORDINATE_MISSING", "topomap 至少需要 3 個具備 montage 座標的通道", missing_channels=resolved["missing_channels"])
    index_by_name = {name: index for index, name in enumerate(names)}
    power_values = [float(channel_power[index_by_name[name]]) for name in available]
    try:
        topo = compute_topomap(
            np.asarray(power_values, dtype=np.float64)[None, :],
            available,
            resolved["positions"],
            grid_resolution=resolution,
        )
    except InterpretabilityError as exc:
        raise EegAnalysisError(exc.code, exc.message) from exc
    filter_entry = topo["filters"][0]
    return {
        "band": band,
        "fmin_hz": fmin,
        "fmax_hz": fmax,
        "montage": montage,
        "available_channels": available,
        "missing_channels": resolved["missing_channels"],
        "channel_power": [
            {"name": name, "power_uv2": round(float(power_values[index]), 6)}
            for index, name in enumerate(available)
        ],
        "positions_2d": {name: resolved["positions_2d"][name] for name in available if name in resolved["positions_2d"]},
        "grid_values": filter_entry["values"],
        "min": filter_entry["min"],
        "max": filter_entry["max"],
        "peak_channel": filter_entry["peak_channel"],
        "peak_power_uv2": round(float(power_values[available.index(filter_entry["peak_channel"])]), 6),
        "coordinate_sha256": resolved["coordinate_sha256"],
        "research_note": "地形圖以標準 montage 線性內插呈現頻帶功率，缺座標不猜測；僅供研究與人工檢視，非臨床定位。",
    }


def run_ica_apply(data: np.ndarray, names: list[str], sfreq: float, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"maxSeconds", "nComponents", "seed", "exclude", "maxPoints", "maxChannels"}, "ica_apply")
    if data.shape[0] < 2:
        raise EegAnalysisError("INSUFFICIENT_CHANNELS", "ICA 清理需要至少 2 個 EEG 通道")
    max_seconds = _number(params.get("maxSeconds"), 30.0, "maxSeconds", minimum=1.0, maximum=120.0)
    n_components = _integer(params.get("nComponents"), min(8, data.shape[0]), "nComponents", minimum=1, maximum=min(16, data.shape[0]))
    seed = _integer(params.get("seed"), 42, "seed", minimum=0, maximum=2**31 - 1)
    max_points = _integer(params.get("maxPoints"), 120, "maxPoints", minimum=8, maximum=600)
    max_channels = _integer(params.get("maxChannels"), 4, "maxChannels", minimum=1, maximum=16)
    raw_exclude = params.get("exclude", [])
    if raw_exclude is None:
        raw_exclude = []
    if not isinstance(raw_exclude, list) or any(isinstance(item, bool) or not isinstance(item, int) for item in raw_exclude):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "exclude 必須是元件索引整數陣列")
    exclude = sorted({int(item) for item in raw_exclude})
    if any(item < 0 or item >= n_components for item in exclude):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "exclude 含超出範圍的元件索引")
    segment = data[:, : max(2, min(data.shape[1], int(round(max_seconds * sfreq))))]
    from backend.denoising import apply_ica_clean, find_artifact_components, fit_ica

    model = fit_ica(segment, channel_names=names, n_components=n_components, seed=seed)
    review = find_artifact_components(model, segment)
    cleaned = apply_ica_clean(model, segment, exclude=exclude)
    points = sorted({int(round(i * (segment.shape[1] - 1) / max(1, min(max_points, segment.shape[1]) - 1))) for i in range(min(max_points, segment.shape[1]))})
    channel_count = min(max_channels, len(names))
    return {
        "n_components": int(model.n_components),
        "seed": seed,
        "segment_seconds": round(float(segment.shape[1] / sfreq), 4),
        "components": review["components"],
        "flagged_components": review["flagged_components"],
        "excluded_components": exclude,
        "review_sha256": review["review_sha256"],
        "clean_sha256": cleaned["clean_sha256"],
        "before_rms": cleaned["before_rms"],
        "after_rms": cleaned["after_rms"],
        "channel_names": names[:channel_count],
        "before": _round_matrix(segment[:channel_count, points], 4),
        "after": _round_matrix(np.asarray(cleaned["data"])[:channel_count, points], 4),
        "research_note": "ICA 元件依規則標記候選，需人工確認後才排除；清理僅供研究預覽，不修改原始檔。",
    }


def run_source_localization(data: np.ndarray, names: list[str], sfreq: float, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"band", "fminHz", "fmaxHz", "montage", "lambdaReg", "gridResolution", "maxSeconds", "tminSec", "tmaxSec", "maxSources"}, "source_localization")
    band, fmin, fmax = _resolve_band(params, sfreq, default_band="alpha")
    montage_name = params.get("montage")
    montage = montage_name.strip() if isinstance(montage_name, str) and montage_name.strip() else "standard_1005"
    regularization = _number(params.get("lambdaReg"), 0.1, "lambdaReg", minimum=1e-4, maximum=10.0)
    grid_resolution = _integer(params.get("gridResolution"), 5, "gridResolution", minimum=2, maximum=9)
    max_seconds = _number(params.get("maxSeconds"), 20.0, "maxSeconds", minimum=0.5, maximum=300.0)
    max_sources = _integer(params.get("maxSources"), 24, "maxSources", minimum=1, maximum=200)
    segment = data[:, : max(4, min(data.shape[1], int(round(max_seconds * sfreq))))]
    from backend.interpretability.geometry import resolve_montage_positions_partial
    from backend.interpretability.errors import InterpretabilityError

    try:
        resolved = resolve_montage_positions_partial(names, montage_name=montage)
    except InterpretabilityError as exc:
        raise EegAnalysisError(exc.code, exc.message) from exc
    available = list(resolved["available_channels"])
    if len(available) < 3:
        raise EegAnalysisError("COORDINATE_MISSING", "source localization 至少需要 3 個具備 montage 座標的通道", missing_channels=resolved["missing_channels"])
    index_by_name = {name: index for index, name in enumerate(names)}
    selected_indices = [index_by_name[name] for name in available]
    power = _welch_band_power(segment[selected_indices], sfreq, fmin, fmax)
    if not np.all(np.isfinite(power)):
        raise EegAnalysisError("INVALID_DATA", "頻帶功率含非有限值")
    sensor_weights = np.maximum(power - float(np.min(power)), 0.0)
    if float(np.sum(sensor_weights)) <= 1e-18:
        sensor_weights = np.where(power >= 0, 1.0, 0.0)
    sensor_weights = sensor_weights / max(float(np.linalg.norm(sensor_weights)), 1e-12)
    positions = []
    for name in available:
        pos = np.asarray(resolved["positions"][name], dtype=np.float64)
        if pos.shape == (2,):
            pos = np.array([pos[0], pos[1], 0.0], dtype=np.float64)
        if pos.shape != (3,) or not np.all(np.isfinite(pos)):
            raise EegAnalysisError("COORDINATE_MISSING", f"通道座標無效：{name}")
        positions.append(pos)
    positions_arr = np.asarray(positions, dtype=np.float64)
    center = positions_arr.mean(axis=0, keepdims=True)
    sphere = positions_arr - center
    radius = float(np.max(np.linalg.norm(sphere, axis=1))) or 1.0
    sphere = sphere / radius
    grid_axis = np.linspace(-0.75, 0.75, grid_resolution)
    dipoles = []
    for x in grid_axis:
        for y in grid_axis:
            for z in grid_axis:
                if x * x + y * y + z * z <= 0.8**2:
                    dipoles.append([float(x), float(y), float(z)])
    if not dipoles:
        dipoles = [[0.0, 0.0, 0.0]]
    dipole_arr = np.asarray(dipoles, dtype=np.float64)
    sigma = 0.55
    diff = sphere[:, None, :] - dipole_arr[None, :, :]
    leadfield = np.exp(-np.sum(diff * diff, axis=-1) / (2.0 * sigma * sigma))
    normal_matrix = leadfield @ leadfield.T
    trace = float(np.trace(normal_matrix)) / max(1, len(available))
    regularized = normal_matrix + float(regularization) * max(trace, 1e-9) * np.eye(len(available))
    try:
        solution = leadfield.T @ np.linalg.solve(regularized, sensor_weights)
    except np.linalg.LinAlgError as exc:
        raise EegAnalysisError("SOURCE_SOLVE_FAILED", f"source localization 求解失敗：{exc}") from exc
    activation = np.abs(solution)
    if not np.all(np.isfinite(activation)):
        raise EegAnalysisError("SOURCE_SOLVE_FAILED", "source localization 產生非有限數值")
    max_activation = float(np.max(activation)) or 1.0
    normalized = activation / max_activation
    order = np.argsort(normalized)[::-1][:max_sources]
    sources = [
        {
            "x": round(float(dipole_arr[index, 0]), 5),
            "y": round(float(dipole_arr[index, 1]), 5),
            "z": round(float(dipole_arr[index, 2]), 5),
            "activation": round(float(normalized[index]), 6),
        }
        for index in order
    ]
    peak = sources[0]
    leadfield_sha = hashlib.sha256(np.round(leadfield, 8).tobytes()).hexdigest()
    return {
        "band": band,
        "fmin_hz": fmin,
        "fmax_hz": fmax,
        "montage": montage,
        "available_channels": available,
        "missing_channels": resolved["missing_channels"],
        "channel_power_uv2": [
            {"name": name, "power_uv2": round(float(power[index]), 6)} for index, name in enumerate(available)
        ],
        "leadfield_sha256": leadfield_sha,
        "dipole_count": int(len(dipole_arr)),
        "lambda_reg": regularization,
        "grid_resolution": grid_resolution,
        "peak": peak,
        "sources": sources,
        "method": "gaussian_leadfield_minimum_norm_research_preview",
        "research_note": "僅以電極間距建立簡化 Gaussian leadfield 的 minimum-norm 研究預覽，非個人化頭模型或臨床定位；不可作為病灶或癲癇灶結論。",
    }


def _design_causal_sos(sfreq: float, params: Mapping[str, Any]) -> tuple[np.ndarray, dict[str, Any]]:
    low = params.get("lowHz")
    high = params.get("highHz")
    notch = params.get("notchHz")
    low_hz = _number(low, None, "lowHz", minimum=0.01) if low is not None else None
    high_hz = _number(high, None, "highHz", minimum=0.02) if high is not None else None
    notch_hz = _number(notch, None, "notchHz", minimum=0.1) if notch is not None else None
    order = _integer(params.get("order"), 4, "order", minimum=1, maximum=8)
    if low_hz is None and high_hz is None and notch_hz is None:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "causal 至少需要 lowHz、highHz 或 notchHz")
    if low_hz is not None and high_hz is not None and low_hz >= high_hz:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "lowHz 必須小於 highHz")
    from backend.preprocessing_contract import design_causal_sos

    try:
        sos = design_causal_sos(float(sfreq), low_hz=low_hz, high_hz=high_hz, order=order, notch_hz=notch_hz)
    except Exception as exc:
        code = getattr(exc, "code", "INVALID_TOOL_PARAMS")
        message = getattr(exc, "message", str(exc))
        raise EegAnalysisError(str(code), str(message)) from exc
    return sos, {
        "family": "iir",
        "phase": "causal",
        "order": order,
        "low_hz": low_hz,
        "high_hz": high_hz,
        "notch_hz": notch_hz,
        "sos_sections": int(np.asarray(sos).shape[0]),
    }


def run_causal(data: np.ndarray, names: list[str], sfreq: float, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"lowHz", "highHz", "notchHz", "order", "chunkSamples", "maxSeconds", "resetAtSec", "maxPoints", "maxChannels"}, "causal")
    chunk_samples = _integer(params.get("chunkSamples"), 64, "chunkSamples", minimum=4, maximum=4096)
    max_seconds = _number(params.get("maxSeconds"), 10.0, "maxSeconds", minimum=0.1, maximum=120.0)
    max_points = _integer(params.get("maxPoints"), 160, "maxPoints", minimum=8, maximum=600)
    max_channels = _integer(params.get("maxChannels"), 4, "maxChannels", minimum=1, maximum=16)
    reset_at = params.get("resetAtSec")
    reset_at_sec = _number(reset_at, None, "resetAtSec", minimum=0.01) if reset_at is not None else None
    sos, filter_meta = _design_causal_sos(sfreq, params)
    segment = data[:, : max(8, min(data.shape[1], int(round(max_seconds * sfreq))))]
    from backend.preprocessing_contract import StatefulCausalFilter, filter_full_stream_causal

    channels = segment.shape[0]
    stateful = StatefulCausalFilter(sos, channels)
    chunks: list[np.ndarray] = []
    reset_count = 0
    reset_sample = int(round(reset_at_sec * sfreq)) if reset_at_sec is not None else None
    reset_done = False
    processed = 0
    total = segment.shape[1]
    while processed < total:
        end = min(total, processed + chunk_samples)
        if (
            reset_sample is not None
            and not reset_done
            and processed < reset_sample < end
        ):
            end = reset_sample
        chunks.append(stateful.process(segment[:, processed:end]))
        processed = end
        if reset_sample is not None and not reset_done and processed >= reset_sample:
            stateful = StatefulCausalFilter(sos, channels)
            reset_count += 1
            reset_done = True
    causal_data = np.concatenate(chunks, axis=1) if chunks else segment.copy()
    full_reference = filter_full_stream_causal(sos, segment)
    parity = float(np.max(np.abs(causal_data - full_reference))) if reset_count == 0 else None
    points = sorted({int(round(i * (segment.shape[1] - 1) / max(1, min(max_points, segment.shape[1]) - 1))) for i in range(min(max_points, segment.shape[1]))})
    channel_limit = min(max_channels, channels)
    before = segment[:channel_limit, points]
    after = causal_data[:channel_limit, points]
    return {
        "filter": filter_meta,
        "chunks": int(math.ceil(segment.shape[1] / chunk_samples)),
        "samples_per_chunk": chunk_samples,
        "samples": int(segment.shape[1]),
        "reset_at_sec": reset_at_sec,
        "reset_count": reset_count,
        "max_chunk_parity_diff": round(parity, 8) if parity is not None else None,
        "channel_names": names[:channel_limit],
        "before": _round_matrix(before, 4),
        "after": _round_matrix(after, 4),
        "before_rms": float(np.sqrt(np.mean(segment**2))),
        "after_rms": float(np.sqrt(np.mean(causal_data**2))),
        "causal_sha256": hashlib.sha256(np.round(causal_data, 8).tobytes()).hexdigest(),
        "research_note": "causal IIR 濾波為即時相容版本，含暖機暫態且相位不同於離線 zero-phase FIR；與現有 analysis recipe 分離，不自動替換正式 Run。",
    }


def _snirf_bytes(data: np.ndarray, names: list[str], sfreq: float, working: Any) -> tuple[bytes, dict[str, Any]]:
    try:
        import h5py
    except Exception as exc:  # pragma: no cover - optional dependency
        raise EegAnalysisError("H5PY_UNAVAILABLE", f"本機缺少 h5py，無法匯出 SNIRF：{exc}") from exc
    eeg_channels, samples = data.shape
    if eeg_channels > 32:
        data = data[:32]
        names = names[:32]
        eeg_channels = 32
    positions = None
    try:
        from backend.interpretability.geometry import resolve_montage_positions_partial

        resolved = resolve_montage_positions_partial(names, montage_name="standard_1005")
        if resolved["available_channels"]:
            available = list(resolved["available_channels"])
            positions = np.zeros((eeg_channels, 3), dtype=np.float64)
            for index, name in enumerate(names):
                if name in available:
                    pos = np.asarray(resolved["positions"][name][:3], dtype=np.float64)
                    positions[index] = pos
    except Exception:
        positions = None
    if positions is None:
        positions = np.zeros((eeg_channels, 3), dtype=np.float64)
        positions[:, 0] = np.linspace(-0.08, 0.08, eeg_channels)
    times = np.arange(samples, dtype=np.float64) / sfreq
    # SNIRF fNIRS readers expect two wavelengths per source-detector pair and
    # positive intensity-like values for optical density conversion. Shift each
    # channel to a positive research intensity container (not absolute fNIRS).
    positive = (data.astype(np.float64) - np.min(data, axis=1, keepdims=True) + 1.0) * 1e-6
    nirs_data = np.repeat(positive, 2, axis=0).T  # (samples, 2*C)
    buffer = io.BytesIO()
    with h5py.File(buffer, "w") as handle:
        handle.create_dataset("formatVersion", data=np.bytes_("1.0"))
        nirs = handle.create_group("nirs")
        meta = nirs.create_group("metaDataTags")
        meta.create_dataset("SubjectID", data=np.bytes_("research-anonymous"))
        meta.create_dataset("ManufacturerName", data=np.bytes_("MIA Workstation Research Export"))
        meta.create_dataset("DeviceModel", data=np.bytes_("EEG-to-SNIRF research container"))
        meta.create_dataset("Source", data=np.bytes_("MIA EEG research export"))
        meta.create_dataset("Comments", data=np.bytes_("Research-only SNIRF container; not clinical fNIRS."))
        meta.create_dataset("TimeUnit", data=np.bytes_("s"))
        meta.create_dataset("LengthUnit", data=np.bytes_("m"))
        probe = nirs.create_group("probe")
        probe.create_dataset("wavelengths", data=np.array([760.0, 850.0], dtype=np.float64))
        probe.create_dataset("sourcePos3D", data=positions.astype(np.float64))
        probe.create_dataset("detectorPos3D", data=np.array([[0.0, 0.0, 0.0]], dtype=np.float64))
        probe.create_dataset(
            "sourceLabels",
            data=np.array([name.encode("utf-8") for name in names] + ([b"EEG-RESEARCH"] * max(0, eeg_channels - len(names)))),
            dtype=h5py.string_dtype(),
        )
        probe.create_dataset("detectorLabels", data=np.array([b"D1"], dtype=object), dtype=h5py.string_dtype())
        data_group = nirs.create_group("data1")
        data_group.create_dataset("dataTimeSeries", data=nirs_data)
        data_group.create_dataset("time", data=times)
        data_group.create_dataset("length", data=np.array([samples], dtype=np.int32))
        nirs_channels = 2 * eeg_channels
        for source_index in range(eeg_channels):
            for wavelength_offset in range(2):
                channel_index = source_index * 2 + wavelength_offset
                ml = data_group.create_group(f"measurementList{channel_index + 1}")
                ml.create_dataset("sourceIndex", data=np.array([source_index + 1], dtype=np.int32))
                ml.create_dataset("detectorIndex", data=np.array([1], dtype=np.int32))
                ml.create_dataset("wavelengthIndex", data=np.array([wavelength_offset + 1], dtype=np.int32))
                ml.create_dataset("dataType", data=np.array([1], dtype=np.int32))
                ml.create_dataset("dataTypeIndex", data=np.array([1], dtype=np.int32))
                ml.create_dataset("dataUnit", data=np.bytes_("V"))
                ml.create_dataset("channelLabel", data=np.bytes_(f"{names[source_index]}@{760 if wavelength_offset == 0 else 850}"))
    content = buffer.getvalue()
    meta_out = {
        "format": "SNIRF",
        "format_version": "1.0",
        "data_type": "continuous_wave_amplitude_research_container",
        "source_channel_count": eeg_channels,
        "channel_count": 2 * eeg_channels,
        "samples": samples,
        "sfreq": float(sfreq),
        "size_bytes": len(content),
        "sha256": hashlib.sha256(content).hexdigest(),
        "data_unit": "V (positive research intensity container)",
        "wavelengths_nm": [760, 850],
        "note": "由 EEG 訊號建立之研究用 SNIRF 容器（每個通道對應兩個虛擬波長），不是臨床 fNIRS 擷取；未經外部認證。",
    }
    return content, meta_out


def run_snirf(data: np.ndarray, names: list[str], sfreq: float, working: Any, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"maxSeconds"}, "snirf")
    max_seconds = _number(params.get("maxSeconds"), 10.0, "maxSeconds", minimum=0.1, maximum=15.0)
    end = min(data.shape[1], int(round(max_seconds * sfreq)))
    content, meta_out = _snirf_bytes(data[:, :end], names, sfreq, working)
    return {
        **meta_out,
        "base64": base64.b64encode(content).decode("ascii"),
        "research_note": "SNIRF 匯出僅供研究互通與衍生檔保存；不宣稱臨床 fNIRS 或醫療器材相容。",
    }


def run_fnirs(input_path: str, params: Mapping[str, Any]) -> dict[str, Any]:
    _unknown(params, {"maxSeconds"}, "fnirs")
    from .processing import open_raw_readonly
    from .manifest import sanitize_text

    raw = open_raw_readonly(input_path)
    try:
        types = [str(item).lower() for item in raw.get_channel_types()]
        nirs_indices = [index for index, kind in enumerate(types) if kind.startswith("fnirs") or kind in {"hbo", "hbr"}]
        if not nirs_indices:
            raise EegAnalysisError("NO_FNIRS_CHANNELS", "來源沒有 fNIRS／NIRS 通道可供分析")
        max_seconds = _number(params.get("maxSeconds"), 10.0, "maxSeconds", minimum=0.1, maximum=120.0)
        sfreq = float(raw.info["sfreq"])
        end = min(int(raw.n_times), max(8, int(round(max_seconds * sfreq))))
        names = [str(raw.ch_names[index]) for index in nirs_indices]
        array = np.asarray(raw.get_data(picks=nirs_indices)[:, :end], dtype=np.float64)
        channels = []
        for index, name in enumerate(names):
            row = array[index]
            channels.append(
                {
                    "name": name,
                    "type": types[nirs_indices[index]],
                    "mean": round(float(np.mean(row)), 8),
                    "std": round(float(np.std(row)), 8),
                    "peak_to_peak": round(float(np.ptp(row)), 8),
                }
            )
        hb_summary: dict[str, Any] | None = None
        try:
            from mne.preprocessing.nirs import beer_lambert_law, optical_density

            nirs_raw = raw.copy().pick(nirs_indices)
            nirs_raw.crop(tmin=0.0, tmax=min(float(raw.times[-1]), max_seconds))
            if all(kind == "fnirs_cw_amplitude" for kind in [types[index] for index in nirs_indices]):
                od = optical_density(nirs_raw)
                hb = beer_lambert_law(od)
                hb_names = list(hb.ch_names)
                hb_data = np.asarray(hb.get_data(), dtype=np.float64)[:, : min(hb.n_times, end)]
                hb_channels = []
                for name, row in zip(hb_names, hb_data):
                    values_finite = bool(np.all(np.isfinite(row)))
                    hb_channels.append(
                        {
                            "name": str(name),
                            "mean": round(float(np.mean(row)), 8) if values_finite else None,
                            "std": round(float(np.std(row)), 8) if values_finite else None,
                        }
                    )
                hb_summary = {
                    "methods": ["optical_density", "beer_lambert_law"],
                    "channels": hb_channels,
                    "all_finite": all(item["mean"] is not None for item in hb_channels),
                }
        except Exception as exc:
            hb_summary = {"error": sanitize_text(str(exc)), "method_note": "NIRS 通道未轉換為 HbO/HbR；僅顯示原始通道摘要。"}
        return {
            "channel_count": len(names),
            "channels": channels,
            "samples": end,
            "sfreq": sfreq,
            "hb_summary": hb_summary,
            "research_note": "fNIRS 摘要僅為研究資料檢查，非臨床血流動力學或腦功能結論。",
        }
    finally:
        try:
            raw.close()
        except Exception:
            pass
