#!/usr/bin/env python3
"""Shared manifest-driven Orthanc helpers for seed / verify / cleanup scripts."""

from __future__ import annotations

import base64
import json
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from backend.governance import GovernanceError, GovernanceService, load_manifest
from backend.governance.checksum import sha256_bytes, sha256_file
from backend.governance.t0 import (
    PACS_DEMO_BASELINE,
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_SERIES_INSTANCE_UIDS,
    PACS_DEMO_SOP_INSTANCE_UIDS,
    PACS_DEMO_STUDY_INSTANCE_UIDS,
    PACS_DEMO_VERSION,
)


def auth_header(username: str, password: str) -> str:
    token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {token}"


def open_request(
    request: urllib.request.Request,
    urlopen: Callable[..., Any],
) -> tuple[int, bytes]:
    try:
        with urlopen(request, timeout=30) as response:
            status = int(getattr(response, "status", 200))
            body = response.read()
    except urllib.error.HTTPError as exc:
        raise GovernanceError(
            "ORTHANC_REQUEST_FAILED",
            f"Orthanc HTTP {exc.code}：{urllib.parse.urlparse(request.full_url).path}",
        ) from exc
    except urllib.error.URLError as exc:
        raise GovernanceError("ORTHANC_UNAVAILABLE", f"無法連線至 Orthanc：{exc.reason}") from exc
    if status < 200 or status >= 300:
        raise GovernanceError(
            "ORTHANC_REQUEST_FAILED",
            f"Orthanc HTTP {status}：{urllib.parse.urlparse(request.full_url).path}",
        )
    return status, body


def request_json(
    base_url: str,
    auth: str,
    method: str,
    path: str,
    *,
    urlopen: Callable[..., Any],
    payload: dict[str, Any] | None = None,
) -> Any:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Authorization": auth, "Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(f"{base_url}{path}", data=data, method=method, headers=headers)
    _status, body = open_request(request, urlopen)
    try:
        return json.loads(body.decode("utf-8")) if body.strip() else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GovernanceError("ORTHANC_RESPONSE_INVALID", f"Orthanc 回應不是有效 JSON：{path}") from exc


def find_instance_ids(
    base_url: str,
    auth: str,
    sop_instance_uid: str,
    *,
    urlopen: Callable[..., Any],
) -> list[str]:
    payload = {"Level": "Instance", "Query": {"SOPInstanceUID": sop_instance_uid}}
    result = request_json(base_url, auth, "POST", "/tools/find", urlopen=urlopen, payload=payload)
    if not isinstance(result, list) or not all(isinstance(item, str) for item in result):
        raise GovernanceError("ORTHANC_RESPONSE_INVALID", "Orthanc /tools/find 回應格式無效")
    return result


def download_instance(
    base_url: str,
    auth: str,
    orthanc_instance_id: str,
    *,
    urlopen: Callable[..., Any],
) -> bytes:
    encoded_id = urllib.parse.quote(orthanc_instance_id, safe="")
    request = urllib.request.Request(
        f"{base_url}/instances/{encoded_id}/file",
        method="GET",
        headers={"Authorization": auth, "Accept": "application/dicom"},
    )
    _status, body = open_request(request, urlopen)
    return body


def delete_instance(
    base_url: str,
    auth: str,
    orthanc_instance_id: str,
    *,
    urlopen: Callable[..., Any],
) -> None:
    encoded_id = urllib.parse.quote(orthanc_instance_id, safe="")
    request = urllib.request.Request(
        f"{base_url}/instances/{encoded_id}",
        method="DELETE",
        headers={"Authorization": auth, "Accept": "application/json"},
    )
    open_request(request, urlopen)


def statistics(
    base_url: str,
    auth: str,
    *,
    urlopen: Callable[..., Any],
) -> dict[str, int]:
    result = request_json(base_url, auth, "GET", "/statistics", urlopen=urlopen)
    if not isinstance(result, dict):
        raise GovernanceError("ORTHANC_RESPONSE_INVALID", "Orthanc /statistics 回應格式無效")
    counts: dict[str, int] = {}
    for key in ("CountStudies", "CountSeries", "CountInstances"):
        value = result.get(key)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise GovernanceError("ORTHANC_RESPONSE_INVALID", f"Orthanc /statistics 缺少有效 {key}")
        counts[key] = value
    return counts


