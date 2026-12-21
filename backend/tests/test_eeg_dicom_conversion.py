from __future__ import annotations

import hashlib
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
import pydicom
import pytest

from backend.eeg_dicom import (
    CONVERTER_VERSION,
    DS_TOLERANCE,
    SC_SOP_CLASS_UID,
    WAVEFORM_SOP_CLASS_UID,
    EegDicomError,
    convert_edf_to_dicom,
    decode_waveform,
    ds_number,
    inspect_edf_privacy,
    read_edf_file,
)
from backend.eeg_dicom.converter import build_waveform_dataset
from backend.eeg_dicom.privacy import inspect_edf_privacy as inspect_privacy

ROOT = Path(__file__).resolve().parents[2]
SYNTHETIC = ROOT / "var" / "mia-data" / "raw" / "t0-synthetic-demo" / "1.0.0" / "eeg" / "synthetic_t0.edf"
REAL = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0" / "S001" / "S001R04.edf"
CLI = ROOT / "scripts" / "datasets" / "convert_eeg_to_dicom.py"

sys.path.insert(0, str(Path(__file__).resolve().parent))
from eeg_fixtures import small_channels, write_edf  # noqa: E402


def _outputs_by_role(result: dict) -> dict[str, dict]:
    return {item["role"]: item for item in result["outputs"]}


def _file_sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture(scope="module")
def synthetic_result(tmp_path_factory: pytest.TempPathFactory) -> tuple[dict, Path]:
    staging = tmp_path_factory.mktemp("synthetic-out")
    result = convert_edf_to_dicom(SYNTHETIC, staging_dir=staging)
    return result, staging


@pytest.fixture(scope="module")
def real_result(tmp_path_factory: pytest.TempPathFactory) -> tuple[dict, Path]:
    staging = tmp_path_factory.mktemp("real-out")
    result = convert_edf_to_dicom(REAL, staging_dir=staging)
    return result, staging


def test_synthetic_conversion_structure_and_deidentification(synthetic_result) -> None:
    result, staging = synthetic_result
    outputs = _outputs_by_role(result)
    assert set(outputs) == {"waveform", "preview"}
    wf_path = staging / outputs["waveform"]["relative_path"]
    sc_path = staging / outputs["preview"]["relative_path"]
    assert wf_path.is_file() and sc_path.is_file()
    assert outputs["waveform"]["sha256"] == _file_sha(wf_path)
    assert outputs["preview"]["sha256"] == _file_sha(sc_path)
    assert outputs["waveform"]["sop_class_uid"] == WAVEFORM_SOP_CLASS_UID
    assert outputs["preview"]["sop_class_uid"] == SC_SOP_CLASS_UID

    wf = pydicom.dcmread(str(wf_path))
    assert str(wf.SOPClassUID) == WAVEFORM_SOP_CLASS_UID
    assert str(wf.Modality) == "EEG"
    assert str(wf.SeriesDescription) == "Routine Scalp EEG"
    assert str(wf.PatientID) == "ANONYMOUS"
    assert str(wf.PatientName) == ""
    assert str(wf.PatientSex) == "O"
    assert str(wf.PatientBirthDate) == ""
    assert str(wf.StudyDate) == "20260101"
    assert str(wf.StudyTime) == "000000"
    assert str(wf.ContentDate) == "20260101"
    assert str(wf.AcquisitionDateTime) == "20260101000000"
    assert str(wf.file_meta.ImplementationVersionName) == "MIA_EEG_1"
    assert "S001R04" not in str(wf)
    assert "synthetic_t0" not in str(wf)

    sc = pydicom.dcmread(str(sc_path))
    assert str(sc.SOPClassUID) == SC_SOP_CLASS_UID
    assert str(sc.StudyInstanceUID) == str(wf.StudyInstanceUID)
    assert str(sc.SeriesInstanceUID) != str(wf.SeriesInstanceUID)
    assert sc.ImageType == ["DERIVED", "SECONDARY"]
    assert str(sc.BurnedInAnnotation) == "NO"
    assert str(sc.SeriesDescription) == "EEG Preview (Non-Diagnostic)"
    assert int(sc.NumberOfFrames) == 1
    assert str(sc.SourceInstanceSequence[0].ReferencedSOPInstanceUID) == str(wf.SOPInstanceUID)

    decoded = decode_waveform(wf_path)
    source = read_edf_file(SYNTHETIC)
    assert decoded["digital"].shape == (16, 1)
    assert np.array_equal(decoded["digital"][:, 0], source.channels[0].digital)
    expected_phys = source.channels[0].digital.astype(float) * source.channels[0].sensitivity + source.channels[0].baseline
    err = np.abs(decoded["physical"][:, 0] - expected_phys)
    tol = np.maximum(DS_TOLERANCE["absolute_uV"], DS_TOLERANCE["relative"] * np.maximum(np.abs(decoded["physical"][:, 0]), np.abs(expected_phys)))
    assert np.all(err <= tol)
    assert decoded["sampling_frequency"] == 16.0
    assert decoded["sample_count"] == 16
    assert len(decoded["annotations"]) == 0
    assert result["privacy"]["status"] == "pass"
    assert result["source"]["sha256"] == source.sha256


