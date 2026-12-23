#!/usr/bin/env python3
"""Build EEGMMIDB (PhysioNet 1.0.0) manifest, license snapshot and approval.

Uses the official PhysioNet SHA256SUMS.txt for per-file source_sha256 and the
public S3 bucket listing for sizes. No medical data is written into the repo;
raw EDF files are downloaded later into MIA_DATA_ROOT via the governance gate.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.governance.checksum import sha256_bytes  # noqa: E402

DATASET_ID = "eegmmidb"
VERSION = "1.0.0"
SOURCE_URL = "https://physionet.org/files/eegmmidb/1.0.0/"
DOI = "10.13026/C28G6P"
LICENSE_ID = "ODC-By-1.0"
LICENSE_URL = "https://opendatacommons.org/licenses/by/1-0/"
LICENSE_PAGE = "https://physionet.org/content/eegmmidb/view-license/1.0.0/"
DEFAULT_SUBJECTS = [f"S{index:03d}" for index in range(1, 31)]
DEFAULT_RUNS = ["04", "06", "08", "10", "12", "14"]


def fetch_text(url: str, timeout: int = 60) -> str:
    last_error: Exception | None = None
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "MIA-Dataset-Governance/1.0"})
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read().decode("utf-8")
        except Exception as exc:
            last_error = exc
            import time

            time.sleep(1 + attempt)
    raise RuntimeError(f"無法取得 {url}: {last_error}")


def extract_license_text(page_html: str) -> str:
    match = re.search(r"<main.*?</main>", page_html, re.S)
    body = match.group(0) if match else page_html
    body = re.sub(r"<script.*?</script>|<style.*?</style>", "", body, flags=re.S)
    body = re.sub(r"<[^>]+>", "\n", body)
    lines = [line.strip() for line in html.unescape(body).splitlines() if line.strip()]
    start = 0
    for index, line in enumerate(lines):
        if line.startswith("Open Data Commons Attribution License v1.0"):
            start = index
            break
    return "\n".join(lines[start:]).strip() + "\n"


def list_subject_sizes(subject: str) -> dict[str, int]:
    query = (
        "https://physionet-open.s3.amazonaws.com/?list-type=2&prefix="
        f"eegmmidb/{VERSION}/{subject}/"
    )
    xml_text = fetch_text(query)
    root = ET.fromstring(xml_text)
    sizes: dict[str, int] = {}
    namespace = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
    for contents in root.findall("s3:Contents", namespace):
        key = contents.findtext("s3:Key", default="", namespaces=namespace)
        size = contents.findtext("s3:Size", default="0", namespaces=namespace)
        prefix = f"eegmmidb/{VERSION}/"
        if key.startswith(prefix):
            sizes[key[len(prefix):]] = int(size)
    return sizes


def build(
    subjects: list[str],
    runs: list[str],
    captured_at: str,
    *,
    write_approval: bool = True,
) -> dict[str, object]:
    sums_text = fetch_text(SOURCE_URL + "SHA256SUMS.txt")
    hashes: dict[str, str] = {}
    for line in sums_text.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            hashes[parts[1]] = parts[0]
    entries = []
    for subject in subjects:
        sizes = list_subject_sizes(subject)
        for run in runs:
            relative = f"{subject}/{subject}R{run}.edf"
            if relative not in hashes:
                raise KeyError(f"官方 SHA256SUMS.txt 缺少 {relative}")
            if relative not in sizes:
                raise KeyError(f"S3 listing 缺少 {relative}")
            entries.append(
                {
                    "path": relative,
                    "size_bytes": sizes[relative],
                    "source_sha256": hashes[relative],
                    "license_id": LICENSE_ID,
                }
            )
    entries.sort(key=lambda item: item["path"])

    license_page = fetch_text(LICENSE_PAGE)
    license_body = extract_license_text(license_page)
    snapshot_path = ROOT / "datasets" / "license-snapshots" / DATASET_ID / f"{VERSION}.txt"
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    snapshot_text = (
        "Dataset: EEG Motor Movement/Imagery Dataset (EEGMMIDB) version 1.0.0\n"
        "Source: https://physionet.org/content/eegmmidb/1.0.0/\n"
        f"DOI: {DOI}\n"
        f"License: {LICENSE_ID} ({LICENSE_URL})\n"
        f"License page captured from: {LICENSE_PAGE}\n"
        f"Captured at: {captured_at}\n"
        "\n"
        "--- License text snapshot ---\n"
        + license_body
    )
    snapshot_path.write_text(snapshot_text, encoding="utf-8")
    snapshot_sha = sha256_bytes(snapshot_text.encode("utf-8"))

    manifest = {
        "schema_version": 1,
        "dataset_id": DATASET_ID,
        "version": VERSION,
        "title": "EEG Motor Movement/Imagery Dataset (EEGMMIDB) 1.0.0",
        "modality": "eeg",
        "tier": "T1",
        "source": {
            "name": "PhysioNet EEG Motor Movement/Imagery Dataset",
            "url": SOURCE_URL,
            "doi": DOI,
        },
        "citation": (
            "Schalk, G. (2009). EEG Motor Movement/Imagery Dataset (version 1.0.0). "
            "PhysioNet. RRID:SCR_007345. https://doi.org/10.13026/C28G6P"
        ),
        "attribution": (
            "EEG Motor Movement/Imagery Dataset (eegmmidb 1.0.0), Schalk et al., PhysioNet, "
            "DOI 10.13026/C28G6P, licensed under ODC-By-1.0."
        ),
        "license": {
            "id": LICENSE_ID,
            "url": LICENSE_URL,
            "snapshot_path": f"datasets/license-snapshots/{DATASET_ID}/{VERSION}.txt",
            "snapshot_sha256": snapshot_sha,
            "captured_at": captured_at,
        },
        "license_verified": True,
        "notes": (
            "T1 public de-identified EEG motor movement/imagery dataset subset "
            f"({len(subjects)} subjects, imagery runs {', '.join(runs)}). "
            "用於 EEG baseline 與非臨床診斷示範，不宣稱情緒辨識能力。"
        ),
        "entries": entries,
    }
    manifest_path = ROOT / "datasets" / "manifests" / DATASET_ID / f"{VERSION}.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    manifest_path.write_text(manifest_text, encoding="utf-8")
    manifest_sha = sha256_bytes(manifest_text.encode("utf-8"))

    approval_result = None
    if write_approval:
        approval = {
            "schema_version": 1,
            "manifest_sha256": manifest_sha,
            "license_snapshot_sha256": snapshot_sha,
            "approved_for": {
                "download": True,
                "training": True,
                "demo": True,
                "redistribution": False,
                "remote_transfer": False,
            },
            "reviewed_at": captured_at,
            "review_note": (
                "人工核准：PhysioNet EEGMMIDB 1.0.0，ODC-By-1.0 需署名；"
                "核准 download/training/demo，redistribution 與 remote_transfer 未核准。"
                "單人專案自我簽核僅防止忘記，非法律合規保證。"
            ),
        }
        approval_path = ROOT / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json"
        approval_path.parent.mkdir(parents=True, exist_ok=True)
        approval_path.write_text(
            json.dumps(approval, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        approval_result = {
            "path": str(approval_path.relative_to(ROOT)),
            "manifest_sha256": manifest_sha,
            "license_snapshot_sha256": snapshot_sha,
        }
    return {
        "dataset_id": DATASET_ID,
        "version": VERSION,
        "subjects": subjects,
        "runs": runs,
        "entries": len(entries),
        "total_size_bytes": sum(entry["size_bytes"] for entry in entries),
        "manifest_path": str(manifest_path.relative_to(ROOT)),
        "approval": approval_result,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build EEGMMIDB T1 manifest and approval")
    parser.add_argument("--subjects", default=",".join(DEFAULT_SUBJECTS))
    parser.add_argument("--runs", default=",".join(DEFAULT_RUNS))
    parser.add_argument(
        "--captured-at",
        default=datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    )
    parser.add_argument("--no-approval", action="store_true")
    args = parser.parse_args(argv)
    subjects = [item.strip().upper() for item in args.subjects.split(",") if item.strip()]
    runs = [item.strip().zfill(2) for item in args.runs.split(",") if item.strip()]
    result = build(subjects, runs, args.captured_at, write_approval=not args.no_approval)
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
