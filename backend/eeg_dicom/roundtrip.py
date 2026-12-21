"""Local and Orthanc WADO-RS round-trip validation against the source EDF."""

from __future__ import annotations

import hashlib
import io
import json
import math
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .converter import CONVERTER_VERSION, DS_TOLERANCE
from .decode import SC_SOP_CLASS_UID, WAVEFORM_SOP_CLASS_UID, decode_waveform
from .edf import read_edf_file
from .errors import EegDicomError


class RoundtripError(Exception):
    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.details:
            payload["details"] = self.details
        return payload


@dataclass
class RoundtripTolerance:
    absolute: float = 1e-4
    relative: float = 1e-6

    @classmethod
    def from_manifest(cls, manifest: dict[str, Any] | None) -> "RoundtripTolerance":
        if not isinstance(manifest, dict):
            return cls()
        derivation = manifest.get("derivation") or {}
        options = (derivation.get("converter") or {}).get("options") or {}
        recorded = options.get("ds_tolerance") if isinstance(options, dict) else None
        if isinstance(recorded, dict):
            absolute = recorded.get("absolute_uV", DS_TOLERANCE["absolute_uV"])
            relative = recorded.get("relative", DS_TOLERANCE["relative"])
            if isinstance(absolute, (int, float)) and isinstance(relative, (int, float)):
                return cls(float(absolute), float(relative))
        return cls(float(DS_TOLERANCE["absolute_uV"]), float(DS_TOLERANCE["relative"]))