def test_deterministic_repeat_uid_and_file_sha(tmp_path: Path) -> None:
    first = convert_edf_to_dicom(REAL, staging_dir=tmp_path / "run1")
    second = convert_edf_to_dicom(REAL, staging_dir=tmp_path / "run2")
    assert first["uid_derivation"] == second["uid_derivation"]
    assert first["output_roles"] == second["output_roles"]
    for role in ("waveform", "preview"):
        out1 = _outputs_by_role(first)[role]
        out2 = _outputs_by_role(second)[role]
        assert out1["sha256"] == out2["sha256"]
        assert _file_sha(tmp_path / "run1" / out1["relative_path"]) == _file_sha(tmp_path / "run2" / out2["relative_path"])
        assert out1["sop_instance_uid"] == out2["sop_instance_uid"]
    # Source or converter version change must change derived UIDs.
    changed_version = convert_edf_to_dicom(
        REAL, staging_dir=tmp_path / "run3", converter_version="mia-eeg-dicom-test-9"
    )
    assert changed_version["waveform"]["study_uid"] != first["waveform"]["study_uid"]
    assert changed_version["waveform"]["sop_uid"] != first["waveform"]["sop_uid"]
    assert changed_version["waveform"]["study_uid"].startswith("2.25.")


def test_channel_metadata_s001r04_excludes_tal_and_normalizes(real_result) -> None:
    result, staging = real_result
    wf_meta = result["waveform"]
    assert wf_meta["channel_count"] == 64
    assert wf_meta["excluded_channels"] == ["EDF Annotations"]
    assert wf_meta["sampling_frequency"] == 160.0
    assert wf_meta["duration_sec"] == 125.0
    assert wf_meta["sample_count"] == 20000
    labels = [channel["label"] for channel in wf_meta["channels"]]
    assert len(labels) == 64
    assert labels[0] == "Fc5"
    assert labels[-1] == "Iz"
    assert all(not label.endswith(".") for label in labels)
    assert "EDF Annotations" not in labels
    assert wf_meta["channels"][0]["coded_source"]["coding_scheme"] == "MDC"
    assert wf_meta["channels"][0]["coded_source"]["code_meaning"] == "FC5"
    assert all(channel["unit"] == "uV" for channel in wf_meta["channels"])

    wf_path = staging / _outputs_by_role(result)["waveform"]["relative_path"]
    decoded = decode_waveform(wf_path)
    assert len(decoded["channels"]) == 64
    assert decoded["sampling_frequency"] == 160.0
    assert decoded["sample_count"] == 20000
    assert decoded["duration_sec"] == 125.0
    assert decoded["digital"].shape == (20000, 64)
    assert [c["label"] for c in decoded["channels"]] == labels
    assert all(c["unit"] == "uV" for c in decoded["channels"])
    assert decoded["channels"][0]["sensitivity_text"] == "1"
    assert decoded["channels"][0]["baseline_text"] == "0"
    assert decoded["bits_allocated"] == 16
    assert decoded["bits_stored"] == 16
    assert decoded["sample_interpretation"] == "SS"


