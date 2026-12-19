"""EEG spectral band analysis powered by PyTorch (CUDA when available).

MNE handles input format decoding (EDF/BDF/BrainVision/FIF/EEGLAB); PyTorch
computes a Hann-windowed Welch PSD and band powers for delta/theta/alpha/
beta/gamma plus a dominant frequency per channel. This is a spectral analysis
engine, not a clinical diagnostic model.
"""

from __future__ import annotations

import math
import os
import platform
import time
from datetime import datetime, timezone
from typing import Any

import numpy as np
import torch
import mne

from . import __version__

mne.set_log_level("ERROR")

ENGINE_NAME = "torch-welch-bandpower"
ENGINE_VERSION = __version__

DEFAULT_MAX_ANALYZE_SECONDS = 600.0
DEFAULT_MAX_CHANNELS = 64

# Band edges in Hz (lower inclusive, upper exclusive; capped at Nyquist).
BANDS: dict[str, tuple[float, float]] = {
    "delta": (0.5, 4.0),
    "theta": (4.0, 8.0),
    "alpha": (8.0, 13.0),
    "beta": (13.0, 30.0),
    "gamma": (30.0, 45.0),
}

_READERS = {
    ".edf": "read_raw_edf",
    ".bdf": "read_raw_bdf",
    ".vhdr": "read_raw_brainvision",
    ".fif": "read_raw_fif",
    ".fif.gz": "read_raw_fif",
    ".set": "read_raw_eeglab",
}

_FORMAT_NAMES = {
    ".edf": "EDF",
    ".bdf": "BDF",
    ".vhdr": "BrainVision",
    ".fif": "FIF",
    ".fif.gz": "FIF",
    ".set": "EEGLAB",
}

DATA_CHANNEL_TYPES = ("eeg", "seeg", "ecog", "dbs")


class AnalysisError(Exception):
    """Readable analysis failure mapped to an HTTP status by the API."""

    def __init__(self, code: str, message: str, status_code: int = 422) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def _ext_of(path: str) -> str:
    lower = path.lower()
    if lower.endswith(".fif.gz"):
        return ".fif.gz"
    return os.path.splitext(lower)[1]


def _env_float(name: str, default: float, minimum: float = 1.0) -> float:
    raw = os.environ.get(name, "").strip()
    if raw == "":
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    if not math.isfinite(value) or value < minimum:
        return default
    return value


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if raw == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    if value < minimum:
        return default
    return value


def resolve_device_name(mode: str, cuda_available: bool) -> str:
    if mode == "cpu" or not cuda_available:
        return "cpu"
    try:
        return f"cuda:0 ({torch.cuda.get_device_name(0)})"
    except Exception:
        return "cuda:0"


def get_system_info() -> dict[str, Any]:
    """Return runtime/device information without touching any user data."""
    cuda_available = bool(torch.cuda.is_available())
    requested = (os.environ.get("MIA_BACKEND_DEVICE") or "auto").strip().lower()
    use_cuda = cuda_available and requested != "cpu"
    device_name = "CPU"
    if cuda_available:
        try:
            device_name = str(torch.cuda.get_device_name(0))
        except Exception:
            device_name = "CUDA GPU"
    return {
        "pythonVersion": platform.python_version(),
        "mneVersion": mne.__version__,
        "torchVersion": torch.__version__,
        "cudaAvailable": cuda_available,
        "deviceName": device_name if cuda_available else (platform.processor() or "CPU"),
        "device": "cuda:0" if use_cuda else "cpu",
    }


def _open_raw(path: str) -> Any:
    ext = _ext_of(path)
    reader_name = _READERS.get(ext)
    if reader_name is None:
        raise AnalysisError(
            "UNSUPPORTED_FORMAT",
            f"不支援的 EEG 檔案格式：{ext or '（無副檔名）'}（支援 EDF、BDF、BrainVision .vhdr、EEGLAB .set、FIF）",
        )
    reader = getattr(mne.io, reader_name, None)
    if reader is None:
        raise AnalysisError("UNSUPPORTED_FORMAT", f"目前 MNE 版本不支援 {reader_name}")
    try:
        return reader(path, preload=False, verbose="ERROR")
    except AnalysisError:
        raise
    except Exception as exc:
        raise AnalysisError("LOAD_FAILED", f"無法讀取 EEG 檔案：{exc}") from exc


