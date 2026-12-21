"""EEG channel label normalization and 10-20 / 10-10 coded concept mapping."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

_LEAD_CODES_PATH = Path(__file__).with_name("lead_codes.json")
with _LEAD_CODES_PATH.open(encoding="utf-8") as _handle:
    _RAW_LEAD_CODES: dict[str, list[str]] = json.load(_handle)

# Case-insensitive lookup keyed by normalized label without trailing dots.
LEAD_CODES: dict[str, tuple[str, str, str]] = {}
for _label, _code in _RAW_LEAD_CODES.items():
    LEAD_CODES[_label.lower()] = (str(_code[0]), str(_code[1]), str(_code[2]))


def mapping_label(label: str) -> str:
    """Return the electrode name used for 10-20/10-10 lookup.

    Handles EDF prefixes/suffixes such as ``EEG Fp1`` or ``Fc5.`` and returns a
    case-normalized key preserving the original spelling style where possible.
    """
    key = label.replace("\x00", "").strip()
    if key.upper().startswith("EEG "):
        key = key.split()[-1]
    key = re.sub(r"\.+$", "", key).strip()
    if key.upper().startswith("EEG-"):
        key = key[4:]
    return key


def map_channel_concept(label: str) -> tuple[str, tuple[str, str, str] | None]:
    """Map a normalized EEG channel label to a DICOM coded concept.

    Returns ``(key, code)`` where ``code`` is ``(CodeValue, CodingSchemeDesignator,
    CodeMeaning)``. Unknown labels return ``(key, None)`` and callers must keep
    the original label plus a warning.
    """
    key = mapping_label(label)
    code = LEAD_CODES.get(key.lower())
    if code is not None:
        return key, code
    return key, None


def require_known_or_unknown(label: str) -> dict[str, Any]:
    key, code = map_channel_concept(label)
    return {
        "label": label,
        "lookup": key,
        "mapped": code is not None,
        "code": list(code) if code else None,
    }