def test_channel_unknown_label_warns_and_is_preserved(tmp_path: Path) -> None:
    channels = small_channels()
    channels.append(
        {
            "label": "Aux1.",
            "digital": np.arange(16, dtype=np.int64) - 8,
            "sfreq": 16.0,
            "physical_min": -10.0,
            "physical_max": 10.0,
            "digital_min": -32768,
            "digital_max": 32767,
        }
    )
    fixture = write_edf(tmp_path / "unknown.edf", channels=channels)
    result = convert_edf_to_dicom(fixture, staging_dir=tmp_path / "out")
    labels = [c["label"] for c in result["waveform"]["channels"]]
    assert labels == ["Fc5", "Aux1"]
    unknown_warnings = [w for w in result["warnings"] if w["code"] == "UNKNOWN_CHANNEL"]
    assert len(unknown_warnings) == 1
    assert unknown_warnings[0]["index"] == 1
    assert unknown_warnings[0]["label"] == "Aux1"
    unknown_channel = result["waveform"]["channels"][1]
    assert unknown_channel["coded_source"]["coding_scheme"] == "99MIA"
    assert unknown_channel["label"] == "Aux1"
    assert result["waveform"]["channel_count"] == 2
    # Unknown channel must not cause known channels to disappear.
    decoded = decode_waveform(tmp_path / "out" / _outputs_by_role(result)["waveform"]["relative_path"])
    assert [c["label"] for c in decoded["channels"]] == ["Fc5", "Aux1"]


def test_annotation_roundtrip_s001r04(real_result) -> None:
    result, staging = real_result
    assert result["waveform"]["annotation_count"] == 30
    source = read_edf_file(REAL)
    assert len(source.annotations) == 30
    wf_path = staging / _outputs_by_role(result)["waveform"]["relative_path"]
    decoded = decode_waveform(wf_path)
    assert len(decoded["annotations"]) == 30
    sfreq = source.sampling_frequency
    for original, decoded_item in zip(source.annotations, decoded["annotations"]):
        onset = decoded_item["start_sample"] / sfreq
        duration = decoded_item["duration_samples"] / sfreq
        assert math.isclose(onset, original.onset, abs_tol=1e-6)
        assert math.isclose(duration, original.duration, abs_tol=1e-6)
        assert decoded_item["text"] == original.text
    assert decoded["annotations"][0]["sample_positions"] == [1, 672]
    assert decoded["annotations"][-1]["start_sample"] == 19264
    assert decoded["annotations"][-1]["duration_samples"] == 656


def test_annotation_phi_is_blocked_without_echoing_phi(tmp_path: Path) -> None:
    channels = small_channels()
    fixture = write_edf(
        tmp_path / "phi-annotation.edf",
        channels=channels,
        annotations=[(0.0, 0.5, "MRN 12345678 John Doe 555-123-4567")],
    )
    staging = tmp_path / "out"
    with pytest.raises(EegDicomError) as exc:
        convert_edf_to_dicom(fixture, staging_dir=staging)
    assert exc.value.code in {"PRIVACY_BLOCKED", "PRIVACY_MANUAL_REVIEW"}
    assert not staging.exists() or not any(staging.rglob("*"))
    serialized = json.dumps(exc.value.to_dict(), ensure_ascii=False)
    for secret in ("12345678", "John", "555-123-4567"):
        assert secret not in serialized
        assert secret not in exc.value.message


def test_annotation_unmappable_fails_without_partial_output(tmp_path: Path) -> None:
    channels = small_channels()
    fixture = write_edf(
        tmp_path / "unaligned.edf",
        channels=channels,
        annotations=[(0.01, 0.0, "POINT")],
    )
    with pytest.raises(EegDicomError) as exc:
        convert_edf_to_dicom(fixture, staging_dir=tmp_path / "out")
    assert exc.value.code == "ANNOTATION_UNMAPPABLE"
    assert not (tmp_path / "out").exists()


