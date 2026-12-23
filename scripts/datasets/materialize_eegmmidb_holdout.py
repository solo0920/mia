#!/usr/bin/env python3
"""Download S011+ EEGMMIDB holdout files and record lockfile/QC/selection."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
DATASET_ID = "eegmmidb"
VERSION = "1.0.0"


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _download_one(url: str, path: Path, expected_size: int, expected_sha: str) -> dict[str, Any]:
    if path.is_file() and path.stat().st_size == expected_size and _sha256_file(path) == expected_sha:
        return {"path": str(path), "skipped": True, "size_bytes": expected_size, "sha256": expected_sha}
    path.parent.mkdir(parents=True, exist_ok=True)
    last_error: Exception | None = None
    for attempt in range(5):
        tmp = path.with_name(path.name + f".part-{os.getpid()}")
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "MIA-Dataset-Governance/1.0"})
            with urllib.request.urlopen(request, timeout=120) as response, tmp.open("wb") as handle:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
            size = tmp.stat().st_size
            digest = _sha256_file(tmp)
            if size != expected_size or digest != expected_sha:
                raise ValueError(f"hash/size mismatch got {size}/{digest}")
            os.replace(tmp, path)
            return {"path": str(path), "skipped": False, "size_bytes": size, "sha256": digest}
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    raise RuntimeError(f"download failed {url}: {last_error}")


def materialize(
    *,
    data_root: Path,
    workspace: Path = ROOT,
    download: bool = True,
    run_qc: bool = True,
    workers: int = 6,
) -> dict[str, Any]:
    manifest_path = workspace / "datasets" / "manifests" / DATASET_ID / f"{VERSION}.json"
    approval_path = workspace / "datasets" / "approvals" / DATASET_ID / f"{VERSION}.json"
    manifest_bytes = manifest_path.read_bytes()
    approval_bytes = approval_path.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    approval = json.loads(approval_bytes.decode("utf-8"))
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    approval_sha = hashlib.sha256(approval_bytes).hexdigest()
    if approval.get("manifest_sha256") != manifest_sha:
        raise RuntimeError("approval manifest_sha256 does not match manifest")
    if approval.get("approved_for", {}).get("download") is not True:
        raise RuntimeError("download not approved")
    raw_root = data_root / "raw" / DATASET_ID / VERSION
    source_url = str(manifest["source"]["url"]).rstrip("/") + "/"
    entries = list(manifest["entries"])
    lock_path = data_root / "lockfiles" / DATASET_ID / f"{VERSION}.json"
    existing_lock: dict[str, Any] = {}
    if lock_path.is_file():
        try:
            existing_lock = json.loads(lock_path.read_text(encoding="utf-8"))
        except Exception:
            existing_lock = {}
    existing_files = {
        item["path"]: item
        for item in existing_lock.get("files", [])
        if isinstance(item, dict) and isinstance(item.get("path"), str)
    }
    if download:
        tasks = []
        for entry in entries:
            path = raw_root / entry["path"]
            known = existing_files.get(entry["path"])
            if path.is_file() and path.stat().st_size == entry["size_bytes"]:
                digest = _sha256_file(path)
                if digest == entry["source_sha256"]:
                    continue
            tasks.append(entry)
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            futures = [
                pool.submit(
                    _download_one,
                    source_url + urllib.parse.quote(entry["path"], safe="/"),
                    raw_root / entry["path"],
                    entry["size_bytes"],
                    entry["source_sha256"],
                )
                for entry in tasks
            ]
            for future in concurrent.futures.as_completed(futures):
                future.result()
    files = []
    for entry in entries:
        path = raw_root / entry["path"]
        if not path.is_file():
            continue
        size = path.stat().st_size
        digest = _sha256_file(path)
        if size != entry["size_bytes"] or digest != entry["source_sha256"]:
            raise RuntimeError(f"raw verification failed: {entry['path']}")
        files.append(
            {
                "path": entry["path"],
                "size_bytes": size,
                "source_sha256": entry["source_sha256"],
                "actual_sha256": digest,
                "source_hash_provided": True,
            }
        )
    lock_payload = {
        "schema_version": 1,
        "dataset_id": DATASET_ID,
        "version": VERSION,
        "manifest_sha256": manifest_sha,
        "approval_sha256": approval_sha,
        "files": files,
    }
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = lock_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(lock_payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(lock_path)

    qc_report = None
    selection = None
    readiness = None
    if run_qc:
        from backend.model_trust.holdout import (
            evaluate_final_holdout_readiness,
            evaluate_governance_readiness,
            evaluate_subject_qc,
            select_preregistered_holdout,
        )
        from backend.preprocessing_contract import default_contract, validate_contract

        import mne

        holdout_subjects = sorted(
            {entry["path"].split("/")[0] for entry in entries if int(entry["path"].split("/")[0][1:]) >= 11}
        )
        first_file = raw_root / next(entry["path"] for entry in entries if entry["path"].startswith("S011/"))
        raw0 = mne.io.read_raw_edf(str(first_file), preload=False, verbose="ERROR")
        contract = default_contract(channel_names=list(raw0.ch_names), sampling_rate_hz=160.0)
        contract = validate_contract(contract)
        qc_results = {}
        for subject in holdout_subjects:
            subject_entries = [entry for entry in entries if entry["path"].startswith(subject + "/")]
            files_for_subject = [
                {
                    "path": entry["path"],
                    "absolute_path": str(raw_root / entry["path"]),
                    "source_sha256": entry["source_sha256"],
                    "size_bytes": entry["size_bytes"],
                }
                for entry in subject_entries
            ]
            qc_results[subject] = evaluate_subject_qc(
                subject,
                files_for_subject,
                contract,
                qc_rule_version="a1-qc-1",
                evaluated_at="2026-12-23T00:00:00Z",
            )
        selection = select_preregistered_holdout(
            qc_results,
            qc_rule_version="a1-qc-1",
            evaluated_at="2026-12-23T00:00:00Z",
        )
        governance = evaluate_governance_readiness(
            manifest,
            approval,
            lock_payload,
            selected_subjects=selection["selected_subjects"],
            raw_root=data_root,
        )
        readiness = evaluate_final_holdout_readiness(
            selection,
            manifest=manifest,
            approval=approval,
            lockfile=lock_payload,
            raw_root=data_root,
        )
        qc_report = {
            "evaluated_at": "2026-12-23T00:00:00Z",
            "qc_rule_version": "a1-qc-1",
            "subjects": qc_results,
            "selection": selection,
            "governance": governance,
            "readiness": readiness,
        }
        out_dir = data_root / "model-trust" / "holdout"
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "qc-report.json").write_text(
            json.dumps(qc_report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        (out_dir / "selection.json").write_text(
            json.dumps(selection, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
    return {
        "manifest_sha256": manifest_sha,
        "approval_sha256": approval_sha,
        "files": len(files),
        "lockfile": str(lock_path),
        "selection": {
            "ready": selection["ready"] if selection else None,
            "selected_subjects": selection["selected_subjects"] if selection else [],
            "subject_count": selection["subject_count"] if selection else 0,
            "exclusions": selection["excluded"] if selection else [],
        }
        if selection
        else None,
        "readiness": readiness,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", default=str(ROOT / "var" / "mia-data"))
    parser.add_argument("--no-download", action="store_true")
    parser.add_argument("--no-qc", action="store_true")
    parser.add_argument("--workers", type=int, default=6)
    args = parser.parse_args(argv)
    result = materialize(
        data_root=Path(args.data_root).expanduser().resolve(),
        download=not args.no_download,
        run_qc=not args.no_qc,
        workers=args.workers,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    import urllib.parse

    raise SystemExit(main())
