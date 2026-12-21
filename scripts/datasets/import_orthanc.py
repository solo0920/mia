#!/usr/bin/env python3
"""Import one approved DICOM file into the local MIA Demo Orthanc.

The script never talks to STOW-RS. It first runs the backend governance gate
and DICOM Privacy Inspection (including blocking manual_review until a manual
review record exists), then uploads to the local authenticated Orthanc REST
``/instances`` endpoint.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.governance import GovernanceError, GovernanceService, load_manifest  # noqa: E402
from backend.governance.privacy import OcrEngine  # noqa: E402


def _extract_dicom_identity(file_bytes: bytes) -> dict[str, str]:
    try:
        import pydicom
    except Exception as exc:  # pragma: no cover - pydicom is required by privacy inspection
        raise GovernanceError("INVALID_DICOM", f"無法載入 pydicom：{type(exc).__name__}") from exc
    try:
        dataset = pydicom.dcmread(io.BytesIO(file_bytes), stop_before_pixels=True, force=False)
    except Exception as exc:
        raise GovernanceError("INVALID_DICOM", f"無法解析 SOPInstanceUID：{type(exc).__name__}") from exc
    sop_instance_uid = str(getattr(dataset, "SOPInstanceUID", "") or "").strip()
    if not sop_instance_uid:
        raise GovernanceError("INVALID_DICOM", "DICOM 缺少 SOPInstanceUID")
    return {
        "sop_instance_uid": sop_instance_uid,
        "sop_class_uid": str(getattr(dataset, "SOPClassUID", "") or "").strip(),
        "study_instance_uid": str(getattr(dataset, "StudyInstanceUID", "") or "").strip(),
        "series_instance_uid": str(getattr(dataset, "SeriesInstanceUID", "") or "").strip(),
    }


def _extract_sop_instance_uid(file_bytes: bytes) -> str:
    return _extract_dicom_identity(file_bytes)["sop_instance_uid"]


def _derivation_provenance(
    service: GovernanceService,
    dataset_id: str,
    version: str,
    relative_path: str,
) -> dict[str, Any]:
    try:
        manifest = load_manifest(service.workspace_root, dataset_id, version).manifest
    except GovernanceError:
        return {}
    derivation = manifest.get("derivation")
    if not isinstance(derivation, dict):
        return {}
    source = derivation.get("source") or {}
    converter = derivation.get("converter") or {}
    output_role = None
    output_uid = None
    for output in derivation.get("outputs", []):
        if isinstance(output, dict) and output.get("path", output.get("relative_path")) == relative_path:
            output_role = output.get("role")
            output_uid = output.get("sop_instance_uid")
            break
    return {
        "provenance": {
            "source_dataset_id": source.get("dataset_id"),
            "source_version": source.get("version"),
            "source_path": source.get("path", source.get("relative_path")),
            "source_sha256": source.get("sha256"),
            "source_license_id": source.get("license_id"),
            "converter_name": converter.get("name"),
            "converter_version": converter.get("version"),
            "output_role": output_role,
            "output_sop_instance_uid": output_uid,
            "uid_namespace": (derivation.get("uid_derivation") or {}).get("namespace"),
        }
    }


def import_file(
    service: GovernanceService,
    dataset_id: str,
    version: str,
    relative_path: str,
    *,
    orthanc_url: str = "http://127.0.0.1:8042",
    username: str = "orthanc",
    password: str,
    ocr_engine: OcrEngine | None = None,
    urlopen: Callable[..., Any] = urllib.request.urlopen,
) -> dict[str, Any]:
    if not password:
        raise GovernanceError("ORTHANC_PASSWORD_REQUIRED", "需要設定 ORTHANC_PASSWORD")
    verification = service.verify_dicom_import(
        dataset_id,
        version,
        relative_path,
        action="demo",
        ocr_engine=ocr_engine,
    )
    raw = service.storage.raw_dir(dataset_id, version)
    path = service.storage.safe_under(raw, relative_path)
    file_bytes = path.read_bytes()
    identity = _extract_dicom_identity(file_bytes)
    sop_instance_uid = identity["sop_instance_uid"]
    provenance_fields = _derivation_provenance(service, dataset_id, version, relative_path)
    base_url = orthanc_url.rstrip("/")
    if base_url.endswith("/dicom-web"):
        raise GovernanceError("STOW_DISABLED", "匯入腳本不得使用 DICOMweb STOW 端點")
    endpoint = f"{base_url}/instances"
    auth = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    request = urllib.request.Request(
        endpoint,
        data=file_bytes,
        method="POST",
        headers={
            "Authorization": f"Basic {auth}",
            "Content-Type": "application/dicom",
            "Accept": "application/json",
        },
    )
    try:
        with urlopen(request, timeout=30) as response:
            body = response.read().decode("utf-8", errors="replace")
            status = int(getattr(response, "status", 200))
    except urllib.error.HTTPError as exc:
        service.audit.record(
            "orthanc_import_failed",
            {
                "dataset_id": dataset_id,
                "version": version,
                "relative_path": relative_path,
                "file_sha256": verification["file_sha256"],
                "sop_instance_uid": sop_instance_uid,
                "sop_class_uid": identity["sop_class_uid"],
                "manifest_sha256": verification["manifest_sha256"],
                "approval_sha256": verification["approval_sha256"],
                "http_status": exc.code,
                **provenance_fields,
            },
        )
        raise GovernanceError("ORTHANC_IMPORT_FAILED", f"Orthanc 匯入失敗：HTTP {exc.code}") from exc
    except urllib.error.URLError as exc:
        service.audit.record(
            "orthanc_import_failed",
            {
                "dataset_id": dataset_id,
                "version": version,
                "relative_path": relative_path,
                "file_sha256": verification["file_sha256"],
                "sop_instance_uid": sop_instance_uid,
                "sop_class_uid": identity["sop_class_uid"],
                "manifest_sha256": verification["manifest_sha256"],
                "approval_sha256": verification["approval_sha256"],
                "error": type(exc).__name__,
                **provenance_fields,
            },
        )
        raise GovernanceError("ORTHANC_IMPORT_FAILED", f"無法連線至 Orthanc：{exc.reason}") from exc
    try:
        parsed = json.loads(body) if body.strip() else {}
    except json.JSONDecodeError:
        parsed = {}
    orthanc_id = parsed.get("ID") if isinstance(parsed, dict) else None
    service.audit.record(
        "orthanc_import_completed",
        {
            "dataset_id": dataset_id,
            "version": version,
            "relative_path": relative_path,
            "file_sha256": verification["file_sha256"],
            "sop_instance_uid": sop_instance_uid,
            "sop_class_uid": identity["sop_class_uid"],
            "study_instance_uid": identity["study_instance_uid"],
            "series_instance_uid": identity["series_instance_uid"],
            "manifest_sha256": verification["manifest_sha256"],
            "approval_sha256": verification["approval_sha256"],
            "privacy_status": verification["status"],
            "orthanc_instance_id": orthanc_id,
            "http_status": status,
            **provenance_fields,
        },
    )
    return {
        "ok": True,
        "dataset_id": dataset_id,
        "version": version,
        "relative_path": relative_path,
        "file_sha256": verification["file_sha256"],
        "sop_instance_uid": sop_instance_uid,
        "sop_class_uid": identity["sop_class_uid"],
        "privacy_status": verification["status"],
        "orthanc_instance_id": orthanc_id,
        "http_status": status,
        "privacy_notice": verification["privacy_notice"],
        **provenance_fields,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Gate + Privacy Inspection 後匯入本機 Demo Orthanc")
    parser.add_argument("dataset_id")
    parser.add_argument("--version", required=True)
    parser.add_argument("--path", required=True, help="manifest 內的相對路徑")
    parser.add_argument(
        "--orthanc-url",
        default=os.environ.get("MIA_DEMO_ORTHANC_URL", "http://127.0.0.1:8042"),
    )
    parser.add_argument("--username", default=os.environ.get("ORTHANC_USERNAME", "orthanc"))
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    args = parser.parse_args(argv)
    password = os.environ.get("ORTHANC_PASSWORD", "")
    service = GovernanceService(args.workspace_root, args.data_root)
    try:
        result = import_file(
            service,
            args.dataset_id,
            args.version,
            args.path,
            orthanc_url=args.orthanc_url,
            username=args.username,
            password=password,
        )
    except GovernanceError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
