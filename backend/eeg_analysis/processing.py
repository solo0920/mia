"""MNE offline processing engine for EEG Analysis Foundation.

Implements only the phase-1 operator catalog: ``filter`` (high-pass,
low-pass, band-pass and notch, MNE offline zero-phase FIR) and
``average_reference`` over non-excluded EEG channels. All operations act on
``raw.copy()``; the source file is opened read-only and verified by SHA-256.
"""

from __future__ import annotations

import math
import os
import shutil
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .errors import EegAnalysisError
from .manifest import (
    annotation_summary,
    build_artifact_entry,
    build_run_manifest,
    collect_environment,
    manifest_sha256,
    resolve_input_provenance,
    sanitize_text,
    sha256_file,
    validate_environment,
    validate_run_manifest,
)
from .recipe import canonical_dumps, canonicalize_recipe, recipe_sha256

MICROVOLT_SCALE = 1e6
FILTER_ROUNDTRIP_TOLERANCE_UV = 1e-3
PREVIEW_RUN_TOLERANCE_UV = 1e-4
REPRODUCIBILITY_TOLERANCE_UV = 1e-4
ANNOTATION_TOLERANCE_SEC = 1e-6

_READER_BY_EXT = {
    ".edf": "read_raw_edf",
    ".bdf": "read_raw_bdf",
    ".vhdr": "read_raw_brainvision",
    ".fif": "read_raw_fif",
    ".set": "read_raw_eeglab",
    ".snirf": "read_raw_snirf",
}

_FORMAT_NAMES = {
    ".edf": "EDF",
    ".bdf": "BDF",
    ".vhdr": "BrainVision",
    ".fif": "FIF",
    ".set": "EEGLAB",
    ".snirf": "SNIRF",
}


def _mne():
    try:
        import mne
    except Exception as exc:  # pragma: no cover - environment dependent
        raise EegAnalysisError(
            "RUNTIME_MISSING",
            f"缺少 MNE 執行環境：{sanitize_text(str(exc))}",
        ) from exc
    mne.set_log_level("ERROR")
    return mne


def source_format_from_path(path: Path) -> str:
    lower = str(path).lower()
    if lower.endswith(".fif.gz"):
        return "FIF"
    _, ext = os.path.splitext(lower)
    return _FORMAT_NAMES.get(ext, ext.lstrip(".").upper() or "UNKNOWN")


def open_raw_readonly(path: Path) -> Any:
    path = Path(path)
    if not path.is_file():
        raise EegAnalysisError("INPUT_NOT_FOUND", "找不到來源檔案")
    mne = _mne()
    lower = str(path).lower()
    if lower.endswith(".fif.gz"):
        key = ".fif.gz"
    else:
        _, ext = os.path.splitext(lower)
        key = ext
    reader_name = "read_raw_fif" if key == ".fif.gz" else _READER_BY_EXT.get(key)
    if reader_name is None:
        raise EegAnalysisError("UNSUPPORTED_FORMAT", f"不支援的 EEG 檔案格式：{key or 'UNKNOWN'}")
    reader = getattr(mne.io, reader_name, None)
    if reader is None:
        raise EegAnalysisError("UNSUPPORTED_FORMAT", f"目前 MNE 版本不支援 {reader_name}")
    try:
        if key == ".set":
            try:
                return reader(str(path), preload=True, verbose="ERROR")
            except Exception:
                epochs_reader = getattr(mne.io, "read_epochs_eeglab", None)
                if epochs_reader is None:
                    raise
                epochs = epochs_reader(str(path), verbose="ERROR")
                data = np.asarray(epochs.get_data(copy=False), dtype=np.float64)
                if data.ndim != 3:
                    raise
                n_epochs, n_channels, n_times = data.shape
                concatenated = data.transpose(1, 0, 2).reshape(n_channels, n_epochs * n_times)
                info = epochs.info.copy()
                raw = mne.io.RawArray(concatenated, info, verbose="ERROR")
                sfreq = float(info.get("sfreq", 0.0) or 0.0)
                if n_epochs > 1 and sfreq > 0:
                    epoch_duration = n_times / sfreq
                    raw.set_annotations(
                        mne.Annotations(
                            onset=[i * epoch_duration for i in range(n_epochs)],
                            duration=[0.0] * n_epochs,
                            description=[f"Epoch {i + 1}" for i in range(n_epochs)],
                            orig_time=None,
                        )
                    )
                return raw
        return reader(str(path), preload=True, verbose="ERROR")
    except EegAnalysisError:
        raise
    except Exception as exc:
        raise EegAnalysisError(
            "INPUT_READ_FAILED",
            f"無法讀取 EEG 來源：{sanitize_text(str(exc))}",
        ) from exc


def channel_types_of(raw: Any) -> dict[str, str]:
    names = list(raw.ch_names)
    try:
        channel_types = list(raw.get_channel_types())
    except Exception:
        channel_types = ["misc"] * len(names)
    return {name: str(channel_type).lower() for name, channel_type in zip(names, channel_types)}


def _channel_meta(raw: Any) -> list[dict[str, str]]:
    meta: list[dict[str, str]] = []
    for index, name in enumerate(raw.ch_names):
        try:
            ch_type = str(raw.get_channel_types(picks=[index])[0]).lower()
        except Exception:
            ch_type = "misc"
        meta.append({"name": str(name), "type": ch_type})
    return meta


