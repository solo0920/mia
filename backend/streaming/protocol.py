"""Binary streaming packet codec (24-byte little-endian header + float32 arrays)."""

from __future__ import annotations

import math
import struct
from typing import Any

import numpy as np

from .errors import StreamError

PACKET_HEADER = struct.Struct("<dIIII")
HEADER_SIZE = PACKET_HEADER.size


class PacketError(StreamError):
    def __init__(self, code: str, message: str, **details: Any) -> None:
        self.details = details
        super().__init__(code, message, status_code=400)


def encode_binary_packet(
    *,
    timestamp: float,
    ready: bool,
    probs: Any,
    wave: Any,
) -> bytes:
    prob_array = np.asarray(probs, dtype="<f4")
    wave_array = np.asarray(wave, dtype="<f4")
    if prob_array.ndim != 1 or prob_array.size < 1:
        raise PacketError("INVALID_PROBS", "probs 必須是非空一維 float32 陣列")
    if wave_array.ndim != 2 or wave_array.shape[0] < 1 or wave_array.shape[1] < 1:
        raise PacketError("INVALID_WAVE", "wave 必須是 (channels, samples) 陣列")
    if not (np.all(np.isfinite(prob_array)) and np.all(np.isfinite(wave_array))):
        raise PacketError("NON_FINITE", "封包含非有限數值")
    if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)) or not math.isfinite(float(timestamp)):
        raise PacketError("INVALID_TIMESTAMP", "timestamp 必須是有限數值")
    num_channels = int(wave_array.shape[0])
    n_samples = int(wave_array.shape[1])
    num_classes = int(prob_array.shape[0])
    header = PACKET_HEADER.pack(
        float(timestamp),
        1 if ready else 0,
        num_channels,
        n_samples,
        num_classes,
    )
    return header + np.ascontiguousarray(prob_array).tobytes() + np.ascontiguousarray(wave_array).tobytes()


def decode_binary_packet(payload: bytes | bytearray | memoryview) -> dict[str, Any]:
    if not isinstance(payload, (bytes, bytearray, memoryview)):
        raise PacketError("INVALID_PACKET", "payload 必須是 bytes")
    raw = bytes(payload)
    if len(raw) < HEADER_SIZE:
        raise PacketError("PACKET_TOO_SHORT", "封包短於 24-byte header")
    timestamp, ready, num_channels, n_samples, num_classes = PACKET_HEADER.unpack_from(raw, 0)
    if num_channels < 1 or n_samples < 1 or num_classes < 1:
        raise PacketError("INVALID_HEADER", "header 維度必須為正整數")
    if ready not in {0, 1}:
        raise PacketError("INVALID_HEADER", "ready 必須是 0 或 1")
    expected = HEADER_SIZE + 4 * num_classes + 4 * num_channels * n_samples
    if len(raw) != expected:
        raise PacketError(
            "PACKET_LENGTH_MISMATCH",
            "封包長度與 header 不符",
        )
    prob_offset = HEADER_SIZE
    wave_offset = prob_offset + 4 * num_classes
    probs = np.frombuffer(raw, dtype="<f4", count=num_classes, offset=prob_offset).copy()
    wave = np.frombuffer(raw, dtype="<f4", count=num_channels * n_samples, offset=wave_offset).copy()
    wave = wave.reshape(num_channels, n_samples)
    if not (np.all(np.isfinite(probs)) and np.all(np.isfinite(wave))):
        raise PacketError("NON_FINITE", "封包含非有限數值")
    return {
        "timestamp": float(timestamp),
        "ready": bool(ready),
        "num_channels": int(num_channels),
        "n_samples": int(n_samples),
        "num_classes": int(num_classes),
        "probs": probs,
        "wave": wave,
    }
