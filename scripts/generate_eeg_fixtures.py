#!/usr/bin/env python3
"""Generate synthetic EEG fixtures for MIA tests.

Writes:
  - tests/fixtures/eeg/fixture.edf   (EDF+C with annotations, 4 channels, 10 s @ 256 Hz)
  - tests/fixtures/eeg/fixture.bdf   (BDF 24-bit, 4 channels, 10 s @ 256 Hz)
  - tests/fixtures/eeg/fixture_brainvision.vhdr/.vmrk/.eeg (BrainVision)
  - tests/fixtures/eeg/fixture.fif   (MNE FIF, requires MNE)
  - tests/fixtures/eeg/broken.edf    (invalid content for error handling tests)

EDF, BDF and BrainVision are written with the Python standard library only so
the script can run with the system Python. The FIF file is generated with MNE
when available (use the project `.venv/bin/python`).
"""

from __future__ import annotations

import math
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

CH_NAMES = ["Fz", "Cz", "Pz", "Oz"]
SFREQ = 256.0
DURATION_SEC = 10
N_SAMPLES = int(SFREQ * DURATION_SEC)
# Dominant frequencies per channel (Hz) used for PSD peak assertions.
CH_FREQS = [6.0, 8.0, 10.0, 12.0]
CH_AMPS = [30.0, 25.0, 20.0, 15.0]
# (onset, duration, description)
ANNOTATIONS = [
    (1.0, 0.2, "blink"),
    (5.5, 0.5, "stim"),
    (9.0, 0.0, "marker"),
]
START_DATE = (2026, 1, 15, 8, 30, 0)


def make_signals() -> list[list[float]]:
    """Deterministic microvolt signals per channel."""
    data: list[list[float]] = []
    for ch, (freq, amp) in enumerate(zip(CH_FREQS, CH_AMPS)):
        signal: list[float] = []
        for i in range(N_SAMPLES):
            t = i / SFREQ
            v = amp * math.sin(2.0 * math.pi * freq * t)
            v += 0.15 * amp * math.sin(2.0 * math.pi * (freq * 2.5 + ch) * t)
            signal.append(v)
        data.append(signal)
    return data


def field(text: str, width: int) -> bytes:
    raw = text.encode("ascii", errors="replace")[:width]
    return raw + b" " * (width - len(raw))


def header_block(ns: int) -> bytes:
    out = bytearray()
    out += field("0", 8)
    out += field("MIA Fixture", 80)
    out += field("Startdate 15-JAN-2026 MIA Fixture", 80)
    out += field("15.01.26", 8)
    out += field("08.30.00", 8)
    out += field(str(256 + 256 * ns), 8)
    out += field("EDF+C", 44)
    out += field(str(DURATION_SEC), 8)
    out += field("1", 8)
    out += field(str(ns), 4)
    return bytes(out)


def signal_header(
    label: str,
    dimension: str,
    phys_min: str,
    phys_max: str,
    dig_min: str,
    dig_max: str,
    n_samples_record: int,
    prefilter: str = "",
) -> dict:
    return {
        "label": label,
        "transducer": "",
        "dimension": dimension,
        "phys_min": phys_min,
        "phys_max": phys_max,
        "dig_min": dig_min,
        "dig_max": dig_max,
        "prefilter": prefilter,
        "n_samples": str(n_samples_record),
        "reserved": "",
    }


def encode_signal_headers(headers: list[dict]) -> bytes:
    """EDF/BDF store each signal-header field for all signals in blocks."""
    layout = [
        ("label", 16),
        ("transducer", 80),
        ("dimension", 8),
        ("phys_min", 8),
        ("phys_max", 8),
        ("dig_min", 8),
        ("dig_max", 8),
        ("prefilter", 80),
        ("n_samples", 8),
        ("reserved", 32),
    ]
    out = bytearray()
    for key, width in layout:
        for header in headers:
            out += field(header[key], width)
    return bytes(out)


