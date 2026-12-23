"""Command-line entry points for the standalone EEG Research Demo."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .errors import PipelineError
from .pipeline import analyze_edf


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="eeg_demo", description="MIA EEG Research Demo CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    analyze = sub.add_parser("analyze", help="Run the end-to-end pipeline on an EEGMMIDB EDF file")
    analyze.add_argument("path", help="Path to EEGMMIDB run 4/8/12 EDF")
    analyze.add_argument("--ica-mode", choices=("flagged", "none"), default="flagged")
    analyze.add_argument("--report-out", default="", help="Optional path to write the Pipeline Report JSON")
    analyze.add_argument("--json", action="store_true", help="Print full result JSON instead of summary")

    serve = sub.add_parser("serve", help="Start the demo web server")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8000)
    return parser


def _analysis_summary(result: dict) -> dict:
    report = result["report"]
    if report.get("review_only"):
        return {
            "run_id": result["run_id"],
            "input": report["input"]["filename"],
            "input_sha256": report["input"]["sha256"],
            "review_only": True,
            "review_only_reason": report.get("review_only_reason"),
            "ica_mode": report["ica"]["mode"],
            "ica_excluded_components": report["ica"]["excluded_components"],
            "ica_components": report["ica"]["n_components"],
            "psd_ml": None,
            "eegnet": None,
            "result_fingerprint": report["result_fingerprint"],
            "total_duration_ms": report["total_duration_ms"],
        }
    return {
        "run_id": result["run_id"],
        "input": report["input"]["filename"],
        "input_sha256": report["input"]["sha256"],
        "review_only": False,
        "epoch_count": report["preprocessing"]["epoch_count"],
        "ica_mode": report["ica"]["mode"],
        "ica_excluded_components": report["ica"]["excluded_components"],
        "psd_ml": {
            "probabilities": report["predictions"]["psd_ml"]["mean_probabilities"],
            "predicted": report["predictions"]["psd_ml"]["predicted_code"],
            "confidence": report["predictions"]["psd_ml"]["confidence"],
        },
        "eegnet": {
            "probabilities": report["predictions"]["eegnet"]["mean_probabilities"],
            "predicted": report["predictions"]["eegnet"]["predicted_code"],
            "confidence": report["predictions"]["eegnet"]["confidence"],
        },
        "result_fingerprint": report["result_fingerprint"],
        "total_duration_ms": report["total_duration_ms"],
    }


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.command == "analyze":
        try:
            result = analyze_edf(Path(args.path), ica_mode=args.ica_mode)
        except PipelineError as exc:
            print(json.dumps({"error": exc.to_dict()}, ensure_ascii=False), file=sys.stderr)
            return 2
        if args.report_out:
            target = Path(args.report_out)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(
                json.dumps(result["report"], ensure_ascii=False, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
            )
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(json.dumps(_analysis_summary(result), ensure_ascii=False, indent=2))
        return 0
    if args.command == "serve":
        import uvicorn

        uvicorn.run("eeg_demo.server:app", host=args.host, port=args.port, log_level="info")
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
