"""Deterministic EDF -> Routine Scalp EEG Waveform + Multi-frame SC converter."""

from __future__ import annotations

import hashlib
import io
import math
import os
import shutil
import tempfile
import uuid
from pathlib import Path
from typing import Any

import numpy as np

from .annotations import annotation_to_dicom_item, classify_annotations
from .decode import SC_SOP_CLASS_UID, WAVEFORM_SOP_CLASS_UID, ds_number
from .edf import EdfData, normalize_channel_label, read_edf_file
from .errors import EegDicomError
from .preview import FRAME_SECONDS, PREVIEW_HEIGHT, PREVIEW_WIDTH, render_preview_frames
from .privacy import inspect_edf_privacy

CONVERTER_NAME = "mia-eeg-dicom-converter"
CONVERTER_VERSION = "mia-eeg-dicom-1.0.0"
UID_NAMESPACE = uuid.UUID("47b8eaf1-c4b4-535b-94b6-9269ef523f26")
IMPLEMENTATION_CLASS_UID = "1.2.826.0.1.3680043.8.498.710.0"
IMPLEMENTATION_VERSION_NAME = "MIA_EEG_1"
SOFTWARE_VERSIONS = "EEG1.0.0"
STUDY_DATE = "20260101"
STUDY_TIME = "000000"
ACQUISITION_DATETIME = "20260101000000"
CONTENT_DATE = "20260101"
CONTENT_TIME = "000000"
DS_TOLERANCE = {
    "absolute_uV": 1e-4,
    "relative": 1e-6,
    "rule": "max(1e-4 uV, 1e-6 * max(|decoded|, |expected|))",
    "digital_sample_error": 0,
}
DEFAULT_OUTPUT_PATHS = {
    "waveform": "dicom/waveform/eeg_waveform.dcm",
    "preview": "dicom/preview/eeg_preview_sc.dcm",
}
CONVERSION_OPTIONS = {
    "resample": False,
    "filter": False,
    "quantize": False,
    "waveform_sop_class_uid": WAVEFORM_SOP_CLASS_UID,
    "preview_sop_class_uid": SC_SOP_CLASS_UID,
    "waveform_bits_allocated": 16,
    "waveform_bits_stored": 16,
    "waveform_sample_interpretation": "SS",
    "transfer_syntax_uid": "1.2.840.10008.1.2.1",
    "preview_frame_seconds": FRAME_SECONDS,
    "preview_width": PREVIEW_WIDTH,
    "preview_height": PREVIEW_HEIGHT,
    "preview_burned_in_annotation": "NO",
    "ds_tolerance": dict(DS_TOLERANCE),
}


def derive_uid(source_sha256: str, role: str, path: str, *, converter_version: str = CONVERTER_VERSION) -> str:
    name = (
        f"mia-eeg-dicom|converter={converter_version}|source_sha256={source_sha256}"
        f"|role={role}|path={path}"
    )
    value = uuid.uuid5(UID_NAMESPACE, name)
    uid = f"2.25.{value.int}"
    if len(uid) > 64:
        raise EegDicomError("UID_ERROR", "派生 UID 超過 64 字元")
    return uid


def uid_derivation_info(source_sha256: str, output_paths: dict[str, str], *, converter_version: str = CONVERTER_VERSION) -> dict[str, Any]:
    return {
        "namespace": str(UID_NAMESPACE),
        "rule": (
            'uuid5(namespace, "mia-eeg-dicom|converter=<version>|source_sha256=<sha>|'
            'role=<study|series|sop>|path=<study|waveform|preview|relpath>") -> "2.25.<uuid.int>"'
        ),
        "source_sha256": source_sha256,
        "converter_version": converter_version,
        "inputs": {
            "study": {"role": "study", "path": "study"},
            "waveform_series": {"role": "series", "path": "waveform"},
            "waveform_sop": {"role": "sop", "path": output_paths["waveform"]},
            "preview_series": {"role": "series", "path": "preview"},
            "preview_sop": {"role": "sop", "path": output_paths["preview"]},
        },
    }


def _code_item(value: str, scheme: str, meaning: str):
    from pydicom.dataset import Dataset

    item = Dataset()
    if len(value) <= 16:
        item.CodeValue = value
    else:
        item.LongCodeValue = value[:64]
    item.CodingSchemeDesignator = scheme
    item.CodeMeaning = meaning[:64]
    return item


