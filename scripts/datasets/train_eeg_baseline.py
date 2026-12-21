#!/usr/bin/env python3
"""CLI entry for EEG baseline training through the Python governance gate."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.governance import GovernanceError, GovernanceService  # noqa: E402
from backend.training import train_baseline  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MIA EEG baseline（gate + MNE + EEGNet）")
    parser.add_argument("dataset_id", nargs="?", default="eegmmidb")
    parser.add_argument("--version", default="1.0.0")
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    parser.add_argument("--output-dir", default=None)
    parser.add_argument("--run-id", default=None)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--epochs", type=int, default=12)
    parser.add_argument("--k-folds", type=int, default=5)
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--max-epochs-per-recording", type=int, default=None)
    parser.add_argument("--max-channels", type=int, default=None)
    parser.add_argument("--device", default="auto")
    args = parser.parse_args(argv)
    config = {
        "seed": args.seed,
        "epochs": args.epochs,
        "k_folds": args.k_folds,
        "batch_size": args.batch_size,
        "max_epochs_per_recording": args.max_epochs_per_recording,
        "max_channels": args.max_channels,
        "device": args.device,
    }
    service = GovernanceService(args.workspace_root, args.data_root)
    try:
        result = train_baseline(
            service,
            args.dataset_id,
            args.version,
            config=config,
            run_id=args.run_id,
            output_dir=args.output_dir,
        )
    except (GovernanceError, ValueError) as exc:
        if isinstance(exc, GovernanceError):
            print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
        else:
            print(json.dumps({"ok": False, "code": "TRAINING_FAILED", "message": str(exc)}, ensure_ascii=False, indent=2))
        return 1
    summary = {key: value for key, value in result.items() if key != "lineage"}
    print(json.dumps(summary, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
