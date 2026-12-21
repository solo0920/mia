"""Deterministic T0 synthetic dataset generator (no external data/network)."""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .errors import GovernanceError

LEGACY_T0_SEED = "mia-t0-v1"
PACS_DEMO_DATASET_ID = "t0-pacs-demo"
PACS_DEMO_VERSION = "1.0.0"
PACS_DEMO_SEED = "mia-t0-pacs-v1"
PACS_DEMO_GENERATOR_VERSION = 1
PACS_DEMO_UID_ROOT = "1.2.826.0.1.3680043.8.498.700"
PACS_DEMO_ROWS = 64
PACS_DEMO_COLUMNS = 64

_SAMPLE_RATE = 16
_N_SAMPLES = 16
_SAMPLES = [0, 1500, 3000, 4000, 4500, 4000, 3000, 1500, 0, -1500, -3000, -4000, -4500, -4000, -3000, -1500]


@dataclass(frozen=True)
class PacsDemoInstanceSpec:
    path: str
    study_number: int
    series_number: int
    instance_number: int
    modality: str
    study_date: str
    study_description: str
    series_description: str
    study_instance_uid: str
    series_instance_uid: str
    sop_instance_uid: str
    sop_class_uid: str
    window_center: str
    window_width: str
    frame_of_reference_uid: str


def _build_pacs_demo_baseline() -> tuple[PacsDemoInstanceSpec, ...]:
    """Single canonical definition of the deterministic t0-pacs-demo baseline."""
    studies: tuple[dict[str, Any], ...] = (
        {
            "number": 1,
            "path_prefix": "dicom/ct/chest",
            "description": "MIA DEMO CT CHEST",
            "date": "20260101",
            "modality": "CT",
            "sop_class_uid": "1.2.840.10008.5.1.4.1.1.2",
            "window_center": "400",
            "window_width": "2000",
            "series": (
                {
                    "number": 1,
                    "slug": "series-01",
                    "description": "MIA DEMO CT CHEST AXIAL",
                    "count": 40,
                },
            ),
        },
        {
            "number": 2,
            "path_prefix": "dicom/mr/brain",
            "description": "MIA DEMO MR BRAIN",
            "date": "20260102",
            "modality": "MR",
            "sop_class_uid": "1.2.840.10008.5.1.4.1.1.4",
            "window_center": "500",
            "window_width": "1200",
            "series": (
                {"number": 1, "slug": "series-t1", "description": "MIA DEMO T1", "count": 4},
                {"number": 2, "slug": "series-t2", "description": "MIA DEMO T2", "count": 4},
                {"number": 3, "slug": "series-flair", "description": "MIA DEMO FLAIR", "count": 4},
            ),
        },
        {
            "number": 3,
            "path_prefix": "dicom/cr/chest",
            "description": "MIA DEMO CR CHEST",
            "date": "20260103",
            "modality": "CR",
            "sop_class_uid": "1.2.840.10008.5.1.4.1.1.1",
            "window_center": "1000",
            "window_width": "2000",
            "series": (
                {"number": 1, "slug": "series-01", "description": "MIA DEMO CR CHEST PA", "count": 1},
            ),
        },
    )
    instances: list[PacsDemoInstanceSpec] = []
    for study in studies:
        study_number = int(study["number"])
        study_uid = f"{PACS_DEMO_UID_ROOT}.{study_number}"
        frame_uid = f"{PACS_DEMO_UID_ROOT}.{study_number}.0"
        for series in study["series"]:
            series_number = int(series["number"])
            series_uid = f"{study_uid}.{series_number}"
            for instance_number in range(1, int(series["count"]) + 1):
                sop_uid = f"{series_uid}.{instance_number}"
                instances.append(
                    PacsDemoInstanceSpec(
                        path=f"{study['path_prefix']}/{series['slug']}/instance-{instance_number:02d}.dcm",
                        study_number=study_number,
                        series_number=series_number,
                        instance_number=instance_number,
                        modality=str(study["modality"]),
                        study_date=str(study["date"]),
                        study_description=str(study["description"]),
                        series_description=str(series["description"]),
                        study_instance_uid=study_uid,
                        series_instance_uid=series_uid,
                        sop_instance_uid=sop_uid,
                        sop_class_uid=str(study["sop_class_uid"]),
                        window_center=str(study["window_center"]),
                        window_width=str(study["window_width"]),
                        frame_of_reference_uid=frame_uid,
                    )
                )
    return tuple(sorted(instances, key=lambda item: item.path))