def _base_file_meta(sop_class: str, sop_uid: str):
    from pydicom.dataset import FileMetaDataset
    from pydicom.uid import ExplicitVRLittleEndian

    meta = FileMetaDataset()
    meta.FileMetaInformationVersion = b"\x00\x01"
    meta.MediaStorageSOPClassUID = sop_class
    meta.MediaStorageSOPInstanceUID = sop_uid
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    meta.ImplementationClassUID = IMPLEMENTATION_CLASS_UID
    meta.ImplementationVersionName = IMPLEMENTATION_VERSION_NAME
    return meta


def _add_common_patient_study(ds, *, study_uid: str) -> None:
    ds.SpecificCharacterSet = "ISO_IR 100"
    ds.PatientName = ""
    ds.PatientID = "ANONYMOUS"
    ds.PatientBirthDate = ""
    ds.PatientSex = "O"
    ds.PatientIdentityRemoved = "YES"
    ds.DeidentificationMethod = f"MIA EEG-DICOM {CONVERTER_VERSION}; fixed timestamps; identifiers removed"[:64]
    ds.StudyInstanceUID = study_uid
    ds.StudyDate = STUDY_DATE
    ds.StudyTime = STUDY_TIME
    ds.StudyID = "EEG001"
    ds.AccessionNumber = ""
    ds.ReferringPhysicianName = ""
    ds.StudyDescription = "Routine Scalp EEG"
    ds.Manufacturer = "MIA"
    ds.ManufacturerModelName = "MIA EEG-DICOM Converter"
    ds.DeviceSerialNumber = "0"
    ds.SoftwareVersions = SOFTWARE_VERSIONS


def _validate_digital_samples(channels) -> None:
    for idx, channel in enumerate(channels):
        digital = np.asarray(channel.digital)
        if digital.dtype.kind not in {"i", "u"}:
            if not np.all(np.equal(np.mod(digital, 1), 0)):
                raise EegDicomError(
                    "UNREPRESENTABLE_SAMPLE",
                    f"channel {idx} 含非整數 digital sample，拒絕量化",
                )
        if digital.size:
            minimum = int(digital.min())
            maximum = int(digital.max())
            if minimum < -32768 or maximum > 32767:
                raise EegDicomError(
                    "UNREPRESENTABLE_SAMPLE",
                    f"channel {idx} sample 超出 DICOM 16-bit signed 可無損表示範圍",
                )