def read_dicom_identity(path: Path) -> dict[str, str]:
    try:
        import pydicom
        from pydicom.errors import InvalidDicomError
    except Exception as exc:  # pragma: no cover
        raise GovernanceError("INVALID_DICOM", f"無法載入 pydicom：{type(exc).__name__}") from exc
    try:
        dataset = pydicom.dcmread(str(path), stop_before_pixels=True, force=False)
    except (InvalidDicomError, OSError, ValueError) as exc:
        raise GovernanceError("INVALID_DICOM", f"無法解析 DICOM：{path.name}") from exc
    identity = {
        "sop_instance_uid": str(getattr(dataset, "SOPInstanceUID", "") or "").strip(),
        "sop_class_uid": str(getattr(dataset, "SOPClassUID", "") or "").strip(),
        "study_instance_uid": str(getattr(dataset, "StudyInstanceUID", "") or "").strip(),
        "series_instance_uid": str(getattr(dataset, "SeriesInstanceUID", "") or "").strip(),
    }
    if not all(identity.values()):
        raise GovernanceError("INVALID_DICOM", "DICOM 缺少必要 UID")
    return identity


def dataset_identity(
    service: GovernanceService,
    dataset_id: str,
    version: str,
) -> dict[str, Any]:
    """Return expected study/series/SOP UID sets and file metadata for a dataset."""
    manifest = load_manifest(service.workspace_root, dataset_id, version).manifest
    derivation = manifest.get("derivation")
    files: list[dict[str, Any]] = []
    if isinstance(derivation, dict):
        for output in derivation["outputs"]:
            relative = output.get("path", output.get("relative_path"))
            files.append(
                {
                    "path": relative,
                    "role": output["role"],
                    "sop_instance_uid": output["sop_instance_uid"],
                    "sop_class_uid": output["sop_class_uid"],
                    "study_instance_uid": output["study_instance_uid"],
                    "series_instance_uid": output["series_instance_uid"],
                }
            )
    elif dataset_id == PACS_DEMO_DATASET_ID and version == PACS_DEMO_VERSION:
        for spec in PACS_DEMO_BASELINE:
            files.append(
                {
                    "path": spec.path,
                    "role": "dicom",
                    "sop_instance_uid": spec.sop_instance_uid,
                    "sop_class_uid": spec.sop_class_uid,
                    "study_instance_uid": spec.study_instance_uid,
                    "series_instance_uid": spec.series_instance_uid,
                }
            )
    else:
        raw_dir = service.storage.raw_dir(dataset_id, version)
        if not raw_dir.is_dir():
            raise GovernanceError(
                "NOT_MATERIALIZED",
                f"無法解析 {dataset_id}@{version} 的 DICOM 身分：資料尚未 materialize",
            )
        for entry in manifest["entries"]:
            relative = entry.get("path")
            if not isinstance(relative, str) or not relative.lower().endswith(".dcm"):
                continue
            raw_path = service.storage.safe_under(raw_dir, relative)
            if not raw_path.is_file():
                raise GovernanceError("MATERIALIZE_MISSING_FILE", f"找不到已 materialize 檔案：{relative}")
            identity = read_dicom_identity(raw_path)
            files.append({"path": relative, "role": "dicom", **identity})
    return {
        "dataset_id": dataset_id,
        "version": version,
        "files": files,
        "study_uids": {item["study_instance_uid"] for item in files},
        "series_uids": {item["series_instance_uid"] for item in files},
        "sop_uids": {item["sop_instance_uid"] for item in files},
        "counts": {
            "CountStudies": len({item["study_instance_uid"] for item in files}),
            "CountSeries": len({item["series_instance_uid"] for item in files}),
            "CountInstances": len({item["sop_instance_uid"] for item in files}),
        },
    }


def manifest_identity_if_known(
    service: GovernanceService,
    dataset_id: str,
    version: str,
) -> dict[str, Any] | None:
    """Best-effort identity for another managed dataset (used to allow coexistence)."""
    try:
        manifest = load_manifest(service.workspace_root, dataset_id, version).manifest
    except GovernanceError:
        return None
    if isinstance(manifest.get("derivation"), dict):
        try:
            return dataset_identity(service, dataset_id, version)
        except GovernanceError:
            return None
    if dataset_id == PACS_DEMO_DATASET_ID and version == PACS_DEMO_VERSION:
        try:
            return dataset_identity(service, dataset_id, version)
        except GovernanceError:
            return None
    return None


def list_manifest_datasets(workspace_root: Path) -> list[tuple[str, str]]:
    root = workspace_root / "datasets" / "manifests"
    items: list[tuple[str, str]] = []
    if not root.is_dir():
        return items
    for dataset_dir in sorted(root.iterdir()):
        if not dataset_dir.is_dir() or dataset_dir.is_symlink():
            continue
        for manifest_file in sorted(dataset_dir.glob("*.json")):
            if manifest_file.is_symlink() or not manifest_file.is_file():
                continue
            items.append((dataset_dir.name, manifest_file.stem))
    return items
