#!/usr/bin/env python3
"""CLI for governed EEG pattern external-validation metrics (no downloads)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.external_validation import evaluate_validation_files, _canonical_json, _sha256_text


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, help="Local approved annotation/candidate JSON bundle")
    parser.add_argument("--approval", required=True, help="Authorization record JSON")
    parser.add_argument("--output", help="Optional output evidence JSON path")
    parser.add_argument("--tolerance-sec", type=float, default=0.5)
    args = parser.parse_args(argv)
    try:
        report = evaluate_validation_files(args.input, args.approval, tolerance_sec=args.tolerance_sec)
        text = json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        if args.output:
            output = Path(args.output)
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(text, encoding="utf-8")
            print(json.dumps({"ok": True, "output": str(output), "report_sha256": report["report_sha256"]}))
        else:
            print(text, end="")
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