def test_preview_frames_blank_tail_and_deterministic(real_result, tmp_path: Path) -> None:
    result, staging = real_result
    preview_meta = result["preview"]
    assert preview_meta["frames"] == 13
    assert preview_meta["width"] == 1600
    assert preview_meta["height"] == 1200
    assert preview_meta["frame_seconds"] == 10.0
    assert preview_meta["duration_sec"] == 125.0
    assert preview_meta["last_frame_seconds"] == 5.0
    assert preview_meta["frame_ranges"][-1]["start_sec"] == 120.0
    assert preview_meta["frame_ranges"][-1]["end_sec"] == 125.0
    assert preview_meta["frame_ranges"][-1]["drawn_sec"] == 5.0
    assert preview_meta["amplitude_scale_uV"] > 0
    assert preview_meta["uV_per_pixel"] > 0

    sc_path = staging / _outputs_by_role(result)["preview"]["relative_path"]
    ds = pydicom.dcmread(str(sc_path))
    assert int(ds.NumberOfFrames) == 13
    pixel_bytes = bytes(ds.PixelData)
    assert len(pixel_bytes) == 13 * 1600 * 1200
    assert hashlib.sha256(pixel_bytes).hexdigest() == preview_meta["pixel_sha256"]
    assert ds.ImageType == ["DERIVED", "SECONDARY"]
    assert str(ds.BurnedInAnnotation) != "YES"
    assert str(ds.BurnedInAnnotation) == "NO"
    frames = np.frombuffer(pixel_bytes, dtype=np.uint8).reshape((13, 1200, 1600))
    # Last frame (120-125 s) uses the same 10-second horizontal scale: right half blank.
    last = frames[12]
    assert np.all(last[:, 800:] == 255)
    assert np.any(last[:, :800] == 0)
    # No text/timestamp is burned in; frame is monochrome waveform only.
    assert set(np.unique(frames[0]).tolist()) <= {0, 255}

    repeat = convert_edf_to_dicom(REAL, staging_dir=tmp_path / "repeat")
    repeat_sc = pydicom.dcmread(str(tmp_path / "repeat" / _outputs_by_role(repeat)["preview"]["relative_path"]))
    assert hashlib.sha256(bytes(repeat_sc.PixelData)).hexdigest() == preview_meta["pixel_sha256"]
    assert repeat["preview"]["amplitude_scale_uV"] == preview_meta["amplitude_scale_uV"]
    assert repeat["preview"]["frame_seconds"] == preview_meta["frame_seconds"]


