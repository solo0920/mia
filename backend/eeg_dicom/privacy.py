"""Pre-conversion EDF header/annotation privacy inspection and de-identification."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .edf import EdfData, EdfAnnotation
from .phi import is_placeholder_patient_field, is_simple_event_code, scan_text_for_phi

_SAFE_RECORDING_TOKENS = {
    "bci2000",
    "mia-t0-v1",
    "eeg",
    "edf",
    "edf+c",
    "x",
}
_DATE_PATTERN = re.compile(r"^\d{2}[.\-/]\d{2}[.\-/]\d{2,4}$")
_TIME_PATTERN = re.compile(r"^\d{2}[.:]\d{2}[.:]\d{2}$")
_RECORDING_STARTDATE_RE = re.compile(r"^Startdate\s+\d{2}-[A-Za-z]{3}-\d{4}\b", re.IGNORECASE)


@dataclass(frozen=True)
class EdfPrivacyFinding:
    code: str
    severity: str  # fail | manual_review | info
    message: str
    field: str | None = None
    annotation_index: int | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "severity": self.severity,
            "message": self.message,
        }
        if self.field:
            payload["field"] = self.field
        if self.annotation_index is not None:
            payload["annotation_index"] = self.annotation_index
        return payload


@dataclass
class EdfPrivacyResult:
    status: str  # pass | manual_review | fail
    findings: list[EdfPrivacyFinding] = field(default_factory=list)
    source_sha256: str | None = None
    annotation_count: int = 0
    checked_sections: list[str] = field(default_factory=list)
    redaction: dict[str, Any] = field(default_factory=dict)

    @property
    def finding_codes(self) -> list[str]:
        return [finding.code for finding in self.findings]

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "findings": [finding.to_dict() for finding in self.findings],
            "source_sha256": self.source_sha256,
            "annotation_count": self.annotation_count,
            "checked_sections": list(self.checked_sections),
            "redaction": dict(self.redaction),
        }


def _add(findings: list[EdfPrivacyFinding], finding: EdfPrivacyFinding) -> None:
    if not any(item.code == finding.code and item.field == finding.field and item.annotation_index == finding.annotation_index for item in findings):
        findings.append(finding)


def inspect_edf_privacy(
    edf: EdfData | Path | str,
    *,
    annotations: list[EdfAnnotation] | None = None,
) -> EdfPrivacyResult:
    """Inspect EDF header/annotations for possible PHI.

    Findings never include raw header values or annotation text. Conversion
    treats both ``fail`` and ``manual_review`` as blocking unless a human review
    process clears them outside the converter.
    """
    if not isinstance(edf, EdfData):
        from .edf import read_edf_file

        edf = read_edf_file(edf)
    annotation_items = list(annotations) if annotations is not None else list(edf.annotations)
    findings: list[EdfPrivacyFinding] = []
    checked = [
        "patient_field",
        "recording_field",
        "start_date",
        "start_time",
        "reserved",
        "signal_labels",
        "transducer",
        "prefiltering",
        "annotations",
    ]

    if not is_placeholder_patient_field(edf.patient_field):
        _add(
            findings,
            EdfPrivacyFinding(
                code="EDF_PATIENT_IDENTIFIER",
                severity="fail",
                message="EDF patient field 含非 placeholder 內容（可能為識別資訊），已阻擋且不重印原值",
                field="patient_field",
            ),
        )

    recording = edf.recording_field.strip()
    if recording:
        startdate_match = _RECORDING_STARTDATE_RE.match(recording)
        if startdate_match:
            remainder = recording[startdate_match.end() :]
            extra_tokens = [token for token in re.split(r"\s+", remainder.strip()) if token]
            suspicious_tokens: list[str] = []
            for token in extra_tokens:
                lowered = token.strip("()[],;").lower()
                if not lowered:
                    continue
                if is_placeholder_patient_field(token):
                    continue
                if lowered in _SAFE_RECORDING_TOKENS:
                    continue
                suspicious_tokens.append(token)
            if suspicious_tokens:
                joined = " ".join(suspicious_tokens)
                phi = scan_text_for_phi(joined)
                severity = "fail" if any(item.severity == "fail" for item in phi) else "manual_review"
                _add(
                    findings,
                    EdfPrivacyFinding(
                        code="EDF_RECORDING_FREE_TEXT",
                        severity=severity,
                        message="EDF recording field 含未預期自由文字，需人工審查（不重印原值）",
                        field="recording_field",
                    ),
                )
        else:
            phi = scan_text_for_phi(recording)
            if any(item.severity == "fail" for item in phi):
                _add(
                    findings,
                    EdfPrivacyFinding(
                        code="EDF_RECORDING_PHI",
                        severity="fail",
                        message="EDF recording field 含疑似 PHI 樣式（不重印原值）",
                        field="recording_field",
                    ),
                )
            else:
                _add(
                    findings,
                    EdfPrivacyFinding(
                        code="EDF_RECORDING_UNRECOGNIZED",
                        severity="manual_review",
                        message="EDF recording field 格式無法自動判定，需人工審查",
                        field="recording_field",
                    ),
                )

    if edf.start_date.strip() and not _DATE_PATTERN.match(edf.start_date.strip()):
        _add(
            findings,
            EdfPrivacyFinding(
                code="EDF_START_DATE_INVALID",
                severity="manual_review",
                message="EDF start date 欄位格式非預期，需人工審查",
                field="start_date",
            ),
        )
    if edf.start_time.strip() and not _TIME_PATTERN.match(edf.start_time.strip()):
        _add(
            findings,
            EdfPrivacyFinding(
                code="EDF_START_TIME_INVALID",
                severity="manual_review",
                message="EDF start time 欄位格式非預期，需人工審查",
                field="start_time",
            ),
        )

    reserved = edf.reserved.strip()
    if reserved and reserved.upper() not in {"EDF+C", "EDF"}:
        phi = scan_text_for_phi(reserved)
        if any(item.severity == "fail" for item in phi):
            _add(
                findings,
                EdfPrivacyFinding(
                    code="EDF_RESERVED_PHI",
                    severity="fail",
                    message="EDF reserved 欄位含疑似 PHI 樣式（不重印原值）",
                    field="reserved",
                ),
            )
        elif reserved.upper() not in {"EDF+C", "EDF"}:
            _add(
                findings,
                EdfPrivacyFinding(
                    code="EDF_RESERVED_UNEXPECTED",
                    severity="manual_review",
                    message="EDF reserved 欄位有未預期內容，需人工審查",
                    field="reserved",
                ),
            )

    for channel in edf.channels:
        for field_name, value in (
            ("signal_label", channel.raw_label),
            ("transducer", channel.transducer),
            ("prefiltering", channel.prefiltering),
        ):
            phi = scan_text_for_phi(value)
            if any(item.severity == "fail" for item in phi):
                _add(
                    findings,
                    EdfPrivacyFinding(
                        code="EDF_SIGNAL_HEADER_PHI",
                        severity="fail",
                        message="EDF signal header 欄位含疑似 PHI 樣式（不重印原值）",
                        field=field_name,
                    ),
                )

    for annot in annotation_items:
        phi = scan_text_for_phi(annot.text)
        if phi:
            severity = "fail" if any(item.severity == "fail" for item in phi) else "manual_review"
            code = "EDF_ANNOTATION_PHI" if severity == "fail" else "EDF_ANNOTATION_MANUAL_REVIEW"
            _add(
                findings,
                EdfPrivacyFinding(
                    code=code,
                    severity=severity,
                    message="EDF annotation 文字含疑似 PHI，需阻擋或人工審查（不重印原值）",
                    field="annotations",
                    annotation_index=annot.index,
                ),
            )
        elif not is_simple_event_code(annot.text):
            # Free text is allowed after PHI screening, but record an info note.
            _add(
                findings,
                EdfPrivacyFinding(
                    code="EDF_ANNOTATION_FREE_TEXT",
                    severity="info",
                    message="EDF annotation 自由文字通過 PHI 樣式篩檢，將依規則保留",
                    field="annotations",
                    annotation_index=annot.index,
                ),
            )

    if any(item.severity == "fail" for item in findings):
        status = "fail"
    elif any(item.severity == "manual_review" for item in findings):
        status = "manual_review"
    else:
        status = "pass"

    return EdfPrivacyResult(
        status=status,
        findings=findings,
        source_sha256=edf.sha256,
        annotation_count=len(annotation_items),
        checked_sections=checked,
        redaction={
            "patient_identifier": "ANONYMOUS",
            "patient_name": "empty",
            "patient_sex": "O",
            "edf_header_identifiers_copied_to_dicom": False,
            "recording_date_time": "replaced_with_fixed_conversion_timestamp",
            "annotations_screened": True,
        },
    )
