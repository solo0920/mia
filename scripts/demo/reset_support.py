#!/usr/bin/env python3
"""Validate and remove only the t0-pacs-demo runtime paths for reset.sh.

The helper never touches the audit directory, other datasets, manifests,
approvals, license snapshots, .env, or any path outside the validated data root.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATASET_ID = "t0-pacs-demo"
VERSION = "1.0.0"


def resolve_data_root() -> Path:
    raw = os.environ.get("MIA_DATA_ROOT")
    if raw is None:
        return (ROOT / "var" / "mia-data").resolve()
    if raw == "" or raw.strip() != raw or "\n" in raw or "\r" in raw:
        raise ValueError("MIA_DATA_ROOT 不可為空白或含前後空白／換行")
    if not os.path.isabs(raw):
        raise ValueError("MIA_DATA_ROOT 必須是絕對路徑")
    root = Path(raw).resolve()
    if root == Path("/") or len(root.parts) < 3:
        raise ValueError("MIA_DATA_ROOT 必須是明確且安全的絕對路徑")
    if root.exists() and not root.is_dir():
        raise ValueError("MIA_DATA_ROOT 必須是目錄")
    return root


def target_paths(root: Path) -> dict[str, Path]:
    return {
        "raw_dir": root / "raw" / DATASET_ID / VERSION,
        "lockfile": root / "lockfiles" / DATASET_ID / f"{VERSION}.json",
        "quarantine_dir": root / "quarantine" / DATASET_ID / VERSION,
    }


def validate_targets(root: Path, targets: dict[str, Path]) -> None:
    for path in targets.values():
        try:
            resolved = path.resolve(strict=False)
            resolved.relative_to(root)
        except ValueError as exc:
            raise ValueError(f"目標路徑超出 MIA_DATA_ROOT：{path}") from exc


def remove_path(path: Path) -> bool:
    if path.is_symlink():
        path.unlink()
        return True
    if not path.exists():
        return False
    if path.is_dir():
        shutil.rmtree(path)
        return True
    path.unlink()
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="t0-pacs-demo reset scope helper")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("plan")
    sub.add_parser("remove")
    args = parser.parse_args(argv)
    try:
        root = resolve_data_root()
        targets = target_paths(root)
        validate_targets(root, targets)
        if args.command == "plan":
            print(f"data_root={root}")
            for key, path in targets.items():
                suffix = "" if path.exists() else " (absent)"
                print(f"{key}={path}{suffix}")
            return 0
        removed = [str(path) for path in targets.values() if remove_path(path)]
        print(json.dumps({"data_root": str(root), "removed": removed}, ensure_ascii=False, sort_keys=True))
        return 0
    except (ValueError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