PACS_DEMO_BASELINE = _build_pacs_demo_baseline()
PACS_DEMO_BY_PATH = {item.path: item for item in PACS_DEMO_BASELINE}
PACS_DEMO_PATHS = tuple(item.path for item in PACS_DEMO_BASELINE)
PACS_DEMO_STUDY_INSTANCE_UIDS = tuple(
    f"{PACS_DEMO_UID_ROOT}.{number}" for number in (1, 2, 3)
)
PACS_DEMO_SERIES_INSTANCE_UIDS = tuple(
    sorted({item.series_instance_uid for item in PACS_DEMO_BASELINE})
)
PACS_DEMO_SOP_INSTANCE_UIDS = tuple(item.sop_instance_uid for item in PACS_DEMO_BASELINE)
PACS_DEMO_STUDY_COUNT = len(PACS_DEMO_STUDY_INSTANCE_UIDS)
PACS_DEMO_SERIES_COUNT = len(PACS_DEMO_SERIES_INSTANCE_UIDS)
PACS_DEMO_INSTANCE_COUNT = len(PACS_DEMO_BASELINE)


def _fixed(value: str, length: int) -> bytes:
    encoded = value.encode("ascii", "replace")[:length]
    return encoded + b" " * (length - len(encoded))


def _synthetic_edf(seed: str) -> bytes:
    header_bytes = 512
    patient = "X X X X"
    recording = f"Startdate 01-JAN-2026 X X X {seed[:20]}"
    date = "01.01.26"
    time = "00.00.00"
    parts = [
        _fixed("0", 8),
        _fixed(patient, 80),
        _fixed(recording, 80),
        _fixed(date, 8),
        _fixed(time, 8),
        _fixed(str(header_bytes), 8),
        _fixed("", 44),
        _fixed("1", 8),
        _fixed("1", 8),
        _fixed("1", 4),
    ]
    signal = [
        _fixed("EEG Fp1", 16),
        _fixed("", 80),
        _fixed("uV", 8),
        _fixed("-100", 8),
        _fixed("100", 8),
        _fixed("-32768", 8),
        _fixed("32767", 8),
        _fixed("", 80),
        _fixed(str(_N_SAMPLES), 8),
        _fixed("", 32),
    ]
    data = b"".join(struct.pack("<h", sample) for sample in _SAMPLES)
    return b"".join(parts) + b"".join(signal) + data


def _dicom_element(group: int, element: int, vr: str, value: bytes) -> bytes:
    tag = struct.pack("<HH", group, element)
    if len(value) % 2 == 1:
        pad = b"\x00" if vr in ("UI", "OB", "OW", "UN") else b" "
        value += pad
    if vr in ("OB", "OW", "OF", "SQ", "UT", "UN"):
        return tag + vr.encode("ascii") + b"\x00\x00" + struct.pack("<I", len(value)) + value
    return tag + vr.encode("ascii") + struct.pack("<H", len(value)) + value


