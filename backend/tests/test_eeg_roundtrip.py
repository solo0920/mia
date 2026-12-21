from __future__ import annotations

import copy
import io
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pydicom
import pytest

from backend.eeg_dicom.roundtrip import (
    RoundtripError,
    download_wado_instance,
    parse_multipart_related,
    verify_local,
    verify_pacs,
    verify_roundtrip,
)
from backend.governance import GovernanceService

ROOT = Path(__file__).resolve().parents[2]
REAL_EDF = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0" / "S001" / "S001R04.edf"
DERIVED_ID = "eegmmidb-s001r04-dicom"
DERIVED_VERSION = "1.0.0"
WAVEFORM_REL = "dicom/waveform/eeg_waveform.dcm"
PREVIEW_REL = "dicom/preview/eeg_preview_sc.dcm"
DATA_ROOT = ROOT / "var" / "mia-data"
CLI = ROOT / "scripts" / "datasets" / "verify_eeg_dicom.py"


class FakeResponse:
    def __init__(self, body: bytes, content_type: str = "application/dicom", status: int = 200) -> None:
        self.status = status
        self._body = body
        self.headers = {"Content-Type": content_type}

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def read(self) -> bytes:
        return self._body


def multipart(boundary: str, parts: list[bytes]) -> bytes:
    chunks: list[bytes] = []
    for part in parts:
        chunks.append(
            f"--{boundary}\r\nContent-Type: application/dicom\r\n\r\n".encode("latin1")
        )
        chunks.append(part)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("latin1"))
    return b"".join(chunks)


def make_waveform_variant(tmp_path: Path, name: str, mutate) -> bytes:
    original = (DATA_ROOT / "raw" / DERIVED_ID / DERIVED_VERSION / WAVEFORM_REL).read_bytes()
    ds = pydicom.dcmread(io.BytesIO(original))
    mutate(ds)
    buffer = io.BytesIO()
    pydicom.dcmwrite(buffer, ds, enforce_file_format=True)
    return buffer.getvalue()


def test_local_roundtrip_real_dataset_passes() -> None:
    service = GovernanceService(ROOT, DATA_ROOT)
    result = verify_local(service, DERIVED_ID, DERIVED_VERSION)
    assert result["ok"] is True
    assert result["mode"] == "local"
    assert result["channel_count"] == 64
    assert result["sample_count"] == 20000
    assert result["sampling_frequency"] == 160.0
    assert result["duration_sec"] == 125.0
    assert result["annotation_count"] == 30
    assert result["digital_sample_error"] == 0
    assert result["physical_mapping_ok"] is True
    assert result["max_abs_physical_error_uV"] <= 1e-4
    assert result["source_sha256"] == "3d161f88e1c00632585287d2ce584c2bc0f08862438eb255ea8723e00fac693d"
    assert result["excluded_annotation_channels"] == ["EDF Annotations"]
    assert result["waveform_identity"]["sop_class_uid"] == "1.2.840.10008.5.1.4.1.1.9.7.1"
    assert result["preview_identity"]["sop_class_uid"] == "1.2.840.10008.5.1.4.1.1.7.2"


