"""Optional Lab Streaming Layer (LSL) inlet adapter for real-time EEG (C).

``pylsl`` is intentionally optional; when unavailable this raises a structured
``PYLSL_UNAVAILABLE`` error instead of breaking the fixture streaming service.
No network sockets are opened outside the official pylsl implementation.
"""

from __future__ import annotations

from typing import Any, Mapping

import numpy as np

from .errors import StreamError


def _pylsl() -> Any:
    try:
        import pylsl  # type: ignore
    except Exception as exc:
        raise StreamError(
            "PYLSL_UNAVAILABLE",
            f"缺少 pylsl／liblsl 執行環境：{exc}",
            status_code=503,
        ) from exc
    return pylsl


class LslSourceAdapter:
    """Wrap an LSL inlet with structured metadata and chunk validation."""

    def __init__(self, inlet: Any, *, channel_names: list[str] | None = None) -> None:
        try:
            info = inlet.info()
            self.sampling_rate = float(info.nominal_srate())
            channels = info.desc().child("channels").child("channel")
            names: list[str] = []
            while channels:
                label = channels.child_value("label")
                if label:
                    names.append(str(label))
                channels = channels.next_sibling()
        except Exception as exc:
            raise StreamError("LSL_INFO_UNAVAILABLE", f"無法讀取 LSL stream metadata：{exc}") from exc
        if not self.sampling_rate or self.sampling_rate <= 0:
            raise StreamError("LSL_INVALID_STREAM", "LSL stream 需要名目取樣率")
        if channel_names is not None:
            names = [str(name) for name in channel_names]
        self.channel_names = names or [f"LSL{index + 1}" for index in range(max(1, int(info.channel_count())))]
        self.channel_count = len(self.channel_names)
        self._inlet = inlet
        self.closed = False

    @classmethod
    def from_stream_info(
        cls,
        stream_info: Any,
        *,
        max_buffered: float | None = None,
        processing_flags: int | None = None,
        resolver: Any = None,
    ) -> "LslSourceAdapter":
        pylsl = _pylsl()
        try:
            inlet = pylsl.StreamInlet(stream_info, max_buffered=max_buffered, processing_flags=processing_flags)
        except TypeError:
            inlet = pylsl.StreamInlet(stream_info)
        return cls(inlet)

    @classmethod
    def open(
        cls,
        *,
        stream_name: str | None = None,
        stream_type: str = "EEG",
        timeout_sec: float = 5.0,
        resolver: Any = None,
    ) -> "LslSourceAdapter":
        pylsl = _pylsl()
        resolve = resolver or pylsl.resolve_byprop
        try:
            if stream_name:
                infos = resolve("name", stream_name, 1, float(timeout_sec))
            else:
                infos = resolve("type", stream_type, 1, float(timeout_sec))
        except Exception as exc:
            raise StreamError("LSL_DISCOVERY_FAILED", f"LSL 探索失敗：{exc}") from exc
        if not infos:
            raise StreamError("LSL_STREAM_NOT_FOUND", "找不到符合條件的 LSL stream", status_code=404)
        return cls.from_stream_info(infos[0])

    def pull_chunk(self, *, max_samples: int = 256, timeout_sec: float = 0.0) -> dict[str, Any]:
        if self.closed:
            raise StreamError("LSL_CLOSED", "LSL adapter 已關閉")
        if isinstance(max_samples, bool) or not isinstance(max_samples, int) or max_samples < 1:
            raise StreamError("INVALID_CHUNK_SIZE", "max_samples 必須是正整數")
        try:
            samples, timestamps = self._inlet.pull_chunk(
                timeout=float(timeout_sec), max_samples=int(max_samples)
            )
        except Exception as exc:
            raise StreamError("LSL_PULL_FAILED", f"LSL 讀取失敗：{exc}") from exc
        if not samples:
            return {
                "channels": list(self.channel_names),
                "sampling_rate": self.sampling_rate,
                "samples": [],
                "timestamps": [],
                "sample_count": 0,
            }
        array = np.asarray(samples, dtype=np.float64)
        if array.ndim != 2 or array.shape[1] != self.channel_count:
            raise StreamError("LSL_CHANNEL_MISMATCH", "LSL 樣本通道數與 metadata 不符")
        if not np.all(np.isfinite(array)):
            raise StreamError("LSL_INVALID_DATA", "LSL 樣本含非有限數值")
        times = [float(value) for value in timestamps]
        if len(times) != array.shape[0]:
            raise StreamError("LSL_INVALID_DATA", "LSL 時間戳數量與樣本數不符")
        return {
            "channels": list(self.channel_names),
            "sampling_rate": self.sampling_rate,
            "samples": array.T.tolist(),
            "timestamps": times,
            "sample_count": int(array.shape[0]),
        }

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            close = getattr(self._inlet, "close_stream", None)
            if callable(close):
                close()
        except Exception:
            pass


def lsl_availability() -> dict[str, Any]:
    try:
        pylsl = _pylsl()
    except StreamError as exc:
        return {"available": False, "code": exc.code, "message": exc.message}
    return {"available": True, "version": str(getattr(pylsl, "__version__", "unknown"))}
