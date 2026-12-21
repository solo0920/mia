"""Small deterministic EDF/EDF+ test fixture builders."""

from __future__ import annotations

import struct
from pathlib import Path
from typing import Any

import numpy as np


def _fixed(value: str, length: int) -> bytes:
    encoded = value.encode("ascii", "replace")[:length]
    return encoded + b" " * (length - len(encoded))


def write_edf(
    path: Path,
    *,
    channels: list[dict[str, Any]],
    annotations: list[tuple[float, float, str]] | None = None,
    patient: str = "X X X X",
    recording: str = "Startdate 01-JAN-2026 X X X mia-t0-v1",
    start_date: str = "01.01.26",
    start_time: str = "00.00.00",
    reserved: str = "EDF+C",
) -> Path:
    """Write a small one-record continuous EDF(+C) file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    sfreq = float(channels[0]["sfreq"])
    n_samples = int(len(channels[0]["digital"]))
    record_duration = n_samples / sfreq
    signals: list[dict[str, Any]] = []
    for channel in channels:
        digital = np.asarray(channel["digital"], dtype=np.int64)
        signals.append(
            {
                "label": channel["label"],
                "dimension": channel.get("dimension", "uV"),
                "physical_min": float(channel.get("physical_min", -100.0)),
                "physical_max": float(channel.get("physical_max", 100.0)),
                "digital_min": int(channel.get("digital_min", int(digital.min()))),
                "digital_max": int(channel.get("digital_max", int(digital.max()))),
                "samples": n_samples,
                "raw_bytes": b"".join(struct.pack("<h", int(v)) for v in digital),
                "transducer": channel.get("transducer", ""),
                "prefiltering": channel.get("prefiltering", ""),
            }
        )
    tal_payload = b""
    if annotations is not None:
        pieces = []
        for onset, duration, text in annotations:
            onset_text = f"{onset:g}"
            if duration > 0:
                pieces.append(
                    f"+{onset_text}\x15{duration:g}\x14{text}\x14\x00".encode("latin-1")
                )
            else:
                pieces.append(f"+{onset_text}\x14{text}\x14\x00".encode("latin-1"))
        tal_payload = b"".join(pieces)
        tal_spr = max(8, (len(tal_payload) + 1) // 2)
        tal_bytes = tal_payload + b"\x00" * (tal_spr * 2 - len(tal_payload))
        signals.append(
            {
                "label": "EDF Annotations",
                "dimension": "",
                "physical_min": -1.0,
                "physical_max": 1.0,
                "digital_min": -32768,
                "digital_max": 32767,
                "samples": tal_spr,
                "raw_bytes": tal_bytes,
                "transducer": "",
                "prefiltering": "",
            }
        )
    n_signals = len(signals)
    header_bytes = 256 + 256 * n_signals
    header = b"".join(
        [
            _fixed("0", 8),
            _fixed(patient, 80),
            _fixed(recording, 80),
            _fixed(start_date, 8),
            _fixed(start_time, 8),
            _fixed(str(header_bytes), 8),
            _fixed(reserved, 44),
            _fixed("1", 8),
            _fixed(f"{record_duration:g}", 8),
            _fixed(str(n_signals), 4),
        ]
    )
    assert len(header) == 256

    def block(field: str, width: int) -> bytes:
        return b"".join(_fixed(str(signal[field]), width) for signal in signals)

    signal_header = b"".join(
        [
            block("label", 16),
            block("transducer", 80),
            block("dimension", 8),
            b"".join(_fixed(str(signal["physical_min"]), 8) for signal in signals),
            b"".join(_fixed(str(signal["physical_max"]), 8) for signal in signals),
            b"".join(_fixed(str(signal["digital_min"]), 8) for signal in signals),
            b"".join(_fixed(str(signal["digital_max"]), 8) for signal in signals),
            block("prefiltering", 80),
            block("samples", 8),
            b" " * (32 * n_signals),
        ]
    )
    data = b"".join(signal["raw_bytes"] for signal in signals)
    path.write_bytes(header + signal_header + data)
    return path


def small_channels() -> list[dict[str, Any]]:
    digital = np.array([-160, -80, 0, 80, 160] * 4, dtype=np.int64)[:16]
    return [
        {
            "label": "Fc5.",
            "digital": digital,
            "sfreq": 16.0,
            "physical_min": -100.0,
            "physical_max": 100.0,
            "digital_min": -32768,
            "digital_max": 32767,
        }
    ]