def _pick_data_channels(raw: Any, max_channels: int) -> tuple[np.ndarray, list[str], list[str]]:
    channel_types = list(raw.get_channel_types())
    picks: list[int] = [
        idx for idx, ch_type in enumerate(channel_types) if str(ch_type).lower() in DATA_CHANNEL_TYPES
    ]
    if not picks:
        picks = [idx for idx, ch_type in enumerate(channel_types) if str(ch_type).lower() != "stim"]
    if not picks:
        picks = list(range(len(raw.ch_names)))
    selected = picks[:max_channels]
    names = [str(raw.ch_names[i]) for i in selected]
    types = [str(channel_types[i]) for i in selected]
    return np.asarray(selected, dtype=int), names, types


def compute_band_features(
    data: np.ndarray, sfreq: float, device: torch.device
) -> dict[str, Any]:
    """Compute Welch PSD band powers with PyTorch tensors on ``device``.

    ``data`` is (channels, times) in Volts (as returned by MNE). Absolute band
    powers are reported in µV²; relative powers are fractions of the summed
    band power (0..1).
    """
    if data.ndim != 2 or data.shape[1] < 16:
        raise AnalysisError("FILE_TOO_SHORT", "訊號長度不足，無法計算頻譜（至少需要 16 個取樣點）")
    if not math.isfinite(sfreq) or sfreq <= 0:
        raise AnalysisError("INVALID_SIGNAL", "取樣率無效，無法計算頻譜")

    n_times = int(data.shape[1])
    n_fft = int(round(sfreq * 2.0))
    n_fft = max(16, min(n_fft, n_times))
    hop = max(1, n_fft // 2)

    with torch.no_grad():
        x = torch.from_numpy(np.asarray(data, dtype=np.float32)).to(device=device, dtype=torch.float32)
        x = x - x.mean(dim=1, keepdim=True)
        window = torch.hann_window(n_fft, device=device, dtype=torch.float32)
        frames = x.unfold(dimension=1, size=n_fft, step=hop)  # (ch, frames, n_fft)
        spectrum = torch.fft.rfft(frames * window, dim=-1)
        psd = spectrum.abs().pow(2)
        psd = psd * (2.0 / (sfreq * (window * window).sum()))
        psd = psd.mean(dim=1)  # (ch, freqs)
        psd = psd * 1e12  # V²/Hz -> µV²/Hz
        freqs = torch.fft.rfftfreq(n_fft, d=1.0 / sfreq, device=device)
        df = sfreq / n_fft
        nyquist = sfreq / 2.0

        abs_bands: dict[str, torch.Tensor] = {}
        for name, (lo, hi) in BANDS.items():
            upper = min(hi, nyquist + 1e-9)
            if upper <= lo:
                abs_bands[name] = torch.zeros(psd.shape[0], device=device, dtype=torch.float32)
                continue
            mask = (freqs >= lo) & (freqs < hi)
            if not bool(mask.any()):
                abs_bands[name] = torch.zeros(psd.shape[0], device=device, dtype=torch.float32)
                continue
            abs_bands[name] = psd[:, mask].sum(dim=1) * df

        total = torch.zeros(psd.shape[0], device=device, dtype=torch.float32)
        for values in abs_bands.values():
            total = total + values
        total = total.clamp_min(1e-30)

        dom_upper = min(45.0, nyquist)
        dom_mask = (freqs >= 0.5) & (freqs <= dom_upper + 1e-9)
        if not bool(dom_mask.any()):
            dom_mask = freqs > 0
        if bool(dom_mask.any()):
            dom_freqs = freqs[dom_mask]
            dom_idx = psd[:, dom_mask].argmax(dim=1)
            dominant = dom_freqs[dom_idx]
        else:
            dominant = torch.zeros(psd.shape[0], device=device, dtype=torch.float32)

        abs_cpu = {name: [round(float(v), 4) for v in arr.detach().cpu().tolist()] for name, arr in abs_bands.items()}
        rel_cpu = {
            name: [round(float(v), 4) for v in (arr / total).detach().cpu().tolist()]
            for name, arr in abs_bands.items()
        }
        dom_cpu = [round(float(v), 4) for v in dominant.detach().cpu().tolist()]
        device_used = str(device)

    n_channels = int(data.shape[0])
    return {
        "nChannels": n_channels,
        "deviceUsed": device_used,
        "dominant": dom_cpu,
        "abs": abs_cpu,
        "rel": rel_cpu,
    }


def analyze_eeg_file(path: str) -> dict[str, Any]:
    """Read an EEG file with MNE and run the PyTorch spectral analysis."""
    started = time.perf_counter()
    ext = _ext_of(path)
    fmt = _FORMAT_NAMES.get(ext, ext.lstrip(".").upper() or "UNKNOWN")
    max_seconds = _env_float("MIA_BACKEND_MAX_ANALYZE_SECONDS", DEFAULT_MAX_ANALYZE_SECONDS, 0.1)
    max_channels = _env_int("MIA_BACKEND_MAX_CHANNELS", DEFAULT_MAX_CHANNELS, 1)

    raw = _open_raw(path)
    try:
        sfreq = float(raw.info.get("sfreq", 0.0) or 0.0)
        total_samples = int(raw.n_times)
        if not math.isfinite(sfreq) or sfreq <= 0:
            raise AnalysisError("INVALID_SIGNAL", "檔案沒有有效的取樣率")
        duration = total_samples / sfreq if sfreq > 0 else 0.0
        if total_samples < 16:
            raise AnalysisError("FILE_TOO_SHORT", "訊號長度不足，無法計算頻譜（至少需要 16 個取樣點）")

        picks, channel_names, channel_types = _pick_data_channels(raw, max_channels)
        if len(picks) == 0:
            raise AnalysisError("NO_DATA_CHANNELS", "檔案沒有可分析的資料通道（EEG/SEEG/ECoG/DBS）")
        analyzed_seconds = min(duration, max_seconds)
        stop_sample = max(16, min(total_samples, int(round(analyzed_seconds * sfreq))))
        analyzed_seconds = min(duration, stop_sample / sfreq)
        total_channels = len(raw.ch_names)
        try:
            data = np.asarray(raw.get_data(picks=picks, start=0, stop=stop_sample), dtype=np.float32)
        except Exception as exc:
            raise AnalysisError("LOAD_FAILED", f"無法讀取 EEG 訊號資料：{exc}") from exc
    finally:
        try:
            raw.close()
        except Exception:
            pass

    mode = (os.environ.get("MIA_BACKEND_DEVICE") or "auto").strip().lower()
    cuda_available = bool(torch.cuda.is_available())
    use_cuda = cuda_available and mode != "cpu"
    device = torch.device("cuda:0" if use_cuda else "cpu")

    try:
        features = compute_band_features(data, sfreq, device)
    except AnalysisError:
        raise
    except Exception as exc:
        raise AnalysisError("ANALYSIS_FAILED", f"PyTorch 頻譜分析失敗：{exc}", 500) from exc

    channels: list[dict[str, Any]] = []
    for idx, name in enumerate(channel_names):
        bands = {band: features["abs"][band][idx] for band in BANDS}
        relative = {band: features["rel"][band][idx] for band in BANDS}
        channels.append(
            {
                "name": name,
                "type": channel_types[idx],
                "unit": "µV",
                "dominantFrequencyHz": features["dominant"][idx],
                "bands": bands,
                "relativeBands": relative,
            }
        )

    device_name = "CPU"
    if use_cuda:
        try:
            device_name = str(torch.cuda.get_device_name(0))
        except Exception:
            device_name = "CUDA GPU"

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 1)
    return {
        "file": {
            "name": os.path.basename(path),
            "format": fmt,
            "sfreq": round(sfreq, 6),
            "nChannels": total_channels,
            "analyzedChannels": len(channel_names),
            "durationSec": round(duration, 6),
            "analyzedSeconds": round(analyzed_seconds, 6),
        },
        "engine": {
            "name": ENGINE_NAME,
            "version": ENGINE_VERSION,
            "device": str(device),
            "torchVersion": torch.__version__,
            "cudaAvailable": cuda_available,
            "deviceName": device_name,
            "mneVersion": mne.__version__,
            "pythonVersion": platform.python_version(),
        },
        "channels": channels,
        "elapsedMs": elapsed_ms,
        "analyzedAt": datetime.now(timezone.utc).isoformat(),
    }
