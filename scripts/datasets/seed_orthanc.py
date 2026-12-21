#!/usr/bin/env python3
"""Manifest-driven, idempotent governance-gated Orthanc seed.

Supports ``t0-pacs-demo@1.0.0`` with its frozen baseline contract as well as
derived EEG-DICOM datasets. Existing instances are skipped only when their
downloaded bytes match the manifest hash; missing files are imported through
``import_orthanc.import_file`` (governance gate + Privacy Inspection + REST
``/instances``). STOW-RS is never used.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DATASETS = Path(__file__).resolve().parent
for entry in (ROOT, SCRIPTS_DATASETS):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from backend.governance import GovernanceError, GovernanceService  # noqa: E402
from backend.governance.checksum import sha256_bytes  # noqa: E402
from backend.governance.privacy import OcrEngine  # noqa: E402
from backend.governance.t0 import (  # noqa: E402
    PACS_DEMO_BY_PATH,
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_INSTANCE_COUNT,
    PACS_DEMO_PATHS,
    PACS_DEMO_SERIES_COUNT,
    PACS_DEMO_SERIES_INSTANCE_UIDS,
    PACS_DEMO_SOP_INSTANCE_UIDS,
    PACS_DEMO_STUDY_COUNT,
    PACS_DEMO_STUDY_INSTANCE_UIDS,
    PACS_DEMO_VERSION,
)
from import_orthanc import import_file  # noqa: E402
from orthanc_support import (  # noqa: E402
    auth_header,
    dataset_identity,
    delete_instance,
    download_instance,
    find_instance_ids,
    list_manifest_datasets,
    manifest_identity_if_known,
    open_request,
    read_dicom_identity,
    request_json,
    statistics as orthanc_statistics,
)

# Backwards-compatible private helper aliases.
_auth_header = auth_header
_open = open_request
_request_json = request_json
_find_instance_ids = find_instance_ids
_download_instance = download_instance
_statistics = orthanc_statistics


def _read_dicom_identity(path: Path) -> dict[str, str]:
    return read_dicom_identity(path)


def _prepare_files(
    service: GovernanceService,
    dataset_id: str,
    version: str,
) -> tuple[list[dict[str, Any]], dict[str, int], dict[str, Any]]:
    raw_dir = service.storage.raw_dir(dataset_id, version)
    lockfile = service.storage.lockfile_path(dataset_id, version)
    if raw_dir.is_dir() and lockfile.is_file():
        pass
    elif not raw_dir.exists() and not lockfile.exists():
        service.materialize(dataset_id, version)
    else:
        raise GovernanceError(
            "PARTIAL_MATERIALIZATION",
            "資料集 raw 與 lockfile 狀態不一致；請先清理後重試",
        )
    read = service.read_for_use(dataset_id, version, action="demo")
    entries = read.get("files") or []
    identity = dataset_identity(service, dataset_id, version)
    identity_by_path = {item["path"]: item for item in identity["files"]}

    if dataset_id == PACS_DEMO_DATASET_ID and version == PACS_DEMO_VERSION:
        if tuple(item.get("path") for item in entries) != PACS_DEMO_PATHS:
            raise GovernanceError(
                "SEED_BASELINE_MISMATCH",
                "materialized 檔案清單與 t0-pacs-demo baseline 不一致",
            )
        if len(entries) != PACS_DEMO_INSTANCE_COUNT:
            raise GovernanceError(
                "SEED_BASELINE_MISMATCH",
                f"materialized 檔案數預期 {PACS_DEMO_INSTANCE_COUNT}，實際 {len(entries)}",
            )
        files: list[dict[str, Any]] = []
        for item in entries:
            relative = item["path"]
            spec = PACS_DEMO_BY_PATH[relative]
            raw_path = raw_dir / relative
            dicom_identity = read_dicom_identity(raw_path)
            if (
                dicom_identity["sop_instance_uid"] != spec.sop_instance_uid
                or dicom_identity["study_instance_uid"] != spec.study_instance_uid
                or dicom_identity["series_instance_uid"] != spec.series_instance_uid
            ):
                raise GovernanceError(
                    "SEED_BASELINE_MISMATCH",
                    f"DICOM UID 與 baseline 不一致：{relative}",
                )
            files.append(
                {
                    "path": relative,
                    "raw_path": raw_path,
                    "sha256": item["sha256"],
                    "sop_instance_uid": dicom_identity["sop_instance_uid"],
                    "sop_class_uid": dicom_identity["sop_class_uid"],
                    "study_instance_uid": dicom_identity["study_instance_uid"],
                    "series_instance_uid": dicom_identity["series_instance_uid"],
                    "role": "dicom",
                }
            )
        expected_studies = {item["study_instance_uid"] for item in files}
        expected_series = {item["series_instance_uid"] for item in files}
        expected_sops = [item["sop_instance_uid"] for item in files]
        if (
            expected_studies != set(PACS_DEMO_STUDY_INSTANCE_UIDS)
            or expected_series != set(PACS_DEMO_SERIES_INSTANCE_UIDS)
            or tuple(expected_sops) != PACS_DEMO_SOP_INSTANCE_UIDS
        ):
            raise GovernanceError("SEED_BASELINE_MISMATCH", "DICOM UID 清單與 baseline 不一致")
        expected_counts = {
            "CountStudies": len(expected_studies),
            "CountSeries": len(expected_series),
            "CountInstances": len(files),
        }
        if expected_counts != {
            "CountStudies": PACS_DEMO_STUDY_COUNT,
            "CountSeries": PACS_DEMO_SERIES_COUNT,
            "CountInstances": PACS_DEMO_INSTANCE_COUNT,
        }:
            raise GovernanceError(
                "SEED_BASELINE_MISMATCH",
                f"baseline 計數不一致：{expected_counts}",
            )
        return files, expected_counts, identity

    # Generic manifest-driven dataset (including derived EEG-DICOM).
    entry_paths = [item["path"] for item in entries]
    expected_paths = [item["path"] for item in identity["files"]]
    if set(entry_paths) != set(expected_paths) or len(entry_paths) != len(expected_paths):
        raise GovernanceError(
            "SEED_BASELINE_MISMATCH",
            "materialized 檔案清單與 manifest 預期輸出不一致",
        )
    files = []
    for item in entries:
        relative = item["path"]
        expected = identity_by_path[relative]
        raw_path = raw_dir / relative
        dicom_identity = read_dicom_identity(raw_path)
        if (
            dicom_identity["sop_instance_uid"] != expected["sop_instance_uid"]
            or dicom_identity["sop_class_uid"] != expected["sop_class_uid"]
            or dicom_identity["study_instance_uid"] != expected["study_instance_uid"]
            or dicom_identity["series_instance_uid"] != expected["series_instance_uid"]
        ):
            raise GovernanceError(
                "SEED_BASELINE_MISMATCH",
                f"DICOM UID／SOP Class 與 manifest 不一致：{relative}",
            )
        files.append(
            {
                "path": relative,
                "raw_path": raw_path,
                "sha256": item["sha256"],
                "sop_instance_uid": dicom_identity["sop_instance_uid"],
                "sop_class_uid": dicom_identity["sop_class_uid"],
                "study_instance_uid": dicom_identity["study_instance_uid"],
                "series_instance_uid": dicom_identity["series_instance_uid"],
                "role": expected.get("role", "dicom"),
            }
        )
    expected_counts = {
        "CountStudies": len({item["study_instance_uid"] for item in files}),
        "CountSeries": len({item["series_instance_uid"] for item in files}),
        "CountInstances": len(files),
    }
    return files, expected_counts, identity


def _verify_global_counts(
    service: GovernanceService,
    base_url: str,
    auth: str,
    *,
    target_dataset_id: str,
    target_version: str,
    target_identity: dict[str, Any],
    target_counts: dict[str, int],
    urlopen: Callable[..., Any],
) -> dict[str, int]:
    counts = _statistics(base_url, auth, urlopen=urlopen)
    if counts == target_counts:
        return counts
    union_studies = set(target_identity["study_uids"])
    union_series = set(target_identity["series_uids"])
    union_sops = set(target_identity["sop_uids"])
    for other_id, other_version in list_manifest_datasets(service.workspace_root):
        if (other_id, other_version) == (target_dataset_id, target_version):
            continue
        other = manifest_identity_if_known(service, other_id, other_version)
        if not other:
            continue
        present = True
        for sop in sorted(other["sop_uids"]):
            if len(_find_instance_ids(base_url, auth, sop, urlopen=urlopen)) != 1:
                present = False
                break
        if present:
            union_studies |= set(other["study_uids"])
            union_series |= set(other["series_uids"])
            union_sops |= set(other["sop_uids"])
    expected = {
        "CountStudies": len(union_studies),
        "CountSeries": len(union_series),
        "CountInstances": len(union_sops),
    }
    if counts != expected:
        raise GovernanceError(
            "ORTHANC_COUNT_MISMATCH",
            f"Orthanc 計數與 baseline 不符：預期 {expected}，實際 {counts}",
        )
    return counts


def seed_orthanc(
    service: GovernanceService,
    *,
    dataset_id: str = PACS_DEMO_DATASET_ID,
    version: str = PACS_DEMO_VERSION,
    orthanc_url: str = "http://127.0.0.1:8042",
    username: str = "orthanc",
    password: str = "",
    urlopen: Callable[..., Any] = urllib.request.urlopen,
    ocr_engine: OcrEngine | None = None,
) -> dict[str, Any]:
    if not password:
        raise GovernanceError("ORTHANC_PASSWORD_REQUIRED", "需要設定 ORTHANC_PASSWORD")
    base_url = orthanc_url.rstrip("/")
    if not base_url:
        raise GovernanceError("ORTHANC_URL_REQUIRED", "需要設定 Orthanc URL")
    if base_url.endswith("/dicom-web"):
        raise GovernanceError("STOW_DISABLED", "seed 不使用 DICOMweb STOW 端點")
    auth = _auth_header(username, password)

    files, expected_counts, target_identity = _prepare_files(service, dataset_id, version)

    to_import: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    for item in files:
        instance_ids = _find_instance_ids(
            base_url,
            auth,
            item["sop_instance_uid"],
            urlopen=urlopen,
        )
        if len(instance_ids) > 1:
            raise GovernanceError(
                "ORTHANC_UID_CONFLICT",
                f"SOPInstanceUID 在 Orthanc 中存在多個 Instance：{item['sop_instance_uid']}",
            )
        if instance_ids:
            downloaded = _download_instance(base_url, auth, instance_ids[0], urlopen=urlopen)
            if sha256_bytes(downloaded) != item["sha256"]:
                raise GovernanceError(
                    "ORTHANC_CONTENT_CONFLICT",
                    "SOPInstanceUID 已存在但內容 SHA-256 不同，未覆蓋既有的 Instance："
                    f"{item['sop_instance_uid']}",
                )
            skipped.append(
                {
                    "path": item["path"],
                    "sop_instance_uid": item["sop_instance_uid"],
                    "orthanc_instance_id": instance_ids[0],
                }
            )
        else:
            to_import.append(item)

    imported: list[dict[str, Any]] = []
    for item in to_import:
        try:
            result = import_file(
                service,
                dataset_id,
                version,
                item["path"],
                orthanc_url=base_url,
                username=username,
                password=password,
                ocr_engine=ocr_engine,
                urlopen=urlopen,
            )
        except Exception as exc:
            service.audit.record(
                "orthanc_seed_failed",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "relative_path": item["path"],
                    "sop_instance_uid": item["sop_instance_uid"],
                    "error_code": exc.code if isinstance(exc, GovernanceError) else type(exc).__name__,
                    "imported_before_failure": len(imported),
                },
            )
            raise
        if result.get("sop_instance_uid") != item["sop_instance_uid"]:
            raise GovernanceError(
                "ORTHANC_IMPORT_MISMATCH",
                f"匯入回傳的 SOPInstanceUID 與 manifest 不一致：{item['path']}",
            )
        imported.append(
            {
                "path": item["path"],
                "sop_instance_uid": item["sop_instance_uid"],
                "orthanc_instance_id": result.get("orthanc_instance_id"),
            }
        )

    for item in files:
        instance_ids = _find_instance_ids(
            base_url,
            auth,
            item["sop_instance_uid"],
            urlopen=urlopen,
        )
        if len(instance_ids) != 1:
            raise GovernanceError(
                "ORTHANC_COUNT_MISMATCH",
                f"SOPInstanceUID 在 Orthanc 中的數量不是 1：{item['sop_instance_uid']}",
            )

    counts = _verify_global_counts(
        service,
        base_url,
        auth,
        target_dataset_id=dataset_id,
        target_version=version,
        target_identity=target_identity,
        target_counts=expected_counts,
        urlopen=urlopen,
    )

    return {
        "ok": True,
        "dataset_id": dataset_id,
        "version": version,
        "orthanc_url": base_url,
        "imported": len(imported),
        "skipped": len(skipped),
        "study_count": counts["CountStudies"],
        "series_count": counts["CountSeries"],
        "instance_count": counts["CountInstances"],
        "dataset_study_count": expected_counts["CountStudies"],
        "dataset_series_count": expected_counts["CountSeries"],
        "dataset_instance_count": expected_counts["CountInstances"],
        "imported_paths": [item["path"] for item in imported],
        "skipped_paths": [item["path"] for item in skipped],
    }


def cleanup_orthanc(
    service: GovernanceService,
    dataset_id: str,
    version: str,
    *,
    orthanc_url: str = "http://127.0.0.1:8042",
    username: str = "orthanc",
    password: str = "",
    urlopen: Callable[..., Any] = urllib.request.urlopen,
) -> dict[str, Any]:
    """Remove only instances listed by the target manifest, preserving audit and other datasets."""
    if not password:
        raise GovernanceError("ORTHANC_PASSWORD_REQUIRED", "需要設定 ORTHANC_PASSWORD")
    base_url = orthanc_url.rstrip("/")
    if not base_url:
        raise GovernanceError("ORTHANC_URL_REQUIRED", "需要設定 Orthanc URL")
    if base_url.endswith("/dicom-web"):
        raise GovernanceError("STOW_DISABLED", "cleanup 不使用 DICOMweb STOW 端點")
    auth = _auth_header(username, password)
    identity = dataset_identity(service, dataset_id, version)
    deleted: list[dict[str, str]] = []
    missing: list[str] = []
    for sop in sorted(identity["sop_uids"]):
        instance_ids = _find_instance_ids(base_url, auth, sop, urlopen=urlopen)
        if not instance_ids:
            missing.append(sop)
            continue
        for instance_id in instance_ids:
            delete_instance(base_url, auth, instance_id, urlopen=urlopen)
            deleted.append({"sop_instance_uid": sop, "orthanc_instance_id": instance_id})
    remaining: list[str] = []
    for sop in sorted(identity["sop_uids"]):
        if _find_instance_ids(base_url, auth, sop, urlopen=urlopen):
            remaining.append(sop)
    if remaining:
        raise GovernanceError(
            "ORTHANC_CLEANUP_INCOMPLETE",
            f"cleanup 後仍有 {len(remaining)} 個目標 SOPInstanceUID 存在",
        )
    service.audit.record(
        "orthanc_cleanup_completed",
        {
            "dataset_id": dataset_id,
            "version": version,
            "deleted_count": len(deleted),
            "deleted_sop_instance_uids": [item["sop_instance_uid"] for item in deleted],
            "already_absent_count": len(missing),
            "audit_preserved": True,
        },
    )
    return {
        "ok": True,
        "dataset_id": dataset_id,
        "version": version,
        "orthanc_url": base_url,
        "deleted_count": len(deleted),
        "deleted_sop_instance_uids": [item["sop_instance_uid"] for item in deleted],
        "already_absent_sop_instance_uids": missing,
        "deleted": deleted,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="冪等 seed manifest-driven 資料集到本機 Demo Orthanc")
    parser.add_argument("--dataset-id", default=PACS_DEMO_DATASET_ID)
    parser.add_argument("--version", default=PACS_DEMO_VERSION)
    parser.add_argument(
        "--orthanc-url",
        default=os.environ.get("MIA_DEMO_ORTHANC_URL", "http://127.0.0.1:8042"),
    )
    parser.add_argument("--username", default=os.environ.get("ORTHANC_USERNAME", "orthanc"))
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    parser.add_argument("--cleanup", action="store_true", help="只移除指定資料集 manifest 所列 instances")
    args = parser.parse_args(argv)
    password = os.environ.get("ORTHANC_PASSWORD", "")
    service = GovernanceService(args.workspace_root, args.data_root)
    try:
        if args.cleanup:
            result = cleanup_orthanc(
                service,
                args.dataset_id,
                args.version,
                orthanc_url=args.orthanc_url,
                username=args.username,
                password=password,
            )
        else:
            result = seed_orthanc(
                service,
                dataset_id=args.dataset_id,
                version=args.version,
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