def build_waveform_dataset(
    edf: EdfData,
    *,
    source_sha256: str,
    output_paths: dict[str, str] | None = None,
    converter_version: str = CONVERTER_VERSION,
    classified_annotations: list[Any] | None = None,
):
    from pydicom.dataset import Dataset
    from pydicom.sequence import Sequence
    from pydicom.tag import Tag

    paths = dict(DEFAULT_OUTPUT_PATHS)
    if output_paths:
        paths.update(output_paths)
    _validate_digital_samples(edf.channels)
    if not edf.channels:
        raise EegDicomError("CORRUPT_EDF", "沒有可轉換的 EEG channel")
    n_samples = int(edf.n_samples)
    if any(int(ch.digital.size) != n_samples for ch in edf.channels):
        raise EegDicomError("CORRUPT_EDF", "EEG channels sample 數不一致")

    study_uid = derive_uid(source_sha256, "study", "study", converter_version=converter_version)
    series_uid = derive_uid(source_sha256, "series", "waveform", converter_version=converter_version)
    sop_uid = derive_uid(source_sha256, "sop", paths["waveform"], converter_version=converter_version)

    ds = Dataset()
    ds.SOPClassUID = WAVEFORM_SOP_CLASS_UID
    ds.SOPInstanceUID = sop_uid
    _add_common_patient_study(ds, study_uid=study_uid)
    ds.Modality = "EEG"
    ds.SeriesInstanceUID = series_uid
    ds.SeriesNumber = 1
    ds.SeriesDescription = "Routine Scalp EEG"
    ds.InstanceNumber = 1
    ds.ContentDate = CONTENT_DATE
    ds.ContentTime = CONTENT_TIME
    ds.AcquisitionDateTime = ACQUISITION_DATETIME
    ds.AcquisitionContextSequence = Sequence([])

    waveform_item = Dataset()
    waveform_item.MultiplexGroupTimeOffset = ds_number(0)
    waveform_item.WaveformOriginality = "ORIGINAL"
    waveform_item.NumberOfWaveformChannels = len(edf.channels)
    waveform_item.NumberOfWaveformSamples = n_samples
    waveform_item.SamplingFrequency = ds_number(edf.sampling_frequency)
    waveform_item.MultiplexGroupLabel = "EEG"
    definitions = []
    channels_meta: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = list(edf.warnings)
    for idx, channel in enumerate(edf.channels):
        item = Dataset()
        label = normalize_channel_label(channel.label)
        dicom_label = label[:16]
        if len(label) > 16:
            warnings.append(
                {
                    "code": "CHANNEL_LABEL_TRUNCATED",
                    "index": idx,
                    "label": label,
                    "message": "ChannelLabel 超過 DICOM SH 16 字元，已截斷",
                }
            )
        item.ChannelLabel = dicom_label
        if channel.code is not None:
            code = channel.code
            source = _code_item(code[0], code[1], code[2])
        else:
            source = _code_item(dicom_label, "99MIA", dicom_label)
        item.ChannelSourceSequence = Sequence([source])
        sensitivity_text = ds_number(channel.sensitivity)
        correction_text = "1"
        baseline_text = ds_number(channel.baseline)
        item.ChannelSensitivity = sensitivity_text
        item.ChannelSensitivityUnitsSequence = Sequence([_code_item("uV", "UCUM", "microvolt")])
        item.ChannelSensitivityCorrectionFactor = correction_text
        item.ChannelBaseline = baseline_text
        item.ChannelSampleSkew = "0"
        item.WaveformBitsStored = 16
        definitions.append(item)
        channels_meta.append(
            {
                "index": idx,
                "label": label,
                "original_label": channel.raw_label.strip(),
                "unit": "uV",
                "sensitivity": sensitivity_text,
                "sensitivity_value": float(sensitivity_text),
                "correction_factor": correction_text,
                "correction_factor_value": 1.0,
                "baseline": baseline_text,
                "baseline_value": float(baseline_text),
                "coded_source": (
                    {
                        "code_value": channel.code[0],
                        "coding_scheme": channel.code[1],
                        "code_meaning": channel.code[2],
                    }
                    if channel.code
                    else {
                        "code_value": dicom_label,
                        "coding_scheme": "99MIA",
                        "code_meaning": dicom_label,
                    }
                ),
                "source_digital_min": channel.digital_min,
                "source_digital_max": channel.digital_max,
                "source_physical_min": channel.physical_min,
                "source_physical_max": channel.physical_max,
                "warnings": list(channel.warnings),
            }
        )
    waveform_item.ChannelDefinitionSequence = Sequence(definitions)
    waveform_item.WaveformBitsAllocated = 16
    waveform_item.WaveformSampleInterpretation = "SS"
    matrix = np.stack([np.asarray(ch.digital, dtype="<i2") for ch in edf.channels], axis=1)
    waveform_item.add_new(Tag(0x5400, 0x1010), "OW", matrix.tobytes(order="C"))
    ds.WaveformSequence = Sequence([waveform_item])

    annotations = classified_annotations
    if annotations is None:
        annotations = classify_annotations(edf.annotations, sfreq=edf.sampling_frequency)
    if annotations:
        annot_items = []
        for annot in annotations:
            fields = annotation_to_dicom_item(annot, channel=0)
            annot_item = Dataset()
            annot_item.UnformattedTextValue = fields["UnformattedTextValue"]
            annot_item.TemporalRangeType = fields["TemporalRangeType"]
            annot_item.ReferencedWaveformChannels = fields["ReferencedWaveformChannels"]
            annot_item.ReferencedSamplePositions = fields["ReferencedSamplePositions"]
            annot_items.append(annot_item)
        ds.WaveformAnnotationSequence = Sequence(annot_items)

    ds.file_meta = _base_file_meta(WAVEFORM_SOP_CLASS_UID, sop_uid)
    meta = {
        "role": "waveform",
        "path": paths["waveform"],
        "study_uid": study_uid,
        "series_uid": series_uid,
        "sop_uid": sop_uid,
        "study_instance_uid": study_uid,
        "series_instance_uid": series_uid,
        "sop_instance_uid": sop_uid,
        "sop_class_uid": WAVEFORM_SOP_CLASS_UID,
        "modality": "EEG",
        "series_description": "Routine Scalp EEG",
        "channels": channels_meta,
        "channel_count": len(edf.channels),
        "sampling_frequency": edf.sampling_frequency,
        "sample_count": n_samples,
        "duration_sec": edf.duration_sec,
        "bits_allocated": 16,
        "bits_stored": 16,
        "sample_interpretation": "SS",
        "transfer_syntax_uid": "1.2.840.10008.1.2.1",
        "annotations": [
            {
                "index": annot.index,
                "onset": annot.onset,
                "duration": annot.duration,
                "start_sample": annot.start_sample,
                "duration_samples": annot.duration_samples,
                "text": annot.text,
                "category": annot.category,
            }
            for annot in annotations
        ],
        "annotation_count": len(annotations),
        "excluded_channels": list(edf.excluded_channels),
        "warnings": warnings,
        "float_pipeline": {
            "edf_physical": "physical = digital * edf_sensitivity + edf_baseline",
            "dicom_physical": "physical = stored * ChannelSensitivity * ChannelSensitivityCorrectionFactor + ChannelBaseline",
            "source_to_stored": "stored = source_digital (identity, lossless)",
        },
    }
    return ds, meta


