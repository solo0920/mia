#!/usr/bin/env python3
"""Manifest-driven Orthanc cleanup for one dataset (audit and other datasets preserved)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DATASETS = Path(__file__).resolve().parent
for entry in (ROOT, SCRIPTS_DATASETS):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from backend.governance import GovernanceError, GovernanceService  # noqa: E402
from backend.governance.t0 import PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION  # noqa: E402
from seed_orthanc import cleanup_orthanc  # noqa: E402

__all__ = ["cleanup_orthanc", "main"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Manifest-driven Orthanc cleanup")
    parser.add_argument("--dataset-id", default=PACS_DEMO_DATASET_ID)
    parser.add_argument("--version", default=PACS_DEMO_VERSION)
    parser.add_argument(
        "--orthanc-url",
        default=os.environ.get("MIA_DEMO_ORTHANC_URL", "http://127.0.0.1:8042"),
    )
    parser.add_argument("--username", default=os.environ.get("ORTHANC_USERNAME", "orthanc"))
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    args = parser.parse_args(argv)
    service = GovernanceService(args.workspace_root, args.data_root)
    try:
        result = cleanup_orthanc(
            service,
            args.dataset_id,
            args.version,
            orthanc_url=args.orthanc_url,
            username=args.username,
            password=os.environ.get("ORTHANC_PASSWORD", ""),
        )
    except GovernanceError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
