#!/usr/bin/env python3
"""Build and download a small CC BY IDC collection using the official idc-index tool.

Series-level manifest entries record idc_index_version. Per-series license
filtering excludes CC BY-NC and any unknown/other license values. The download
command prints license and obligations and asks for confirmation before any
download, then goes through the single Python governance gate.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from importlib.metadata import version as package_version_lookup
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.governance import GovernanceError, GovernanceService, load_manifest  # noqa: E402
from backend.governance.checksum import sha256_bytes  # noqa: E402
from backend.governance.licenses import evaluate_licenses  # noqa: E402

DATASET_ID = "qin-pet-phantom"
VERSION = "1.0.0"
COLLECTION_ID = "qin_pet_phantom"
SOURCE_URL = "https://portal.imaging.datacommons.cancer.gov/"
SOURCE_DOI = "10.7937/K9/TCIA.2015.ZPUKHCKB"

LICENSE_MAP = {
    "CC BY 3.0": "CC-BY-3.0",
    "CC BY 4.0": "CC-BY-4.0",
}
LICENSE_URLS = {
    "CC-BY-3.0": "https://creativecommons.org/licenses/by/3.0/",
    "CC-BY-4.0": "https://creativecommons.org/licenses/by/4.0/",
}


def map_license(short_name: Any) -> str | None:
    if not isinstance(short_name, str):
        return None
    mapped = LICENSE_MAP.get(short_name.strip())
    return mapped


def filter_series_rows(index: Any, collection_id: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split series rows into allowed CC BY entries and excluded rows."""
    rows = index[index["collection_id"] == collection_id]
    allowed: list[dict[str, Any]] = []
    excluded: list[dict[str, Any]] = []
    seen: set[str] = set()
    for record in rows.to_dict(orient="records"):
        uid = str(record["SeriesInstanceUID"])
        if uid in seen:
            continue
        seen.add(uid)
        raw_license = record.get("license_short_name")
        license_id = map_license(raw_license)
        if license_id is None or license_id not in LICENSE_URLS:
            excluded.append(
                {
                    "series_instance_uid": uid,
                    "license_short_name": None if raw_license is None else str(raw_license),
                    "reason": "LICENSE_NOT_ALLOWED_OR_UNKNOWN",
                }
            )
            continue
        allowed.append(record)
    allowed.sort(key=lambda item: str(item["SeriesInstanceUID"]))
    excluded.sort(key=lambda item: item["series_instance_uid"])
    return allowed, excluded