def verify_roundtrip(
    source_edf: Path | str,
    waveform_source: Path | str | bytes,
    *,
    manifest: dict[str, Any] | None = None,
    tolerance: RoundtripTolerance | None = None,
) -> dict[str, Any]:
    """Decode one Waveform DICOM and compare every field with the source EDF."""
    tol = tolerance or RoundtripTolerance.from_manifest(manifest)
    try:
        edf = read_edf_file(source_edf)
    except EegDicomError as exc:
        raise RoundtripError("SOURCE_EDF_INVALID", f"無法讀取來源 EDF：{exc.code}") from exc
    try:
        decoded = decode_waveform(waveform_source)
    except EegDicomError as exc:
        raise RoundtripError("TARGET_DICOM_INVALID", f"無法解碼 Waveform DICOM：{exc.code}") from exc

    source_channels = edf.channels
    dicom_channels = decoded["channels"]
    if len(source_channels) != len(dicom_channels):
        raise RoundtripError(
            "CHANNEL_COUNT_MISMATCH",
            f"channel 數不符：EDF {len(source_channels)}，DICOM {len(dicom_channels)}",
            {"source": "edf_vs_dicom", "expected": len(source_channels), "actual": len(dicom_channels)},
        )
    for index, (source_ch, dicom_ch) in enumerate(zip(source_channels, dicom_channels)):
        expected_label = source_ch.label
        actual_label = dicom_ch["label"]
        if actual_label != expected_label:
            raise RoundtripError(
                "CHANNEL_LABEL_MISMATCH",
                f"channel {index} 名稱不符：EDF={expected_label!r}，DICOM={actual_label!r}",
                {"channel_index": index, "source": "edf_vs_dicom", "expected": expected_label, "actual": actual_label},
            )
    if not math.isclose(float(decoded["sampling_frequency"]), float(edf.sampling_frequency), rel_tol=1e-9, abs_tol=1e-9):
        raise RoundtripError(
            "SAMPLING_FREQUENCY_MISMATCH",
            f"sampling frequency 不符：EDF {edf.sampling_frequency}，DICOM {decoded['sampling_frequency']}",
            {"source": "edf_vs_dicom"},
        )
    if int(decoded["sample_count"]) != int(edf.n_samples):
        raise RoundtripError(
            "SAMPLE_COUNT_MISMATCH",
            f"sample count 不符：EDF {edf.n_samples}，DICOM {decoded['sample_count']}",
            {"source": "edf_vs_dicom"},
        )
    if not math.isclose(float(decoded["duration_sec"]), float(edf.duration_sec), rel_tol=1e-9, abs_tol=1e-9):
        raise RoundtripError(
            "DURATION_MISMATCH",
            f"錄製長度不符：EDF {edf.duration_sec}，DICOM {decoded['duration_sec']}",
            {"source": "edf_vs_dicom"},
        )

    source_digital = np.stack([np.asarray(ch.digital, dtype=np.int64) for ch in source_channels], axis=1)
    dicom_digital = np.asarray(decoded["digital"], dtype=np.int64)
    if source_digital.shape != dicom_digital.shape:
        raise RoundtripError(
            "SAMPLE_SHAPE_MISMATCH",
            f"樣本矩陣形狀不符：EDF {source_digital.shape}，DICOM {dicom_digital.shape}",
            {"source": "edf_vs_dicom"},
        )
    unequal = np.argwhere(source_digital != dicom_digital)
    if unequal.size > 0:
        sample_index, channel_index = (int(unequal[0][0]), int(unequal[0][1]))
        raise RoundtripError(
            "DIGITAL_SAMPLE_MISMATCH",
            f"digital sample 不符：channel {channel_index}、sample {sample_index}",
            {
                "channel_index": channel_index,
                "sample_index": sample_index,
                "source": "edf_vs_dicom",
                "expected": int(source_digital[sample_index, channel_index]),
                "actual": int(dicom_digital[sample_index, channel_index]),
            },
        )

    # Physical µV comparison uses the DICOM DS-decoded channel formula.
    dicom_physical = np.asarray(decoded["physical"], dtype=np.float64)
    max_abs_error = 0.0
    for index, source_ch in enumerate(source_channels):
        expected_physical = source_digital[:, index].astype(np.float64) * source_ch.sensitivity + source_ch.baseline
        actual_physical = dicom_physical[:, index]
        error = np.abs(actual_physical - expected_physical)
        allowed = np.maximum(
            tol.absolute,
            tol.relative * np.maximum(np.abs(actual_physical), np.abs(expected_physical)),
        )
        if not np.all(error <= allowed):
            bad_index = int(np.argmax(error - allowed))
            raise RoundtripError(
                "PHYSICAL_MAPPING_MISMATCH",
                f"physical µV 映射不符：channel {index}（sample {bad_index}）",
                {
                    "channel_index": index,
                    "sample_index": bad_index,
                    "source": "dicom_physical vs edf_physical",
                    "max_abs_error_uV": float(error[bad_index]),
                    "allowed_error_uV": float(allowed[bad_index]),
                },
            )
        if error.size:
            max_abs_error = max(max_abs_error, float(error.max()))

    source_annotations = edf.annotations
    dicom_annotations = decoded["annotations"]
    if len(source_annotations) != len(dicom_annotations):
        raise RoundtripError(
            "ANNOTATION_COUNT_MISMATCH",
            f"annotation 數量不符：EDF {len(source_annotations)}，DICOM {len(dicom_annotations)}",
            {"source": "edf_vs_dicom"},
        )
    for index, (expected, actual) in enumerate(zip(source_annotations, dicom_annotations)):
        if (
            int(expected.start_sample) != int(actual["start_sample"])
            or int(expected.duration_samples) != int(actual["duration_samples"])
            or str(expected.text) != str(actual["text"])
        ):
            raise RoundtripError(
                "ANNOTATION_MISMATCH",
                f"annotation #{index} 的 onset／duration／description 不一致",
                {"annotation_index": index, "source": "edf_vs_dicom"},
            )

    return {
        "digital_sample_error": 0,
        "channel_count": len(source_channels),
        "sample_count": int(edf.n_samples),
        "sampling_frequency": float(edf.sampling_frequency),
        "duration_sec": float(edf.duration_sec),
        "annotation_count": len(source_annotations),
        "physical_mapping_ok": True,
        "max_abs_physical_error_uV": max_abs_error,
        "ds_tolerance": {"absolute_uV": tol.absolute, "relative": tol.relative},
        "excluded_annotation_channels": list(edf.excluded_channels),
    }


