"""EDF+ TAL annotation classification and Waveform Annotation Sequence helpers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .edf import EdfAnnotation
from .errors import EegDicomError
from .phi import is_simple_event_code, scan_text_for_phi


@dataclass(frozen=True)
class ClassifiedAnnotation:
    index: int
    onset: float
    duration: float
    start_sample: int
    duration_samples: int
    text: str
    category: str  # time_event | free_text
    phi_status: str


def classify_annotations(annotations: list[EdfAnnotation], *, sfreq: float) -> list[ClassifiedAnnotation]:
    """Classify annotations and reject any that cannot be represented."""
    classified: list[ClassifiedAnnotation] = []
    for annot in annotations:
        if not isinstance(annot.text, str) or annot.text.strip() == "":
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{annot.index} 缺少可映射的文字內容",
                {"annotation_index": annot.index},
            )
        if annot.onset < 0 or annot.duration < 0:
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{annot.index} 的 onset/duration 無效",
                {"annotation_index": annot.index},
            )
        start_exact = annot.onset * sfreq
        dur_exact = annot.duration * sfreq
        if abs(start_exact - round(start_exact)) > 1e-4 or abs(dur_exact - round(dur_exact)) > 1e-4:
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{annot.index} 未對齊 sampling grid",
                {"annotation_index": annot.index},
            )
        if annot.start_sample < 0 or annot.duration_samples < 0:
            raise EegDicomError(
                "ANNOTATION_UNMAPPABLE",
                f"annotation #{annot.index} 的 sample 範圍無效",
                {"annotation_index": annot.index},
            )
        phi_findings = scan_text_for_phi(annot.text)
        if phi_findings:
            # Never echo the annotation text in the error or details.
            codes = [finding.code for finding in phi_findings]
            status = "fail" if any(f.severity == "fail" for f in phi_findings) else "manual_review"
            raise EegDicomError(
                "PRIVACY_BLOCKED" if status == "fail" else "PRIVACY_MANUAL_REVIEW",
                f"annotation #{annot.index} 文字含疑似 PHI，轉換已阻擋（{', '.join(codes)}）",
                {"annotation_index": annot.index, "finding_codes": codes},
            )
        category = "time_event" if is_simple_event_code(annot.text) else "free_text"
        classified.append(
            ClassifiedAnnotation(
                index=annot.index,
                onset=annot.onset,
                duration=annot.duration,
                start_sample=annot.start_sample,
                duration_samples=annot.duration_samples,
                text=annot.text,
                category=category,
                phi_status="pass",
            )
        )
    return classified


def annotation_to_dicom_item(annot: EdfAnnotation | ClassifiedAnnotation, *, channel: int = 0) -> dict[str, Any]:
    """Return the fields written into one Waveform Annotation Sequence item.

    Positions are 1-based and, for a SEGMENT, the second position is the
    exclusive end sample (start + duration) as verified by the T0 spike.
    """
    text = annot.text
    duration_samples = int(annot.duration_samples)
    start = int(annot.start_sample)
    if duration_samples > 0:
        temporal_type = "SEGMENT"
        positions = [start + 1, start + duration_samples]
    else:
        temporal_type = "POINT"
        positions = [start + 1]
    return {
        "UnformattedTextValue": str(text),
        "TemporalRangeType": temporal_type,
        "ReferencedWaveformChannels": [1, int(channel)],
        "ReferencedSamplePositions": positions,
    }
