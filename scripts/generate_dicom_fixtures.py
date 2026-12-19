#!/usr/bin/env python3
"""Generate synthetic DICOM Part-10 fixtures for MIA tests.

Only uses the Python standard library and writes Explicit VR Little Endian
files. Run from the repository root:

    python3 scripts/generate_dicom_fixtures.py
"""

from __future__ import annotations

import os
import struct
import sys
from pathlib import Path

LONG_VRS = {b"OB", b"OW", b"OF", b"OD", b"OL", b"OV", b"SQ", b"UT", b"UN", b"UC", b"UR"}
TEXT_VRS = {b"AE", b"AS", b"CS", b"DA", b"DS", b"DT", b"IS", b"LO", b"LT", b"PN", b"SH", b"ST", b"TM", b"UC", b"UI", b"UR", b"UT"}

TS_EXPLICIT_LE = "1.2.840.10008.1.2.1"
TS_JPEG_BASELINE = "1.2.840.10008.1.2.4.50"

SOP_CT = "1.2.840.10008.5.1.4.1.1.2"
SOP_MR = "1.2.840.10008.5.1.4.1.1.4"
SOP_SR = "1.2.840.10008.5.1.4.1.1.88.11"
SOP_SECONDARY_CAPTURE = "1.2.840.10008.5.1.4.1.1.7"

IMPLEMENTATION_CLASS_UID = "1.2.826.0.1.3680043.8.498.1"


def pad_value(vr: bytes, data: bytes) -> bytes:
    if len(data) % 2 == 0:
        return data
    if vr == b"UI":
        return data + b"\x00"
    if vr in TEXT_VRS:
        return data + b" "
    return data + b"\x00"


def encode_value(vr: bytes, value) -> bytes:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    if vr in (b"US",):
        if not isinstance(value, (list, tuple)):
            value = [value]
        return b"".join(struct.pack("<H", int(v)) for v in value)
    if vr in (b"SS",):
        if not isinstance(value, (list, tuple)):
            value = [value]
        return b"".join(struct.pack("<h", int(v)) for v in value)
    if vr in (b"UL",):
        if not isinstance(value, (list, tuple)):
            value = [value]
        return b"".join(struct.pack("<I", int(v)) for v in value)
    if vr in (b"SL",):
        if not isinstance(value, (list, tuple)):
            value = [value]
        return b"".join(struct.pack("<i", int(v)) for v in value)
    if vr in (b"FL",):
        if not isinstance(value, (list, tuple)):
            value = [value]
        return b"".join(struct.pack("<f", float(v)) for v in value)
    if vr in (b"FD",):
        if not isinstance(value, (list, tuple)):
            value = [value]
        return b"".join(struct.pack("<d", float(v)) for v in value)
    if isinstance(value, (list, tuple)):
        text = "\\".join(str(v) for v in value)
    else:
        text = str(value)
    return text.encode("utf-8")


def element(group: int, elem: int, vr: str, value, force_bytes: bool = False) -> bytes:
    vr_b = vr.encode("ascii")
    if force_bytes or isinstance(value, (bytes, bytearray)):
        data = encode_value(vr_b, bytes(value))
    else:
        data = encode_value(vr_b, value)
    data = pad_value(vr_b, data)
    tag = struct.pack("<HH", group, elem)
    if vr_b in LONG_VRS:
        return tag + vr_b + b"\x00\x00" + struct.pack("<I", len(data)) + data
    return tag + vr_b + struct.pack("<H", len(data)) + data


def sequence(group: int, elem: int, items: list[list[bytes]]) -> bytes:
    """Encode a defined-length sequence element with one dataset per item."""
    out = b""
    for item in items:
        item_bytes = b"".join(item)
        out += struct.pack("<HHI", 0xFFFE, 0xE000, len(item_bytes)) + item_bytes
    tag = struct.pack("<HH", group, elem)
    return tag + b"SQ" + b"\x00\x00" + struct.pack("<I", len(out)) + out


def part10(meta: dict, dataset: list[bytes]) -> bytes:
    """Assemble a Part-10 file from meta fields and encoded dataset elements."""
    ts = meta["transfer_syntax"]
    sop_class = meta["sop_class"]
    sop_uid = meta["sop_instance_uid"]
    meta_elems = [
        (0x0002, 0x0001, "OB", b"\x00\x01"),
        (0x0002, 0x0002, "UI", sop_class),
        (0x0002, 0x0003, "UI", sop_uid),
        (0x0002, 0x0010, "UI", ts),
        (0x0002, 0x0012, "UI", IMPLEMENTATION_CLASS_UID),
        (0x0002, 0x0013, "SH", "MIA_FIXTURE"),
    ]
    meta_body = b"".join(element(g, e, vr, v) for g, e, vr, v in meta_elems)
    meta_group_len = element(0x0002, 0x0000, "UL", len(meta_body))
    dataset_bytes = b"".join(dataset)
    return b"\x00" * 128 + b"DICM" + meta_group_len + meta_body + dataset_bytes