def parse_content_type(header: str | None) -> tuple[str, dict[str, str]]:
    if not header:
        return "", {}
    parts: list[str] = []
    current = ""
    in_quotes = False
    for ch in header:
        if ch == '"':
            in_quotes = not in_quotes
            current += ch
        elif ch == ";" and not in_quotes:
            parts.append(current)
            current = ""
        else:
            current += ch
    parts.append(current)
    media_type = (parts[0] or "").strip().lower()
    params: dict[str, str] = {}
    for part in parts[1:]:
        if "=" not in part:
            continue
        key, value = part.split("=", 1)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] == '"':
            value = value[1:-1]
        params[key.strip().lower()] = value
    return media_type, params


def parse_multipart_related(content_type: str, body: bytes) -> list[bytes]:
    media_type, params = parse_content_type(content_type)
    if media_type == "application/dicom":
        if not body:
            raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "下載回應為空")
        return [body]
    if media_type != "multipart/related":
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", f"不支援的 WADO-RS Content-Type：{media_type or '未知'}")
    boundary = params.get("boundary")
    if not boundary:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart 回應缺少 boundary")
    delimiter = f"--{boundary}".encode("latin1")
    closing = f"--{boundary}--".encode("latin1")
    positions: list[int] = []
    start = 0
    while True:
        idx = body.find(delimiter, start)
        if idx == -1:
            break
        # Ensure delimiter at line start (allow preamble before first).
        if idx == 0 or body[idx - 2 : idx] == b"\r\n" or body[idx - 1 : idx] == b"\n":
            positions.append(idx)
        start = idx + len(delimiter)
    if not positions:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart 回應找不到 boundary")
    closing_index = body.find(closing)
    if closing_index == -1:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart 回應缺少結束 boundary（可能被截斷）")
    parts: list[bytes] = []
    for pos_index, pos in enumerate(positions):
        after = pos + len(delimiter)
        if body[after : after + 2] == b"--":
            break
        line_end = body.find(b"\n", after)
        if line_end == -1:
            raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart part 標頭被截斷")
        part_start = line_end + 1
        if body[part_start : part_start + 2] == b"\r\n":
            header_end = part_start
            body_start = part_start + 2
        elif body[part_start : part_start + 1] == b"\n":
            header_end = part_start
            body_start = part_start + 1
        else:
            crlf_end = body.find(b"\r\n\r\n", part_start)
            lf_end = body.find(b"\n\n", part_start)
            if crlf_end != -1 and (lf_end == -1 or crlf_end <= lf_end):
                header_end = crlf_end
                body_start = crlf_end + 4
            elif lf_end != -1:
                header_end = lf_end
                body_start = lf_end + 2
            else:
                raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart part 缺少標頭結尾")
        next_pos = positions[pos_index + 1] if pos_index + 1 < len(positions) else closing_index
        if next_pos <= body_start:
            raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart part 邊界無效")
        part_body_end = next_pos
        if body[part_body_end - 2 : part_body_end] == b"\r\n":
            part_body_end -= 2
        elif body[part_body_end - 1 : part_body_end] == b"\n":
            part_body_end -= 1
        headers_raw = body[part_start:header_end].decode("latin1", errors="replace")
        part_type = ""
        for line in headers_raw.splitlines():
            if line.lower().startswith("content-type:"):
                part_type = line.split(":", 1)[1].strip().lower()
        if part_type and not part_type.startswith("application/dicom") and not part_type.startswith("application/octet-stream"):
            continue
        if part_body_end <= body_start:
            continue
        parts.append(body[body_start:part_body_end])
    if not parts:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "multipart 回應中沒有 DICOM 資料")
    return parts


def _auth_header(username: str, password: str) -> str:
    import base64

    token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {token}"


