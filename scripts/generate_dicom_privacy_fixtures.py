#!/usr/bin/env python3
"""Generate deterministic T0 synthetic DICOM Privacy Inspection fixtures.

Fixtures intentionally contain test-only identifiers, private tags, a
Structured Report, and simulated burned-in text pixels. They are synthetic
test data only and must never be used as clinical or real patient data.

    python3 scripts/generate_dicom_privacy_fixtures.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate_dicom_fixtures import (  # noqa: E402
    IMPLEMENTATION_CLASS_UID,
    SOP_CT,
    SOP_SR,
    TS_EXPLICIT_LE,
    element,
    gray_image_elements,
    part10,
    sequence,
    write_file,
)


def privacy_part10(sop_class: str, sop_uid: str, dataset: list[bytes]) -> bytes:
    meta_elems = [
        (0x0002, 0x0001, "OB", b"\x00\x01"),
        (0x0002, 0x0002, "UI", sop_class),
        (0x0002, 0x0003, "UI", sop_uid),
        (0x0002, 0x0010, "UI", TS_EXPLICIT_LE),
        (0x0002, 0x0012, "UI", IMPLEMENTATION_CLASS_UID),
        (0x0002, 0x0013, "SH", "MIA_PRIVACY_FIXTURE"),
    ]
    meta_body = b"".join(element(g, e, vr, v) for g, e, vr, v in meta_elems)
    return (
        b"\x00" * 128
        + b"DICM"
        + element(0x0002, 0x0000, "UL", len(meta_body))
        + meta_body
        + b"".join(dataset)
    )


def base_dataset(study_suffix: str, series_suffix: str, sop_uid: str, modality: str = "CT") -> list[bytes]:
    return [
        element(0x0008, 0x0016, "UI", SOP_SR if modality == "SR" else SOP_CT),
        element(0x0008, 0x0018, "UI", sop_uid),
        element(0x0008, 0x0060, "CS", modality),
        element(0x0020, 0x000D, "UI", f"1.2.826.0.1.3680043.8.498.900.{study_suffix}"),
        element(0x0020, 0x000E, "UI", f"1.2.826.0.1.3680043.8.498.900.{study_suffix}.{series_suffix}"),
    ]


def burned_in_pixels() -> list[int]:
    """Deterministic high-contrast pattern simulating burned-in text."""
    rows, cols = 32, 64
    pixels: list[int] = []
    for y in range(rows):
        for x in range(cols):
            # Blocky glyph-like bands in the central region.
            in_text_row = (6 <= y < 26) and ((y // 5) % 2 == 0 or (x // 4) % 3 == 0)
            in_glyph = 8 <= x < 56 and (x // 8) % 2 == 0
            pixels.append(3000 if in_text_row and in_glyph else 100)
    return pixels


def generate(out_dir: Path) -> None:
    uid_root = "1.2.826.0.1.3680043.8.498.900"

    # 1) Patient identifying tags (PatientName / PatientID) -> fail.
    sop = f"{uid_root}.1.1.1"
    ds = base_dataset("1", "1", sop)
    ds.append(element(0x0010, 0x0010, "PN", "PRIVACY^TEST"))
    ds.append(element(0x0010, 0x0020, "LO", "T0-PRIV-001"))
    ds += gray_image_elements(16, 16, [0] * 256, window_center=None, window_width=None)
    write_file(out_dir / "privacy_patient_tags.dcm", privacy_part10(SOP_CT, sop, ds))

    # 2) Private tag with synthetic identifier -> fail.
    sop = f"{uid_root}.2.1.1"
    ds = base_dataset("2", "1", sop)
    ds.append(element(0x0011, 0x0010, "LO", "MIA PRIV CREATOR"))
    ds.append(element(0x0011, 0x1010, "LO", "T0-PRIVATE-IDENTIFIER"))
    ds += gray_image_elements(16, 16, [0] * 256, window_center=None, window_width=None)
    write_file(out_dir / "privacy_private_tags.dcm", privacy_part10(SOP_CT, sop, ds))

    # 3) Simulated burned-in text pixels (no identifying tags) -> OCR detects/fails,
    #    missing OCR -> manual_review.
    sop = f"{uid_root}.3.1.1"
    ds = base_dataset("3", "1", sop)
    ds += gray_image_elements(32, 64, burned_in_pixels(), window_center=None, window_width=None)
    write_file(out_dir / "privacy_burned_in_text.dcm", privacy_part10(SOP_CT, sop, ds))

    # 4) Clean synthetic image (uniform pixels, no identifying/private tags).
    sop = f"{uid_root}.4.1.1"
    ds = base_dataset("4", "1", sop)
    ds += gray_image_elements(16, 16, [0] * 256, window_center=None, window_width=None)
    write_file(out_dir / "privacy_clean.dcm", privacy_part10(SOP_CT, sop, ds))

    # 5) Structured Report free text -> manual_review.
    sop = f"{uid_root}.5.1.1"
    ds = base_dataset("5", "1", sop, modality="SR")
    ds.append(
        sequence(
            0x0040,
            0xA730,
            [[element(0x0040, 0xA040, "CS", "TEXT"), element(0x0040, 0xA160, "UT", "Synthetic report text.")]],
        )
    )
    write_file(out_dir / "privacy_structured_report.dcm", privacy_part10(SOP_SR, sop, ds))


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "tests" / "fixtures" / "dicom-privacy"
    generate(out_dir)
    files = sorted(p.name for p in out_dir.glob("*.dcm"))
    print(f"Generated {len(files)} T0 DICOM privacy fixtures in {out_dir}:")
    for name in files:
        print("  -", name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