def common_elements(
    *,
    sop_class: str,
    sop_uid: str,
    study_uid: str,
    series_uid: str,
    modality: str,
    series_number: int,
    series_description: str,
    instance_number: int | None,
    patient_name: str | None = "DOE^JOHN",
    patient_id: str | None = "P001",
    study_date: str = "20260115",
    study_description: str = "CT HEAD",
    accession: str = "ACC1001",
) -> list[bytes]:
    els: list[bytes] = []
    els.append(element(0x0008, 0x0016, "UI", sop_class))
    els.append(element(0x0008, 0x0018, "UI", sop_uid))
    els.append(element(0x0008, 0x0020, "DA", study_date))
    els.append(element(0x0008, 0x0050, "SH", accession))
    els.append(element(0x0008, 0x0060, "CS", modality))
    els.append(element(0x0008, 0x1030, "LO", study_description))
    els.append(element(0x0008, 0x103E, "LO", series_description))
    if patient_name is not None:
        els.append(element(0x0010, 0x0010, "PN", patient_name))
    if patient_id is not None:
        els.append(element(0x0010, 0x0020, "LO", patient_id))
    els.append(element(0x0020, 0x000D, "UI", study_uid))
    els.append(element(0x0020, 0x000E, "UI", series_uid))
    els.append(element(0x0020, 0x0011, "IS", str(series_number)))
    els.append(element(0x0020, 0x0013, "IS", str(instance_number if instance_number is not None else 1)))
    if instance_number is not None:
        pass
    return els


def gray_image_elements(
    rows: int,
    cols: int,
    pixels: list[int],
    *,
    window_center: float | None,
    window_width: float | None,
    rescale_slope: float | None = None,
    rescale_intercept: float | None = None,
    frames: int | None = None,
) -> list[bytes]:
    els: list[bytes] = []
    els.append(element(0x0028, 0x0002, "US", 1))
    els.append(element(0x0028, 0x0004, "CS", "MONOCHROME2"))
    els.append(element(0x0028, 0x0010, "US", rows))
    els.append(element(0x0028, 0x0011, "US", cols))
    if frames is not None:
        els.append(element(0x0028, 0x0008, "IS", str(frames)))
    els.append(element(0x0028, 0x0100, "US", 16))
    els.append(element(0x0028, 0x0101, "US", 16))
    els.append(element(0x0028, 0x0102, "US", 15))
    els.append(element(0x0028, 0x0103, "US", 0))
    if window_center is not None:
        els.append(element(0x0028, 0x1050, "DS", str(window_center)))
    if window_width is not None:
        els.append(element(0x0028, 0x1051, "DS", str(window_width)))
    if rescale_intercept is not None:
        els.append(element(0x0028, 0x1052, "DS", str(rescale_intercept)))
    if rescale_slope is not None:
        els.append(element(0x0028, 0x1053, "DS", str(rescale_slope)))
    pixel_bytes = struct.pack(f"<{len(pixels)}H", *pixels)
    els.append(element(0x7FE0, 0x0010, "OW", pixel_bytes, force_bytes=True))
    return els


def make_ct_pixels(size: int = 64, seed: int = 0) -> list[int]:
    pixels: list[int] = []
    for y in range(size):
        for x in range(size):
            value = 800 + x * 20 + y * 15 + seed * 200
            if 20 <= x < 40 and 16 <= y < 36:
                value += 1500
            if 8 <= x < 14 and 8 <= y < 14:
                value -= 400
            pixels.append(max(0, min(65535, value)))
    return pixels


