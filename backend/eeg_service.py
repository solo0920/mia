#!/usr/bin/env python3
"""MIA EEG engine sidecar.

Speaks newline-delimited JSON over stdin/stdout (JSON Lines):

  request : {"id": 1, "command": "load", "params": {"path": "/data/a.edf"}}
  response: {"id": 1, "ok": true, "result": {...}}
          | {"id": 1, "ok": false, "error": {"code": "...", "message": "..."}}

Commands: ping, load, signal, psd, unload, shutdown.
Pattern worker commands (Phase 1A 2.2): detect_patterns, cancel_search.
Only stdio is used; no network sockets are opened. Logs go to stderr.
"""

from __future__ import annotations

import json
import math
import os
import platform
import sys
import threading
import traceback
from collections import OrderedDict
from datetime import datetime
from typing import Any

# Reserve the original stdout exclusively for protocol messages so stray
# prints from third-party libraries can never corrupt the JSON stream.
_PROTO_OUT = sys.stdout
sys.stdout = sys.stderr

try:
    import numpy as np
    import mne
except Exception as _import_error:  # pragma: no cover - environment dependent
    _PROTO_OUT.write(
        json.dumps(
            {
                "id": None,
                "ok": False,
                "error": {
                    "code": "ENGINE_UNAVAILABLE",
                    "message": f"Python 環境缺少必要套件（numpy/MNE）：{_import_error}",
                },
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    _PROTO_OUT.flush()
    raise SystemExit(2)

mne.set_log_level("ERROR")

# Phase 1A pattern worker controller (backend-only, per-job process).
# Loaded lazily so a packaged sidecar with a missing optional package still
# starts and serves the regular commands.
def _load_pattern_api() -> tuple[Any, Any]:
    try:
        from eeg_patterns.controller import DetectionController, dispatch_pattern_message

        return DetectionController, dispatch_pattern_message
    except ImportError:
        from backend.eeg_patterns.controller import DetectionController, dispatch_pattern_message

        return DetectionController, dispatch_pattern_message


SERVICE_VERSION = 1
MAX_CACHE_ENTRIES = 4
MICROVOLT_SCALE = 1e6

_READER_BY_EXT = {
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


class ServiceError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class LoadedFile:
    def __init__(self, file_id: str, raw: Any, meta: dict, path: str) -> None:
        self.file_id = file_id
        self.raw = raw
        self.meta = meta
        self.path = path
        self.duration = float(meta["durationSec"])
        self.sfreq = float(meta["sfreq"])
        self.channel_index: dict[str, int] = {}
        for idx, ch in enumerate(meta["channels"]):
            name = ch["name"]
            if name not in self.channel_index:
                self.channel_index[name] = idx
        self.scales: list[float] = []
        for ch in meta["channels"]:
            self.scales.append(1.0 if ch["type"] == "stim" else MICROVOLT_SCALE)


class EegService:
    def __init__(self) -> None:
        self.cache: "OrderedDict[str, LoadedFile]" = OrderedDict()
        self._next_id = 0

    # -- helpers ---------------------------------------------------------

    def _new_file_id(self) -> str:
        self._next_id += 1
        return f"f{self._next_id}"

    @staticmethod
    def _ext_of(path: str) -> str:
        lower = path.lower()
        if lower.endswith(".fif.gz"):
            return ".fif.gz"
        _, ext = os.path.splitext(lower)
        return ext

    def _evict_if_needed(self) -> None:
        while len(self.cache) > MAX_CACHE_ENTRIES:
            _, oldest = self.cache.popitem(last=False)
            self._close_raw(oldest.raw)

    @staticmethod
    def _close_raw(raw: Any) -> None:
        try:
            raw.close()
        except Exception:
            pass

    def _open_eeglab(self, path: str) -> Any:
        """Open an EEGLAB .set file, converting epoched files to continuous raw.

        EEGLAB .set files may contain epoched data (multiple trials). MNE's
        raw reader rejects those files and points at read_epochs_eeglab; for
        the viewer we concatenate epochs back-to-back and mark each boundary
        with an annotation so the file can be previewed like a continuous raw.
        """
        raw_reader = getattr(mne.io, "read_raw_eeglab", None)
        if raw_reader is None:
            raise ServiceError("UNSUPPORTED_FORMAT", "目前 MNE 版本不支援 read_raw_eeglab")
        raw_error: Exception | None = None
        try:
            return raw_reader(path, preload=True, verbose="ERROR")
        except TypeError as exc:
            message = str(exc).lower()
            if "verbose" in message or "unexpected keyword" in message:
                try:
                    return raw_reader(path, preload=True)
                except Exception as retry_exc:
                    raw_error = retry_exc
            else:
                raw_error = exc
        except Exception as exc:
            raw_error = exc

        epochs_reader = getattr(mne.io, "read_epochs_eeglab", None)
        if epochs_reader is None:
            raise raw_error if raw_error is not None else RuntimeError("EEGLAB epochs reader unavailable")
        try:
            epochs = epochs_reader(path, verbose="ERROR")
            data = np.asarray(epochs.get_data(copy=False), dtype=np.float64)
            if data.ndim != 3 or min(data.shape) < 1:
                raise RuntimeError(f"EEGLAB epochs 資料維度無效：{getattr(data, 'shape', None)}")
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
        except Exception as epochs_error:
            if raw_error is not None:
                raise raw_error from epochs_error
            raise

    def _open_raw(self, path: str, ext: str) -> Any:
        reader_name = _READER_BY_EXT.get(ext)
        if reader_name is None:
            raise ServiceError(
                "UNSUPPORTED_FORMAT",
                f"不支援的 EEG 檔案格式：{ext or '（無副檔名）'}（支援 EDF、BDF、BrainVision .vhdr、EEGLAB .set、FIF）",
            )
        if ext == ".set":
            return self._open_eeglab(path)
        reader = getattr(mne.io, reader_name, None)
        if reader is None:
            raise ServiceError("UNSUPPORTED_FORMAT", f"目前 MNE 版本不支援 {reader_name}")
        kwargs: dict[str, Any] = {"preload": False, "verbose": "ERROR"}
        try:
            return reader(path, **kwargs)
        except TypeError:
            kwargs.pop("verbose", None)
            return reader(path, **kwargs)

    @staticmethod
    def _format_start_time(raw: Any) -> str | None:
        meas_date = raw.info.get("meas_date")
        if meas_date is None:
            return None
        try:
            if isinstance(meas_date, datetime):
                return meas_date.isoformat()
            if isinstance(meas_date, (tuple, list)) and len(meas_date) >= 1:
                seconds = float(meas_date[0])
                return datetime.utcfromtimestamp(seconds).isoformat()
        except Exception:
            return None
        return None

    @staticmethod
    def _clean_annotation_description(desc: Any) -> str:
        text = str(desc)
        # MNE's BrainVision reader prefixes marker descriptions with their type.
        if "/" in text:
            prefix, rest = text.split("/", 1)
            if prefix in ("Stimulus", "Comment", "Response", "New Segment") and rest:
                text = rest
        return text.strip() or "annotation"

    def _build_metadata(self, file_id: str, path: str, ext: str, raw: Any) -> dict:
        sfreq = float(raw.info["sfreq"])
        n_times = int(raw.n_times)
        duration = n_times / sfreq if sfreq > 0 else 0.0
        ch_types = list(raw.get_channel_types())
        channels = []
        for name, ch_type in zip(raw.ch_names, ch_types):
            unit = "a.u." if ch_type == "stim" else "µV"
            channels.append({"name": str(name), "type": str(ch_type), "unit": unit})

        annotations = []
        try:
            ann = raw.annotations
            for onset, dur, desc in zip(ann.onset, ann.duration, ann.description):
                o = float(onset)
                d = float(dur)
                if not (math.isfinite(o) and math.isfinite(d)):
                    continue
                annotations.append(
                    {
                        "onset": round(max(0.0, o), 6),
                        "duration": round(max(0.0, d), 6),
                        "description": self._clean_annotation_description(desc),
                    }
                )
        except Exception:
            annotations = []
        annotations.sort(key=lambda a: (a["onset"], a["description"]))

        highpass = float(raw.info.get("highpass", 0.0) or 0.0)
        lowpass = float(raw.info.get("lowpass", 0.0) or 0.0)
        nyquist = sfreq / 2.0
        hp_out = round(highpass, 6) if highpass > 0 else None
        lp_out = round(lowpass, 6) if 0 < lowpass < nyquist - 1e-6 else None

        fmt = _FORMAT_NAMES.get(ext, ext.lstrip(".").upper() or "UNKNOWN")
        meta = {
            "fileId": file_id,
            "path": path,
            "name": os.path.basename(path),
            "format": fmt,
            "sfreq": sfreq,
            "nChannels": len(raw.ch_names),
            "durationSec": round(duration, 6),
            "startTime": self._format_start_time(raw),
            "highpass": hp_out,
            "lowpass": lp_out,
            "channels": channels,
            "annotations": annotations,
            "nAnnotations": len(annotations),
        }
        return meta

    def _get_loaded(self, file_id: Any) -> LoadedFile:
        if not isinstance(file_id, str) or file_id == "":
            raise ServiceError("BAD_REQUEST", "缺少 fileId")
        loaded = self.cache.get(file_id)
        if loaded is None:
            raise ServiceError("FILE_NOT_LOADED", f"檔案尚未載入或已卸載：{file_id}")
        self.cache.move_to_end(file_id)
        return loaded

    # -- commands --------------------------------------------------------

    def cmd_ping(self, params: dict) -> dict:
        return {
            "pong": True,
            "serviceVersion": SERVICE_VERSION,
            "mneVersion": mne.__version__,
            "pythonVersion": platform.python_version(),
            "pid": os.getpid(),
        }

    def cmd_load(self, params: dict) -> dict:
        raw_path = params.get("path")
        if not isinstance(raw_path, str) or raw_path.strip() == "":
            raise ServiceError("BAD_REQUEST", "缺少檔案路徑")
        path = os.path.abspath(os.path.expanduser(raw_path.strip()))
        if not os.path.isfile(path):
            raise ServiceError("FILE_NOT_FOUND", f"找不到檔案：{path}")
        ext = self._ext_of(path)

        # Reuse an already-loaded entry for the same absolute path.
        for existing in self.cache.values():
            if existing.path == path:
                self.cache.move_to_end(existing.file_id)
                return existing.meta

        try:
            raw = self._open_raw(path, ext)
        except ServiceError:
            raise
        except Exception as exc:
            message = str(exc).strip().replace("\n", " ")
            if ext not in _READER_BY_EXT:
                raise ServiceError("UNSUPPORTED_FORMAT", f"不支援的 EEG 檔案格式：{ext}")
            raise ServiceError("LOAD_FAILED", f"無法讀取 EEG 檔案：{message[:300]}")

        try:
            meta = self._build_metadata(self._new_file_id(), path, ext, raw)
        except Exception as exc:
            self._close_raw(raw)
            raise ServiceError("LOAD_FAILED", f"無法解析 EEG 中繼資料：{str(exc)[:300]}")

        loaded = LoadedFile(meta["fileId"], raw, meta, path)
        self.cache[loaded.file_id] = loaded
        self._evict_if_needed()
        return meta

    def cmd_signal(self, params: dict) -> dict:
        loaded = self._get_loaded(params.get("fileId"))
        channels = params.get("channels")
        if not isinstance(channels, list) or not all(isinstance(c, str) for c in channels):
            raise ServiceError("BAD_REQUEST", "channels 必須是字串陣列")
        if len(channels) > 512:
            raise ServiceError("BAD_REQUEST", "通道數量過多")

        t0 = params.get("t0")
        t1 = params.get("t1")
        width_px = params.get("widthPx")
        if not isinstance(t0, (int, float)) or isinstance(t0, bool) or not math.isfinite(t0) or t0 < 0:
            raise ServiceError("BAD_REQUEST", "t0 必須是非負數字")
        if not isinstance(t1, (int, float)) or isinstance(t1, bool) or not math.isfinite(t1) or t1 <= t0:
            raise ServiceError("INVALID_RANGE", "t1 必須大於 t0")
        if not isinstance(width_px, int) or isinstance(width_px, bool) or width_px < 1 or width_px > 8192:
            raise ServiceError("BAD_REQUEST", "widthPx 必須是 1–8192 的整數")

        raw = loaded.raw
        sfreq = loaded.sfreq
        duration = loaded.duration
        if t0 >= duration:
            raise ServiceError("INVALID_RANGE", f"t0 超出訊號長度（{duration:.3f} 秒）")
        t1_clamped = min(float(t1), duration)
        t0_clamped = float(t0)

        picks: list[int] = []
        for name in channels:
            idx = loaded.channel_index.get(name)
            if idx is None:
                raise ServiceError("INVALID_CHANNEL", f"找不到通道：{name}")
            picks.append(idx)

        n_times = int(raw.n_times)
        start = max(0, int(math.floor(t0_clamped * sfreq)))
        stop = min(n_times, int(math.ceil(t1_clamped * sfreq)))
        if stop <= start:
            stop = min(n_times, start + 1)
        if start >= n_times:
            raise ServiceError("INVALID_RANGE", "時間範圍超出訊號長度")

        if picks:
            try:
                data = np.asarray(raw.get_data(picks=picks, start=start, stop=stop), dtype=np.float64)
            except Exception as exc:
                raise ServiceError("SIGNAL_FAILED", f"讀取訊號失敗：{str(exc)[:300]}")
        else:
            data = np.zeros((0, max(1, stop - start)), dtype=np.float64)

        if data.ndim == 1:
            data = data.reshape(1, -1)
        n_samples = data.shape[1]
        # Replace non-finite samples and convert to microvolts per channel.
        data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
        scales = np.array([loaded.scales[p] for p in picks], dtype=np.float64).reshape(-1, 1) if picks else np.zeros((0, 1))
        data = data * scales

        # Map each pixel column to a sample range [ia, ib).
        col_start = t0_clamped + np.arange(width_px, dtype=np.float64) * ((t1_clamped - t0_clamped) / width_px)
        col_end = t0_clamped + (np.arange(width_px, dtype=np.float64) + 1.0) * ((t1_clamped - t0_clamped) / width_px)
        ia = np.floor(col_start * sfreq).astype(np.int64) - start
        ib = np.ceil(col_end * sfreq).astype(np.int64) - start
        ia = np.clip(ia, 0, n_samples - 1)
        ib = np.clip(ib, 1, n_samples)
        ib = np.maximum(ib, ia + 1)

        result_channels = []
        for row_idx, name in enumerate(channels):
            row = data[row_idx]
            minmax = np.empty((width_px, 2), dtype=np.float64)
            for j in range(width_px):
                segment = row[int(ia[j]): int(ib[j])]
                if segment.size == 0:
                    value = float(row[int(np.clip(ia[j], 0, n_samples - 1))])
                    minmax[j, 0] = value
                    minmax[j, 1] = value
                else:
                    minmax[j, 0] = float(segment.min())
                    minmax[j, 1] = float(segment.max())
            minmax = np.nan_to_num(minmax, nan=0.0, posinf=0.0, neginf=0.0)
            rounded = np.round(minmax, 4).reshape(-1)
            result_channels.append({"channel": name, "minMax": [float(v) for v in rounded.tolist()]})

        return {
            "fileId": loaded.file_id,
            "t0": round(t0_clamped, 6),
            "t1": round(t1_clamped, 6),
            "columns": width_px,
            "sfreq": sfreq,
            "channels": result_channels,
        }

    def cmd_psd(self, params: dict) -> dict:
        loaded = self._get_loaded(params.get("fileId"))
        channel = params.get("channel")
        if not isinstance(channel, str) or channel == "":
            raise ServiceError("BAD_REQUEST", "缺少 channel")
        idx = loaded.channel_index.get(channel)
        if idx is None:
            raise ServiceError("INVALID_CHANNEL", f"找不到通道：{channel}")

        try:
            raw = loaded.raw
            n_times = int(raw.n_times)
            if n_times < 8:
                raise ServiceError("PSD_FAILED", "訊號長度不足，無法計算頻譜")
            x = np.asarray(raw.get_data(picks=[idx]), dtype=np.float64)
            x = np.nan_to_num(x, nan=0.0, posinf=0.0, neginf=0.0) * loaded.scales[idx]
            n_fft = 2 ** int(math.floor(math.log2(min(n_times, 2048))))
            n_fft = max(8, min(n_fft, 2048))
            n_overlap = n_fft // 2
            psd, freqs = mne.time_frequency.psd_array_welch(
                x,
                sfreq=loaded.sfreq,
                fmin=0.0,
                fmax=loaded.sfreq / 2.0,
                n_fft=n_fft,
                n_overlap=n_overlap,
                verbose="ERROR",
            )
            psd = np.asarray(psd, dtype=np.float64)
            freqs = np.asarray(freqs, dtype=np.float64)
            if psd.ndim == 2:
                psd = psd[0]
            psd = np.maximum(np.nan_to_num(psd, nan=0.0, posinf=0.0, neginf=0.0), 1e-30)
            psd_db = 10.0 * np.log10(psd)
            if freqs.size == 0:
                raise ServiceError("PSD_FAILED", "無法取得頻率軸")
            positive = np.where(freqs > 0)[0]
            candidates = positive if positive.size > 0 else np.arange(freqs.size)
            peak_idx = int(candidates[int(np.argmax(psd[candidates]))])
            peak = float(freqs[peak_idx])
            return {
                "fileId": loaded.file_id,
                "channel": channel,
                "freqs": [round(float(f), 4) for f in freqs.tolist()],
                "psdDb": [round(float(v), 3) for v in psd_db.tolist()],
                "peakFrequency": round(peak, 4),
            }
        except ServiceError:
            raise
        except Exception as exc:
            raise ServiceError("PSD_FAILED", f"頻譜計算失敗：{str(exc)[:300]}")

    def cmd_unload(self, params: dict) -> dict:
        file_id = params.get("fileId")
        if not isinstance(file_id, str) or file_id == "":
            raise ServiceError("BAD_REQUEST", "缺少 fileId")
        entry = self.cache.pop(file_id, None)
        if entry is not None:
            self._close_raw(entry.raw)
        return {"unloaded": entry is not None}

    def shutdown_all(self) -> None:
        while self.cache:
            _, entry = self.cache.popitem(last=False)
            self._close_raw(entry.raw)


def _json_safe(value: Any) -> Any:
    """Convert numpy scalars and non-finite floats into JSON-safe values."""
    if isinstance(value, dict):
        return {str(k): _json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(v) for v in value]
    if isinstance(value, (np.floating, float)):
        f = float(value)
        return f if math.isfinite(f) else 0.0
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.bool_,)):
        return bool(value)
    return value


_SEND_LOCK = threading.Lock()


def send(payload: dict) -> None:
    try:
        line = json.dumps(_json_safe(payload), ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    except Exception as exc:  # pragma: no cover - defensive
        line = json.dumps(
            {
                "id": payload.get("id"),
                "ok": False,
                "error": {"code": "SERIALIZE_ERROR", "message": f"無法序列化回應：{exc}"},
            },
            ensure_ascii=False,
        )
    with _SEND_LOCK:
        _PROTO_OUT.write(line + "\n")
        _PROTO_OUT.flush()


def handle_request(service: EegService, message: Any) -> tuple[dict, bool]:
    """Handle one parsed request. Returns (response payload, should_exit)."""
    if not isinstance(message, dict):
        return {"id": None, "ok": False, "error": {"code": "BAD_REQUEST", "message": "請求必須是 JSON 物件"}}, False
    req_id = message.get("id")
    command = message.get("command")
    params = message.get("params", {})
    if not isinstance(params, dict):
        params = {}
    if not isinstance(command, str):
        return {"id": req_id, "ok": False, "error": {"code": "BAD_REQUEST", "message": "缺少 command"}}, False
    handlers = {
        "ping": service.cmd_ping,
        "load": service.cmd_load,
        "signal": service.cmd_signal,
        "psd": service.cmd_psd,
        "unload": service.cmd_unload,
    }
    if command == "shutdown":
        return {"id": req_id, "ok": True, "result": {"bye": True}}, True
    handler = handlers.get(command)
    if handler is None:
        return {"id": req_id, "ok": False, "error": {"code": "UNKNOWN_COMMAND", "message": f"不支援的指令：{command}"}}, False
    try:
        result = handler(params)
        return {"id": req_id, "ok": True, "result": result}, False
    except ServiceError as exc:
        return {"id": req_id, "ok": False, "error": {"code": exc.code, "message": exc.message}}, False
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        return {
            "id": req_id,
            "ok": False,
            "error": {"code": "INTERNAL_ERROR", "message": f"內部錯誤：{str(exc)[:300]}"},
        }, False


def main() -> int:
    service = EegService()
    pattern_controller: Any | None = None
    dispatch_pattern_message: Any | None = None
    try:
        controller_cls, dispatch_pattern_message = _load_pattern_api()
        pattern_controller = controller_cls(send)
    except ImportError:
        pattern_controller = None
        dispatch_pattern_message = None
    try:
        for line in sys.stdin:
            text = line.strip()
            if not text:
                continue
            try:
                message = json.loads(text)
            except json.JSONDecodeError as exc:
                send({"id": None, "ok": False, "error": {"code": "BAD_REQUEST", "message": f"無效的 JSON：{exc.msg}"}})
                continue
            if (
                pattern_controller is not None
                and dispatch_pattern_message is not None
                and isinstance(message, dict)
                and message.get("command") in ("detect_patterns", "cancel_search")
            ):
                response, should_exit = dispatch_pattern_message(service, pattern_controller, message)
                if response is not None:
                    send(response)
                if should_exit:
                    break
                continue
            response, should_exit = handle_request(service, message)
            send(response)
            if should_exit:
                break
    except KeyboardInterrupt:
        pass
    finally:
        if pattern_controller is not None:
            pattern_controller.shutdown()
        service.shutdown_all()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