def _synthetic_dicom(seed: str) -> bytes:
    sop_class = b"1.2.840.10008.5.1.4.1.1.2"
    sop_uid = b"1.2.826.0.1.3680043.8.498.1"
    impl_uid = b"1.2.826.0.1.3680043.8.498.0"
    meta = b"".join(
        [
            _dicom_element(0x0002, 0x0001, "OB", b"\x00\x01"),
            _dicom_element(0x0002, 0x0002, "UI", sop_class),
            _dicom_element(0x0002, 0x0003, "UI", sop_uid),
            _dicom_element(0x0002, 0x0010, "UI", b"1.2.840.10008.1.2.1"),
            _dicom_element(0x0002, 0x0012, "UI", impl_uid),
        ]
    )
    group_length = _dicom_element(0x0002, 0x0000, "UL", struct.pack("<I", len(meta)))
    dataset = b"".join(
        [
            _dicom_element(0x0008, 0x0016, "UI", sop_class),
            _dicom_element(0x0008, 0x0018, "UI", sop_uid),
            _dicom_element(0x0008, 0x0060, "CS", b"CT"),
            _dicom_element(0x0010, 0x0010, "PN", b"T0^SYNTHETIC"),
            _dicom_element(0x0010, 0x0020, "LO", b"T0-DEMO-001"),
            _dicom_element(0x0020, 0x000D, "UI", b"1.2.826.0.1.3680043.8.498.2"),
            _dicom_element(0x0020, 0x000E, "UI", b"1.2.826.0.1.3680043.8.498.3"),
            _dicom_element(0x0028, 0x0010, "US", struct.pack("<H", 2)),
            _dicom_element(0x0028, 0x0011, "US", struct.pack("<H", 2)),
            _dicom_element(0x0028, 0x0100, "US", struct.pack("<H", 16)),
            _dicom_element(0x0028, 0x0101, "US", struct.pack("<H", 12)),
            _dicom_element(0x0028, 0x0102, "US", struct.pack("<H", 11)),
            _dicom_element(0x0028, 0x0103, "US", struct.pack("<H", 0)),
            _dicom_element(0x7FE0, 0x0010, "OW", struct.pack("<HHHH", 0, 1000, 2000, 3000)),
        ]
    )
    return b"\x00" * 128 + b"DICM" + group_length + meta + dataset


def _synthetic_privacy_dicom(seed: str) -> bytes:
    """Clean synthetic DICOM without patient identifying/private tags."""
    sop_class = b"1.2.840.10008.5.1.4.1.1.2"
    sop_uid = b"1.2.826.0.1.3680043.8.498.11"
    impl_uid = b"1.2.826.0.1.3680043.8.498.0"
    meta = b"".join(
        [
            _dicom_element(0x0002, 0x0001, "OB", b"\x00\x01"),
            _dicom_element(0x0002, 0x0002, "UI", sop_class),
            _dicom_element(0x0002, 0x0003, "UI", sop_uid),
            _dicom_element(0x0002, 0x0010, "UI", b"1.2.840.10008.1.2.1"),
            _dicom_element(0x0002, 0x0012, "UI", impl_uid),
        ]
    )
    group_length = _dicom_element(0x0002, 0x0000, "UL", struct.pack("<I", len(meta)))
    dataset = b"".join(
        [
            _dicom_element(0x0008, 0x0016, "UI", sop_class),
            _dicom_element(0x0008, 0x0018, "UI", sop_uid),
            _dicom_element(0x0008, 0x0060, "CS", b"CT"),
            _dicom_element(0x0020, 0x000D, "UI", b"1.2.826.0.1.3680043.8.498.21"),
            _dicom_element(0x0020, 0x000E, "UI", b"1.2.826.0.1.3680043.8.498.22"),
            _dicom_element(0x0028, 0x0010, "US", struct.pack("<H", 2)),
            _dicom_element(0x0028, 0x0011, "US", struct.pack("<H", 2)),
            _dicom_element(0x0028, 0x0100, "US", struct.pack("<H", 16)),
            _dicom_element(0x0028, 0x0101, "US", struct.pack("<H", 12)),
            _dicom_element(0x0028, 0x0102, "US", struct.pack("<H", 11)),
            _dicom_element(0x0028, 0x0103, "US", struct.pack("<H", 0)),
            _dicom_element(0x7FE0, 0x0010, "OW", struct.pack("<HHHH", 0, 1000, 2000, 3000)),
        ]
    )
    return b"\x00" * 128 + b"DICM" + group_length + meta + dataset