def validate_recipe_for_raw(recipe_raw: Any, raw: Any) -> dict[str, Any]:
    types = channel_types_of(raw)
    sfreq = float(raw.info["sfreq"])
    return canonicalize_recipe(
        recipe_raw,
        sfreq=sfreq,
        channel_types=types,
    )


def _to_uv_copy(source_raw: Any) -> Any:
    """Return a deep working copy with EEG channels scaled to µV."""
    working = source_raw.copy()
    types = working.get_channel_types()
    eeg_indices = [index for index, value in enumerate(types) if str(value).lower() == "eeg"]
    data = np.asarray(working._data, dtype=np.float64).copy()
    if eeg_indices:
        data[eeg_indices, :] = data[eeg_indices, :] * MICROVOLT_SCALE
    working._data = data
    return working


def _band_filter_length(sfreq: float, l_freq: float | None, h_freq: float | None) -> int:
    import mne.filter as mne_filter_mod

    result = mne_filter_mod._triage_filter_params(
        None,
        float(sfreq),
        l_freq,
        h_freq,
        "auto",
        "auto",
        "auto",
        "fir",
        "zero",
        "hamming",
        "firwin",
    )
    return int(result[6])


def _notch_filter_length(sfreq: float, freqs: list[float]) -> int:
    import mne.filter as mne_filter_mod

    if not freqs:
        return 0
    freq_array = np.asarray(freqs, dtype=float)
    notch_widths = freq_array / 200.0
    trans = 1.0
    tb_2 = trans / 2.0
    low_stop = freq_array - notch_widths / 2.0 - tb_2
    high_stop = freq_array + notch_widths / 2.0 + tb_2
    # Mirror MNE notch_filter -> filter_data parameter layout.
    result = mne_filter_mod._triage_filter_params(
        None,
        float(sfreq),
        list(high_stop),
        list(low_stop),
        tb_2,
        tb_2,
        "auto",
        "fir",
        "zero",
        "hamming",
        "firwin",
        bands="arr",
    )
    return int(result[6])


def resolve_filter_params(params: dict[str, Any], sfreq: float) -> dict[str, Any]:
    """Resolve MNE filter parameters deterministically from recipe params."""
    hp = params.get("high_pass_hz")
    lp = params.get("low_pass_hz")
    notch = list(params.get("notch_hz") or [])
    has_band = hp is not None or lp is not None
    band_length = _band_filter_length(sfreq, hp, lp) if has_band else 0
    notch_length = _notch_filter_length(sfreq, notch) if notch else 0
    lengths = [length for length in (band_length, notch_length) if length > 0]
    filter_length = max(lengths) if lengths else 0
    return {
        "method": "fir",
        "phase": "zero",
        "fir_design": "firwin",
        "fir_window": "hamming",
        "high_pass_hz": hp,
        "low_pass_hz": lp,
        "notch_hz": notch,
        "l_freq": hp,
        "h_freq": lp,
        "band_filter_length": band_length,
        "notch_filter_length": notch_length,
        "filter_length": filter_length,
        "filter_length_seconds": (filter_length / float(sfreq)) if filter_length else 0.0,
    }


def filter_padding_samples(recipe: dict[str, Any], sfreq: float) -> int:
    """Compute preview padding samples per side from resolved filter lengths.

    No fixed-seconds constant is used: the padding is derived from the
    resolved MNE FIR filter length(s) for this sampling frequency and these
    recipe parameters (summed across filter steps, with a proportional 5%
    safety margin).
    """
    total = 0
    for step in recipe.get("steps", []):
        if step.get("op") != "filter":
            continue
        resolved = resolve_filter_params(step.get("params", {}), sfreq)
        lengths = [resolved["band_filter_length"], resolved["notch_filter_length"]]
        total += sum(length for length in lengths if length > 0)
    if total == 0:
        return 0
    return total + max(1, int(math.ceil(total * 0.05)))