def write_edf(path: Path, signals: list[list[float]]) -> None:
    """Write an EDF+C file with 1-second records and an annotations channel."""
    ns_data = len(signals)
    ann_samples_per_record = 32  # 64 bytes of TAL per one-second record
    ns = ns_data + 1
    headers = [
        signal_header(name, "uV", "-3276.8", "3276.7", "-32768", "32767", int(SFREQ), "HP:0.1Hz LP:75Hz")
        for name in CH_NAMES
    ]
    headers.append(signal_header("EDF Annotations", "", "-1", "1", "-32768", "32767", ann_samples_per_record))
    header = bytearray(header_block(ns)) + encode_signal_headers(headers)
    assert len(header) == 256 + 256 * ns

    # Map each annotation to the record it starts in.
    anns_by_record: dict[int, list[tuple[float, float, str]]] = {}
    for onset, duration, desc in ANNOTATIONS:
        rec = min(int(onset // 1), DURATION_SEC - 1)
        anns_by_record.setdefault(rec, []).append((onset, duration, desc))

    body = bytearray()
    for rec in range(DURATION_SEC):
        start = rec * int(SFREQ)
        stop = start + int(SFREQ)
        for ch in signals:
            for uv in ch[start:stop]:
                digital = max(-32768, min(32767, int(round(uv * 10.0))))
                body += struct.pack("<h", digital)
        tal = bytearray()
        for onset, duration, desc in sorted(anns_by_record.get(rec, [])):
            tal += f"+{onset:.6f}".encode("ascii")
            if duration > 0:
                tal += f"\x15{duration:.6f}".encode("ascii")
            tal += b"\x14" + desc.encode("ascii") + b"\x14\x00"
        if len(tal) > ann_samples_per_record * 2:
            raise ValueError("annotation TAL too large for record")
        tal += b"\x00" * (ann_samples_per_record * 2 - len(tal))
        body += tal
    path.write_bytes(bytes(header) + bytes(body))


def write_bdf(path: Path, signals: list[list[float]]) -> None:
    """Write a 24-bit BDF file (4 channels, 1-second records)."""
    ns = len(signals)
    header = bytearray(header_block(ns))
    header[0:8] = b"\xffBIOSEMI"
    header[192:236] = field("BDF+C", 44)
    # 1 digital unit ~= 0.000390625 uV (24-bit range over +-3276.8 uV)
    phys_min = -3276.8
    phys_max = 3276.8
    dig_min = -8388608
    dig_max = 8388607
    scale = (phys_max - phys_min) / (dig_max - dig_min)
    header[184:192] = field(str(256 + 256 * ns), 8)
    headers = [
        signal_header(name, "uV", f"{phys_min:.4f}", f"{phys_max:.4f}", str(dig_min), str(dig_max), int(SFREQ), "HP:0.1Hz LP:75Hz")
        for name in CH_NAMES
    ]
    header += encode_signal_headers(headers)
    assert len(header) == 256 + 256 * ns

    body = bytearray()
    for rec in range(DURATION_SEC):
        start = rec * int(SFREQ)
        stop = start + int(SFREQ)
        for ch in signals:
            for uv in ch[start:stop]:
                digital = int(round(uv / scale))
                digital = max(dig_min, min(dig_max, digital))
                body += (digital & 0xFFFFFF).to_bytes(3, "little")
    path.write_bytes(bytes(header) + bytes(body))


def write_brainvision(out_dir: Path, base: str, signals: list[list[float]]) -> None:
    vhdr = out_dir / f"{base}.vhdr"
    vmrk = out_dir / f"{base}.vmrk"
    eeg = out_dir / f"{base}.eeg"
    data_file = f"{base}.eeg"
    marker_file = f"{base}.vmrk"
    sampling_interval_us = 1_000_000.0 / SFREQ
    lines = [
        "Brain Vision Data Exchange Header File Version 1.0",
        "",
        "[Common Infos]",
        "Codepage=UTF-8",
        f"DataFile={data_file}",
        f"MarkerFile={marker_file}",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        f"NumberOfChannels={len(CH_NAMES)}",
        f"SamplingInterval={sampling_interval_us:.6f}",
        "",
        "[Binary Infos]",
        "BinaryFormat=INT_16",
        "",
        "[Channel Infos]",
    ]
    for i, name in enumerate(CH_NAMES, start=1):
        lines.append(f"Ch{i}={name},,0.1,µV")
    vhdr.write_text("\r\n".join(lines) + "\r\n", encoding="utf-8")

    markers = [
        "Brain Vision Data Exchange Marker File, Version 1.0",
        "",
        "[Common Infos]",
        "Codepage=UTF-8",
        f"DataFile={data_file}",
        "",
        "[Marker Infos]",
    ]
    for i, (onset, duration, desc) in enumerate(ANNOTATIONS, start=1):
        position = 1 + int(round(onset * SFREQ))
        size = int(round(duration * SFREQ)) if duration > 0 else 0
        markers.append(f"Mk{i}=Stimulus,{desc},{position},{size},0")
    vmrk.write_text("\r\n".join(markers) + "\r\n", encoding="utf-8")

    # Multiplexed int16 samples, 0.1 uV per unit.
    chunk = bytearray()
    for i in range(N_SAMPLES):
        for ch in signals:
            digital = max(-32768, min(32767, int(round(ch[i] * 10.0))))
            chunk += struct.pack("<h", digital)
    eeg.write_bytes(bytes(chunk))


def write_fif(path: Path) -> bool:
    try:
        import mne
        import numpy as np
    except Exception as exc:  # pragma: no cover - depends on environment
        print(f"Skipping FIF fixture (MNE unavailable: {exc})")
        return False
    mne.set_log_level("ERROR")
    signals = np.array(make_signals()) * 1e-6  # Volts
    info = mne.create_info(CH_NAMES, SFREQ, ch_types="eeg")
    raw = mne.io.RawArray(signals, info, verbose="ERROR")
    raw.set_meas_date(datetime(*START_DATE, tzinfo=timezone.utc))
    raw.set_annotations(
        mne.Annotations(
            onset=[a[0] for a in ANNOTATIONS],
            duration=[a[1] for a in ANNOTATIONS],
            description=[a[2] for a in ANNOTATIONS],
        )
    )
    raw.save(str(path), overwrite=True, verbose="ERROR")
    return True


def write_epoched_set(path: Path) -> bool:
    try:
        import mne
        import numpy as np
        import eeglabio  # noqa: F401
    except Exception as exc:  # pragma: no cover - optional dev dependency
        print(f"Skipping epoched EEGLAB fixture (eeglabio/MNE unavailable: {exc})")
        return False
    mne.set_log_level("ERROR")
    info = mne.create_info(["Fz", "Cz"], 100.0, ch_types="eeg")
    rng = np.random.RandomState(42)
    data = (rng.randn(3, 2, 100) * 1e-5).astype(np.float64)
    events = np.array([[0, 0, 1], [100, 0, 1], [200, 0, 1]], dtype=int)
    epochs = mne.EpochsArray(data, info, events=events, tmin=0.0, verbose="ERROR")
    mne.export.export_epochs(str(path), epochs, fmt="eeglab", overwrite=True, verbose="ERROR")
    return True


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "tests" / "fixtures" / "eeg"
    out_dir.mkdir(parents=True, exist_ok=True)
    signals = make_signals()
    write_edf(out_dir / "fixture.edf", signals)
    write_bdf(out_dir / "fixture.bdf", signals)
    write_brainvision(out_dir, "fixture_brainvision", signals)
    (out_dir / "broken.edf").write_text("this is not an EDF file\n", encoding="utf-8")
    wrote_fif = write_fif(out_dir / "fixture.fif")
    wrote_epoched = write_epoched_set(out_dir / "fixture_epoched.set")
    files = ["fixture.edf", "fixture.bdf", "fixture_brainvision.vhdr", "fixture_brainvision.vmrk", "fixture_brainvision.eeg", "broken.edf"]
    if wrote_fif:
        files.append("fixture.fif")
    if wrote_epoched:
        files.append("fixture_epoched.set")
    print(f"Generated EEG fixtures in {out_dir}:")
    for f in files:
        print("  -", f)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
