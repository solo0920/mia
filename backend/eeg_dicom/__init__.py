"""EEG -> DICOM Waveform conversion and round-trip validation package."""

from .annotations import ClassifiedAnnotation, annotation_to_dicom_item, classify_annotations
from .channels import LEAD_CODES, map_channel_concept, mapping_label
from .converter import (
    CONVERSION_OPTIONS,
    CONVERTER_NAME,
    CONVERTER_VERSION,
    DS_TOLERANCE,
    IMPLEMENTATION_CLASS_UID,
    UID_NAMESPACE,
    build_preview_dataset,
    build_waveform_dataset,
    convert_edf,
    convert_edf_to_dicom,
    dataset_to_bytes,
    derive_uid,
    uid_derivation_info,
)
from .decode import (
    SC_SOP_CLASS_UID,
    WAVEFORM_SOP_CLASS_UID,
    decode_annotations,
    decode_waveform,
    ds_number,
)
from .edf import (
    EdfAnnotation,
    EdfChannel,
    EdfData,
    normalize_channel_label,
    read_edf,
    read_edf_file,
    register_format_reader,
    supported_formats,
)
from .errors import EegDicomError
from .preview import FRAME_SECONDS, PREVIEW_HEIGHT, PREVIEW_WIDTH, render_preview_frames
from .privacy import EdfPrivacyFinding, EdfPrivacyResult, inspect_edf_privacy

__all__ = [
    "CONVERSION_OPTIONS",
    "CONVERTER_NAME",
    "CONVERTER_VERSION",
    "ClassifiedAnnotation",
    "DS_TOLERANCE",
    "EdfAnnotation",
    "EdfChannel",
    "EdfData",
    "EdfPrivacyFinding",
    "EdfPrivacyResult",
    "EegDicomError",
    "FRAME_SECONDS",
    "IMPLEMENTATION_CLASS_UID",
    "LEAD_CODES",
    "PREVIEW_HEIGHT",
    "PREVIEW_WIDTH",
    "SC_SOP_CLASS_UID",
    "UID_NAMESPACE",
    "WAVEFORM_SOP_CLASS_UID",
    "annotation_to_dicom_item",
    "build_preview_dataset",
    "build_waveform_dataset",
    "classify_annotations",
    "convert_edf",
    "convert_edf_to_dicom",
    "dataset_to_bytes",
    "decode_annotations",
    "decode_waveform",
    "derive_uid",
    "ds_number",
    "inspect_edf_privacy",
    "map_channel_concept",
    "mapping_label",
    "normalize_channel_label",
    "read_edf",
    "read_edf_file",
    "register_format_reader",
    "render_preview_frames",
    "supported_formats",
    "uid_derivation_info",
]
