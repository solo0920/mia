"""EDF/EDF+ reader used by the T1 EEG -> DICOM converter.

Only continuous raw EDF/EDF+C files are supported in phase 1. The format
dispatch table is intentionally small so BDF / EEGLAB readers can be added
behind the same ``read_edf_file`` contract later.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .errors import EegDicomError

_EDF_EPOCHED_EXTENSIONS = {".set", ".fif", ".edfz"}
_KNOWN_UNSUPPORTED_EXTENSIONS = {".bdf"}
_TAL_LABEL = "edf annotations"


@dataclass
class EdfChannel:
    index: int
    raw_index: int
    raw_label: str
    label: str
    digital: np.ndarray
    sampling_frequency: float
    samples_per_record: int
    physical_min: float
    physical_max: float
    digital_min: int
    digital_max: int
    dimension: str
    transducer: str
    prefiltering: str
    sensitivity: float
    baseline: float
    unit: str
    code_match: str | None = None
    code: tuple[str, str, str] | None = None
    warnings: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class EdfAnnotation:
    index: int
    onset: float
    duration: float
    text: str
    start_sample: int
    duration_samples: int


@dataclass
class EdfData:
    path: Path
    sha256: str
    format: str
    patient_field: str
    recording_field: str
    start_date: str
    start_time: str
    reserved: str
    header_signal_count: int
    excluded_channels: list[str]
    channels: list[EdfChannel]
    annotations: list[EdfAnnotation]
    sampling_frequency: float
    n_samples: int
    duration_sec: float
    warnings: list[dict[str, Any]]
    header_bytes: int
    num_records: int
    record_duration: float

    def to_summary(self) -> dict[str, Any]:
        return {
            "format": self.format,
            "sha256": self.sha256,
            "header_signal_count": self.header_signal_count,
            "excluded_channels": list(self.excluded_channels),
            "channel_count": len(self.channels),
            "sampling_frequency": self.sampling_frequency,
            "n_samples": self.n_samples,
            "duration_sec": self.duration_sec,
            "annotation_count": len(self.annotations),
            "channels": [
                {
                    "index": ch.index,
                    "label": ch.label,
                    "unit": ch.unit,
                    "sensitivity": ch.sensitivity,
                    "baseline": ch.baseline,
                    "code": list(ch.code) if ch.code else None,
                    "warnings": list(ch.warnings),
                }
                for ch in self.channels
            ],
            "warnings": list(self.warnings),
        }


def _decode_ascii(raw: bytes) -> str:
    return raw.decode("latin-1", errors="replace").replace("\x00", "").strip()


def _parse_float(raw: bytes, field_name: str) -> float:
    text = _decode_ascii(raw)
    try:
        value = float(text)
    except ValueError as exc:
        raise EegDicomError("CORRUPT_EDF", f"EDF header {field_name} 不是有效數值") from exc
    if not np.isfinite(value):
        raise EegDicomError("CORRUPT_EDF", f"EDF header {field_name} 不是有限數值")
    return value


def _parse_int(raw: bytes, field_name: str) -> int:
    text = _decode_ascii(raw)
    try:
        value = int(text)
    except ValueError as exc:
        raise EegDicomError("CORRUPT_EDF", f"EDF header {field_name} 不是有效整數") from exc
    return value


def _read_edf_impl(path: Path, raw: bytes) -> dict[str, Any]:
    if len(raw) < 256:
        raise EegDicomError("CORRUPT_EDF", "EDF 檔案小於 256-byte header")
    version = _decode_ascii(raw[0:8])
    if version.startswith("BIOSEMI") or raw[0] == 0xFF:
        raise EegDicomError(
            "UNSUPPORTED_FORMAT",
            "BDF 尚未在第一階段支援；請透過 format reader 擴充介面加入 BDF reader",
        )
    if not version.startswith("0"):
        raise EegDicomError("CORRUPT_EDF", "不是有效 EDF header 版本欄位")

    patient_field = _decode_ascii(raw[8:88])
    recording_field = _decode_ascii(raw[88:168])
    start_date = _decode_ascii(raw[168:176])
    start_time = _decode_ascii(raw[176:184])
    header_bytes_text = _decode_ascii(raw[184:192])
    reserved = _decode_ascii(raw[192:236])
    num_records_text = _decode_ascii(raw[236:244])
    record_duration_text = _decode_ascii(raw[244:252])
    num_signals_text = _decode_ascii(raw[252:256])

    if reserved.upper().startswith("EDF+D") or "EDF+D" in reserved.upper():
        raise EegDicomError(
            "UNSUPPORTED_EPOCHED",
            "EDF+D 不連續／epoched 資料不在第一階段支援範圍（僅支援連續 raw EDF/EDF+C）",
        )

    try:
        header_bytes = int(header_bytes_text)
        num_records = int(num_records_text)
        record_duration = float(record_duration_text)
        num_signals = int(num_signals_text)
    except ValueError as exc:
        raise EegDicomError("CORRUPT_EDF", "EDF header 數值欄位格式無效") from exc
    if num_signals <= 0:
        raise EegDicomError("CORRUPT_EDF", "EDF header 沒有 signal")
    if num_records <= 0:
        raise EegDicomError("CORRUPT_EDF", "EDF 檔案沒有資料記錄")
    if record_duration <= 0 or not np.isfinite(record_duration):
        raise EegDicomError("CORRUPT_EDF", "EDF record duration 無效")
    minimum_header = 256 + 256 * num_signals
    if header_bytes < minimum_header or header_bytes > len(raw):
        raise EegDicomError("CORRUPT_EDF", "EDF header bytes 與 signal 數不一致")

    offset = 256
    signal_header = raw[offset : offset + 256 * num_signals]
    if len(signal_header) != 256 * num_signals:
        raise EegDicomError("CORRUPT_EDF", "EDF signal header 長度不足")

    def block(width: int) -> list[bytes]:
        nonlocal offset
        end = offset + width * num_signals
        if end > len(raw):
            raise EegDicomError("CORRUPT_EDF", "EDF signal header 被截斷")
        values = [raw[offset + i * width : offset + (i + 1) * width] for i in range(num_signals)]
        offset = end
        return values

    raw_labels = [_decode_ascii(item) for item in block(16)]
    transducers = [_decode_ascii(item) for item in block(80)]
    dimensions = [_decode_ascii(item) for item in block(8)]
    physical_mins = [_parse_float(item, "physical_min") for item in block(8)]
    physical_maxs = [_parse_float(item, "physical_max") for item in block(8)]
    digital_mins = [_parse_int(item, "digital_min") for item in block(8)]
    digital_maxs = [_parse_int(item, "digital_max") for item in block(8)]
    prefilters = [_decode_ascii(item) for item in block(80)]
    samples_per_record = [_parse_int(item, "samples_per_record") for item in block(8)]
    _signal_reserved = block(32)
    # The final reserved block consumed the signal header; parse is complete.

    excluded_raw_indexes: set[int] = set()
    excluded_labels: list[str] = []
    for idx, label in enumerate(raw_labels):
        if label.strip().lower() == _TAL_LABEL or label.strip().lower().startswith(_TAL_LABEL):
            excluded_raw_indexes.add(idx)
            excluded_labels.append(label.strip())
    if len(excluded_raw_indexes) == num_signals:
        raise EegDicomError("CORRUPT_EDF", "EDF 只有 annotation channel，沒有 EEG waveform channel")

    total_samples_per_record = 0
    offsets_per_signal: list[tuple[int, int]] = []
    for idx in range(num_signals):
        spr = samples_per_record[idx]
        if spr <= 0:
            raise EegDicomError("CORRUPT_EDF", "EDF samples per data record 必須大於 0")
        offsets_per_signal.append((total_samples_per_record, spr))
        total_samples_per_record += spr

    data_bytes = num_records * total_samples_per_record * 2
    if header_bytes + data_bytes > len(raw):
        raise EegDicomError("CORRUPT_EDF", "EDF 資料被截斷或長度不足")

    data = np.frombuffer(
        raw[header_bytes : header_bytes + data_bytes],
        dtype="<i2",
    )
    if data.size != num_records * total_samples_per_record:
        raise EegDicomError("CORRUPT_EDF", "EDF 樣本數與 header 不一致")
    records = data.reshape((num_records, total_samples_per_record))

    channels: list[EdfChannel] = []
    rates: set[float] = set()
    warnings: list[dict[str, Any]] = []
    _ = offset
    for raw_idx in range(num_signals):
        if raw_idx in excluded_raw_indexes:
            continue
        label_raw = raw_labels[raw_idx]
        label = normalize_channel_label(label_raw)
        uspr = samples_per_record[raw_idx]
        if uspr % 1 != 0:
            raise EegDicomError("CORRUPT_EDF", "samples per record 不是整數")
        sfreq = float(uspr) / float(record_duration)
        if not np.isfinite(sfreq) or sfreq <= 0:
            raise EegDicomError("CORRUPT_EDF", "sampling frequency 無效")
        rates.add(round(sfreq, 9))
        dmin = digital_mins[raw_idx]
        dmax = digital_maxs[raw_idx]
        pmin = physical_mins[raw_idx]
        pmax = physical_maxs[raw_idx]
        if dmin > dmax or pmin > pmax:
            raise EegDicomError("CORRUPT_EDF", "EDF min/max 範圍反轉")
        if dmin == dmax:
            raise EegDicomError("UNREPRESENTABLE_SAMPLE", "channel digital 範圍為零，無法無損表示")
        if pmin == pmax:
            raise EegDicomError("UNREPRESENTABLE_SAMPLE", "channel physical 範圍為零，無法無損表示")
        if dmin < -32768 or dmax > 32767:
            raise EegDicomError(
                "UNREPRESENTABLE_SAMPLE",
                "EDF digital 範圍超出 DICOM 16-bit signed 可無損表示範圍",
            )
        start, count = offsets_per_signal[raw_idx]
        digital = records[:, start : start + count].reshape(-1).astype(np.int64, copy=True)
        if digital.size and (int(digital.min()) < -32768 or int(digital.max()) > 32767):
            raise EegDicomError(
                "UNREPRESENTABLE_SAMPLE",
                "EDF 樣本超出 DICOM 16-bit signed 可無損表示範圍",
            )
        if digital.size and (int(digital.min()) < dmin or int(digital.max()) > dmax):
            raise EegDicomError(
                "CORRUPT_EDF",
                "EDF 樣本超出 header 宣告的 digital min/max 範圍",
            )
        dimension_raw = dimensions[raw_idx].strip()
        dimension = dimension_raw.lower().replace("µ", "u").replace("μ", "u")
        if dimension in {"uv", "microvolt", "microvolts"}:
            unit = "uV"
        else:
            raise EegDicomError(
                "UNSUPPORTED_UNIT",
                f"不支援的 physical dimension（channel {len(channels)}）；第一階段僅接受 uV",
            )
        sensitivity = (pmax - pmin) / float(dmax - dmin)
        baseline = pmin - float(dmin) * sensitivity
        channels.append(
            EdfChannel(
                index=len(channels),
                raw_index=raw_idx,
                raw_label=label_raw,
                label=label,
                digital=digital,
                sampling_frequency=sfreq,
                samples_per_record=uspr,
                physical_min=pmin,
                physical_max=pmax,
                digital_min=dmin,
                digital_max=dmax,
                dimension=dimension_raw,
                transducer=transducers[raw_idx],
                prefiltering=prefilters[raw_idx],
                sensitivity=sensitivity,
                baseline=baseline,
                unit=unit,
            )
        )

    if len(rates) != 1:
        raise EegDicomError(
            "UNSUPPORTED_MIXED_SAMPLING",
            "第一階段僅支援所有 EEG channels 相同 sampling frequency",
        )
    sfreq = float(next(iter(rates)))
    sample_counts = {ch.digital.size for ch in channels}
    if len(sample_counts) != 1:
        raise EegDicomError("UNSUPPORTED_MIXED_SAMPLING", "EEG channels sample count 不一致")
    n_samples = int(next(iter(sample_counts)))
    if n_samples <= 0:
        raise EegDicomError("CORRUPT_EDF", "EDF 沒有 EEG samples")
    duration_sec = n_samples / sfreq

    return {
        "channels": channels,
        "excluded_channels": excluded_labels,
        "sampling_frequency": sfreq,
        "n_samples": n_samples,
        "duration_sec": duration_sec,
        "warnings": warnings,
        "header_signal_count": num_signals,
        "header_bytes": header_bytes,
        "num_records": num_records,
        "record_duration": record_duration,
        "patient_field": patient_field,
        "recording_field": recording_field,
        "start_date": start_date,
        "start_time": start_time,
        "reserved": reserved,
    }


def normalize_channel_label(label: str) -> str:
    """Normalize EDF labels: trim whitespace, strip trailing period(s)."""
    value = label.replace("\x00", "").strip()
    # EEGMMIDB uses ``Fc5.`` / ``O1..``; collapse trailing dot runs.
    value = re.sub(r"\.+$", "", value).strip()
    return value


_READERS: dict[str, Callable[[Path, bytes], dict[str, Any]]] = {
    ".edf": _read_edf_impl,
}


def register_format_reader(extension: str, reader: Callable[[Path, bytes], dict[str, Any]]) -> None:
    """Extension point for BDF / EEGLAB readers.

    A reader receives ``(path, raw_bytes)`` and must return the same dict shape
    as the built-in EDF reader (plus annotation parsing/digital conversion).
    """
    normalized = extension.lower()
    if not normalized.startswith("."):
        normalized = "." + normalized
    _READERS[normalized] = reader


def supported_formats() -> tuple[str, ...]:
    return tuple(sorted(_READERS))


def _load_mne_annotations(path: Path, sfreq: float, n_samples: int) -> list[EdfAnnotation]:
    try:
        import mne
    except Exception as exc:  # pragma: no cover - MNE is a runtime dependency
        raise EegDicomError("CONVERTER_DEPENDENCY_MISSING", "無法載入 MNE") from exc
    try:
        raw = mne.io.read_raw_edf(str(path), preload=False, verbose="ERROR")
    except Exception as exc:
        raise EegDicomError("CORRUPT_EDF", "MNE 無法解析 EDF 檔案") from exc
    annotations: list[EdfAnnotation] = []
    try:
        items = list(raw.annotations)
    except Exception as exc:
        raise EegDicomError("CORRUPT_EDF", "無法解析 EDF+ annotations") from exc
    for idx, annot in enumerate(items):
        onset = float(annot.get("onset", 0.0) if isinstance(annot, dict) else annot.onset)
        duration = float(annot.get("duration", 0.0) if isinstance(annot, dict) else annot.duration)
        description = str(annot.get("description", "") if isinstance(annot, dict) else annot.description)
        if not np.isfinite(onset) or not np.isfinite(duration):
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{idx} 的 onset/duration 無效",
                {"annotation_index": idx},
            )
        if onset < 0 or duration < 0:
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{idx} 的時間範圍無效",
                {"annotation_index": idx},
            )
        if description == "" or description is None:
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{idx} 缺少 description",
                {"annotation_index": idx},
            )
        start_exact = onset * sfreq
        dur_exact = duration * sfreq
        start = int(round(start_exact))
        dur = int(round(dur_exact))
        if abs(start_exact - start) > 1e-4 or abs(dur_exact - dur) > 1e-4:
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{idx} 未對齊 sampling grid，無法無損映射",
                {"annotation_index": idx},
            )
        if start > n_samples or (dur > 0 and start + dur > n_samples):
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{idx} 超出錄製時間範圍",
                {"annotation_index": idx},
            )
        annotations.append(
            EdfAnnotation(
                index=idx,
                onset=onset,
                duration=duration,
                text=description,
                start_sample=start,
                duration_samples=dur,
            )
        )
    return annotations


def read_edf_file(path: Path | str) -> EdfData:
    source = Path(path)
    if not source.exists() or not source.is_file():
        raise EegDicomError("INPUT_NOT_FOUND", f"找不到輸入檔案：{source.name}")
    if source.stat().st_size == 0:
        raise EegDicomError("EMPTY_FILE", "輸入檔案是空的")
    extension = source.suffix.lower()
    if extension in _EDF_EPOCHED_EXTENSIONS:
        raise EegDicomError(
            "UNSUPPORTED_EPOCHED",
            "epoched／EEGLAB 資料不在第一階段支援範圍（僅支援連續 raw EDF）",
        )
    if extension in _KNOWN_UNSUPPORTED_EXTENSIONS:
        raise EegDicomError(
            "UNSUPPORTED_FORMAT",
            "BDF 尚未在第一階段支援；請透過 format reader 擴充介面加入 BDF reader",
        )
    raw = source.read_bytes()
    if len(raw) == 0:
        raise EegDicomError("EMPTY_FILE", "輸入檔案是空的")
    sha256 = hashlib.sha256(raw).hexdigest()
    reader = _READERS.get(extension)
    if reader is None:
        # Try EDF header sniffing for extensionless / .dat style paths.
        if len(raw) >= 256 and raw[:8].strip().startswith(b"0"):
            reader = _READERS[".edf"]
        else:
            raise EegDicomError(
                "UNSUPPORTED_FORMAT",
                "不支援的來源格式；第一階段支援 EDF（BDF/EEGLAB 透過擴充介面預留）",
            )
    try:
        parsed = reader(source, raw)
    except EegDicomError:
        raise
    except Exception as exc:
        raise EegDicomError("CORRUPT_EDF", "EDF 解析失敗") from exc

    sfreq = float(parsed["sampling_frequency"])
    n_samples = int(parsed["n_samples"])
    annotations = _load_mne_annotations(source, sfreq, n_samples)
    channels: list[EdfChannel] = parsed["channels"]
    from .channels import map_channel_concept

    warnings = list(parsed.get("warnings") or [])
    for channel in channels:
        match_key, code = map_channel_concept(channel.label)
        channel.code_match = match_key
        channel.code = code
        if code is None:
            warning = {
                "code": "UNKNOWN_CHANNEL",
                "index": channel.index,
                "label": channel.label,
                "message": "channel 名稱無法對應 10-20/10-10 coded concept，保留原標籤",
            }
            channel.warnings.append(warning)
            warnings.append(warning)

    return EdfData(
        path=source,
        sha256=sha256,
        format=extension.lstrip(".") or "edf",
        patient_field=str(parsed.get("patient_field", "")),
        recording_field=str(parsed.get("recording_field", "")),
        start_date=str(parsed.get("start_date", "")),
        start_time=str(parsed.get("start_time", "")),
        reserved=str(parsed.get("reserved", "")),
        header_signal_count=int(parsed["header_signal_count"]),
        excluded_channels=list(parsed.get("excluded_channels") or []),
        channels=channels,
        annotations=annotations,
        sampling_frequency=sfreq,
        n_samples=n_samples,
        duration_sec=float(parsed["duration_sec"]),
        warnings=warnings,
        header_bytes=int(parsed["header_bytes"]),
        num_records=int(parsed["num_records"]),
        record_duration=float(parsed["record_duration"]),
    )


# Convenience alias used by callers/tests.
read_edf = read_edf_file
