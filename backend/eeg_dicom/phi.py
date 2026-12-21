"""Heuristics for detecting possible PHI in free text and EDF headers.

The helpers intentionally return only finding codes/messages and never echo the
suspect text. They are assistive filters, not a de-identification guarantee.
"""

from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class PhiFinding:
    code: str
    severity: str  # fail | manual_review
    message: str

    def to_dict(self) -> dict[str, str]:
        return {"code": self.code, "severity": self.severity, "message": self.message}


_EMAIL_RE = re.compile(r"\b[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}\b", re.IGNORECASE)
_URL_RE = re.compile(r"\bhttps?://\S+|\bwww\.\S+", re.IGNORECASE)
_SSN_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_LABELED_ID_RE = re.compile(
    r"\b(?:MRN|Patient\s*ID|PatientID|Acct(?:ount)?|Record\s*(?:No|Number)|病歷號|病歷|身分證|身份證)\b"
    r"\s*[:#=]?\s*[A-Z0-9][A-Z0-9\-]{2,}",
    re.IGNORECASE,
)
_LABELED_NAME_RE = re.compile(
    r"\b(?:Patient(?:\s+Name)?|Name|姓名|病患)\b\s*[:=]\s*[A-Za-z\u4e00-\u9fff][A-Za-z\u4e00-\u9fff .'\-]{1,}",
    re.IGNORECASE,
)
_DOB_RE = re.compile(
    r"\b(?:DOB|Date\s+of\s+Birth|Birth\s*Date|出生日期)\b\s*[:=]?\s*[\dA-Za-z/.\-]{4,}",
    re.IGNORECASE,
)
_PHONE_CANDIDATE_RE = re.compile(r"(?:\+?\d[\d\s().\-]{7,}\d)")
_LONG_NUMBER_RE = re.compile(r"\b\d{6,}\b")
_TWO_CAPITALIZED_RE = re.compile(r"\b[A-Z][a-z]{2,}\s+[A-Z][a-z]{2,}\b")
_ADDRESS_KEYWORDS_RE = re.compile(
    r"\b(?:hospital|clinic|ward|street|road|avenue|address|病院|醫院|診所|病房|地址)\b",
    re.IGNORECASE,
)


def _digit_count(value: str) -> int:
    return sum(1 for ch in value if ch.isdigit())


def scan_text_for_phi(text: str) -> list[PhiFinding]:
    """Return possible PHI findings for free text without echoing its contents."""
    findings: list[PhiFinding] = []
    if not isinstance(text, str) or not text.strip():
        return findings

    def add(code: str, severity: str, message: str) -> None:
        if not any(item.code == code for item in findings):
            findings.append(PhiFinding(code=code, severity=severity, message=message))

    if _EMAIL_RE.search(text):
        add("PHI_EMAIL", "fail", "文字包含疑似電子郵件樣式")
    if _URL_RE.search(text):
        add("PHI_URL", "fail", "文字包含疑似網址")
    if _SSN_RE.search(text):
        add("PHI_SSN", "fail", "文字包含疑似社會安全碼樣式")
    if _LABELED_ID_RE.search(text):
        add("PHI_IDENTIFIER_LABEL", "fail", "文字包含標示病歷號或識別碼的樣式")
    if _LABELED_NAME_RE.search(text):
        add("PHI_PATIENT_NAME", "fail", "文字包含標示姓名的樣式")
    if _DOB_RE.search(text):
        add("PHI_DATE_OF_BIRTH", "fail", "文字包含標示出生日期的樣式")
    for candidate in _PHONE_CANDIDATE_RE.findall(text):
        if _digit_count(candidate) >= 10:
            add("PHI_PHONE", "fail", "文字包含疑似電話號碼樣式")
            break
    if _LONG_NUMBER_RE.search(text):
        add("PHI_LONG_NUMBER", "manual_review", "文字包含疑似識別碼的長數字序列")
    if _TWO_CAPITALIZED_RE.search(text):
        add("PHI_POSSIBLE_NAME", "manual_review", "文字包含疑似人名的相鄰大寫詞")
    if _ADDRESS_KEYWORDS_RE.search(text):
        add("PHI_FACILITY_OR_ADDRESS", "manual_review", "文字包含疑似機構或地址關鍵字")
    return findings


def is_simple_event_code(text: str) -> bool:
    """True for short structured event labels such as T0 / T1 / T2."""
    value = text.strip()
    if not value or len(value) > 16:
        return False
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_+\-]*", value):
        return False
    if _LONG_NUMBER_RE.search(value):
        return False
    return not scan_text_for_phi(value)


def is_placeholder_patient_field(value: str) -> bool:
    """EDF patient/recording placeholder slots such as ``X X X X``."""
    tokens = [token for token in re.split(r"[\s_\-./]+", value.strip()) if token]
    if not tokens:
        return True
    allowed = {"x", "xx", "xxx", "xxxx", "anonymous", "anon", "unknown", "empty", "none", "test", "placeholder"}
    return all(token.lower() in allowed for token in tokens)