def download_wado_instance(
    base_url: str,
    auth: str,
    *,
    study_instance_uid: str,
    series_instance_uid: str,
    sop_instance_uid: str,
    urlopen: Callable[..., Any] = urllib.request.urlopen,
) -> tuple[bytes, str]:
    url = (
        f"{base_url.rstrip('/')}/dicom-web/studies/{study_instance_uid}"
        f"/series/{series_instance_uid}/instances/{sop_instance_uid}"
    )
    request = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": auth,
            "Accept": 'multipart/related; type="application/dicom", application/dicom',
        },
    )
    try:
        with urlopen(request, timeout=30) as response:
            status = int(getattr(response, "status", 200))
            content_type = response.headers.get("Content-Type", "") if getattr(response, "headers", None) else ""
            body = response.read()
    except urllib.error.HTTPError as exc:
        raise RoundtripError("EXTRACTION_FAILED", f"Orthanc WADO-RS HTTP {exc.code}") from exc
    except urllib.error.URLError as exc:
        raise RoundtripError("ORTHANC_UNAVAILABLE", f"無法連線至 Orthanc：{exc.reason}") from exc
    if status < 200 or status >= 300:
        raise RoundtripError("EXTRACTION_FAILED", f"Orthanc WADO-RS HTTP {status}")
    parts = parse_multipart_related(content_type, body)
    if len(parts) != 1:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", f"預期 1 個 DICOM part，實際 {len(parts)}")
    return parts[0], content_type


def _require_dicom_identity(
    payload: bytes,
    *,
    source_label: str,
    expected_sop_uid: str | None = None,
    expected_sop_class: str | None = None,
    expected_study_uid: str | None = None,
    expected_series_uid: str | None = None,
) -> dict[str, str]:
    import pydicom

    try:
        ds = pydicom.dcmread(io.BytesIO(payload), stop_before_pixels=False, force=False)
    except Exception as exc:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", f"{source_label} 無法解析為 DICOM") from exc
    identity = {
        "sop_instance_uid": str(getattr(ds, "SOPInstanceUID", "") or ""),
        "sop_class_uid": str(getattr(ds, "SOPClassUID", "") or ""),
        "study_instance_uid": str(getattr(ds, "StudyInstanceUID", "") or ""),
        "series_instance_uid": str(getattr(ds, "SeriesInstanceUID", "") or ""),
    }
    checks = {
        "sop_instance_uid": expected_sop_uid,
        "sop_class_uid": expected_sop_class,
        "study_instance_uid": expected_study_uid,
        "series_instance_uid": expected_series_uid,
    }
    for key, expected in checks.items():
        if expected is not None and identity[key] != expected:
            raise RoundtripError(
                "UID_MISMATCH",
                f"{source_label} 的 {key} 與 manifest 不符",
                {"source": source_label, "field": key},
            )
    return identity


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def verify_local(
    service: Any,
    dataset_id: str,
    version: str,
    *,
    action: str = "demo",
) -> dict[str, Any]:
    from backend.governance import GovernanceError, load_manifest

    try:
        derived_read = service.read_for_use(dataset_id, version, action=action)
        manifest = load_manifest(service.workspace_root, dataset_id, version).manifest
    except GovernanceError as exc:
        raise RoundtripError(exc.code, exc.message) from exc
    derivation = manifest.get("derivation")
    if not isinstance(derivation, dict):
        raise RoundtripError("NOT_DERIVED_DATASET", "資料集沒有 derivation provenance，無法進行 Round-trip 比對")
    source = derivation["source"]
    source_id = source["dataset_id"]
    source_version = source["version"]
    source_path = source.get("path", source.get("relative_path"))
    try:
        service.read_for_use(source_id, source_version, action=action)
    except GovernanceError as exc:
        raise RoundtripError(exc.code, f"來源資料集 gate／checksum 驗證失敗：{exc.code}") from exc
    source_file = service.storage.safe_under(
        service.storage.raw_dir(source_id, source_version), source_path
    )
    if not source_file.is_file():
        raise RoundtripError("SOURCE_EDF_MISSING", "找不到來源 EDF raw 檔案")
    source_sha = _sha256_bytes(source_file.read_bytes())
    if source_sha != source["sha256"]:
        raise RoundtripError("PROVENANCE_MISMATCH", "來源 EDF SHA-256 與 manifest derivation 不符")

    raw_dir = service.storage.raw_dir(dataset_id, version)
    outputs = {item["role"]: item for item in derivation["outputs"]}
    entries = {item["path"]: item for item in manifest["entries"]}
    waveform_rel = outputs["waveform"].get("path", outputs["waveform"].get("relative_path"))
    preview_rel = outputs["preview"].get("path", outputs["preview"].get("relative_path"))
    waveform_path = service.storage.safe_under(raw_dir, waveform_rel)
    preview_path = service.storage.safe_under(raw_dir, preview_rel)
    waveform_bytes = waveform_path.read_bytes()
    preview_bytes = preview_path.read_bytes()
    for role, rel, payload in (
        ("waveform", waveform_rel, waveform_bytes),
        ("preview", preview_rel, preview_bytes),
    ):
        entry = entries.get(rel)
        if entry is None:
            raise RoundtripError("PROVENANCE_MISMATCH", f"manifest 缺少輸出 entry：{role}")
        if len(payload) != entry["size_bytes"] or _sha256_bytes(payload) != entry["source_sha256"]:
            raise RoundtripError("OUTPUT_HASH_MISMATCH", f"本地輸出 {role} hash 與 manifest 不符")
    waveform_identity = _require_dicom_identity(
        waveform_bytes,
        source_label="local_waveform",
        expected_sop_uid=outputs["waveform"]["sop_instance_uid"],
        expected_sop_class=WAVEFORM_SOP_CLASS_UID,
        expected_study_uid=outputs["waveform"]["study_instance_uid"],
        expected_series_uid=outputs["waveform"]["series_instance_uid"],
    )
    preview_identity = _require_dicom_identity(
        preview_bytes,
        source_label="local_preview",
        expected_sop_uid=outputs["preview"]["sop_instance_uid"],
        expected_sop_class=SC_SOP_CLASS_UID,
        expected_study_uid=outputs["preview"]["study_instance_uid"],
        expected_series_uid=outputs["preview"]["series_instance_uid"],
    )
    result = verify_roundtrip(source_file, waveform_bytes, manifest=manifest)
    return {
        "ok": True,
        "mode": "local",
        "dataset_id": dataset_id,
        "version": version,
        "source_dataset_id": source_id,
        "source_version": source_version,
        "source_path": source_path,
        "source_sha256": source_sha,
        "target_path": waveform_rel,
        "target_sha256": _sha256_bytes(waveform_bytes),
        "preview_path": preview_rel,
        "preview_sha256": _sha256_bytes(preview_bytes),
        "waveform_identity": waveform_identity,
        "preview_identity": preview_identity,
        "checked_files": len(derived_read.get("files", [])),
        **result,
    }