def build_preview_dataset(
    edf: EdfData,
    *,
    source_sha256: str,
    waveform_sop_instance_uid: str,
    output_paths: dict[str, str] | None = None,
    converter_version: str = CONVERTER_VERSION,
):
    from pydicom.dataset import Dataset
    from pydicom.sequence import Sequence

    paths = dict(DEFAULT_OUTPUT_PATHS)
    if output_paths:
        paths.update(output_paths)
    _validate_digital_samples(edf.channels)
    pixel_data, preview_meta = render_preview_frames(edf.channels, edf.sampling_frequency)
    study_uid = derive_uid(source_sha256, "study", "study", converter_version=converter_version)
    series_uid = derive_uid(source_sha256, "series", "preview", converter_version=converter_version)
    sop_uid = derive_uid(source_sha256, "sop", paths["preview"], converter_version=converter_version)

    ds = Dataset()
    ds.SOPClassUID = SC_SOP_CLASS_UID
    ds.SOPInstanceUID = sop_uid
    _add_common_patient_study(ds, study_uid=study_uid)
    ds.Modality = "OT"
    ds.SeriesInstanceUID = series_uid
    ds.SeriesNumber = 2
    ds.SeriesDescription = "EEG Preview (Non-Diagnostic)"
    ds.ConversionType = "WSD"
    ds.SecondaryCaptureDeviceID = "MIA-EEG"
    ds.SecondaryCaptureDeviceManufacturer = "MIA"
    ds.SecondaryCaptureDeviceManufacturerModelName = "MIA EEG-DICOM Converter"
    ds.SecondaryCaptureDeviceSoftwareVersions = SOFTWARE_VERSIONS
    ds.InstanceNumber = 1
    ds.ImageType = ["DERIVED", "SECONDARY"]
    ds.ContentDate = CONTENT_DATE
    ds.ContentTime = CONTENT_TIME
    ds.AcquisitionDateTime = ACQUISITION_DATETIME
    ds.BurnedInAnnotation = "NO"
    ds.PatientOrientation = ""
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.Rows = int(preview_meta["height"])
    ds.Columns = int(preview_meta["width"])
    ds.BitsAllocated = 8
    ds.BitsStored = 8
    ds.HighBit = 7
    ds.PixelRepresentation = 0
    ds.NumberOfFrames = int(preview_meta["frames"])
    ds.PixelData = pixel_data
    ref = Dataset()
    ref.ReferencedSOPClassUID = WAVEFORM_SOP_CLASS_UID
    ref.ReferencedSOPInstanceUID = waveform_sop_instance_uid
    ds.SourceInstanceSequence = Sequence([ref])
    ds.file_meta = _base_file_meta(SC_SOP_CLASS_UID, sop_uid)
    meta = {
        "role": "preview",
        "path": paths["preview"],
        "study_uid": study_uid,
        "series_uid": series_uid,
        "sop_uid": sop_uid,
        "study_instance_uid": study_uid,
        "series_instance_uid": series_uid,
        "sop_instance_uid": sop_uid,
        "sop_class_uid": SC_SOP_CLASS_UID,
        "modality": "OT",
        "series_description": "EEG Preview (Non-Diagnostic)",
        "image_type": ["DERIVED", "SECONDARY"],
        "burned_in_annotation": "NO",
        **preview_meta,
        "source_instance": {
            "referenced_sop_class_uid": WAVEFORM_SOP_CLASS_UID,
            "referenced_sop_instance_uid": waveform_sop_instance_uid,
        },
    }
    return ds, meta


def dataset_to_bytes(ds) -> bytes:
    import pydicom

    buffer = io.BytesIO()
    pydicom.dcmwrite(buffer, ds, enforce_file_format=True)
    return buffer.getvalue()