def _synthetic_metadata(seed: str) -> bytes:
    payload = {
        "dataset": "t0-synthetic-demo",
        "seed": seed,
        "synthetic": True,
        "note": "T0 deterministic synthetic data; not clinical data",
        "files": ["eeg/synthetic_t0.edf", "dicom/synthetic_t0.dcm"],
    }
    return (json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")


def _pacs_demo_pixels(spec: PacsDemoInstanceSpec) -> list[int]:
    modality_offset = {"CT": 0, "MR": 180, "CR": 360}.get(spec.modality, 0)
    series_offset = spec.series_number * 41
    instance_offset = spec.instance_number * 13
    inner_radius = 6 + (spec.instance_number % 7)
    inner_sq = inner_radius * inner_radius
    outer_sq = inner_sq + 900
    values: list[int] = []
    for y in range(PACS_DEMO_ROWS):
        for x in range(PACS_DEMO_COLUMNS):
            dx = x - (PACS_DEMO_COLUMNS // 2)
            dy = y - (PACS_DEMO_ROWS // 2)
            dist_sq = dx * dx + dy * dy
            ring = 900 if inner_sq <= dist_sq <= outer_sq else 0
            gradient = (x * 24 + y * 12) // 63
            stripe = 320 if ((x + y + instance_offset) % 32) < 4 else 0
            value = 80 + modality_offset + series_offset + instance_offset + gradient + ring + stripe
            values.append(min(value, 4095))
    return values


def _pacs_demo_dicom(spec: PacsDemoInstanceSpec) -> bytes:
    sop_class = spec.sop_class_uid.encode("ascii")
    sop_uid = spec.sop_instance_uid.encode("ascii")
    impl_uid = f"{PACS_DEMO_UID_ROOT}.0".encode("ascii")
    meta = b"".join(
        [
            _dicom_element(0x0002, 0x0001, "OB", b"\x00\x01"),
            _dicom_element(0x0002, 0x0002, "UI", sop_class),
            _dicom_element(0x0002, 0x0003, "UI", sop_uid),
            _dicom_element(0x0002, 0x0010, "UI", b"1.2.840.10008.1.2.1"),
            _dicom_element(0x0002, 0x0012, "UI", impl_uid),
            _dicom_element(0x0002, 0x0013, "SH", b"MIA_T0_PACS_1"),
        ]
    )
    group_length = _dicom_element(0x0002, 0x0000, "UL", struct.pack("<I", len(meta)))
    pixels = struct.pack(f"<{PACS_DEMO_ROWS * PACS_DEMO_COLUMNS}H", *_pacs_demo_pixels(spec))
    dataset = b"".join(
        [
            _dicom_element(0x0008, 0x0016, "UI", sop_class),
            _dicom_element(0x0008, 0x0018, "UI", sop_uid),
            _dicom_element(0x0008, 0x0020, "DA", spec.study_date.encode("ascii")),
            _dicom_element(0x0008, 0x0021, "DA", spec.study_date.encode("ascii")),
            _dicom_element(0x0008, 0x0023, "DA", spec.study_date.encode("ascii")),
            _dicom_element(0x0008, 0x0030, "TM", b"000000"),
            _dicom_element(0x0008, 0x0031, "TM", b"000000"),
            _dicom_element(0x0008, 0x0033, "TM", b"000000"),
            _dicom_element(0x0008, 0x0060, "CS", spec.modality.encode("ascii")),
            _dicom_element(0x0008, 0x0070, "LO", b"MIA"),
            _dicom_element(0x0008, 0x1030, "LO", spec.study_description.encode("ascii")),
            _dicom_element(0x0008, 0x103E, "LO", spec.series_description.encode("ascii")),
            _dicom_element(0x0008, 0x1090, "LO", b"MIA T0 SYNTHETIC"),
            _dicom_element(0x0010, 0x0010, "PN", b""),
            _dicom_element(0x0010, 0x0020, "LO", b"ANONYMOUS"),
            _dicom_element(0x0010, 0x0040, "CS", b"O"),
            _dicom_element(0x0018, 0x0050, "DS", b"5"),
            _dicom_element(0x0018, 0x0088, "DS", b"5"),
            _dicom_element(0x0020, 0x000D, "UI", spec.study_instance_uid.encode("ascii")),
            _dicom_element(0x0020, 0x000E, "UI", spec.series_instance_uid.encode("ascii")),
            _dicom_element(0x0020, 0x0011, "IS", str(spec.series_number).encode("ascii")),
            _dicom_element(0x0020, 0x0013, "IS", str(spec.instance_number).encode("ascii")),
            _dicom_element(0x0020, 0x0032, "DS", f"0\\0\\{spec.instance_number * 5}".encode("ascii")),
            _dicom_element(0x0020, 0x0037, "DS", b"1\\0\\0\\0\\1\\0"),
            _dicom_element(0x0020, 0x0052, "UI", spec.frame_of_reference_uid.encode("ascii")),
            _dicom_element(0x0028, 0x0002, "US", struct.pack("<H", 1)),
            _dicom_element(0x0028, 0x0004, "CS", b"MONOCHROME2"),
            _dicom_element(0x0028, 0x0010, "US", struct.pack("<H", PACS_DEMO_ROWS)),
            _dicom_element(0x0028, 0x0011, "US", struct.pack("<H", PACS_DEMO_COLUMNS)),
            _dicom_element(0x0028, 0x0030, "DS", b"1\\1"),
            _dicom_element(0x0028, 0x0100, "US", struct.pack("<H", 16)),
            _dicom_element(0x0028, 0x0101, "US", struct.pack("<H", 16)),
            _dicom_element(0x0028, 0x0102, "US", struct.pack("<H", 15)),
            _dicom_element(0x0028, 0x0103, "US", struct.pack("<H", 0)),
            _dicom_element(0x0028, 0x1050, "DS", spec.window_center.encode("ascii")),
            _dicom_element(0x0028, 0x1051, "DS", spec.window_width.encode("ascii")),
            _dicom_element(0x0028, 0x1052, "DS", b"0"),
            _dicom_element(0x0028, 0x1053, "DS", b"1"),
            _dicom_element(0x7FE0, 0x0010, "OW", pixels),
        ]
    )
    return b"\x00" * 128 + b"DICM" + group_length + meta + dataset


def generate_content(path: str, seed: str) -> bytes:
    if seed == PACS_DEMO_SEED:
        spec = PACS_DEMO_BY_PATH.get(path)
        if spec is None:
            raise GovernanceError("UNKNOWN_GENERATOR_PATH", f"t0-pacs-demo 生成器不支援此檔案：{path}")
        return _pacs_demo_dicom(spec)
    if seed != LEGACY_T0_SEED:
        raise GovernanceError("UNSUPPORTED_GENERATOR", f"不支援的 T0 生成器 seed：{seed}")
    if path == "eeg/synthetic_t0.edf":
        return _synthetic_edf(seed)
    if path == "dicom/synthetic_t0.dcm":
        return _synthetic_dicom(seed)
    if path == "dicom/synthetic_privacy_t0.dcm":
        return _synthetic_privacy_dicom(seed)
    if path == "metadata/synthetic_metadata.json":
        return _synthetic_metadata(seed)
    raise GovernanceError("UNKNOWN_GENERATOR_PATH", f"T0 生成器不支援此檔案：{path}")


def generate_t0_dataset(manifest: dict[str, Any], target_dir: Path) -> list[str]:
    generator = manifest.get("generator")
    if not isinstance(generator, dict) or generator.get("kind") != "t0-synthetic":
        raise GovernanceError("UNSUPPORTED_GENERATOR", "manifest 未設定 t0-synthetic 生成器")
    seed = str(generator.get("seed") or LEGACY_T0_SEED)
    version = generator.get("version")
    if version is not None and (
        isinstance(version, bool)
        or not isinstance(version, int)
        or version != PACS_DEMO_GENERATOR_VERSION
    ):
        raise GovernanceError("UNSUPPORTED_GENERATOR", f"不支援的 T0 生成器版本：{version}")
    entries = manifest.get("entries", [])
    relative_paths: list[str] = []
    for entry in entries:
        relative = entry.get("path") if isinstance(entry, dict) else None
        if not isinstance(relative, str):
            raise GovernanceError("UNSUPPORTED_GENERATOR", "T0 生成器僅支援 path entries")
        relative_paths.append(relative)
    if seed == PACS_DEMO_SEED:
        if version != PACS_DEMO_GENERATOR_VERSION:
            raise GovernanceError("UNSUPPORTED_GENERATOR", "t0-pacs-demo 生成器需要 version=1")
        if tuple(relative_paths) != PACS_DEMO_PATHS:
            raise GovernanceError(
                "UNSUPPORTED_GENERATOR",
                "t0-pacs-demo 生成器需要完整且依路徑排序的基準 entries",
            )
    elif seed != LEGACY_T0_SEED:
        raise GovernanceError("UNSUPPORTED_GENERATOR", f"不支援的 T0 生成器 seed：{seed}")
    written: list[str] = []
    for relative in relative_paths:
        content = generate_content(relative, seed)
        destination = target_dir / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        written.append(relative)
    return written