def write_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def generate(out_dir: Path) -> None:
    study1 = "1.2.826.0.1.3680043.8.498.100"
    series1 = study1 + ".1"
    series2 = study1 + ".2"
    study2 = "1.2.826.0.1.3680043.8.498.200"
    series3 = study2 + ".1"

    # 1) 16-bit grayscale CT, instance 1
    sop = series1 + ".1"
    ds = common_elements(
        sop_class=SOP_CT, sop_uid=sop, study_uid=study1, series_uid=series1,
        modality="CT", series_number=1, series_description="Axial 5mm", instance_number=1,
    )
    ds += gray_image_elements(
        64, 64, make_ct_pixels(64, 0),
        window_center=40, window_width=400, rescale_slope=1, rescale_intercept=-1024,
    )
    write_file(out_dir / "ct_gray_1.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_CT, "sop_instance_uid": sop}, ds))

    # 2) Same study/series, instance 2 (different pixels)
    sop = series1 + ".2"
    ds = common_elements(
        sop_class=SOP_CT, sop_uid=sop, study_uid=study1, series_uid=series1,
        modality="CT", series_number=1, series_description="Axial 5mm", instance_number=2,
    )
    ds += gray_image_elements(
        64, 64, make_ct_pixels(64, 2),
        window_center=40, window_width=400, rescale_slope=1, rescale_intercept=-1024,
    )
    write_file(out_dir / "ct_gray_2.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_CT, "sop_instance_uid": sop}, ds))

    # 3) Same study, second series (MR) with two window presets
    sop = series2 + ".1"
    ds = common_elements(
        sop_class=SOP_MR, sop_uid=sop, study_uid=study1, series_uid=series2,
        modality="MR", series_number=2, series_description="T1 Sagittal", instance_number=1,
    )
    mr_pixels = [(x * 37 + y * 53) % 1000 for y in range(32) for x in range(32)]
    ds += gray_image_elements(
        32, 32, mr_pixels, window_center=None, window_width=None,
    )
    # Replace window tags with multi-valued presets (two values each).
    for i, b in enumerate(ds):
        pass
    ds = [e for e in ds if not (e[0:2] == struct.pack("<HH", 0x0028, 0x1050))]
    ds.append(element(0x0028, 0x1050, "DS", ["300", "600"]))
    ds.append(element(0x0028, 0x1051, "DS", ["600", "1500"]))
    ds.append(element(0x0028, 0x1053, "DS", "2"))
    write_file(out_dir / "mr_series.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_MR, "sop_instance_uid": sop}, ds))

    # 4) Second study (different patient)
    sop = series3 + ".1"
    ds = common_elements(
        sop_class=SOP_CT, sop_uid=sop, study_uid=study2, series_uid=series3,
        modality="CT", series_number=1, series_description="Lung Window", instance_number=1,
        patient_name="SMITH^JANE", patient_id="P002", study_date="20260110",
        study_description="CT CHEST", accession="ACC1002",
    )
    ds += gray_image_elements(
        48, 48, make_ct_pixels(48, 5), window_center=-600, window_width=1500,
        rescale_slope=1, rescale_intercept=-1024,
    )
    write_file(out_dir / "ct_other_study.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_CT, "sop_instance_uid": sop}, ds))

    # 5) Multi-frame (3 frames, 32x32)
    study3 = "1.2.826.0.1.3680043.8.498.300"
    series4 = study3 + ".1"
    sop = series4 + ".1"
    ds = common_elements(
        sop_class=SOP_CT, sop_uid=sop, study_uid=study3, series_uid=series4,
        modality="CT", series_number=1, series_description="Multi-frame", instance_number=1,
        patient_name="MULTI^FRAME", patient_id="P003", study_description="MF STUDY",
    )
    frames = []
    for f in range(3):
        for y in range(32):
            for x in range(32):
                frames.append(200 + f * 800 + x * 25 + y * 10)
    ds += gray_image_elements(
        32, 32, frames, window_center=1000, window_width=2000, frames=3,
    )
    write_file(out_dir / "multiframe.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_CT, "sop_instance_uid": sop}, ds))

    # 6) RGB color image (16x16, 8-bit)
    study4 = "1.2.826.0.1.3680043.8.498.400"
    series5 = study4 + ".1"
    sop = series5 + ".1"
    ds = common_elements(
        sop_class=SOP_SECONDARY_CAPTURE, sop_uid=sop, study_uid=study4, series_uid=series5,
        modality="OT", series_number=1, series_description="Color Photo", instance_number=1,
        patient_name="COLOR^PATIENT", patient_id="P004", study_description="COLOR STUDY",
    )
    rgb: list[int] = []
    for y in range(16):
        for x in range(16):
            rgb += [x * 16, y * 16, 128, ]
    ds += [
        element(0x0028, 0x0002, "US", 3),
        element(0x0028, 0x0004, "CS", "RGB"),
        element(0x0028, 0x0006, "US", 0),
        element(0x0028, 0x0010, "US", 16),
        element(0x0028, 0x0011, "US", 16),
        element(0x0028, 0x0100, "US", 8),
        element(0x0028, 0x0101, "US", 8),
        element(0x0028, 0x0102, "US", 7),
        element(0x0028, 0x0103, "US", 0),
        element(0x7FE0, 0x0010, "OB", bytes(rgb), force_bytes=True),
    ]
    write_file(out_dir / "rgb.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_SECONDARY_CAPTURE, "sop_instance_uid": sop}, ds))

    # 7) Missing patient fields, no window tags, no instance number tag
    study5 = "1.2.826.0.1.3680043.8.498.500"
    series6 = study5 + ".1"
    sop = series6 + ".1"
    ds = common_elements(
        sop_class=SOP_CT, sop_uid=sop, study_uid=study5, series_uid=series6,
        modality="CT", series_number=1, series_description="Anonymous", instance_number=1,
        patient_name=None, patient_id=None, study_description="",
    )
    # Drop InstanceNumber to test missing field handling.
    ds = [e for e in ds if e[0:4] != struct.pack("<HH", 0x0020, 0x0013)]
    ds += gray_image_elements(16, 16, [(x * 16 + y * 7) % 500 for y in range(16) for x in range(16)], window_center=None, window_width=None)
    write_file(out_dir / "missing_patient.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_CT, "sop_instance_uid": sop}, ds))

    # 8) SR without pixel data but with nested sequence
    study6 = "1.2.826.0.1.3680043.8.498.600"
    series7 = study6 + ".1"
    sop = series7 + ".1"
    ds = common_elements(
        sop_class=SOP_SR, sop_uid=sop, study_uid=study6, series_uid=series7,
        modality="SR", series_number=1, series_description="Report", instance_number=1,
        patient_name="REPORT^PATIENT", patient_id="P006", study_description="SR STUDY",
    )
    ds.append(sequence(0x0008, 0x1140, [[
        element(0x0008, 0x1150, "UI", SOP_CT),
        element(0x0008, 0x1155, "UI", series1 + ".1"),
    ]]))
    ds.append(sequence(0x0040, 0xA730, [[
        element(0x0040, 0xA040, "CS", "TEXT"),
        element(0x0040, 0xA160, "UT", "No acute intracranial abnormality."),
    ]]))
    write_file(out_dir / "no_pixels.dcm", part10(
        {"transfer_syntax": TS_EXPLICIT_LE, "sop_class": SOP_SR, "sop_instance_uid": sop}, ds))

    # 9) JPEG baseline transfer syntax with invalid pixel stream (decode failure path)
    study7 = "1.2.826.0.1.3680043.8.498.700"
    series8 = study7 + ".1"
    sop = series8 + ".1"
    ds = common_elements(
        sop_class=SOP_CT, sop_uid=sop, study_uid=study7, series_uid=series8,
        modality="CT", series_number=1, series_description="Compressed", instance_number=1,
        patient_name="JPEG^PATIENT", patient_id="P007", study_description="JPEG STUDY",
    )
    ds += gray_image_elements(32, 32, [0] * 64, window_center=40, window_width=400) [:-1]
    # Encapsulated pixel data: empty basic offset table + one fragment with junk bytes.
    junk = b"\xff\xd8\xff\xe0not-a-real-jpeg-stream\xff\xd9"
    frag = struct.pack("<HHI", 0xFFFE, 0xE000, 0) + struct.pack("<HHI", 0xFFFE, 0xE000, len(junk)) + junk
    ds.append(struct.pack("<HH", 0x7FE0, 0x0010) + b"OB\x00\x00" + struct.pack("<I", len(frag)) + frag)
    write_file(out_dir / "bad_jpeg.dcm", part10(
        {"transfer_syntax": TS_JPEG_BASELINE, "sop_class": SOP_CT, "sop_instance_uid": sop}, ds))

    # 10) Corrupt / non-DICOM file and nested directory structure for import tests
    write_file(out_dir / "corrupt.dcm", b"this is definitely not a dicom file")
    nested = out_dir / "nested" / "deeper"
    nested.mkdir(parents=True, exist_ok=True)
    (nested / "notes.txt").write_text("ignore me", encoding="utf-8")
    (nested / "copy_ct_gray_1.dcm").write_bytes((out_dir / "ct_gray_1.dcm").read_bytes())


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "tests" / "fixtures" / "dicom"
    generate(out_dir)
    files = sorted(p.relative_to(out_dir).as_posix() for p in out_dir.rglob("*") if p.is_file())
    print(f"Generated {len(files)} DICOM fixture files in {out_dir}:")
    for f in files:
        print("  -", f)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