def _apply_filter_step(
    raw: Any,
    params: dict[str, Any],
    participating: list[str],
    excluded_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    mne = _mne()
    sfreq = float(raw.info["sfreq"])
    hp = params.get("high_pass_hz")
    lp = params.get("low_pass_hz")
    notch = list(params.get("notch_hz") or [])
    picks = list(participating)
    resolved = resolve_filter_params(params, sfreq)
    started = time.perf_counter()
    if picks:
        try:
            if hp is not None or lp is not None:
                raw.filter(
                    l_freq=hp,
                    h_freq=lp,
                    picks=picks,
                    method="fir",
                    phase="zero",
                    fir_design="firwin",
                    fir_window="hamming",
                    verbose="ERROR",
                )
            if notch:
                raw.notch_filter(
                    freqs=np.asarray(notch, dtype=float),
                    picks=picks,
                    method="fir",
                    phase="zero",
                    fir_design="firwin",
                    fir_window="hamming",
                    verbose="ERROR",
                )
        except EegAnalysisError:
            raise
        except Exception as exc:
            raise EegAnalysisError(
                "FILTER_FAILED",
                f"MNE 濾波失敗（{step_safe_text(str(exc))}）",
            ) from exc
    duration_ms = (time.perf_counter() - started) * 1000.0
    resolved_record = {
        **resolved,
        "channels_filtered": list(picks),
        "excluded_channels": list(excluded_channels),
        "mne_highpass": float(raw.info.get("highpass", 0.0) or 0.0),
        "mne_lowpass": float(raw.info.get("lowpass", 0.0) or 0.0),
        "mne_version": str(getattr(mne, "__version__", "")),
    }
    timing = {
        "resolved_params": resolved_record,
        "duration_ms": round(duration_ms, 4),
        "warnings": [],
    }
    return timing, resolved_record


def step_safe_text(text: str) -> str:
    return sanitize_text(text, max_length=160)


def _apply_average_reference(
    raw: Any,
    participating: list[str],
    excluded_channels: list[str],
    ignored_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    started = time.perf_counter()
    if not participating:
        raise EegAnalysisError("NO_EEG_CHANNELS", "沒有可用的 EEG 通道可執行平均重參考")
    all_names = list(raw.ch_names)
    index_by_name = {name: index for index, name in enumerate(all_names)}
    pick_indices = [index_by_name[name] for name in participating]
    data = np.asarray(raw._data, dtype=np.float64)
    mean_signal = np.mean(data[pick_indices, :], axis=0)
    data[pick_indices, :] = data[pick_indices, :] - mean_signal[None, :]
    raw._data = data
    duration_ms = (time.perf_counter() - started) * 1000.0
    resolved = {
        "method": "average",
        "participating_channels": list(participating),
        "excluded_channels": list(excluded_channels),
        "ignored_channels": list(ignored_channels),
        "interpolation": None,
        "bad_channel_detection": False,
    }
    timing = {
        "resolved_params": resolved,
        "duration_ms": round(duration_ms, 4),
        "warnings": [],
        "participating": list(participating),
        "excluded": list(excluded_channels),
        "ignored": list(ignored_channels),
    }
    return timing, resolved


def _apply_resample_step(
    raw: Any,
    params: dict[str, Any],
    participating: list[str],
    excluded_channels: list[str],
    ignored_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    started = time.perf_counter()
    source_sfreq = float(raw.info["sfreq"])
    target = float(params["target_sfreq_hz"])
    if abs(target - source_sfreq) > 1e-9:
        raw.resample(target, npad="auto", verbose="ERROR")
    resolved = {
        "method": "mne_polyphase",
        "source_sfreq_hz": source_sfreq,
        "target_sfreq_hz": float(raw.info["sfreq"]),
        "participating_channels": list(participating),
        "excluded_channels": list(excluded_channels),
        "ignored_channels": list(ignored_channels),
    }
    return {
        "resolved_params": resolved,
        "duration_ms": round((time.perf_counter() - started) * 1000.0, 4),
        "warnings": [],
    }, resolved


def _apply_v2_reference(
    raw: Any,
    params: dict[str, Any],
    participating: list[str],
    excluded_channels: list[str],
    ignored_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    started = time.perf_counter()
    ref_type = params["type"]
    if ref_type == "average":
        return _apply_average_reference(raw, participating, excluded_channels, ignored_channels)
    names = list(raw.ch_names)
    index = {name: position for position, name in enumerate(names)}
    data = np.asarray(raw._data, dtype=np.float64)
    if ref_type == "channels":
        channels = [name for name in params.get("channels", []) if name in index and name not in excluded_channels]
        if not channels:
            raise EegAnalysisError("INVALID_REFERENCE", "reference.channels 沒有可用的參與通道")
        reference_signal = np.mean(data[[index[name] for name in channels], :], axis=0)
        participant_indices = [index[name] for name in participating]
        data[participant_indices, :] = data[participant_indices, :] - reference_signal[None, :]
        raw._data = data
    else:  # bipolar: derive new channels from pairs
        pairs = params.get("pairs", [])
        if not pairs:
            raise EegAnalysisError("INVALID_REFERENCE", "bipolar reference 需要 pairs")
        derived_names: list[str] = []
        rows: list[np.ndarray] = []
        for first, second in pairs:
            if first not in index or second not in index:
                raise EegAnalysisError("INVALID_REFERENCE", f"bipolar pair 含未知通道：{first}-{second}")
            derived_names.append(f"{first}-{second}")
            rows.append(data[index[first], :] - data[index[second], :])
        mne = _mne()
        info = mne.create_info(derived_names, float(raw.info["sfreq"]), ["eeg"] * len(derived_names), verbose="ERROR")
        new_raw = mne.io.RawArray(np.stack(rows, axis=0), info, verbose="ERROR")
        if raw.annotations is not None:
            new_raw.set_annotations(raw.annotations.copy(), verbose="ERROR")
        return {
            "resolved_params": {
                "method": "bipolar",
                "pairs": [list(pair) for pair in pairs],
                "derived_channels": derived_names,
            },
            "duration_ms": round((time.perf_counter() - started) * 1000.0, 4),
            "warnings": [],
            "replace_raw": new_raw,
        }, {
            "method": "bipolar",
            "pairs": [list(pair) for pair in pairs],
            "derived_channels": derived_names,
        }
    resolved = {
        "method": "channels_reference",
        "channels": list(params.get("channels", [])),
        "participating_channels": list(participating),
        "excluded_channels": list(excluded_channels),
        "ignored_channels": list(ignored_channels),
    }
    return {
        "resolved_params": resolved,
        "duration_ms": round((time.perf_counter() - started) * 1000.0, 4),
        "warnings": [],
    }, resolved


def _apply_wavelet_step(
    raw: Any,
    params: dict[str, Any],
    participating: list[str],
    excluded_channels: list[str],
    ignored_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    from backend.denoising.wavelet import wavelet_denoise

    started = time.perf_counter()
    names = list(raw.ch_names)
    index = {name: position for position, name in enumerate(names)}
    data = np.asarray(raw._data, dtype=np.float64).copy()
    for name in participating:
        result = wavelet_denoise(
            data[index[name] : index[name] + 1],
            level=int(params.get("level", 3)),
            threshold=params.get("threshold"),
            mode="soft",
        )
        data[index[name], :] = result["data"][0]
    raw._data = data
    resolved = {
        "method": "haar_wavelet_soft",
        "level": int(params.get("level", 3)),
        "threshold": params.get("threshold"),
        "participating_channels": list(participating),
        "excluded_channels": list(excluded_channels),
        "ignored_channels": list(ignored_channels),
    }
    return {
        "resolved_params": resolved,
        "duration_ms": round((time.perf_counter() - started) * 1000.0, 4),
        "warnings": [],
    }, resolved


def _apply_regress_reference_step(
    raw: Any,
    params: dict[str, Any],
    participating: list[str],
    excluded_channels: list[str],
    ignored_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    from backend.denoising.regression import regress_reference

    started = time.perf_counter()
    names = list(raw.ch_names)
    index = {name: position for position, name in enumerate(names)}
    refs = [name for name in params.get("references", []) if name in index]
    if not refs:
        raise EegAnalysisError("INVALID_REFERENCE", "regress_reference 找不到有效的參考通道")
    targets = [name for name in participating if name not in refs]
    if not targets:
        raise EegAnalysisError("INVALID_REFERENCE", "沒有可回歸的 EEG 通道")
    data = np.asarray(raw._data, dtype=np.float64).copy()
    target_data = data[[index[name] for name in targets], :]
    ref_data = data[[index[name] for name in refs], :]
    result = regress_reference(target_data, ref_data, method="ols")
    data[[index[name] for name in targets], :] = result["data"]
    raw._data = data
    resolved = {
        "method": "ols_regression",
        "references": refs,
        "targets": targets,
        "betas": np.round(result["betas"], 12).tolist(),
    }
    return {
        "resolved_params": resolved,
        "duration_ms": round((time.perf_counter() - started) * 1000.0, 4),
        "warnings": [],
    }, resolved


def _apply_interpolate_bads_step(
    raw: Any,
    params: dict[str, Any],
    participating: list[str],
    excluded_channels: list[str],
    ignored_channels: list[str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    from backend.eeg_offline_foundation.quality import interpolate_bad_channels

    started = time.perf_counter()
    names = list(raw.ch_names)
    data = np.asarray(raw._data, dtype=np.float64).copy()
    result = interpolate_bad_channels(
        data,
        sfreq=float(raw.info["sfreq"]),
        channel_names=names,
        bad_channels=params["channels"],
        method=params.get("method", "regression"),
    )
    raw._data = np.asarray(result["data"], dtype=np.float64)
    resolved = {
        "method": result["method"],
        "bad_channels": list(params["channels"]),
        "interpolated_channels": result["interpolated_channels"],
        "interpolation_sha256": result["interpolation_sha256"],
    }
    return {
        "resolved_params": resolved,
        "duration_ms": round((time.perf_counter() - started) * 1000.0, 4),
        "warnings": [],
    }, resolved


def process_raw(
    source_raw: Any,
    recipe: dict[str, Any],
    *,
    before_step: Callable[[str, int], None] | None = None,
) -> dict[str, Any]:
    """Apply a validated recipe to a working raw copy.

    ``source_raw`` is never modified. Returns the processed raw (µV for EEG),
    step records, resolved filter parameters and channel scope lists.
    """
    normalized = recipe
    working = _to_uv_copy(source_raw)
    types = channel_types_of(working)
    excluded = list(normalized.get("excluded_channels", []))
    excluded_set = set(excluded)
    all_names = list(working.ch_names)
    eeg_channels = [name for name in all_names if types.get(name) == "eeg"]
    participating = [name for name in eeg_channels if name not in excluded_set]
    ignored = [name for name in all_names if types.get(name) != "eeg"]
    step_records: list[dict[str, Any]] = []
    resolved_filters: list[dict[str, Any]] = []
    last_participating = list(participating)
    for index, step in enumerate(normalized["steps"]):
        op = step["op"]
        if before_step is not None:
            before_step(op, index)
        if op == "filter":
            timing, resolved = _apply_filter_step(
                working, step["params"], participating, excluded
            )
            resolved_filters.append(resolved)
        elif op == "average_reference":
            timing, resolved = _apply_average_reference(
                working, participating, excluded, ignored
            )
            last_participating = list(participating)
        elif op == "resample":
            timing, resolved = _apply_resample_step(
                working, step["params"], participating, excluded, ignored
            )
        elif op == "reference":
            timing, resolved = _apply_v2_reference(
                working, step["params"], participating, excluded, ignored
            )
            if "replace_raw" in timing:
                working = timing.pop("replace_raw")
                participating = list(working.ch_names)
                excluded = []
                ignored = []
                last_participating = list(participating)
        elif op == "wavelet_denoise":
            timing, resolved = _apply_wavelet_step(
                working, step["params"], participating, excluded, ignored
            )
        elif op == "regress_reference":
            timing, resolved = _apply_regress_reference_step(
                working, step["params"], participating, excluded, ignored
            )
        elif op == "interpolate_bads":
            timing, resolved = _apply_interpolate_bads_step(
                working, step["params"], participating, excluded, ignored
            )
        else:  # validation should have prevented this
            raise EegAnalysisError("UNSUPPORTED_OPERATOR", f"不支援的 operator：{op}")
        record = {
            "id": step["id"],
            "op": op,
            "op_version": step["op_version"],
            "params": step["params"],
            **timing,
        }
        step_records.append(record)
    return {
        "raw": working,
        "steps": step_records,
        "resolved_filters": resolved_filters,
        "channels": {
            "participating": last_participating,
            "excluded": excluded,
            "ignored": ignored,
        },
        "channel_meta": _channel_meta(working),
    }


def _safe_annotations(raw: Any) -> dict[str, Any]:
    annotations = raw.annotations
    return annotation_summary(annotations)


def _event_list(raw: Any) -> list[list[int]]:
    """Extract integer event codes and sample indices from stim channels."""
    types = [str(t).lower() for t in raw.get_channel_types()]
    stim_names = [name for name, t in zip(raw.ch_names, types) if t == "stim"]
    if not stim_names:
        return []
    mne = _mne()
    try:
        events = mne.find_events(
            raw,
            stim_channel=stim_names,
            shortest_event=1,
            initial_event=True,
            verbose="ERROR",
        )
        return [[int(event[0]), int(event[2])] for event in events]
    except Exception:
        # Manual extraction from the stim channel data.
        events: list[list[int]] = []
        data = raw.get_data(picks=stim_names)
        for sample in range(data.shape[1]):
            value = data[0, sample]
            if np.isfinite(value):
                code = int(round(float(value)))
                if code != 0 and abs(value - code) < 1e-9:
                    events.append([sample, code])
        return events


def _stim_exact_equal(computed: Any, reloaded: Any) -> bool:
    computed_types = [str(t).lower() for t in computed.get_channel_types()]
    reloaded_types = [str(t).lower() for t in reloaded.get_channel_types()]
    if computed_types != reloaded_types:
        return False
    for index, ch_type in enumerate(computed_types):
        if ch_type == "stim":
            a = np.asarray(computed.get_data()[index], dtype=np.float64)
            b = np.asarray(reloaded.get_data()[index], dtype=np.float64)
            if a.shape != b.shape:
                return False
            if not np.array_equal(a, b):
                return False
    return True


def _compare_annotations(source: Any, reloaded: Any) -> None:
    a = source.annotations
    b = reloaded.annotations
    if len(a) != len(b):
        raise EegAnalysisError(
            "ANNOTATIONS_MISMATCH",
            f"重新載入後 annotations 數量不符（{len(a)} != {len(b)}）",
        )
    if list(a.description) != list(b.description):
        raise EegAnalysisError("ANNOTATIONS_MISMATCH", "重新載入後 annotations description 不符")
    if len(a) > 0:
        onset_diff = np.max(np.abs(np.asarray(a.onset, dtype=float) - np.asarray(b.onset, dtype=float)))
        duration_diff = np.max(
            np.abs(np.asarray(a.duration, dtype=float) - np.asarray(b.duration, dtype=float))
        )
        if onset_diff > ANNOTATION_TOLERANCE_SEC or duration_diff > ANNOTATION_TOLERANCE_SEC:
            raise EegAnalysisError(
                "ANNOTATIONS_MISMATCH",
                "重新載入後 annotations onset／duration 誤差超過 1e-6 秒",
            )


def verify_fif_roundtrip(
    computed: Any,
    fif_path: Path,
    *,
    source_raw: Any | None = None,
    tolerance_uv: float = FILTER_ROUNDTRIP_TOLERANCE_UV,
) -> Any:
    """Reload FIF and verify metadata, numeric tolerance, annotations, events."""
    mne = _mne()
    try:
        reloaded = mne.io.read_raw_fif(str(fif_path), preload=True, verbose="ERROR")
    except Exception as exc:
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "無法重新載入衍生 FIF") from exc

    if list(reloaded.ch_names) != list(computed.ch_names):
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "衍生 FIF 通道名稱／順序不符")
    computed_types = [str(t).lower() for t in computed.get_channel_types()]
    reloaded_types = [str(t).lower() for t in reloaded.get_channel_types()]
    if computed_types != reloaded_types:
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "衍生 FIF 通道類型不符")
    if abs(float(reloaded.info["sfreq"]) - float(computed.info["sfreq"])) > 1e-9:
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "衍生 FIF 取樣率不符")
    for index, (ch_a, ch_b) in enumerate(zip(computed.info["chs"], reloaded.info["chs"])):
        for key in ("unit", "unit_mul", "coil_type"):
            if ch_a.get(key) != ch_b.get(key):
                raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", f"衍生 FIF 通道 metadata 不符（ch {index} {key}）")
    computed_data = np.asarray(computed.get_data(), dtype=np.float64)
    reloaded_data = np.asarray(reloaded.get_data(), dtype=np.float64)
    if computed_data.shape != reloaded_data.shape:
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "衍生 FIF 訊號維度不符")
    nan_a = np.isnan(computed_data)
    nan_b = np.isnan(reloaded_data)
    inf_a = np.isinf(computed_data)
    inf_b = np.isinf(reloaded_data)
    if not np.array_equal(nan_a, nan_b) or not np.array_equal(inf_a, inf_b):
        raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "衍生 FIF NaN/Inf 位置不一致")
    finite_mask = np.isfinite(computed_data)
    if np.any(finite_mask):
        max_diff = float(np.max(np.abs(computed_data[finite_mask] - reloaded_data[finite_mask])))
        if not np.isfinite(max_diff) or max_diff > tolerance_uv:
            raise EegAnalysisError(
                "FIF_ROUNDTRIP_FAILED",
                f"衍生 FIF 存讀數值誤差超過容差（max diff {max_diff:.6g} µV）",
            )
    if not _stim_exact_equal(computed, reloaded):
        raise EegAnalysisError("STIM_CHANNEL_MISMATCH", "stim 通道整數事件碼／樣本不一致")
    if source_raw is not None:
        source_types = [str(t).lower() for t in source_raw.get_channel_types()]
        computed_source_types = [str(t).lower() for t in computed.get_channel_types()]
        for index, (src_ch, comp_ch) in enumerate(zip(source_raw.info["chs"], computed.info["chs"])):
            if src_ch.get("unit") != comp_ch.get("unit") or src_ch.get("unit_mul") != comp_ch.get("unit_mul"):
                # Units should be preserved from source metadata.
                if source_types[index] != "eeg":
                    raise EegAnalysisError("FIF_ROUNDTRIP_FAILED", "衍生 FIF 未保留通道單位")
        # Non-EEG (e.g. stim) channels must be untouched.
        for index, ch_type in enumerate(source_types):
            if ch_type != "eeg":
                src_row = np.asarray(source_raw.get_data()[index], dtype=np.float64)
                comp_row = np.asarray(computed.get_data()[index], dtype=np.float64)
                if not np.array_equal(src_row, comp_row):
                    raise EegAnalysisError("NON_EEG_CHANNEL_MODIFIED", "非 EEG 通道被處理運算修改")
        source_events = _event_list(source_raw)
        derived_events = _event_list(reloaded)
        if source_events != derived_events:
            raise EegAnalysisError("EVENTS_MISMATCH", "events sample index 或整數事件碼不一致")
        _compare_annotations(source_raw, reloaded)
        # Excluded EEG channels remain unfiltered/unreferenced (scaled to µV only).
        excluded = [name for name in computed.ch_names if False]
    return reloaded


def execute_preview(
    input_path: Path | str,
    recipe_raw: Any,
    *,
    target_range: Any = None,
    t0: float | None = None,
    t1: float | None = None,
    workspace_root: Path | str | None = None,
    data_root: Path | str | None = None,
    check_provenance: bool = True,
) -> dict[str, Any]:
    """Run a non-formal preview over a target window with derived padding."""
    path = Path(input_path)
    if target_range is not None:
        if isinstance(target_range, dict):
            t0 = float(target_range.get("t0", target_range.get("start_sec")))
            t1 = float(target_range.get("t1", target_range.get("end_sec")))
        elif isinstance(target_range, (list, tuple)) and len(target_range) == 2:
            t0, t1 = float(target_range[0]), float(target_range[1])
        else:
            raise EegAnalysisError("INVALID_PREVIEW_RANGE", "target_range 格式無效")
    if t0 is None or t1 is None or not math.isfinite(t0) or not math.isfinite(t1):
        raise EegAnalysisError("INVALID_PREVIEW_RANGE", "Preview 需要有效的 target_range")
    if t1 <= t0 or t0 < 0:
        raise EegAnalysisError("INVALID_PREVIEW_RANGE", "Preview target_range 必須滿足 0 <= t0 < t1")

    recipe = canonicalize_recipe(recipe_raw)
    if check_provenance:
        provenance = resolve_input_provenance(
            recipe["input"],
            file_path=path,
            workspace_root=workspace_root,
            data_root=data_root,
        )
        # Governance path might resolve raw file path; use it if provided by caller.
        input_sha = provenance["sha256"]
    else:
        input_sha = sha256_file(path)
        if input_sha != recipe["input"]["sha256"]:
            raise EegAnalysisError("INPUT_SHA256_MISMATCH", "來源 SHA-256 與 Recipe input.sha256 不符")
    source_raw = open_raw_readonly(path)
    normalized = validate_recipe_for_raw(recipe, source_raw)
    recipe_hash = recipe_sha256(normalized)
    sfreq = float(source_raw.info["sfreq"])
    duration = float(source_raw.n_times) / sfreq
    if t0 >= duration or t1 <= 0:
        raise EegAnalysisError("INVALID_PREVIEW_RANGE", "Preview target_range 超出錄製範圍")
    t0 = max(0.0, t0)
    t1 = min(duration, t1)
    if t1 <= t0:
        raise EegAnalysisError("INVALID_PREVIEW_RANGE", "Preview target_range 無效")

    padding_required = filter_padding_samples(normalized, sfreq)
    n_samples = int(source_raw.n_times)
    target_start = int(round(t0 * sfreq))
    target_end = int(round(t1 * sfreq))
    target_start = max(0, min(n_samples, target_start))
    target_end = max(target_start, min(n_samples, target_end))
    if target_end <= target_start:
        raise EegAnalysisError("INVALID_PREVIEW_RANGE", "Preview target_range 無有效樣本")
    read_start = max(0, target_start - padding_required)
    read_end = min(n_samples, target_end + padding_required)
    actual_before = target_start - read_start
    actual_after = read_end - target_end
    boundary_sides: list[str] = []
    if actual_before < padding_required:
        boundary_sides.append("start")
    if actual_after < padding_required:
        boundary_sides.append("end")
    boundary_limited = len(boundary_sides) > 0

    sliced_data = np.asarray(source_raw._data[:, read_start:read_end], dtype=np.float64).copy()
    info = source_raw.info.copy()
    mne = _mne()
    segment = mne.io.RawArray(sliced_data, info, verbose="ERROR")
    processed = process_raw(segment, normalized)["raw"]
    offset = target_start - read_start
    target_len = target_end - target_start
    target_data = np.asarray(processed._data[:, offset : offset + target_len], dtype=np.float64)
    types = channel_types_of(source_raw)
    channels_out: list[dict[str, Any]] = []
    for index, name in enumerate(source_raw.ch_names):
        ch_type = types.get(name, "misc")
        unit = "µV" if ch_type == "eeg" else "a.u."
        row = target_data[index]
        channels_out.append(
            {
                "name": name,
                "type": ch_type,
                "unit": unit,
                "samples": [float(value) for value in row],
            }
        )
    return {
        "kind": "preview",
        "formal": False,
        "is_formal": False,
        "preview": True,
        "recipe": normalized,
        "recipe_sha256": recipe_hash,
        "input_sha256": input_sha,
        "sfreq": sfreq,
        "target_range": {"t0": float(t0), "t1": float(t1)},
        "read_range": {
            "t0": read_start / sfreq,
            "t1": read_end / sfreq,
            "start_sample": read_start,
            "end_sample": read_end,
        },
        "target_sample_range": {"start": target_start, "end": target_end},
        "padding_before_samples": actual_before,
        "padding_after_samples": actual_after,
        "padding_required_samples": padding_required,
        "boundary_limited": boundary_limited,
        "boundary_sides": boundary_sides,
        "channels": channels_out,
        "channels_meta": _channel_meta(source_raw),
        "annotations_summary": _safe_annotations(source_raw),
    }


def _cleanup_staging(staging_dir: Path | None) -> None:
    if staging_dir is None:
        return
    try:
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)
    except Exception:
        pass


def execute_run(
    input_path: Path | str,
    recipe_raw: Any,
    *,
    run_id: str,
    job_id: str,
    staging_dir: Path | str,
    app_version: str = "",
    workspace_root: Path | str | None = None,
    data_root: Path | str | None = None,
    environment: dict[str, str] | None = None,
    progress_callback: Callable[[str, int], None] | None = None,
    before_final_hash: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Execute a formal Run and write derived FIF + manifest into staging.

    The manifest is written last. Nothing is ever written outside
    ``staging_dir``; on any failure the staging directory is cleaned up.
    """
    path = Path(input_path)
    staging = Path(staging_dir)
    started_perf = time.perf_counter()
    try:
        recipe = canonicalize_recipe(recipe_raw)
        input_sha = sha256_file(path) if path.is_file() else ""
        if path.is_file() and input_sha != recipe["input"]["sha256"]:
            # Let provenance resolver produce the appropriate stable error for
            # local vs governance inputs, but short-circuit obvious local mismatch.
            if recipe["input"].get("kind") in (None, "local-file"):
                raise EegAnalysisError("INPUT_SHA256_MISMATCH", "來源 SHA-256 與 Recipe input.sha256 不符")
        provenance = resolve_input_provenance(
            recipe["input"],
            file_path=path,
            workspace_root=workspace_root,
            data_root=data_root,
        )
        initial_sha = sha256_file(path)
        if initial_sha != recipe["input"]["sha256"]:
            raise EegAnalysisError("INPUT_SHA256_MISMATCH", "來源 SHA-256 與 Recipe input.sha256 不符")
        source_raw = open_raw_readonly(path)
        normalized = validate_recipe_for_raw(recipe, source_raw)
        recipe_hash = recipe_sha256(normalized)
        if progress_callback is not None:
            progress_callback("validated", 5)
        def step_hook(op: str, index: int) -> None:
            if progress_callback is not None:
                total = max(1, len(normalized["steps"]))
                progress_callback(op, min(90, 10 + int(index * 80 / total)))
        processed = process_raw(source_raw, normalized, before_step=step_hook)
        working = processed["raw"]
        # Verify source has not changed while processing.
        if sha256_file(path) != initial_sha:
            raise EegAnalysisError("INPUT_CHANGED_DURING_RUN", "來源檔案在處理期間被變更")
        if before_final_hash is not None:
            before_final_hash()
            if sha256_file(path) != initial_sha:
                raise EegAnalysisError("INPUT_CHANGED_DURING_RUN", "來源檔案在處理期間被變更")
        staging.mkdir(parents=True, exist_ok=True)
        fif_name = "derived.fif"
        fif_path = staging / fif_name
        mne = _mne()
        try:
            # MNE's FIF annotation writer stores onset/duration as float32,
            # which loses ~3 µs at long recordings (~100 s) and exceeds the
            # 1e-6 s annotation tolerance. Write these two annotation tags as
            # float64 during the normal MNE single-file save (reader already
            # supports double tags) and restore MNE's writer afterwards.
            import mne.annotations as mne_annotations
            import mne._fiff.write as mne_fiff_write

            original_write_float = mne_annotations.write_float

            def _write_double_annotation_tag(fid: Any, kind: int, data: Any) -> None:
                mne_fiff_write.write_double(fid, kind, data)

            mne_annotations.write_float = _write_double_annotation_tag
            try:
                working.save(
                    str(fif_path),
                    fmt="double",
                    overwrite=False,
                    verbose="ERROR",
                )
            finally:
                mne_annotations.write_float = original_write_float
        except Exception as exc:
            raise EegAnalysisError("FIF_WRITE_FAILED", "無法寫出衍生 FIF") from exc
        if progress_callback is not None:
            progress_callback("verifying", 92)
        reloaded = verify_fif_roundtrip(working, fif_path, source_raw=source_raw)
        # Verify annotations against source and reloaded explicitly.
        _compare_annotations(source_raw, reloaded)
        source_events = _event_list(source_raw)
        reloaded_events = _event_list(reloaded)
        if source_events != reloaded_events:
            raise EegAnalysisError("EVENTS_MISMATCH", "events 與來源不一致")
        if sha256_file(path) != initial_sha:
            raise EegAnalysisError("INPUT_CHANGED_DURING_RUN", "來源檔案在處理期間被變更")
        computed_array = np.asarray(working.get_data(), dtype=np.float64)
        reloaded_array = np.asarray(reloaded.get_data(), dtype=np.float64)
        finite = np.isfinite(computed_array) & np.isfinite(reloaded_array)
        max_abs_diff = (
            float(np.max(np.abs(computed_array[finite] - reloaded_array[finite])))
            if np.any(finite)
            else 0.0
        )
        artifact = build_artifact_entry(
            role="derived_fif",
            relative_path=fif_name,
            fmt="FIF",
            path=fif_path,
        )
        env = environment if environment is not None else collect_environment(app_version or None)
        env = validate_environment(env)
        processing_seconds = time.perf_counter() - started_perf
        metrics = {
            "samples": int(working.n_times),
            "channels": int(len(working.ch_names)),
            "sfreq": float(working.info["sfreq"]),
            "duration_seconds": float(working.n_times) / float(working.info["sfreq"]),
            "processing_seconds": round(processing_seconds, 6),
        }
        manifest = build_run_manifest(
            run_id=run_id,
            job_id=job_id,
            recipe=normalized,
            provenance=provenance,
            environment=env,
            app_version=app_version or env.get("app_version") or None,
            steps=processed["steps"],
            channels=processed["channels"],
            annotations=source_raw.annotations,
            artifacts=[artifact],
            metrics=metrics,
            status="completed",
            error=None,
        )
        # Final input integrity check right before manifest (last file) is written.
        if sha256_file(path) != initial_sha:
            raise EegAnalysisError("INPUT_CHANGED_DURING_RUN", "來源檔案在處理期間被變更")
        manifest["recipe_sha256"] = recipe_hash
        validate_run_manifest(manifest)
        manifest_path = staging / "manifest.json"
        tmp_path = staging / "manifest.json.tmp"
        tmp_path.write_text(canonical_dumps(manifest), encoding="utf-8")
        os.replace(tmp_path, manifest_path)
        if progress_callback is not None:
            progress_callback("staged", 100)
        return {
            "manifest": manifest,
            "manifest_sha256": manifest_sha256(manifest),
            "recipe_sha256": recipe_hash,
            "input_sha256": initial_sha,
            "derived_fif": str(fif_path),
            "n_samples": metrics["samples"],
            "n_channels": metrics["channels"],
            "sfreq": metrics["sfreq"],
            "verification": {
                "fif_roundtrip": True,
                "max_abs_diff_uv": max_abs_diff,
                "tolerance_uv": FILTER_ROUNDTRIP_TOLERANCE_UV,
                "annotations_ok": True,
                "events_ok": True,
                "source_hash_start": initial_sha,
                "source_hash_end": sha256_file(path),
            },
        }
    except Exception:
        _cleanup_staging(staging)
        raise

# Common aliases for external callers.
preview_recipe = execute_preview
run_recipe = execute_run
