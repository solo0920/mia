#!/usr/bin/env python3
"""Build manifest/license snapshot for a small CC0 OpenNeuro BIDS EEG dataset.

Before download the script confirms the exact snapshot tag and dataset-specific
license/DUA fields from the OpenNeuro GraphQL API. Only CC0 datasets without a
DUA marker are accepted by this small-dataset workflow.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.governance import GovernanceError, GovernanceService, load_manifest  # noqa: E402
from backend.governance.checksum import sha256_bytes  # noqa: E402
from backend.governance.licenses import evaluate_licenses  # noqa: E402

DATASET_ID = "ds003805"
VERSION = "1.0.0"
EXPECTED_TAG = "1.0.0"
EXPECTED_HEXSHA = "eeb564fc125a8f3fe658c72a34602991606b9074"
GRAPHQL_URL = "https://openneuro.org/crn/graphql"

_DATASET_QUERY = """
query($id: ID!) {
  dataset(id: $id) {
    id
    name
    latestSnapshot {
      tag
      hexsha
      created
      size
      description {
        Name
        License
        DatasetDOI
        Authors
        HowToAcknowledge
        EthicsApprovals
        ReferencesAndLinks
      }
      readme
      summary { size totalFiles subjects modalities tasks sessions }
      files(recursive: true) { filename size urls }
    }
  }
}
"""


def graphql_fetch(dataset_id: str) -> dict[str, Any]:
    body = json.dumps({"query": _DATASET_QUERY, "variables": {"id": dataset_id}}).encode("utf-8")
    request = urllib.request.Request(
        GRAPHQL_URL,
        data=body,
        headers={"Content-Type": "application/json", "User-Agent": "MIA-Dataset-Governance/1.0"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        payload = json.loads(response.read().decode("utf-8"))
    if payload.get("errors"):
        raise ValueError(f"OpenNeuro GraphQL 錯誤：{payload['errors']}")
    dataset = (payload.get("data") or {}).get("dataset")
    if not isinstance(dataset, dict) or not isinstance(dataset.get("latestSnapshot"), dict):
        raise ValueError(f"OpenNeuro 找不到資料集：{dataset_id}")
    return dataset


def map_openneuro_license(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip().lower()
    mapping = {
        "cc0": "CC0-1.0",
        "cc0 1.0": "CC0-1.0",
        "cc0-1.0": "CC0-1.0",
        "pddl": "PDDL-1.0",
        "pddl 1.0": "PDDL-1.0",
    }
    return mapping.get(normalized)


def assess_snapshot(
    dataset: dict[str, Any],
    *,
    expected_tag: str | None = None,
    expected_hexsha: str | None = None,
) -> dict[str, Any]:
    snapshot = dataset.get("latestSnapshot")
    if not isinstance(snapshot, dict):
        raise GovernanceError("SNAPSHOT_MISSING", "OpenNeuro 資料集沒有 snapshot")
    tag = str(snapshot.get("tag") or "")
    hexsha = str(snapshot.get("hexsha") or "")
    if expected_tag is not None and tag != expected_tag:
        raise GovernanceError("SNAPSHOT_MISMATCH", f"OpenNeuro snapshot tag 不符：預期 {expected_tag}，實際 {tag}")
    if expected_hexsha is not None and hexsha != expected_hexsha:
        raise GovernanceError("SNAPSHOT_MISMATCH", f"OpenNeuro snapshot hexsha 不符：預期 {expected_hexsha}，實際 {hexsha}")
    description = snapshot.get("description")
    if not isinstance(description, dict):
        raise GovernanceError("LICENSE_MISSING", "OpenNeuro snapshot 缺少 dataset_description")
    license_id = map_openneuro_license(description.get("License"))
    if license_id not in {"CC0-1.0"}:
        raise GovernanceError(
            "LICENSE_NOT_ALLOWED",
            f"此流程只接受 CC0 OpenNeuro 小型資料集；實際 License={description.get('License')!r}",
        )
    # Detect explicit DUA/restricted terms in dataset metadata or README.
    dua_signals: list[str] = []
    for key, value in description.items():
        key_lower = str(key).lower()
        if "dua" in key_lower or "datause" in key_lower or "data_use" in key_lower:
            dua_signals.append(f"description.{key}")
        if isinstance(value, str) and re.search(r"\b(data use agreement|DUA)\b", value, re.IGNORECASE):
            dua_signals.append(f"description.{key}")
    readme = snapshot.get("readme")
    if isinstance(readme, str) and re.search(r"\b(data use agreement|DUA)\b", readme, re.IGNORECASE):
        dua_signals.append("readme")
    if dua_signals:
        raise GovernanceError(
            "DUA_REVIEW_REQUIRED",
            "OpenNeuro 資料集出現 DUA／資料使用 agreement 標記，需人工審查後另案處理：" + "、".join(dua_signals),
        )
    files = snapshot.get("files")
    if not isinstance(files, list) or not files:
        raise GovernanceError("INVALID_SNAPSHOT", "OpenNeuro snapshot 沒有檔案清單")
    return {
        "tag": tag,
        "hexsha": hexsha,
        "created": snapshot.get("created"),
        "size": snapshot.get("size"),
        "license_id": license_id,
        "license_raw": description.get("License"),
        "dua_required": False,
        "description": description,
        "summary": snapshot.get("summary") or {},
        "files": files,
    }


def build_manifest_from_snapshot(
    snapshot: dict[str, Any],
    *,
    dataset_id: str,
    version: str,
    captured_at: str,
    workspace: Path = ROOT,
    write: bool = True,
    dataset_name: str | None = None,
) -> dict[str, Any]:
    description = snapshot["description"]
    license_id = snapshot["license_id"]
    doi = description.get("DatasetDOI") or f"10.18112/openneuro.{dataset_id}.v{snapshot['tag']}"
    source_url = f"https://s3.amazonaws.com/openneuro.org/{dataset_id}/"
    snapshot_url = f"https://openneuro.org/datasets/{dataset_id}/versions/{snapshot['tag']}"
    authors = description.get("Authors") or []
    citation = (
        f"{', '.join(str(item) for item in authors)}. {description.get('Name') or dataset_name or dataset_id} "
        f"(OpenNeuro {dataset_id}, snapshot {snapshot['tag']}, {snapshot['hexsha'][:12]}). {doi}"
    )
    entries: list[dict[str, Any]] = []
    for item in sorted(snapshot["files"], key=lambda value: str(value["filename"])):
        filename = str(item["filename"])
        if filename.startswith(".git/") or filename.startswith("/") or ".." in filename.split("/"):
            continue
        entries.append(
            {
                "path": filename,
                "size_bytes": int(item["size"] or 0),
                "source_sha256": None,
                "license_id": license_id,
            }
        )
    if not entries:
        raise GovernanceError("INVALID_SNAPSHOT", "OpenNeuro snapshot 沒有合法檔案")
    snapshot_text = (
        f"Dataset: OpenNeuro {dataset_id} — {description.get('Name') or dataset_name or dataset_id}\n"
        f"Snapshot tag: {snapshot['tag']}\n"
        f"Snapshot hexsha: {snapshot['hexsha']}\n"
        f"Snapshot URL: {snapshot_url}\n"
        f"DOI: {doi}\n"
        f"Source bucket: {source_url}\n"
        f"License: {snapshot['license_raw']} -> {license_id} (https://creativecommons.org/publicdomain/zero/1.0/)\n"
        f"DUA required: {snapshot['dua_required']}\n"
        f"Authors: {', '.join(str(item) for item in authors)}\n"
        f"Captured at: {captured_at}\n"
        f"Files in snapshot: {len(entries)}\n"
        "Dataset-specific license verified from OpenNeuro dataset_description.json via official GraphQL API.\n"
    )
    snapshot_rel = f"datasets/license-snapshots/{dataset_id}/{version}.txt"
    snapshot_sha = sha256_bytes(snapshot_text.encode("utf-8"))
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "version": version,
        "title": f"OpenNeuro {dataset_id} — {description.get('Name') or dataset_name or dataset_id}",
        "modality": "eeg",
        "tier": "T1",
        "source": {"name": f"OpenNeuro {dataset_id}", "url": source_url, "doi": doi},
        "citation": citation,
        "attribution": (
            f"{', '.join(str(item) for item in authors)}; OpenNeuro {dataset_id} snapshot {snapshot['tag']}; "
            f"DOI {doi}; CC0-1.0."
        ),
        "license": {
            "id": license_id,
            "url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "snapshot_path": snapshot_rel,
            "snapshot_sha256": snapshot_sha,
            "captured_at": captured_at,
        },
        "license_verified": True,
        "snapshot": {
            "id": snapshot["tag"],
            "captured_at": captured_at,
            "url": snapshot_url,
        },
        "dua": {"required": False, "notes": "OpenNeuro dataset_description License=CC0；未發現 DUA 標記。"},
        "notes": (
            f"OpenNeuro BIDS EEG 小型 CC0 資料集；snapshot {snapshot['tag']} hexsha {snapshot['hexsha']}；"
            f"dataset_id={dataset_id}。"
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
                f"人工核准下載 OpenNeuro {dataset_id} snapshot {snapshot['tag']}（CC0-1.0，無 DUA）；"
                "僅核准 download；training/demo/redistribution/remote_transfer 未核准。"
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
        "snapshot_tag": snapshot["tag"],
        "snapshot_hexsha": snapshot["hexsha"],
        "license_id": license_id,
        "dua_required": snapshot["dua_required"],
        "entries": len(entries),
        "total_size_bytes": sum(entry["size_bytes"] for entry in entries),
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
        "snapshot": manifest.get("snapshot"),
        "dua": manifest.get("dua"),
        "license_ids": license_ids,
        "license_url": manifest["license"]["url"],
        "obligations": obligations,
        "issues": issues,
        "estimated_size_bytes": sum(int(entry.get("size_bytes", 0)) for entry in manifest["entries"]),
        "entries": len(manifest["entries"]),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="OpenNeuro CC0 small BIDS EEG dataset manifest/download")
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    sub = parser.add_subparsers(dest="command", required=True)

    manifest_cmd = sub.add_parser("manifest", help="確認 snapshot/license/DUA 並更新 manifest 與 license snapshot")
    manifest_cmd.add_argument("--dataset-id", default=DATASET_ID)
    manifest_cmd.add_argument("--version", default=VERSION)
    manifest_cmd.add_argument("--expected-tag", default=EXPECTED_TAG)
    manifest_cmd.add_argument("--expected-hexsha", default=EXPECTED_HEXSHA)
    manifest_cmd.add_argument("--captured-at", default="2026-12-20T00:00:00Z")

    preview_cmd = sub.add_parser("preview", help="顯示 snapshot、授權與義務")
    preview_cmd.add_argument("dataset_id", nargs="?", default=DATASET_ID)
    preview_cmd.add_argument("--version", default=VERSION)

    download_cmd = sub.add_parser("download", help="確認 snapshot/license/DUA 後經 gate 下載")
    download_cmd.add_argument("dataset_id", nargs="?", default=DATASET_ID)
    download_cmd.add_argument("--version", default=VERSION)
    download_cmd.add_argument("--yes", action="store_true")
    download_cmd.add_argument("--dry-run", action="store_true")

    args = parser.parse_args(argv)
    workspace = Path(args.workspace_root).resolve()
    if args.command == "manifest":
        dataset = graphql_fetch(args.dataset_id)
        snapshot = assess_snapshot(dataset, expected_tag=args.expected_tag, expected_hexsha=args.expected_hexsha)
        try:
            result = build_manifest_from_snapshot(
                snapshot,
                dataset_id=args.dataset_id,
                version=args.version,
                captured_at=args.captured_at,
                workspace=workspace,
                dataset_name=str(dataset.get("name") or ""),
            )
        except GovernanceError as exc:
            print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
            return 1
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
        if preview.get("dua", {}).get("required"):
            print(json.dumps({"ok": False, "code": "DUA_REVIEW_REQUIRED", "message": "資料集含 DUA，預設拒絕下載"}))
            return 1
        if args.dry_run:
            return 0
        confirmed = bool(args.yes)
        if not confirmed:
            answer = input("已確認 snapshot、授權與無 DUA，確認下載請輸入 yes：").strip().lower()
            confirmed = answer == "yes"
        if not confirmed:
            print(json.dumps({"ok": False, "code": "DOWNLOAD_NOT_CONFIRMED", "message": "未確認下載"}, ensure_ascii=False))
            return 1
        try:
            result = service.materialize(args.dataset_id, args.version)
        except GovernanceError as exc:
            print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
            return 1
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