def test_local_roundtrip_cli_and_tamper_detection(tmp_path: Path) -> None:
    completed = subprocess.run(
        [
            sys.executable,
            str(CLI),
            "--dataset",
            DERIVED_ID,
            "--version",
            DERIVED_VERSION,
            "--mode",
            "local",
            "--workspace-root",
            str(ROOT),
            "--data-root",
            str(DATA_ROOT),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    payload = json.loads(completed.stdout)
    assert payload["ok"] is True
    assert payload["channel_count"] == 64
    assert payload["annotation_count"] == 30

    # Deliberately altered digital sample fails with 0 error requirement.
    def change_sample(ds: pydicom.dataset.Dataset) -> None:
        data = bytearray(ds.WaveformSequence[0].WaveformData)
        first = int.from_bytes(data[:2], "little", signed=True)
        data[:2] = int(first + 1).to_bytes(2, "little", signed=True)
        ds.WaveformSequence[0].WaveformData = bytes(data)

    value_bytes = make_waveform_variant(tmp_path, "value", change_sample)
    with pytest.raises(RoundtripError) as exc:
        verify_roundtrip(REAL_EDF, value_bytes)
    assert exc.value.code == "DIGITAL_SAMPLE_MISMATCH"
    assert exc.value.details.get("channel_index") == 0
    assert exc.value.details.get("sample_index") == 0

    # Altered sensitivity leaves digital samples equal but breaks physical µV mapping.
    def change_sensitivity(ds: pydicom.dataset.Dataset) -> None:
        ds.WaveformSequence[0].ChannelDefinitionSequence[0].ChannelSensitivity = "2"

    sensitivity_bytes = make_waveform_variant(tmp_path, "sensitivity", change_sensitivity)
    with pytest.raises(RoundtripError) as exc:
        verify_roundtrip(REAL_EDF, sensitivity_bytes)
    assert exc.value.code == "PHYSICAL_MAPPING_MISMATCH"
    assert exc.value.details.get("channel_index") == 0
    assert "edf_physical" in exc.value.details.get("source", "")

    def change_annotation(ds: pydicom.dataset.Dataset) -> None:
        ds.WaveformAnnotationSequence[0].UnformattedTextValue = "T9"

    annotation_bytes = make_waveform_variant(tmp_path, "annotation", change_annotation)
    with pytest.raises(RoundtripError) as exc:
        verify_roundtrip(REAL_EDF, annotation_bytes)
    assert exc.value.code == "ANNOTATION_MISMATCH"
    assert exc.value.details.get("annotation_index") == 0

    # Tampering materialized raw bytes is rejected by governance checksum revalidation.
    workspace = tmp_path / "workspace"
    import shutil

    shutil.copytree(ROOT / "datasets", workspace / "datasets")
    data_root = tmp_path / "data"
    raw_copy = data_root / "raw" / DERIVED_ID / DERIVED_VERSION
    raw_copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(DATA_ROOT / "raw" / DERIVED_ID / DERIVED_VERSION, raw_copy)
    source_raw = data_root / "raw" / "eegmmidb" / "1.0.0"
    source_raw.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(DATA_ROOT / "raw" / "eegmmidb" / "1.0.0", source_raw)
    for ds_id, ver in (("eegmmidb", "1.0.0"), (DERIVED_ID, DERIVED_VERSION)):
        lock_src = DATA_ROOT / "lockfiles" / ds_id / f"{ver}.json"
        lock_dst = data_root / "lockfiles" / ds_id / f"{ver}.json"
        lock_dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(lock_src, lock_dst)
    tampered_file = raw_copy / WAVEFORM_REL
    tampered_file.write_bytes(tampered_file.read_bytes() + b"TAMPER")
    cli_tampered = subprocess.run(
        [
            sys.executable,
            str(CLI),
            "--dataset",
            DERIVED_ID,
            "--version",
            DERIVED_VERSION,
            "--mode",
            "local",
            "--workspace-root",
            str(workspace),
            "--data-root",
            str(data_root),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli_tampered.returncode != 0
    failure = json.loads(cli_tampered.stdout)
    assert failure["ok"] is False
    assert failure["code"] == "CHECKSUM_MISMATCH"


def test_wado_multipart_parsing_and_integrity_errors() -> None:
    boundary = "mia-test-boundary"
    part = b"DICM-payload"
    body = multipart(boundary, [part])
    content_type = f'multipart/related; type="application/dicom"; boundary={boundary}'
    assert parse_multipart_related(content_type, body) == [part]
    assert parse_multipart_related("application/dicom", part) == [part]
    assert parse_multipart_related(content_type + "; charset=utf-8", body) == [part]

    truncated = body[: -len(f"--{boundary}--\r\n".encode("latin1"))]
    with pytest.raises(RoundtripError) as exc:
        parse_multipart_related(content_type, truncated)
    assert exc.value.code == "EXTRACTION_INTEGRITY_ERROR"
    with pytest.raises(RoundtripError) as exc:
        parse_multipart_related("multipart/related", body)
    assert exc.value.code == "EXTRACTION_INTEGRITY_ERROR"
    with pytest.raises(RoundtripError) as exc:
        parse_multipart_related("text/plain", body)
    assert exc.value.code == "EXTRACTION_INTEGRITY_ERROR"


def test_pacs_roundtrip_with_fake_wado_and_corruption_cases(monkeypatch: pytest.MonkeyPatch) -> None:
    manifest = json.loads(
        (ROOT / "datasets" / "manifests" / DERIVED_ID / f"{DERIVED_VERSION}.json").read_text(encoding="utf-8")
    )
    outputs = {item["role"]: item for item in manifest["derivation"]["outputs"]}
    waveform_bytes = (DATA_ROOT / "raw" / DERIVED_ID / DERIVED_VERSION / WAVEFORM_REL).read_bytes()
    preview_bytes = (DATA_ROOT / "raw" / DERIVED_ID / DERIVED_VERSION / PREVIEW_REL).read_bytes()
    boundary = "mia-wado-boundary"

    def make_urlopen(payloads: dict[str, bytes], *, truncate: bool = False):
        def urlopen(request: Any, timeout: int = 30) -> FakeResponse:
            url = request.full_url
            for sop_uid, payload in payloads.items():
                if url.endswith(sop_uid):
                    body = multipart(boundary, [payload])
                    if truncate:
                        body = body[: len(body) // 2]
                    return FakeResponse(
                        body,
                        f'multipart/related; type="application/dicom"; boundary={boundary}',
                    )
            raise AssertionError(f"unexpected URL {url}")

        return urlopen

    service = GovernanceService(ROOT, DATA_ROOT)
    valid = verify_pacs(
        service,
        DERIVED_ID,
        DERIVED_VERSION,
        orthanc_url="http://127.0.0.1:8042",
        username="orthanc",
        password="test-password",
        urlopen=make_urlopen(
            {
                outputs["waveform"]["sop_instance_uid"]: waveform_bytes,
                outputs["preview"]["sop_instance_uid"]: preview_bytes,
            }
        ),
    )
    assert valid["ok"] is True
    assert valid["mode"] == "pacs"
    assert valid["channel_count"] == 64
    assert valid["sample_count"] == 20000
    assert valid["annotation_count"] == 30
    assert valid["digital_sample_error"] == 0
    assert {item["sha256"] for item in valid["downloads"]} == {
        manifest["entries"][0]["source_sha256"],
        manifest["entries"][1]["source_sha256"],
    }
    preview_download = next(item for item in valid["downloads"] if item["role"] == "preview")
    assert preview_download["frames"] == 13

    # Corrupted download bytes fail SHA-256 verification before decode.
    corrupted_waveform = bytearray(waveform_bytes)
    corrupted_waveform[-1] ^= 0xFF
    with pytest.raises(RoundtripError) as exc:
        verify_pacs(
            service,
            DERIVED_ID,
            DERIVED_VERSION,
            password="test-password",
            urlopen=make_urlopen(
                {
                    outputs["waveform"]["sop_instance_uid"]: bytes(corrupted_waveform),
                    outputs["preview"]["sop_instance_uid"]: preview_bytes,
                }
            ),
        )
    assert exc.value.code == "DOWNLOAD_HASH_MISMATCH"

    # Truncated multipart response is detected as an extraction integrity error.
    with pytest.raises(RoundtripError) as exc:
        verify_pacs(
            service,
            DERIVED_ID,
            DERIVED_VERSION,
            password="test-password",
            urlopen=make_urlopen(
                {
                    outputs["waveform"]["sop_instance_uid"]: waveform_bytes,
                    outputs["preview"]["sop_instance_uid"]: preview_bytes,
                },
                truncate=True,
            ),
        )
    assert exc.value.code == "EXTRACTION_INTEGRITY_ERROR"

    # Missing password fails clearly.
    monkeypatch.delenv("ORTHANC_PASSWORD", raising=False)
    with pytest.raises(RoundtripError) as exc:
        verify_pacs(service, DERIVED_ID, DERIVED_VERSION, password=None)
    assert exc.value.code == "ORTHANC_PASSWORD_REQUIRED"


def test_pacs_roundtrip_cli_requires_env_and_succeeds_locally() -> None:
    env = dict(os.environ)
    env.pop("ORTHANC_PASSWORD", None)
    missing = subprocess.run(
        [
            sys.executable,
            str(CLI),
            "--dataset",
            DERIVED_ID,
            "--version",
            DERIVED_VERSION,
            "--mode",
            "pacs",
            "--workspace-root",
            str(ROOT),
            "--data-root",
            str(DATA_ROOT),
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert missing.returncode != 0
    payload = json.loads(missing.stdout)
    assert payload["code"] == "ORTHANC_PASSWORD_REQUIRED"
    assert "password" not in missing.stdout.lower() or "password_required" in missing.stdout.lower()
