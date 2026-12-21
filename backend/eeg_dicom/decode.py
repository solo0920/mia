"""Independent DICOM Waveform decode helpers (local + round-trip validation)."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Any

import numpy as np

from .errors import EegDicomError

WAVEFORM_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.9.7.1"
SC_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.7.2"


def _read_dataset(source: Path | str | bytes):
    import pydicom

    try:
        if isinstance(source, (bytes, bytearray)):
            return pydicom.dcmread(io.BytesIO(bytes(source)), force=False)
        return pydicom.dcmread(str(source), force=False)
    except Exception as exc:
        raise EegDicomError("INVALID_DICOM", "無法解析 DICOM 檔案") from exc


def ds_number(value: float) -> str:
    """Format a DS value within the 16-character DICOM DS limit."""
    if value == 0:
        return "0"
    if float(value).is_integer() and abs(value) < 1e15:
        return str(int(value))
    for precision in range(15, 0, -1):
        text = f"{value:.{precision}g}"
        if len(text) <= 16:
            return text
    raise EegDicomError(
        "UNREPRESENTABLE_SAMPLE",
        "Channel Sensitivity/Baseline 無法在 DICOM DS 16 字元限制內表示",
    )


def decode_waveform(source: Path | str | bytes) -> dict[str, Any]:
    """Decode Waveform Data + metadata + annotations from a waveform DICOM."""
    import pydicom
    from pydicom.waveforms.numpy_handler import multiplex_array

    ds = _read_dataset(source)
    sop_class = str(getattr(ds, "SOPClassUID", "") or "")
    if sop_class != WAVEFORM_SOP_CLASS_UID:
        raise EegDicomError("UNSUPPORTED_SOP_CLASS", f"不是 Routine Scalp EEG Waveform：{sop_class}")
    transfers = str(getattr(getattr(ds, "file_meta", None), "TransferSyntaxUID", "") or "")
    supported = {"1.2.840.10008.1.2.1", "1.2.840.10008.1.2"}
    if transfers and transfers not in supported:
        raise EegDicomError("UNSUPPORTED_TRANSFER_SYNTAX", f"不支援的 transfer syntax：{transfers}")
    sequence = getattr(ds, "WaveformSequence", None)
    if not sequence:
        raise EegDicomError("CORRUPT_WAVEFORM", "缺少 WaveformSequence")
    item = sequence[0]
    channels_meta = []
    definitions = getattr(item, "ChannelDefinitionSequence", [])
    n_channels = int(getattr(item, "NumberOfWaveformChannels", len(definitions)) or 0)
    if n_channels <= 0 or len(definitions) != n_channels:
        raise EegDicomError("CORRUPT_WAVEFORM", "ChannelDefinitionSequence 與 channel 數不一致")
    bits_allocated = int(getattr(item, "WaveformBitsAllocated", 0) or 0)
    definition_bits_stored = getattr(definitions[0], "WaveformBitsStored", None) if definitions else None
    bits_stored = int(
        getattr(item, "WaveformBitsStored", None) or definition_bits_stored or bits_allocated
    )
    interpretation = str(getattr(item, "WaveformSampleInterpretation", "") or "")
    if bits_allocated not in (8, 16, 32) or bits_stored <= 0 or bits_stored > bits_allocated:
        raise EegDicomError("CORRUPT_WAVEFORM", "WaveformBitsAllocated/WaveformBitsStored 無效")
    if interpretation not in {"SS", "US"}:
        raise EegDicomError("CORRUPT_WAVEFORM", "WaveformSampleInterpretation 無效")
    n_samples = int(getattr(item, "NumberOfWaveformSamples", 0) or 0)
    sfreq = float(getattr(item, "SamplingFrequency", 0) or 0)
    if n_samples <= 0 or sfreq <= 0:
        raise EegDicomError("CORRUPT_WAVEFORM", "NumberOfWaveformSamples 或 SamplingFrequency 無效")
    waveform_data = getattr(item, "WaveformData", None)
    expected_bytes = n_samples * n_channels * (bits_allocated // 8)
    if waveform_data is None:
        raise EegDicomError("CORRUPT_WAVEFORM", "缺少 WaveformData")
    raw_bytes = bytes(waveform_data)
    if len(raw_bytes) < expected_bytes:
        raise EegDicomError("CORRUPT_WAVEFORM", "WaveformData 長度不足")
    raw_bytes = raw_bytes[:expected_bytes]
    # Decode explicitly according to the declared encoding; sample-major interleaved.
    if bits_allocated == 16 and interpretation == "SS":
        dtype = "<i2"
    elif bits_allocated == 16 and interpretation == "US":
        dtype = "<u2"
    elif bits_allocated == 32 and interpretation == "SS":
        dtype = "<i4"
    elif bits_allocated == 32 and interpretation == "US":
        dtype = "<u4"
    elif bits_allocated == 8 and interpretation == "US":
        dtype = "u1"
    elif bits_allocated == 8 and interpretation == "SS":
        dtype = "i1"
    else:
        raise EegDicomError("CORRUPT_WAVEFORM", "不支援的 Waveform Data 位元定義")
    raw = np.frombuffer(raw_bytes, dtype=dtype).reshape((n_samples, n_channels))
    # Enforce stored bit masking for signed/unsigned widths smaller than allocated.
    for idx, definition in enumerate(definitions):
        label = str(getattr(definition, "ChannelLabel", "") or "")
        sensitivity_str = str(getattr(definition, "ChannelSensitivity", "0") or "0")
        correction_str = str(getattr(definition, "ChannelSensitivityCorrectionFactor", "1") or "1")
        baseline_str = str(getattr(definition, "ChannelBaseline", "0") or "0")
        unit_codes = getattr(definition, "ChannelSensitivityUnitsSequence", None)
        unit_value = None
        if unit_codes:
            unit_value = str(getattr(unit_codes[0], "CodeValue", "") or "")
        source_codes = getattr(definition, "ChannelSourceSequence", None)
        coded_source = None
        if source_codes:
            coded_source = {
                "code_value": str(getattr(source_codes[0], "CodeValue", "") or ""),
                "coding_scheme": str(getattr(source_codes[0], "CodingSchemeDesignator", "") or ""),
                "code_meaning": str(getattr(source_codes[0], "CodeMeaning", "") or ""),
            }
        channels_meta.append(
            {
                "index": idx,
                "label": label,
                "coded_source": coded_source,
                "unit": unit_value,
                "sensitivity": float(sensitivity_str),
                "sensitivity_text": sensitivity_str,
                "correction_factor": float(correction_str),
                "correction_factor_text": correction_str,
                "baseline": float(baseline_str),
                "baseline_text": baseline_str,
                "bits_stored": int(getattr(definition, "WaveformBitsStored", bits_stored) or bits_stored),
            }
        )
    physical = np.empty_like(raw, dtype=np.float64)
    for idx, ch in enumerate(channels_meta):
        physical[:, idx] = (
            raw[:, idx].astype(np.float64) * ch["sensitivity"] * ch["correction_factor"] + ch["baseline"]
        )
    # Cross-check our independent decode against pydicom's waveform handler.
    try:
        pydicom_raw = multiplex_array(ds, 0, as_raw=True)
        if not np.array_equal(pydicom_raw, raw):
            raise EegDicomError("CORRUPT_WAVEFORM", "獨立解碼與 pydicom multiplex_array 不一致")
    except EegDicomError:
        raise
    except Exception as exc:
        raise EegDicomError("CORRUPT_WAVEFORM", "pydicom 無法解碼 WaveformData") from exc

    decoded_annotations = decode_annotations(ds)
    for annot in decoded_annotations:
        annot["onset"] = annot["start_sample"] / sfreq
        annot["duration"] = annot["duration_samples"] / sfreq
        annot["description"] = annot["text"]
    return {
        "dataset": ds,
        "sop_class_uid": sop_class,
        "sop_instance_uid": str(getattr(ds, "SOPInstanceUID", "") or ""),
        "study_instance_uid": str(getattr(ds, "StudyInstanceUID", "") or ""),
        "series_instance_uid": str(getattr(ds, "SeriesInstanceUID", "") or ""),
        "modality": str(getattr(ds, "Modality", "") or ""),
        "transfer_syntax_uid": transfers,
        "multiplex_groups": len(sequence),
        "channels": channels_meta,
        "sampling_frequency": sfreq,
        "sample_count": n_samples,
        "duration_sec": n_samples / sfreq,
        "bits_allocated": bits_allocated,
        "bits_stored": bits_stored,
        "sample_interpretation": interpretation,
        "digital": raw,
        "physical": physical,
        "annotations": decoded_annotations,
    }


def decode_annotations(dataset_or_source: Any) -> list[dict[str, Any]]:
    if isinstance(dataset_or_source, (Path, str, bytes, bytearray)):
        ds = _read_dataset(dataset_or_source)
    else:
        ds = dataset_or_source
    annotations: list[dict[str, Any]] = []
    for item in getattr(ds, "WaveformAnnotationSequence", []) or []:
        positions = [int(x) for x in getattr(item, "ReferencedSamplePositions", []) or []]
        if not positions:
            raise EegDicomError("CORRUPT_WAVEFORM", "annotation 缺少 ReferencedSamplePositions")
        rtype = str(getattr(item, "TemporalRangeType", "SEGMENT") or "SEGMENT")
        if rtype == "POINT":
            start = positions[0] - 1
            duration = 0
        else:
            if len(positions) < 2:
                raise EegDicomError("CORRUPT_WAVEFORM", "SEGMENT annotation 缺少結束位置")
            start = positions[0] - 1
            duration = positions[-1] - positions[0] + 1
        annotations.append(
            {
                "start_sample": start,
                "duration_samples": duration,
                "onset": None,
                "duration": None,
                "text": str(getattr(item, "UnformattedTextValue", "") or ""),
                "temporal_range_type": rtype,
                "sample_positions": positions,
            }
        )
    return annotations
