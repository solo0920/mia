"""DICOM Privacy Inspection (assistive filter, not a de-identification guarantee).

The inspection checks a small set of automated rules:

- patient identifying DICOM tags
- private tags
- Structured Reports / additional objects
- burned-in text via optional local OCR

Result status is one of ``pass`` / ``manual_review`` / ``fail``. When OCR is
missing or cannot run, the result is always at least ``manual_review`` and is
never reported as ``pass``. Passing these automated checks does NOT guarantee
de-identification or anonymization.
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .checksum import sha256_file
from ..eeg_dicom.phi import is_simple_event_code, scan_text_for_phi

PRIVACY_NOTICE = "通過指定自動檢查，非去識別化保證。此檢查僅為輔助過濾，T1 公開資料重點是異常偵測。"

_WAVEFORM_SOP_PREFIXES = (
    "1.2.840.10008.5.1.4.1.1.9.7",  # Routine Scalp EEG / Sleep EEG
    "1.2.840.10008.5.1.4.1.1.9.8",  # Cardiac Electrophysiology
    "1.2.840.10008.5.1.4.1.1.9.9",  # Hemodynamic
    "1.2.840.10008.5.1.4.1.1.9.100",  # Arterial Pulse
)
_WAVEFORM_MODALITIES = {"EEG", "ECG", "EMG", "EOG"}

# DICOM tags that carry patient identifying information or other direct PHI.
IDENTIFYING_TAGS: dict[tuple[int, int], str] = {
    (0x0010, 0x0010): "PatientName",
    (0x0010, 0x0020): "PatientID",
    (0x0010, 0x0021): "IssuerOfPatientID",
    (0x0010, 0x0030): "PatientBirthDate",
    (0x0010, 0x0032): "PatientBirthTime",
    (0x0010, 0x0040): "PatientSex",
    (0x0010, 0x1000): "OtherPatientIDs",
    (0x0010, 0x1001): "OtherPatientNames",
    (0x0010, 0x1002): "OtherPatientIDsSequence",
    (0x0010, 0x1010): "PatientAge",
    (0x0010, 0x1020): "PatientSize",
    (0x0010, 0x1030): "PatientWeight",
    (0x0010, 0x1040): "PatientAddress",
    (0x0010, 0x2154): "PatientTelephoneNumbers",
    (0x0010, 0x2160): "EthnicGroup",
    (0x0010, 0x4000): "PatientComments",
    (0x0008, 0x0050): "AccessionNumber",
    (0x0008, 0x0080): "InstitutionName",
    (0x0008, 0x0081): "InstitutionAddress",
    (0x0008, 0x0090): "ReferringPhysicianName",
    (0x0008, 0x1010): "StationName",
    (0x0008, 0x1050): "PerformingPhysicianName",
    (0x0008, 0x1070): "OperatorsName",
    (0x0040, 0x0241): "PerformedProcedureStepStatus",
    (0x0040, 0x0253): "PerformedProcedureStepID",
    (0x0040, 0x0270): "PerformedProcedureStepStartDate",
    (0x0040, 0x0271): "PerformedProcedureStepStartTime",
    (0x0040, 0x1001): "RequestedProcedureID",
    (0x0040, 0x0009): "ScheduledProcedureStepID",
}

_SR_SOP_PREFIXES = ("1.2.840.10008.5.1.4.1.1.88",)
_ADDITIONAL_OBJECT_PREFIXES = (
    "1.2.840.10008.5.1.4.1.1.11",  # Grayscale/Color Softcopy Presentation State
    "1.2.840.10008.5.1.4.1.1.104",  # Encapsulated PDF/CDA
    "1.2.840.10008.5.1.4.1.1.104.1",
    "1.2.840.10008.5.1.4.1.1.481",  # Multi-frame True Color Secondary Capture
    "1.2.840.10008.5.1.4.1.1.66",  # Raw data / registration objects
)
_ADDITIONAL_MODALITIES = {"SR", "DOC", "PR", "KO", "REG", "RTSTRUCT", "SEG", "RAW", "AU"}


@dataclass(frozen=True)
class OcrResult:
    executed: bool
    text: str = ""
    reason: str = ""


@dataclass(frozen=True)
class PrivacyFinding:
    code: str
    severity: str  # fail | manual_review | info
    message: str
    tags: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "severity": self.severity,
            "message": self.message,
        }
        if self.tags:
            payload["tags"] = self.tags
        return payload


@dataclass(frozen=True)
class PrivacyInspectionResult:
    status: str  # pass | manual_review | fail
    findings: list[PrivacyFinding]
    file_sha256: str | None = None
    sop_class_uid: str | None = None
    modality: str | None = None
    ocr_executed: bool = False
    ocr_reason: str | None = None
    privacy_notice: str = PRIVACY_NOTICE
    waveform_annotation_count: int | None = None

    def to_dict(self) -> dict[str, Any]:
        payload = {
            "status": self.status,
            "findings": [finding.to_dict() for finding in self.findings],
            "file_sha256": self.file_sha256,
            "sop_class_uid": self.sop_class_uid,
            "modality": self.modality,
            "ocr_executed": self.ocr_executed,
            "ocr_reason": self.ocr_reason,
            "privacy_notice": self.privacy_notice,
        }
        if self.waveform_annotation_count is not None:
            payload["waveform_annotation_count"] = self.waveform_annotation_count
        return payload

    @property
    def finding_codes(self) -> list[str]:
        return [finding.code for finding in self.findings]


OcrEngine = Callable[[Path, Any], OcrResult]


def _value_is_present(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, (bytes, bytearray)):
        return len(value) > 0
    if isinstance(value, str):
        stripped = value.strip("\x00 \t\r\n")
        return stripped != "" and stripped.upper() not in {"EMPTY", "UNKNOWN", "ANONYMOUS", "ANON"}
    if isinstance(value, (list, tuple, set)):
        return any(_value_is_present(item) for item in value)
    try:
        if hasattr(value, "__iter__") and not isinstance(value, (int, float)):
            items = list(value)
            return any(_value_is_present(item) for item in items)
    except Exception:
        pass
    return True


def _tag_label(tag: tuple[int, int]) -> str:
    return f"({tag[0]:04X},{tag[1]:04X})"


def _ocr_available(tmp_path: Path, dataset: Any) -> OcrResult:
    """Best-effort local OCR using the tesseract CLI when installed."""
    binary = shutil.which("tesseract")
    if binary is None:
        return OcrResult(executed=False, reason="ocr_unavailable: tesseract not installed")
    try:
        import numpy as np
        from PIL import Image
    except Exception as exc:  # pragma: no cover - optional dependencies
        return OcrResult(executed=False, reason=f"ocr_unavailable: {type(exc).__name__}")
    try:
        pixels = dataset.pixel_array
        if pixels.ndim == 3:
            pixels = pixels[0]
        array = np.asarray(pixels, dtype="float32")
        if array.size == 0:
            return OcrResult(executed=False, reason="ocr_unavailable: empty pixel data")
        lo = float(array.min())
        hi = float(array.max())
        if hi <= lo:
            array = np.zeros_like(array)
        else:
            array = (array - lo) * 255.0 / (hi - lo)
        image = Image.fromarray(array.astype("uint8"), mode="L")
        if image.width < 64:
            image = image.resize((image.width * 4, image.height * 4), Image.Resampling.NEAREST)
        png_path = tmp_path / "ocr-input.png"
        image.save(png_path)
        completed = subprocess.run(
            [binary, str(png_path), "stdout", "--psm", "11"],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        if completed.returncode != 0:
            return OcrResult(executed=False, reason=f"ocr_unavailable: tesseract exit {completed.returncode}")
        return OcrResult(executed=True, text=completed.stdout.strip())
    except Exception as exc:
        return OcrResult(executed=False, reason=f"ocr_unavailable: {type(exc).__name__}")


def inspect_dicom(path: Path | str, *, ocr_engine: OcrEngine | None = None) -> PrivacyInspectionResult:
    """Inspect one DICOM file and return pass/manual_review/fail."""
    file_path = Path(path)
    try:
        import pydicom
        from pydicom.errors import InvalidDicomError
    except Exception as exc:  # pragma: no cover - pydicom missing
        return PrivacyInspectionResult(
            status="manual_review",
            findings=[
                PrivacyFinding(
                    code="INSPECTION_UNAVAILABLE",
                    severity="manual_review",
                    message=f"DICOM 解析套件不可用：{type(exc).__name__}",
                )
            ],
        )

    if not file_path.is_file() or file_path.is_symlink():
        return PrivacyInspectionResult(
            status="fail",
            findings=[PrivacyFinding(code="INVALID_DICOM", severity="fail", message="找不到 DICOM 檔案")],
        )
    file_sha = sha256_file(file_path)
    try:
        dataset = pydicom.dcmread(str(file_path), force=False, stop_before_pixels=False)
    except (InvalidDicomError, OSError, ValueError) as exc:
        return PrivacyInspectionResult(
            status="fail",
            findings=[
                PrivacyFinding(code="INVALID_DICOM", severity="fail", message=f"無法解析 DICOM：{type(exc).__name__}")
            ],
            file_sha256=file_sha,
        )

    findings: list[PrivacyFinding] = []
    sop_class = str(getattr(dataset, "SOPClassUID", "") or "").strip()
    modality = str(getattr(dataset, "Modality", "") or "").strip().upper()

    identifying: list[str] = []
    private_tags: list[str] = []
    try:
        elements = list(dataset.iterall())
    except Exception:
        elements = list(dataset)
    for elem in elements:
        tag = (int(elem.tag.group), int(elem.tag.element))
        label = f"{_tag_label(tag)} {elem.keyword or ''}".strip()
        if elem.tag.is_private:
            private_tags.append(label)
            continue
        name = IDENTIFYING_TAGS.get(tag)
        if name is None:
            continue
        # PatientSex values Z/O/U are de-identification-safe placeholders.
        if tag == (0x0010, 0x0040) and str(elem.value).strip().upper() in {"", "Z", "O", "U"}:
            continue
        if _value_is_present(elem.value):
            identifying.append(label)

    if identifying:
        findings.append(
            PrivacyFinding(
                code="PATIENT_IDENTIFYING_TAGS",
                severity="fail",
                message="發現病患識別資訊標籤",
                tags=sorted(set(identifying)),
            )
        )
    if private_tags:
        findings.append(
            PrivacyFinding(
                code="PRIVATE_TAGS",
                severity="fail",
                message="發現 private tags（可能含未預期識別資訊）",
                tags=sorted(set(private_tags)),
            )
        )

    is_waveform = sop_class.startswith(_WAVEFORM_SOP_PREFIXES) or (
        modality in _WAVEFORM_MODALITIES and bool(sop_class)
    )
    waveform_annotation_count: int | None = None
    if is_waveform:
        annotation_sequence = getattr(dataset, "WaveformAnnotationSequence", None) or []
        try:
            annotation_items = list(annotation_sequence)
        except Exception:
            annotation_items = []
        waveform_annotation_count = len(annotation_items)
        for index, item in enumerate(annotation_items):
            try:
                text_value = getattr(item, "UnformattedTextValue", None)
                code_meaning = getattr(item, "CodeMeaning", None)
            except Exception:
                text_value = None
                code_meaning = None
            texts = []
            if text_value is not None:
                texts.append(str(text_value))
            if code_meaning is not None:
                texts.append(str(code_meaning))
            for text in texts:
                if not text.strip():
                    continue
                phi_findings = scan_text_for_phi(text)
                if phi_findings:
                    severity = "fail" if any(f.severity == "fail" for f in phi_findings) else "manual_review"
                    findings.append(
                        PrivacyFinding(
                            code="WAVEFORM_ANNOTATION_PHI" if severity == "fail" else "WAVEFORM_ANNOTATION_REQUIRES_REVIEW",
                            severity=severity,
                            message=(
                                "Waveform Annotation Sequence 含疑似 PHI 文字"
                                if severity == "fail"
                                else "Waveform Annotation Sequence 含疑似識別資訊文字，需人工審查"
                            ),
                            tags=[f"WaveformAnnotationSequence[{index}]"],
                        )
                    )
                    break
                if not is_simple_event_code(text):
                    findings.append(
                        PrivacyFinding(
                            code="WAVEFORM_ANNOTATION_FREE_TEXT",
                            severity="manual_review",
                            message="Waveform Annotation Sequence 含未經核准的自由文字，需人工審查",
                            tags=[f"WaveformAnnotationSequence[{index}]"],
                        )
                    )
                    break

    is_sr = sop_class.startswith(_SR_SOP_PREFIXES) or modality == "SR"
    is_additional = sop_class.startswith(_ADDITIONAL_OBJECT_PREFIXES) or modality in _ADDITIONAL_MODALITIES
    if is_sr:
        findings.append(
            PrivacyFinding(
                code="STRUCTURED_REPORT_REQUIRES_REVIEW",
                severity="manual_review",
                message="Structured Report 含自由文字，無法自動判定是否有識別資訊",
            )
        )
    elif is_additional:
        findings.append(
            PrivacyFinding(
                code="ADDITIONAL_OBJECT_REQUIRES_REVIEW",
                severity="manual_review",
                message="附加物件（非一般影像）需人工審查",
            )
        )

    burned_flag = str(getattr(dataset, "BurnedInAnnotation", "") or "").strip().upper()
    if burned_flag == "YES":
        findings.append(
            PrivacyFinding(
                code="BURNED_IN_ANNOTATION_MARKED",
                severity="fail",
                message="DICOM 標記 BurnedInAnnotation=YES",
            )
        )

    ocr_executed = False
    ocr_reason: str | None = None
    has_pixels = False
    try:
        has_pixels = (0x7FE0, 0x0010) in dataset and getattr(dataset, "Rows", None) is not None
    except Exception:
        has_pixels = False
    if is_waveform:
        # Waveform objects have no pixel data; do not require OCR.
        ocr_executed = False
        ocr_reason = "not_applicable_waveform"
    elif not is_sr and not is_additional:
        engine = ocr_engine or _ocr_available
        with tempfile.TemporaryDirectory(prefix="mia-privacy-ocr-") as tmp:
            try:
                ocr = engine(Path(tmp), dataset) if ocr_engine is not None else engine(Path(tmp), dataset)
            except Exception as exc:
                ocr = OcrResult(executed=False, reason=f"ocr_unavailable: {type(exc).__name__}")
        ocr_executed = bool(ocr.executed)
        ocr_reason = None if ocr.executed else (ocr.reason or "ocr_unavailable")
        if not ocr.executed:
            findings.append(
                PrivacyFinding(
                    code="OCR_UNAVAILABLE",
                    severity="manual_review",
                    message="OCR 未執行或無法取得結果，無法排除 burned-in text",
                )
            )
        elif ocr.text.strip() != "":
            findings.append(
                PrivacyFinding(
                    code="BURNED_IN_TEXT_DETECTED",
                    severity="fail",
                    message="OCR 偵測到 burned-in text",
                )
            )
        elif not has_pixels:
            findings.append(
                PrivacyFinding(
                    code="OCR_NO_PIXEL_DATA",
                    severity="manual_review",
                    message="影像沒有可檢驗的 pixel data，無法確認 burned-in text",
                )
            )

    if any(finding.severity == "fail" for finding in findings):
        status = "fail"
    elif any(finding.severity == "manual_review" for finding in findings):
        status = "manual_review"
    else:
        status = "pass"
    return PrivacyInspectionResult(
        status=status,
        findings=findings,
        file_sha256=file_sha,
        sop_class_uid=sop_class or None,
        modality=modality or None,
        ocr_executed=ocr_executed,
        ocr_reason=ocr_reason,
        waveform_annotation_count=waveform_annotation_count,
    )
