"""MNE preprocessing, MIA ICA reuse and epoch extraction for the EEG demo.

This module is an adapter only: ICA decomposition/artifact rules/cleanup come
from ``backend.denoising.ica`` and band powers come from
``backend.server.analysis``. It does not reimplement those algorithms.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

import mne
import numpy as np
import torch

from backend.denoising import apply_ica_clean, find_artifact_components, fit_ica
from backend.preprocessing_contract import sha256_canonical
from backend.server.analysis import compute_band_features

from .errors import PipelineError

mne.set_log_level("ERROR")

# Fixed 16-channel subset for the P0 EEGMMIDB motor-imagery demo.
CANONICAL_CHANNELS: list[str] = [
    "Fp1",
    "Fp2",
    "F3",
    "Fz",
    "F4",
    "Fc3",
    "Fc1",
    "Fcz",
    "Fc2",
    "Fc4",
    "C3",
    "Cz",
    "C4",
    "Cp3",
    "Cpz",
    "Cp4",
]
DISPLAY_CHANNELS: list[str] = ["Fp1", "C3", "Cz", "C4"]
TASK_CLASSES: list[dict[str, Any]] = [
    {"index": 0, "code": "T1", "label": "Left fist motor imagery"},
    {"index": 1, "code": "T2", "label": "Right fist motor imagery"},
]
CLASS_CODES: tuple[str, str] = ("T1", "T2")
BAND_NAMES: tuple[str, ...] = ("delta", "theta", "alpha", "beta", "gamma")

SFREQ_HZ = 128.0
LOW_HZ = 1.0
HIGH_HZ = 40.0
TMIN_SEC = 0.5
TMAX_SEC = 3.5
EPOCH_SAMPLES = int(round((TMAX_SEC - TMIN_SEC) * SFREQ_HZ)) + 1  # 385
ICA_MODE_FLAGGED = "flagged"
ICA_MODE_NONE = "none"
VALID_ICA_MODES = (ICA_MODE_FLAGGED, ICA_MODE_NONE)
ICA_CONFIG: dict[str, Any] = {
    "method": "fastica",
    "component_policy": "effective_rank",
    "rank_tolerance_relative": 1e-9,
    "seed": 42,
    "correlation_threshold": 0.8,
    "kurtosis_threshold": 8.0,
    "eog_proxy_channels": ["Fp1", "Fp2"],
    "eog_proxy_note": (
        "EEGMMIDB has no dedicated EOG channels; Fp1/Fp2 (when present) are used as a frontal "
        "blink proxy reference for rule-based candidate flagging only; this is not EOG ground truth."
    ),
    "auto_exclusion_policy": "research_demo_rule_unreviewed",
    "auto_exclusion_note": (
        "Rule-flagged candidate components are automatically excluded as an un-reviewed "
        "research-demo rule and used consistently in training and inference. The shared "
        "backend/denoising/ica.py contract normally expects manual review; this demo does not "
        "modify that shared module. Not a clinical artifact classifier."
    ),
}

_CANONICAL_LOOKUP = {name.upper(): name for name in CANONICAL_CHANNELS}


def canonical_channel_name(raw_name: str) -> str | None:
    """Map an EDF channel name such as ``C3..`` to its canonical name ``C3``."""
    normalized = raw_name.strip().rstrip(".").strip().upper()
    return _CANONICAL_LOOKUP.get(normalized)


def resolve_channel_plan(raw_ch_names: list[str]) -> tuple[list[str], list[str]]:
    """Return (original names in canonical order, missing canonical names)."""
    by_canonical: dict[str, str] = {}
    for raw_name in raw_ch_names:
        canonical = canonical_channel_name(raw_name)
        if canonical is not None and canonical not in by_canonical:
            by_canonical[canonical] = raw_name
    missing = [name for name in CANONICAL_CHANNELS if name not in by_canonical]
    ordered = [by_canonical[name] for name in CANONICAL_CHANNELS if name in by_canonical]
    return ordered, missing


def resolve_eog_proxy_channels(
    channels: Sequence[str],
    configured: Sequence[str] | None = None,
) -> tuple[list[int], list[str]]:
    """Resolve EOG-proxy channels by name, never by positional slicing.

    Groups that do not contain the configured proxy channels get an empty list
    (kurtosis-only rules if ICA is run); they never silently use the first two
    channels of the subset as a proxy.
    """
    wanted = list(configured if configured is not None else ICA_CONFIG["eog_proxy_channels"])
    positions = {str(name): index for index, name in enumerate(channels)}
    indices: list[int] = []
    names: list[str] = []
    for name in wanted:
        if name in positions:
            indices.append(positions[name])
            names.append(name)
    return indices, names


def effective_rank_from_covariance(
    data_uv: np.ndarray,
    *,
    tolerance_relative: float = 1e-9,
) -> dict[str, Any]:
    """Compute centered channel-covariance spectrum and effective numerical rank.

    After average referencing with ``C`` channels, rank is at most ``C-1``; the
    near-zero nullspace eigenvalue must not be floored to fit extra ICA
    components. This computes the spectrum without modifying the shared
    ``backend/denoising/ica.py`` module.
    """
    array = np.asarray(data_uv, dtype=np.float64)
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 2:
        raise PipelineError("RANK_ESTIMATION_FAILED", "計算有效秩需要 (channels, samples) 二維資料")
    if not np.all(np.isfinite(array)):
        raise PipelineError("RANK_ESTIMATION_FAILED", "計算有效秩的資料含非有限數值")
    centered = array - array.mean(axis=1, keepdims=True)
    covariance = (centered @ centered.T) / float(max(1, array.shape[1] - 1))
    covariance = 0.5 * (covariance + covariance.T)
    try:
        eigenvalues = np.linalg.eigvalsh(covariance)[::-1]
    except np.linalg.LinAlgError as exc:
        raise PipelineError("RANK_ESTIMATION_FAILED", f"Covariance eigenvalue 計算失敗：{exc}") from exc
    max_eigenvalue = float(eigenvalues[0]) if len(eigenvalues) else 0.0
    if not np.isfinite(max_eigenvalue) or max_eigenvalue <= 0.0:
        raise PipelineError("RANK_ESTIMATION_FAILED", "Covariance 沒有正 eigenvalue")
    threshold = max_eigenvalue * float(tolerance_relative)
    rank = int(np.sum(eigenvalues > threshold))
    return {
        "effective_rank": rank,
        "n_channels": int(array.shape[0]),
        "rank_tolerance_relative": float(tolerance_relative),
        "threshold_uv2": float(f"{threshold:.6g}"),
        "max_eigenvalue_uv2": float(f"{max_eigenvalue:.6g}"),
        "eigenvalues_uv2": [float(f"{float(value):.6g}") for value in eigenvalues],
        "relative_eigenvalues": [float(f"{float(value) / max_eigenvalue:.6g}") for value in eigenvalues],
    }


@dataclass
class PreparedRecording:
    channels: list[str]
    sfreq: float
    raw_uv: np.ndarray
    filtered_uv: np.ndarray
    cleaned_uv: np.ndarray
    cleaned_raw: mne.io.BaseRaw
    ica: dict[str, Any]
    original: dict[str, Any]


@dataclass
class EpochData:
    data_volts: np.ndarray
    labels: np.ndarray
    onsets_sec: np.ndarray
    codes: list[str]
    # Runtime-only source path/run metadata is intentionally absent here.


def _rms_uv(array: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.asarray(array, dtype=np.float64) ** 2)))


def prepare_raw(raw: mne.io.BaseRaw, *, ica_mode: str = ICA_MODE_FLAGGED) -> PreparedRecording:
    """Apply the fixed P0 preprocessing chain to an already-loaded raw object."""
    if ica_mode not in VALID_ICA_MODES:
        raise PipelineError("INVALID_ICA_MODE", "ica_mode 必須是 flagged 或 none")
    original = {
        "sfreq_hz": round(float(raw.info["sfreq"]), 6),
        "n_channels": int(len(raw.ch_names)),
        "duration_sec": round(float(raw.n_times / float(raw.info["sfreq"])), 6),
        "n_annotations": int(len(raw.annotations)),
    }
    ordered_names, missing = resolve_channel_plan(list(raw.ch_names))
    if missing:
        raise PipelineError(
            "MISSING_CHANNELS",
            "缺少本 Demo 必要的 EEG 通道：" + ", ".join(missing),
            details={"missing_channels": missing, "required_channels": CANONICAL_CHANNELS},
        )

    picked = raw.copy()
    try:
        picked.pick(ordered_names)
        rename_map = {}
        for original_name in ordered_names:
            canonical = canonical_channel_name(original_name)
            if canonical is None:
                raise PipelineError("MISSING_CHANNELS", f"無法辨識通道名稱：{original_name}")
            rename_map[original_name] = canonical
        picked.rename_channels(rename_map)
        picked.reorder_channels(CANONICAL_CHANNELS)
        if abs(float(picked.info["sfreq"]) - SFREQ_HZ) > 1e-6:
            picked.resample(SFREQ_HZ, verbose="ERROR")
    except PipelineError:
        raise
    except Exception as exc:
        raise PipelineError("PREPROCESSING_FAILED", f"通道挑選或重採樣失敗：{exc}", status_code=422) from exc

    if not np.all(np.isfinite(picked.get_data())):
        raise PipelineError("INVALID_SIGNAL", "原始 EEG 含非有限數值")

    raw_uv = np.asarray(picked.get_data() * 1e6, dtype=np.float64)

    try:
        filtered = picked.copy()
        filtered.filter(l_freq=LOW_HZ, h_freq=HIGH_HZ, fir_design="firwin", verbose="ERROR")
        filtered.set_eeg_reference("average", projection=False, verbose="ERROR")
    except Exception as exc:
        raise PipelineError("FILTER_FAILED", f"濾波或平均參考失敗：{exc}", status_code=422) from exc
    filtered_uv = np.asarray(filtered.get_data() * 1e6, dtype=np.float64)

    proxy_indices, proxy_names = resolve_eog_proxy_channels(
        CANONICAL_CHANNELS, ICA_CONFIG["eog_proxy_channels"]
    )
    rank_info = effective_rank_from_covariance(
        filtered_uv, tolerance_relative=float(ICA_CONFIG["rank_tolerance_relative"])
    )
    n_components = int(rank_info["effective_rank"])
    if n_components < 1:
        raise PipelineError("RANK_ESTIMATION_FAILED", "有效秩不足，無法執行 ICA")
    eog_proxy = filtered_uv[proxy_indices] if proxy_indices else None
    proxy_note = (
        str(ICA_CONFIG["eog_proxy_note"])
        if proxy_names
        else "No configured EOG proxy channels present in this channel set; kurtosis-only rule-based candidates; not EOG ground truth."
    )

    try:
        model = fit_ica(
            filtered_uv,
            channel_names=CANONICAL_CHANNELS,
            n_components=n_components,
            seed=int(ICA_CONFIG["seed"]),
        )
        review = find_artifact_components(
            model,
            filtered_uv,
            eog_data=eog_proxy,
            correlation_threshold=float(ICA_CONFIG["correlation_threshold"]),
            kurtosis_threshold=float(ICA_CONFIG["kurtosis_threshold"]),
        )
    except Exception as exc:
        raise PipelineError("ICA_FAILED", f"ICA 分解失敗：{exc}", status_code=422) from exc

    flagged = [int(index) for index in review["flagged_components"]]
    excluded = flagged if ica_mode == ICA_MODE_FLAGGED else []
    before_rms = _rms_uv(filtered_uv)
    if excluded:
        try:
            clean_result = apply_ica_clean(model, filtered_uv, exclude=excluded)
        except Exception as exc:
            raise PipelineError("ICA_CLEAN_FAILED", f"ICA 清理失敗：{exc}", status_code=422) from exc
        cleaned_uv = np.asarray(clean_result["data"], dtype=np.float64)
        after_rms = float(clean_result["after_rms"])
        clean_sha256 = str(clean_result["clean_sha256"])
    else:
        cleaned_uv = filtered_uv.copy()
        after_rms = before_rms
        clean_sha256 = sha256_canonical(np.round(cleaned_uv, 12).tolist())

    mixing = np.asarray(model.mixing, dtype=np.float64)
    energies = np.sum(mixing**2, axis=0)
    total_energy = float(np.sum(energies)) or 1.0
    shares = energies / total_energy

    components: list[dict[str, Any]] = []
    for item in review["components"]:
        index = int(item["component"])
        components.append(
            {
                "component": index,
                "variance": round(float(item["variance"]), 6),
                "kurtosis": round(float(item["kurtosis"]), 6),
                "max_eog_correlation": round(float(item["max_eog_correlation"]), 6),
                "mixing_energy_share": round(float(shares[index]), 6),
                "flagged": bool(item["flagged"]),
                "reasons": list(item["reasons"]),
                "excluded": index in excluded,
            }
        )

    ica_report = {
        "method": ICA_CONFIG["method"],
        "n_components": int(model.n_components),
        "n_channels": len(CANONICAL_CHANNELS),
        "component_policy": ICA_CONFIG["component_policy"],
        "effective_rank": n_components,
        "rank": rank_info,
        "seed": int(model.seed),
        "mode": ica_mode,
        "correlation_threshold": float(ICA_CONFIG["correlation_threshold"]),
        "kurtosis_threshold": float(ICA_CONFIG["kurtosis_threshold"]),
        "eog_proxy_channels": proxy_names,
        "eog_proxy_configured_channels": list(ICA_CONFIG["eog_proxy_channels"]),
        "eog_proxy_available": bool(proxy_names),
        "eog_proxy_note": proxy_note,
        "auto_exclusion_policy": ICA_CONFIG["auto_exclusion_policy"],
        "auto_exclusion_note": ICA_CONFIG["auto_exclusion_note"],
        "components": components,
        "flagged_components": flagged,
        "excluded_components": excluded,
        "before_rms_uv": round(before_rms, 6),
        "after_rms_uv": round(after_rms, 6),
        "clean_sha256": clean_sha256,
        "review_sha256": str(review["review_sha256"]),
    }

    info = filtered.info.copy()
    try:
        cleaned_raw = mne.io.RawArray(cleaned_uv * 1e-6, info, verbose="ERROR")
        cleaned_raw.set_annotations(filtered.annotations.copy())
    except Exception as exc:
        raise PipelineError("EPOCH_PREPARATION_FAILED", f"建立清理後 Raw 失敗：{exc}", status_code=422) from exc

    return PreparedRecording(
        channels=list(CANONICAL_CHANNELS),
        sfreq=float(picked.info["sfreq"]),
        raw_uv=raw_uv,
        filtered_uv=filtered_uv,
        cleaned_uv=cleaned_uv,
        cleaned_raw=cleaned_raw,
        ica=ica_report,
        original=original,
    )


def prepare_file(path: str | Path, *, ica_mode: str = ICA_MODE_FLAGGED) -> PreparedRecording:
    file_path = Path(path)
    if file_path.suffix.lower() != ".edf":
        raise PipelineError(
            "UNSUPPORTED_FORMAT",
            "本 Demo 第一版僅支援 EEGMMIDB 的 .edf 檔案",
            details={"received_extension": file_path.suffix or "(none)"},
        )
    if not file_path.is_file():
        raise PipelineError("FILE_NOT_FOUND", "找不到指定的 EEG 檔案", status_code=404)
    try:
        raw = mne.io.read_raw_edf(str(file_path), preload=True, verbose="ERROR")
    except Exception as exc:
        raise PipelineError("READ_FAILED", f"無法讀取 EDF 檔案：{exc}", status_code=422) from exc
    return prepare_raw(raw, ica_mode=ica_mode)


def extract_epochs(prepared: PreparedRecording) -> EpochData:
    raw = prepared.cleaned_raw
    try:
        events, _ = mne.events_from_annotations(
            raw, event_id={"T1": 1, "T2": 2}, verbose="ERROR"
        )
    except Exception as exc:
        raise PipelineError("EVENT_EXTRACTION_FAILED", f"事件註記解析失敗：{exc}", status_code=422) from exc
    if len(events) == 0:
        raise PipelineError(
            "MISSING_EVENTS",
            "檔案缺少 T1／T2 事件標註；本 Demo 僅支援 EEGMMIDB run 4／8／12 的運動想像資料",
        )
    counts = {int(code): int(np.sum(events[:, 2] == code)) for code in (1, 2)}
    missing_codes = [label for code, label in ((1, "T1"), (2, "T2")) if counts.get(code, 0) == 0]
    if missing_codes:
        raise PipelineError(
            "MISSING_EVENTS",
            "檔案缺少事件類別：" + ", ".join(missing_codes),
            details={"event_counts": {"T1": counts.get(1, 0), "T2": counts.get(2, 0)}},
        )
    try:
        epochs = mne.Epochs(
            raw,
            events,
            event_id={"T1": 1, "T2": 2},
            tmin=TMIN_SEC,
            tmax=TMAX_SEC,
            baseline=None,
            reject_by_annotation=True,
            preload=True,
            verbose="ERROR",
        )
    except Exception as exc:
        raise PipelineError("EPOCHING_FAILED", f"Epoching 失敗：{exc}", status_code=422) from exc
    if len(epochs) == 0:
        raise PipelineError("NO_EPOCHS", "沒有可用的 epochs（可能全數被 annotation 排除）")
    data_volts = np.asarray(epochs.get_data(copy=True), dtype=np.float64)
    if data_volts.ndim != 3 or data_volts.shape[1] != len(CANONICAL_CHANNELS):
        raise PipelineError(
            "UNEXPECTED_EPOCH_SHAPE",
            f"epoch 形狀不符：{list(data_volts.shape)}，預期通道數 {len(CANONICAL_CHANNELS)}",
        )
    if data_volts.shape[2] != EPOCH_SAMPLES:
        raise PipelineError(
            "UNEXPECTED_EPOCH_SHAPE",
            f"epoch 取樣點數不符：{data_volts.shape[2]}，預期 {EPOCH_SAMPLES}",
        )
    labels = (np.asarray(epochs.events[:, 2]) == 2).astype(np.int64)
    onsets = (np.asarray(epochs.events[:, 0]) - float(raw.first_samp)) / float(prepared.sfreq)
    codes = [CLASS_CODES[int(label)] for label in labels.tolist()]
    return EpochData(
        data_volts=data_volts,
        labels=labels,
        onsets_sec=onsets.astype(np.float64),
        codes=codes,
    )


def _round_series(values: np.ndarray, digits: int = 4) -> list[float]:
    return [round(float(value), digits) for value in np.asarray(values).tolist()]


def waveform_payload(prepared: PreparedRecording, *, max_points: int = 1200) -> dict[str, Any]:
    n_times = int(prepared.raw_uv.shape[1])
    step = max(1, int(math.ceil(n_times / float(max_points))))
    indices = list(range(0, n_times, step))
    if indices[-1] != n_times - 1:
        indices.append(n_times - 1)
    display_indices = [CANONICAL_CHANNELS.index(name) for name in DISPLAY_CHANNELS]
    times = np.asarray(indices, dtype=np.float64) / prepared.sfreq
    return {
        "channels": list(DISPLAY_CHANNELS),
        "times_sec": _round_series(times, 4),
        "raw_uv": {
            name: _round_series(prepared.raw_uv[index, indices])
            for name, index in zip(DISPLAY_CHANNELS, display_indices)
        },
        "filtered_uv": {
            name: _round_series(prepared.filtered_uv[index, indices])
            for name, index in zip(DISPLAY_CHANNELS, display_indices)
        },
        "ica_cleaned_uv": {
            name: _round_series(prepared.cleaned_uv[index, indices])
            for name, index in zip(DISPLAY_CHANNELS, display_indices)
        },
        "downsampled": {
            "original_samples": n_times,
            "displayed_points": len(indices),
            "decimation_step": step,
            "unit": "uV",
        },
    }


def psd_payload(prepared: PreparedRecording) -> dict[str, Any]:
    """Welch PSD curve + five-band powers using MIA's compute_band_features."""
    volts = prepared.cleaned_uv * 1e-6
    try:
        from mne.time_frequency import psd_array_welch

        n_fft = min(512, int(volts.shape[1]))
        n_overlap = max(0, (n_fft * 3) // 4)
        psd_array, freqs = psd_array_welch(
            np.asarray(volts, dtype=np.float64),
            sfreq=prepared.sfreq,
            fmin=0.5,
            fmax=45.0,
            n_fft=n_fft,
            n_overlap=n_overlap,
            average="mean",
            verbose="ERROR",
        )
        freqs_arr = np.asarray(freqs, dtype=np.float64)
        if freqs_arr.ndim > 1:
            freqs_arr = freqs_arr[0]
        psd_arr = np.asarray(psd_array, dtype=np.float64)
        if psd_arr.ndim == 2:
            psd_arr = np.mean(psd_arr, axis=0)
        curve = np.maximum(psd_arr * 1e12, 0.0)
    except Exception as exc:
        raise PipelineError("PSD_FAILED", f"PSD 計算失敗：{exc}", status_code=422) from exc

    try:
        band_features = compute_band_features(volts, prepared.sfreq, torch.device("cpu"))
    except Exception as exc:
        raise PipelineError("PSD_FAILED", f"頻帶功率計算失敗：{exc}", status_code=422) from exc

    channel_bands: dict[str, dict[str, dict[str, float]]] = {}
    for index, channel in enumerate(CANONICAL_CHANNELS):
        channel_bands[channel] = {
            "absolute": {
                band: round(float(band_features["abs"][band][index]), 6) for band in BAND_NAMES
            },
            "relative": {
                band: round(float(band_features["rel"][band][index]), 6) for band in BAND_NAMES
            },
        }
    mean_abs = {
        band: round(
            float(np.mean([band_features["abs"][band][index] for index in range(len(CANONICAL_CHANNELS))])),
            6,
        )
        for band in BAND_NAMES
    }
    mean_rel = {
        band: round(
            float(np.mean([band_features["rel"][band][index] for index in range(len(CANONICAL_CHANNELS))])),
            6,
        )
        for band in BAND_NAMES
    }
    return {
        "source": "ica_cleaned" if prepared.ica["mode"] == ICA_MODE_FLAGGED else "filtered",
        "freqs_hz": _round_series(freqs_arr, 4),
        "power_uv2_per_hz": _round_series(np.maximum(curve, 0.0), 6),
        "band_power_mean": {"absolute": mean_abs, "relative": mean_rel},
        "per_channel": channel_bands,
        "channels": list(CANONICAL_CHANNELS),
        "units": {"frequency": "Hz", "power": "uV^2/Hz", "band_power": "uV^2"},
        "method": "MNE welch PSD curve + MIA PyTorch Welch band powers (compute_band_features)",
    }


def file_sha256(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()
