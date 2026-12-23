"""B1 processing helpers: reference, montage pairs, resampling, epochs, FIF roundtrip."""

from __future__ import annotations

import hashlib
import math
from fractions import Fraction
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import OfflineFoundationError


def _data(data: Any) -> np.ndarray:
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise OfflineFoundationError("INVALID_DATA", f"資料無法轉為 float64：{exc}") from exc
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] < 1:
        raise OfflineFoundationError("INVALID_DATA", "資料形狀必須是 (channels, samples)")
    if not np.all(np.isfinite(array)):
        raise OfflineFoundationError("INVALID_DATA", "資料含非有限數值")
    return array


def apply_reference_mode(
    data: Any,
    *,
    reference: Mapping[str, Any] | str,
) -> dict[str, Any]:
    array = _data(data)
    channels, samples = array.shape
    if isinstance(reference, str):
        reference = {"type": reference}
    if not isinstance(reference, Mapping):
        raise OfflineFoundationError("INVALID_REFERENCE", "reference 必須是物件或字串")
    ref_type = str(reference.get("type", "")).strip()
    if ref_type in {"none", "raw"}:
        return {"data": array.copy(), "reference": {"type": ref_type}, "channel_names": None}
    if ref_type in {"average", "average_reference"}:
        output = array - array.mean(axis=0, keepdims=True)
        return {"data": output, "reference": {"type": "average_reference"}, "channel_names": None}
    if ref_type == "channels":
        names = reference.get("channels")
        if not isinstance(names, list) or not names:
            raise OfflineFoundationError("INVALID_REFERENCE", "channels reference 需要 channels 陣列")
        indices = reference.get("indices")
        if indices is None:
            if names and all(isinstance(name, int) for name in names):
                indices = names
            else:
                raise OfflineFoundationError("INVALID_REFERENCE", "需要 channels 的索引")
        try:
            idx = [int(index) for index in indices]
        except (TypeError, ValueError) as exc:
            raise OfflineFoundationError("INVALID_REFERENCE", "channels 索引無效") from exc
        if not idx or any(index < 0 or index >= channels for index in idx):
            raise OfflineFoundationError("INVALID_REFERENCE", "channels 索引超出範圍")
        ref_signal = array[idx].mean(axis=0, keepdims=True)
        output = array - ref_signal
        return {"data": output, "reference": {"type": "channels", "indices": idx}, "channel_names": None}
    if ref_type in {"bipolar", "bipolar_montage"}:
        pairs = reference.get("pairs")
        if not isinstance(pairs, list) or not pairs:
            raise OfflineFoundationError("INVALID_REFERENCE", "bipolar reference 需要 pairs")
        resolved_pairs: list[tuple[int, int]] = []
        names: list[str] = []
        for pair in pairs:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                raise OfflineFoundationError("INVALID_REFERENCE", "bipolar pair 必須是兩個通道")
            first, second = pair
            if isinstance(first, int) and isinstance(second, int):
                a, b = first, second
                label = f"Ch{a + 1}-Ch{b + 1}"
            elif isinstance(first, str) and isinstance(second, str):
                if not reference.get("channel_names"):
                    raise OfflineFoundationError("INVALID_REFERENCE", "bipolar 使用名稱時需要 channel_names")
                channel_names = [str(item) for item in reference["channel_names"]]
                if first not in channel_names or second not in channel_names:
                    raise OfflineFoundationError("UNKNOWN_CHANNEL", "bipolar pair 含未知通道")
                a, b = channel_names.index(first), channel_names.index(second)
                label = f"{first}-{second}"
            else:
                raise OfflineFoundationError("INVALID_REFERENCE", "bipolar pair 類型無效")
            if a < 0 or b < 0 or a >= channels or b >= channels:
                raise OfflineFoundationError("INVALID_REFERENCE", "bipolar 通道索引超出範圍")
            resolved_pairs.append((a, b))
            names.append(label)
        output = np.stack([array[a] - array[b] for a, b in resolved_pairs], axis=0)
        return {
            "data": output,
            "reference": {"type": "bipolar", "pairs": resolved_pairs},
            "channel_names": names,
        }
    raise OfflineFoundationError("UNSUPPORTED_REFERENCE", f"不支援的 reference：{ref_type}")


def resample_data(
    data: Any,
    *,
    source_sfreq: Any,
    target_sfreq: Any,
) -> dict[str, Any]:
    array = _data(data)
    if isinstance(source_sfreq, bool) or not isinstance(source_sfreq, (int, float)) or float(source_sfreq) <= 0:
        raise OfflineFoundationError("INVALID_SFREQ", "source_sfreq 必須是正數")
    if isinstance(target_sfreq, bool) or not isinstance(target_sfreq, (int, float)) or float(target_sfreq) <= 0:
        raise OfflineFoundationError("INVALID_SFREQ", "target_sfreq 必須是正數")
    source = float(source_sfreq)
    target = float(target_sfreq)
    if abs(source - target) < 1e-12:
        return {"data": array.copy(), "source_sfreq": source, "target_sfreq": target, "samples": int(array.shape[1])}
    from scipy.signal import resample_poly

    fraction = Fraction(target / source).limit_denominator(10000)
    output = resample_poly(array, fraction.numerator, fraction.denominator, axis=-1)
    # Anti-alias filter is built into resample_poly (polyphase FIR).
    return {
        "data": np.asarray(output, dtype=np.float64),
        "source_sfreq": source,
        "target_sfreq": target,
        "samples": int(output.shape[-1]),
        "method": "polyphase_fir_resample",
    }