def test_cli_synthetic_and_real_success(tmp_path: Path) -> None:
    for label, source in (("synthetic", SYNTHETIC), ("real", REAL)):
        staging = tmp_path / f"{label}-out"
        completed = subprocess.run(
            [sys.executable, str(CLI), str(source), "--staging-dir", str(staging)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode == 0, completed.stdout + completed.stderr
        payload = json.loads(completed.stdout)
        assert payload["ok"] is True
        assert payload["source"]["sha256"] == _file_sha(source)
        assert payload["converter"]["version"] == CONVERTER_VERSION
        assert payload["converter"]["options"]["resample"] is False
        assert payload["converter"]["options"]["filter"] is False
        assert payload["uid_derivation"]["source_sha256"] == payload["source"]["sha256"]
        assert payload["uid_derivation"]["inputs"]["waveform_sop"]["path"] == "dicom/waveform/eeg_waveform.dcm"
        assert len(payload["outputs"]) == 2
        for output in payload["outputs"]:
            assert output["sop_class_uid"] in {WAVEFORM_SOP_CLASS_UID, SC_SOP_CLASS_UID}
            assert output["sop_instance_uid"].startswith("2.25.")
            assert (staging / output["relative_path"]).is_file()
            assert output["sha256"] == _file_sha(staging / output["relative_path"])


def test_cli_rejects_epoched_corrupt_unrepresentable_without_partial_files(tmp_path: Path) -> None:
    epoched = tmp_path / "epoched.set"
    epoched.write_bytes(b"MATLAB 5.0 MAT-file EEGLAB epoched fixture")
    corrupt = tmp_path / "corrupt.edf"
    corrupt.write_bytes(b"0" * 10)
    channels = small_channels()
    channels[0]["digital_min"] = -100000
    channels[0]["digital_max"] = 100000
    unrepresentable = write_edf(tmp_path / "unrepresentable.edf", channels=channels)

    expected_codes = {
        epoched: "UNSUPPORTED_EPOCHED",
        corrupt: "CORRUPT_EDF",
        unrepresentable: "UNREPRESENTABLE_SAMPLE",
    }
    for source, code in expected_codes.items():
        staging = tmp_path / f"out-{source.stem}"
        completed = subprocess.run(
            [sys.executable, str(CLI), str(source), "--staging-dir", str(staging)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode != 0
        payload = json.loads(completed.stdout)
        assert payload["ok"] is False
        assert payload["code"] == code
        assert not staging.exists() or not any(staging.rglob("*"))


def test_edf_privacy_clean_and_header_phi_fixture(tmp_path: Path) -> None:
    clean = write_edf(tmp_path / "clean.edf", channels=small_channels(), annotations=[(0.0, 0.5, "T0")])
    clean_result = inspect_edf_privacy(clean)
    assert clean_result.status == "pass"
    assert clean_result.source_sha256 == _file_sha(clean)

    phi_header = write_edf(
        tmp_path / "phi-header.edf",
        channels=small_channels(),
        patient="John Doe 12345678",
        recording="Startdate 01-JAN-1980 Hospital Ward 7",
        start_date="01.01.1980",
    )
    result = inspect_privacy(phi_header)
    assert result.status in {"fail", "manual_review"}
    assert not result.to_dict().get("findings") == []
    serialized = json.dumps(result.to_dict(), ensure_ascii=False)
    for secret in ("John", "12345678", "Hospital"):
        assert secret not in serialized
    with pytest.raises(EegDicomError) as exc:
        convert_edf_to_dicom(phi_header, staging_dir=tmp_path / "blocked")
    assert exc.value.code in {"PRIVACY_BLOCKED", "PRIVACY_MANUAL_REVIEW"}
    assert str(phi_header.parent) not in exc.value.message
    for secret in ("John", "12345678", "Hospital"):
        assert secret not in exc.value.message
    assert not (tmp_path / "blocked").exists()


def test_error_codes_and_ds_boundaries(tmp_path: Path) -> None:
    empty = tmp_path / "empty.edf"
    empty.write_bytes(b"")
    with pytest.raises(EegDicomError) as empty_exc:
        convert_edf_to_dicom(empty, staging_dir=tmp_path / "out-empty")
    assert empty_exc.value.code == "EMPTY_FILE"

    unsupported = tmp_path / "sample.fif"
    unsupported.write_bytes(b"not edf")
    with pytest.raises(EegDicomError) as fmt_exc:
        convert_edf_to_dicom(unsupported, staging_dir=tmp_path / "out-fmt")
    assert fmt_exc.value.code in {"UNSUPPORTED_FORMAT", "UNSUPPORTED_EPOCHED"}

    bad_unit = small_channels()
    bad_unit[0]["dimension"] = "mV"
    bad_unit_path = write_edf(tmp_path / "bad-unit.edf", channels=bad_unit)
    with pytest.raises(EegDicomError) as unit_exc:
        convert_edf_to_dicom(bad_unit_path, staging_dir=tmp_path / "out-unit")
    assert unit_exc.value.code == "UNSUPPORTED_UNIT"

    # DS vectors: positive/negative, non-zero baseline, small values, 16-char limit.
    cases = [
        (-32768, 32767, -123.4567, 789.1234),
        (-32768, 32767, -0.00123456789, 0.00987654321),
        (-1000, 1000, 0.003, 100.007),
        (-32768, 32767, -100.0, 100.0),
    ]
    for dmin, dmax, pmin, pmax in cases:
        sensitivity = (pmax - pmin) / (dmax - dmin)
        baseline = pmin - dmin * sensitivity
        assert len(ds_number(sensitivity)) <= 16
        assert len(ds_number(baseline)) <= 16

    # Direct writer rejects out-of-range samples instead of silently clipping.
    edf = read_edf_file(SYNTHETIC)
    edf.channels[0].digital = np.array([0, 40000] + [0] * 14, dtype=np.int64)
    with pytest.raises(EegDicomError) as unrep_exc:
        build_waveform_dataset(edf, source_sha256=edf.sha256, output_paths=None)
    assert unrep_exc.value.code == "UNREPRESENTABLE_SAMPLE"
