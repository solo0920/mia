#!/usr/bin/env python3
"""Round-trip verification CLI for derived EEG-DICOM datasets.

Modes:
- ``local``: verify source EDF + materialized local Waveform DICOM (and manifest hashes)
- ``pacs``: download Waveform + SC preview via Orthanc WADO-RS, verify SHA-256/UID,
  decode the downloaded Waveform and compare with the original EDF

Failures return a non-zero exit code and never print secrets or PHI.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_dicom.roundtrip import RoundtripError, verify_local, verify_pacs  # noqa: E402
from backend.governance import GovernanceService  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify EEG-DICOM round-trip against the source EDF")
    parser.add_argument("--dataset", default="eegmmidb-s001r04-dicom")
    parser.add_argument("--version", default="1.0.0")
    parser.add_argument("--mode", choices=["local", "pacs", "both"], default="local")
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    parser.add_argument("--orthanc-url", default=None)
    parser.add_argument("--username", default=None)
    args = parser.parse_args(argv)
    service = GovernanceService(args.workspace_root, args.data_root)
    results: list[dict] = []
    try:
        if args.mode in ("local", "both"):
            results.append(verify_local(service, args.dataset, args.version))
        if args.mode in ("pacs", "both"):
            results.append(
                verify_pacs(
                    service,
                    args.dataset,
                    args.version,
                    orthanc_url=args.orthanc_url,
                    username=args.username,
                )
            )
    except RoundtripError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
        return 1
    except Exception as exc:  # pragma: no cover - defensive boundary, no secret output
        print(
            json.dumps(
                {
                    "ok": False,
                    "code": "ROUNDTRIP_FAILED",
                    "message": f"Round-trip 驗證失敗：{type(exc).__name__}",
                },
                ensure_ascii=False,
                indent=2,
                sort_keys=True,
            )
        )
        return 1
    if len(results) == 1:
        print(json.dumps(results[0], ensure_ascii=False, indent=2, sort_keys=True))
    else:
        print(json.dumps({"ok": True, "results": results}, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