def verify_pacs(
    service: Any,
    dataset_id: str,
    version: str,
    *,
    orthanc_url: str | None = None,
    username: str | None = None,
    password: str | None = None,
    urlopen: Callable[..., Any] = urllib.request.urlopen,
    action: str = "demo",
) -> dict[str, Any]:
    from backend.governance import GovernanceError, load_manifest

    base_url = (
        orthanc_url
        or os.environ.get("MIA_DEMO_ORTHANC_URL")
        or f"http://127.0.0.1:{os.environ.get('ORTHANC_HTTP_PORT', '8042')}"
    ).rstrip("/")
    user = username or os.environ.get("ORTHANC_USERNAME", "orthanc")
    secret = password if password is not None else os.environ.get("ORTHANC_PASSWORD", "")
    if not secret:
        raise RoundtripError("ORTHANC_PASSWORD_REQUIRED", "缺少 ORTHANC_PASSWORD，無法執行 PACS Round-trip 驗證")
    auth = _auth_header(user, secret)
    try:
        manifest = load_manifest(service.workspace_root, dataset_id, version).manifest
    except GovernanceError as exc:
        raise RoundtripError(exc.code, exc.message) from exc
    derivation = manifest.get("derivation")
    if not isinstance(derivation, dict):
        raise RoundtripError("NOT_DERIVED_DATASET", "資料集沒有 derivation provenance")
    source = derivation["source"]
    source_id = source["dataset_id"]
    source_version = source["version"]
    source_path = source.get("path", source.get("relative_path"))
    try:
        service.read_for_use(source_id, source_version, action=action)
    except GovernanceError as exc:
        raise RoundtripError(exc.code, f"來源資料集 gate／checksum 驗證失敗：{exc.code}") from exc
    source_file = service.storage.safe_under(
        service.storage.raw_dir(source_id, source_version), source_path
    )
    if not source_file.is_file():
        raise RoundtripError("SOURCE_EDF_MISSING", "找不到來源 EDF raw 檔案")
    source_sha = _sha256_bytes(source_file.read_bytes())
    if source_sha != source["sha256"]:
        raise RoundtripError("PROVENANCE_MISMATCH", "來源 EDF SHA-256 與 manifest derivation 不符")
    entries = {item["path"]: item for item in manifest["entries"]}
    outputs = {item["role"]: item for item in derivation["outputs"]}
    downloaded: dict[str, bytes] = {}
    identities: dict[str, dict[str, str]] = {}
    for role, sop_class in (("waveform", WAVEFORM_SOP_CLASS_UID), ("preview", SC_SOP_CLASS_UID)):
        output = outputs[role]
        relative = output.get("path", output.get("relative_path"))
        entry = entries.get(relative)
        if entry is None:
            raise RoundtripError("PROVENANCE_MISMATCH", f"manifest 缺少輸出 entry：{role}")
        payload, _content_type = download_wado_instance(
            base_url,
            auth,
            study_instance_uid=output["study_instance_uid"],
            series_instance_uid=output["series_instance_uid"],
            sop_instance_uid=output["sop_instance_uid"],
            urlopen=urlopen,
        )
        if len(payload) != entry["size_bytes"] or _sha256_bytes(payload) != entry["source_sha256"]:
            raise RoundtripError(
                "DOWNLOAD_HASH_MISMATCH",
                f"PACS 下載的 {role} SHA-256／大小與 manifest 不符",
                {"source": "pacs_wado_rs", "role": role},
            )
        identity = _require_dicom_identity(
            payload,
            source_label=f"pacs_{role}",
            expected_sop_uid=output["sop_instance_uid"],
            expected_sop_class=sop_class,
            expected_study_uid=output["study_instance_uid"],
            expected_series_uid=output["series_instance_uid"],
        )
        downloaded[role] = payload
        identities[role] = identity
    # Verify SC preview frame count before decode comparison.
    import pydicom

    try:
        preview_ds = pydicom.dcmread(io.BytesIO(downloaded["preview"]), force=False)
    except Exception as exc:
        raise RoundtripError("EXTRACTION_INTEGRITY_ERROR", "PACS 下載的 SC 預覽無法解析") from exc
    frames = int(getattr(preview_ds, "NumberOfFrames", 1) or 1)
    if frames < 1 or str(getattr(preview_ds, "BurnedInAnnotation", "") or "").strip().upper() == "YES":
        raise RoundtripError("PREVIEW_INVALID", "SC 預覽 frame 數無效或標記 BurnedInAnnotation=YES")
    result = verify_roundtrip(source_file, downloaded["waveform"], manifest=manifest)
    return {
        "ok": True,
        "mode": "pacs",
        "dataset_id": dataset_id,
        "version": version,
        "source_dataset_id": source_id,
        "source_version": source_version,
        "source_path": source_path,
        "source_sha256": source_sha,
        "orthanc_url": base_url,
        "downloads": [
            {
                "role": "waveform",
                "path": outputs["waveform"].get("path", outputs["waveform"].get("relative_path")),
                "sha256": _sha256_bytes(downloaded["waveform"]),
                "sop_instance_uid": identities["waveform"]["sop_instance_uid"],
                "sop_class_uid": identities["waveform"]["sop_class_uid"],
            },
            {
                "role": "preview",
                "path": outputs["preview"].get("path", outputs["preview"].get("relative_path")),
                "sha256": _sha256_bytes(downloaded["preview"]),
                "sop_instance_uid": identities["preview"]["sop_instance_uid"],
                "sop_class_uid": identities["preview"]["sop_class_uid"],
                "frames": frames,
            },
        ],
        **result,
    }