def _commit_bytes(staging_dir: Path, payloads: dict[str, bytes]) -> None:
    """Write outputs into staging_dir only after all bytes were produced."""
    staging_dir = Path(staging_dir)
    parent = staging_dir.parent
    parent.mkdir(parents=True, exist_ok=True)
    temp_dir = Path(tempfile.mkdtemp(prefix=".mia-eeg-dicom-", dir=str(parent)))
    written: list[Path] = []
    try:
        for relative, content in payloads.items():
            target = temp_dir / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        if not staging_dir.exists():
            os.replace(temp_dir, staging_dir)
            temp_dir = None  # type: ignore[assignment]
        else:
            for relative in payloads:
                source = temp_dir / relative
                destination = staging_dir / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                os.replace(source, destination)
                written.append(destination)
    except Exception:
        for path in written:
            try:
                path.unlink()
            except OSError:
                pass
        raise
    finally:
        if temp_dir is not None and temp_dir.exists():
            shutil.rmtree(temp_dir, ignore_errors=True)


def convert_edf_to_dicom(
    input_path: Path | str,
    *,
    staging_dir: Path | str | None = None,
    output_paths: dict[str, str] | None = None,
    converter_version: str = CONVERTER_VERSION,
    inspect_privacy: bool = True,
) -> dict[str, Any]:
    """Convert one continuous EDF file into waveform + preview DICOM outputs.

    All parsing, privacy checks and preview rendering complete before any file
    is committed to ``staging_dir``; failures leave no partial output files.
    """
    source = Path(input_path)
    edf = read_edf_file(source)
    privacy = inspect_edf_privacy(edf) if inspect_privacy else None
    if privacy is not None and privacy.status != "pass":
        code = "PRIVACY_BLOCKED" if privacy.status == "fail" else "PRIVACY_MANUAL_REVIEW"
        raise EegDicomError(
            code,
            f"EDF 轉換前隱私檢查結果為 {privacy.status}："
            + "、".join(privacy.finding_codes),
            {
                "privacy_status": privacy.status,
                "finding_codes": privacy.finding_codes,
            },
        )
    paths = dict(DEFAULT_OUTPUT_PATHS)
    if output_paths:
        paths.update(output_paths)
    classified = classify_annotations(edf.annotations, sfreq=edf.sampling_frequency)
    wf_ds, wf_meta = build_waveform_dataset(
        edf,
        source_sha256=edf.sha256,
        output_paths=paths,
        converter_version=converter_version,
        classified_annotations=classified,
    )
    wf_bytes = dataset_to_bytes(wf_ds)
    sc_ds, sc_meta = build_preview_dataset(
        edf,
        source_sha256=edf.sha256,
        waveform_sop_instance_uid=wf_meta["sop_uid"],
        output_paths=paths,
        converter_version=converter_version,
    )
    sc_bytes = dataset_to_bytes(sc_ds)
    outputs_meta = []
    payloads = {
        paths["waveform"]: wf_bytes,
        paths["preview"]: sc_bytes,
    }
    for meta, content in ((wf_meta, wf_bytes), (sc_meta, sc_bytes)):
        output = dict(meta)
        output["sha256"] = hashlib.sha256(content).hexdigest()
        output["size_bytes"] = len(content)
        output["relative_path"] = output.pop("path")
        outputs_meta.append(output)
    if staging_dir is not None:
        _commit_bytes(Path(staging_dir), payloads)
    provenance = {
        "ok": True,
        "source": {
            "input_path": str(source),
            "file_name": source.name,
            "sha256": edf.sha256,
            "format": edf.format,
        },
        "converter": {
            "name": CONVERTER_NAME,
            "version": converter_version,
            "implementation_class_uid": IMPLEMENTATION_CLASS_UID,
            "options": dict(CONVERSION_OPTIONS),
        },
        "uid_derivation": uid_derivation_info(edf.sha256, paths, converter_version=converter_version),
        "privacy": privacy.to_dict() if privacy is not None else None,
        "waveform": wf_meta,
        "preview": sc_meta,
        "outputs": outputs_meta,
        "output_roles": {
            "waveform": {
                "relative_path": paths["waveform"],
                "sop_class_uid": WAVEFORM_SOP_CLASS_UID,
                "study_instance_uid": wf_meta["study_uid"],
                "series_instance_uid": wf_meta["series_uid"],
                "sop_instance_uid": wf_meta["sop_uid"],
            },
            "preview": {
                "relative_path": paths["preview"],
                "sop_class_uid": SC_SOP_CLASS_UID,
                "study_instance_uid": sc_meta["study_uid"],
                "series_instance_uid": sc_meta["series_uid"],
                "sop_instance_uid": sc_meta["sop_uid"],
            },
        },
        "warnings": list(wf_meta["warnings"]),
        "ds_tolerance": dict(DS_TOLERANCE),
        "staging_dir": str(Path(staging_dir)) if staging_dir is not None else None,
    }
    return provenance


# Friendly aliases for callers.
convert_edf = convert_edf_to_dicom