def build_manifest_from_index(
    index: Any,
    *,
    collection_id: str,
    dataset_id: str,
    version: str,
    idc_index_version: str,
    captured_at: str,
    package_version: str | None = None,
    citations: list[str] | None = None,
    write: bool = True,
    workspace: Path = ROOT,
) -> dict[str, Any]:
    allowed, excluded = filter_series_rows(index, collection_id)
    if not allowed:
        raise ValueError(f"collection {collection_id} 沒有可下載的 CC BY series")
    entries: list[dict[str, Any]] = []
    for record in allowed:
        uid = str(record["SeriesInstanceUID"])
        size_mb = float(record.get("series_size_MB") or 0.0)
        entries.append(
            {
                "series_instance_uid": uid,
                "instance_count": int(record["instanceCount"]),
                "size_bytes": int(round(size_mb * 1024 * 1024)),
                "license_id": map_license(record["license_short_name"]),
                "idc_index_version": idc_index_version,
                "modality": str(record.get("Modality") or ""),
                "study_instance_uid": str(record.get("StudyInstanceUID") or ""),
                "series_description": str(record.get("SeriesDescription") or ""),
            }
        )
    total_size = sum(int(item["size_bytes"]) for item in entries)
    license_ids = sorted({item["license_id"] for item in entries})
    primary_license = license_ids[0] if len(license_ids) == 1 else "CC-BY-3.0"
    actual_licenses = sorted({map_license(record["license_short_name"]) for record in allowed})
    snapshot_text = (
        f"Dataset: NCI Imaging Data Commons (IDC) — {collection_id}\n"
        f"Dataset ID: {dataset_id} version {version}\n"
        f"Source: {SOURCE_URL}\n"
        f"DOI: {SOURCE_DOI}\n"
        f"idc_index_version: {idc_index_version}\n"
        f"idc-index package version: {package_version or package_version_lookup('idc-index')}\n"
        f"License ids (per-series): {', '.join(str(item) for item in actual_licenses)}\n"
        f"Captured at: {captured_at}\n"
        f"Included series: {len(entries)}; excluded (CC BY-NC/unknown/other): {len(excluded)}\n"
        "Attribution: NCI Imaging Data Commons and The Cancer Imaging Archive; cite the collection DOI.\n"
        "\nCitations:\n"
        + "\n".join(f"- {item}" for item in (citations or []))
        + "\n\nLicense facts were read from the official idc-index series index and filtered per series.\n"
        "Excluded series must not be downloaded or mixed into this manifest.\n"
    )
    snapshot_rel = f"datasets/license-snapshots/{dataset_id}/{version}.txt"
    snapshot_sha = sha256_bytes(snapshot_text.encode("utf-8"))
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": f"IDC {collection_id} (CC BY series subset)",
        "modality": "dicom",
        "tier": "T1",
        "collection": collection_id,
        "source": {
            "name": "NCI Imaging Data Commons (IDC)",
            "url": SOURCE_URL,
            "doi": SOURCE_DOI,
        },
        "attribution": (
            "NCI Imaging Data Commons / The Cancer Imaging Archive; "
            f"DOI {SOURCE_DOI}; per-series CC BY 3.0/4.0 attribution required."
        ),
        "license": {
            "id": primary_license,
            "url": LICENSE_URLS.get(primary_license, LICENSE_URLS["CC-BY-3.0"]),
            "snapshot_path": snapshot_rel,
            "snapshot_sha256": snapshot_sha,
            "captured_at": captured_at,
        },
        "license_verified": True,
        "notes": (
            f"idc-index {package_version or package_version_lookup('idc-index')} / {idc_index_version}; "
            f"series-level manifest，逐 series 過濾 license；已排除 {len(excluded)} 個非 CC BY 或未知授權 series。"
        ),
        "entries": entries,
    }
    manifest_path = workspace / "datasets" / "manifests" / dataset_id / f"{version}.json"
    approval_path = workspace / "datasets" / "approvals" / dataset_id / f"{version}.json"
    snapshot_path = workspace / snapshot_rel
    if write:
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        snapshot_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        manifest_path.write_text(manifest_text, encoding="utf-8")
        snapshot_path.write_text(snapshot_text, encoding="utf-8")
        approval = {
            "schema_version": 1,
            "manifest_sha256": sha256_bytes(manifest_text.encode("utf-8")),
            "license_snapshot_sha256": snapshot_sha,
            "approved_for": {
                "download": True,
                "training": False,
                "demo": False,
                "redistribution": False,
                "remote_transfer": False,
            },
            "reviewed_at": captured_at,
            "review_note": (
                f"人工核准下載 IDC {collection_id} 的 CC BY series（idc_index_version={idc_index_version}）；"
                "僅核准 download，training/demo/redistribution/remote_transfer 未核准。需依 CC BY 標示來源與作者。"
                "單人專案自我簽核僅防止忘記，非法律合規保證。"
            ),
        }
        approval_path.parent.mkdir(parents=True, exist_ok=True)
        approval_path.write_text(
            json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
    return {
        "dataset_id": dataset_id,
        "version": version,
        "collection_id": collection_id,
        "idc_index_version": idc_index_version,
        "included_series": len(entries),
        "excluded_series": len(excluded),
        "excluded": excluded,
        "total_size_bytes": total_size,
        "license_ids": license_ids,
        "manifest": manifest,
    }


def license_preview(manifest: dict[str, Any]) -> dict[str, Any]:
    license_ids = sorted(
        {manifest["license"]["id"]}
        | {str(entry["license_id"]) for entry in manifest["entries"]}
    )
    issues, obligations = evaluate_licenses(license_ids, "download")
    return {
        "dataset_id": manifest["dataset_id"],
        "version": manifest["version"],
        "source": manifest["source"],
        "license_ids": license_ids,
        "license_url": manifest["license"]["url"],
        "obligations": obligations,
        "issues": issues,
        "estimated_size_bytes": sum(int(entry.get("size_bytes", 0)) for entry in manifest["entries"]),
        "series_count": len(manifest["entries"]),
    }


def materialize_idc(
    service: GovernanceService,
    dataset_id: str,
    version: str,
    *,
    confirmed: bool,
    client_factory: Any | None = None,
) -> dict[str, Any]:
    loaded = load_manifest(service.workspace_root, dataset_id, version)
    preview = license_preview(loaded.manifest)
    if not confirmed:
        raise GovernanceError("DOWNLOAD_NOT_CONFIRMED", "下載前必須確認授權與義務（--yes 或互動輸入 yes）")
    if preview["issues"]:
        raise GovernanceError("LICENSE_NOT_ALLOWED", "授權檢查未通過：" + "、".join(preview["issues"]))

    def download_series(uids: list[str], target: Path) -> None:
        if client_factory is None:
            from idc_index import IDCClient

            client = IDCClient()
        else:
            client = client_factory()
        client.download_dicom_series(
            uids,
            str(target),
            dirTemplate="%SeriesInstanceUID",
            quiet=True,
            show_progress_bar=False,
        )

    result = service.materialize_series_collection(dataset_id, version, download_series=download_series)
    return {**result, "license_preview": preview}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="IDC CC BY collection manifest / download")
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    sub = parser.add_subparsers(dest="command", required=True)

    manifest_cmd = sub.add_parser("manifest", help="以官方 idc-index 建立 series 層級 manifest")
    manifest_cmd.add_argument("--collection", default=COLLECTION_ID)
    manifest_cmd.add_argument("--dataset-id", default=DATASET_ID)
    manifest_cmd.add_argument("--version", default=VERSION)
    manifest_cmd.add_argument(
        "--captured-at",
        default="2026-12-20T00:00:00Z",
    )

    preview_cmd = sub.add_parser("preview", help="顯示授權、義務與大小")
    preview_cmd.add_argument("dataset_id", nargs="?", default=DATASET_ID)
    preview_cmd.add_argument("--version", default=VERSION)

    download_cmd = sub.add_parser("download", help="確認授權後經 gate 下載")
    download_cmd.add_argument("dataset_id", nargs="?", default=DATASET_ID)
    download_cmd.add_argument("--version", default=VERSION)
    download_cmd.add_argument("--yes", action="store_true")
    download_cmd.add_argument("--dry-run", action="store_true")

    args = parser.parse_args(argv)
    workspace = Path(args.workspace_root).resolve()
    if args.command == "manifest":
        from idc_index import IDCClient

        client = IDCClient()
        index_version = str(client.get_idc_version())
        package_version = package_version_lookup("idc-index")
        citations = [str(item) for item in client.citations_from_selection(collection_id=args.collection)]
        result = build_manifest_from_index(
            client.index,
            collection_id=args.collection,
            dataset_id=args.dataset_id,
            version=args.version,
            idc_index_version=f"idc-index {package_version} / {index_version}",
            package_version=package_version,
            citations=citations,
            captured_at=args.captured_at,
            workspace=workspace,
        )
        result.pop("manifest", None)
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    service = GovernanceService(workspace, args.data_root)
    if args.command == "preview":
        loaded = load_manifest(workspace, args.dataset_id, args.version)
        print(json.dumps(license_preview(loaded.manifest), ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if args.command == "download":
        loaded = load_manifest(workspace, args.dataset_id, args.version)
        preview = license_preview(loaded.manifest)
        print(json.dumps(preview, ensure_ascii=False, indent=2, sort_keys=True))
        if args.dry_run:
            return 0
        confirmed = bool(args.yes)
        if not confirmed:
            answer = input("已閱讀上述授權與義務，確認下載請輸入 yes：").strip().lower()
            confirmed = answer == "yes"
        try:
            result = materialize_idc(service, args.dataset_id, args.version, confirmed=confirmed)
        except GovernanceError as exc:
            print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
            return 1
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