def extract_epochs_half_open(
    data: Any,
    *,
    sfreq: Any,
    events: Sequence[int | Mapping[str, Any]],
    tmin_sec: float,
    tmax_sec: float,
    baseline: tuple[float, float] | None = None,
    event_labels: Sequence[int] | None = None,
) -> dict[str, Any]:
    array = _data(data)
    if isinstance(sfreq, bool) or not isinstance(sfreq, (int, float)) or not math.isfinite(float(sfreq)) or float(sfreq) <= 0:
        raise OfflineFoundationError("INVALID_SFREQ", "sfreq 必須是正有限數")
    rate = float(sfreq)
    if not math.isfinite(float(tmin_sec)) or not math.isfinite(float(tmax_sec)) or float(tmax_sec) <= float(tmin_sec):
        raise OfflineFoundationError("INVALID_WINDOW", "epoch 視窗需要 tmax_sec > tmin_sec")
    product = (float(tmax_sec) - float(tmin_sec)) * rate
    rounded = round(product)
    if abs(product - rounded) > 1e-6 or rounded < 1:
        raise OfflineFoundationError("INVALID_WINDOW", "epoch 視窗乘積必須是正整數樣本")
    n_times = int(rounded)
    if not isinstance(events, Sequence) or isinstance(events, (str, bytes)):
        raise OfflineFoundationError("INVALID_EVENTS", "events 必須是陣列")
    offsets = int(round(float(tmin_sec) * rate))
    epochs: list[np.ndarray] = []
    labels: list[int] = []
    kept_events: list[int] = []
    skipped_edges = 0
    for index, raw_event in enumerate(events):
        if isinstance(raw_event, Mapping):
            sample = int(raw_event.get("sample", raw_event.get("index", 0)))
            label = int(raw_event.get("label", raw_event.get("event_id", index)))
        else:
            sample = int(raw_event)
            label = int(event_labels[index]) if event_labels is not None else 0
        start = sample + offsets
        end = start + n_times
        if start < 0 or end > array.shape[1]:
            skipped_edges += 1
            continue
        epoch = array[:, start:end].copy()
        if baseline is not None:
            b0, b1 = baseline
            base_start = int(round(float(b0) * rate))
            base_end = int(round(float(b1) * rate))
            mask = np.zeros(n_times, dtype=bool)
            lo = max(0, base_start)
            hi = min(n_times, base_end)
            if hi > lo:
                mask[lo:hi] = True
                epoch = epoch - epoch[:, mask].mean(axis=1, keepdims=True)
        epochs.append(epoch)
        labels.append(label)
        kept_events.append(sample)
    tensor = np.stack(epochs, axis=0) if epochs else np.zeros((0, array.shape[0], n_times), dtype=np.float64)
    return {
        "epochs": tensor,
        "labels": np.asarray(labels, dtype=np.int64),
        "event_samples": kept_events,
        "event_count": len(labels),
        "skipped_edges": skipped_edges,
        "n_times": n_times,
        "window_sec": {"tmin_sec": float(tmin_sec), "tmax_sec": float(tmax_sec), "endpoint_inclusive": False},
        "epochs_sha256": sha256_canonical(np.round(tensor, 12).tolist()),
    }


def fif_roundtrip(
    data: Any,
    *,
    sfreq: Any,
    channel_names: Sequence[str],
    path: Path | str,
    tolerance_uv: float = 1e-4,
) -> dict[str, Any]:
    """Write data in µV to FIF and read back, verifying numerical reproducibility."""
    array = _data(data)
    names = [str(name) for name in channel_names]
    if len(names) != array.shape[0] or len(set(names)) != len(names):
        raise OfflineFoundationError("INVALID_CHANNELS", "channel_names 長度不符或重複")
    if isinstance(sfreq, bool) or not isinstance(sfreq, (int, float)) or float(sfreq) <= 0:
        raise OfflineFoundationError("INVALID_SFREQ", "sfreq 必須是正數")
    try:
        import mne
    except Exception as exc:  # pragma: no cover
        raise OfflineFoundationError("MNE_UNAVAILABLE", f"缺少 MNE：{exc}") from exc
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    info = mne.create_info(names, float(sfreq), "eeg")
    raw = mne.io.RawArray(array * 1e-6, info, verbose="ERROR")
    tmp = target.with_name(f".{target.stem}.{target.suffix}.tmp.fif")
    raw.save(str(tmp), overwrite=True, verbose="ERROR")
    tmp.replace(target)
    try:
        loaded = mne.io.read_raw_fif(str(target), preload=True, verbose="ERROR")
    except Exception as exc:
        raise OfflineFoundationError("FIF_READ_FAILED", f"無法讀取 FIF：{exc}") from exc
    reloaded = np.asarray(loaded.get_data(), dtype=np.float64) * 1e6
    if list(loaded.ch_names) != names or reloaded.shape != array.shape:
        raise OfflineFoundationError("FIF_ROUNDTRIP_MISMATCH", "FIF 通道或 shape 不符")
    max_diff = float(np.max(np.abs(reloaded - array)))
    if max_diff > float(tolerance_uv):
        raise OfflineFoundationError("FIF_ROUNDTRIP_MISMATCH", "FIF 往返數值超出容差", {"max_abs_diff": max_diff})
    return {
        "path": target.name,
        "channel_names": names,
        "samples": int(array.shape[1]),
        "sfreq": float(sfreq),
        "max_abs_diff": max_diff,
        "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        "tolerance_uv": float(tolerance_uv),
    }
