#!/usr/bin/env python3
"""Convert one continuous EDF file into deterministic EEG DICOM outputs.

Outputs are written only after all validation and rendering succeed; failures
never leave partial DICOM files in ``--staging-dir``. The JSON result contains
the provenance fields needed to build a governed derived-dataset manifest.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_dicom import EegDicomError, convert_edf_to_dicom  # noqa: E402
from backend.eeg_dicom.converter import CONVERTER_VERSION  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Convert raw EDF EEG to DICOM Waveform + SC preview")
    parser.add_argument("input", help="來源 EDF 檔案路徑")
    parser.add_argument("--staging-dir", required=True, help="輸出暫存目錄（成功後才寫入）")
    parser.add_argument("--provenance-out", default=None, help="選填：另存 provenance JSON 的路徑")
    parser.add_argument(
        "--converter-version",
        default=CONVERTER_VERSION,
        help="覆寫 converter 版本（僅供測試確定性 UID 派生用）",
    )
    args = parser.parse_args(argv)
    source = Path(args.input)
    staging = Path(args.staging_dir)
    try:
        result = convert_edf_to_dicom(
            source,
            staging_dir=staging,
            converter_version=args.converter_version,
        )
    except EegDicomError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
        return 1
    except Exception as exc:  # pragma: no cover - defensive boundary
        print(
            json.dumps(
                {
                    "ok": False,
                    "code": "CONVERSION_FAILED",
                    "message": f"轉換失敗：{type(exc).__name__}",
                },
                ensure_ascii=False,
                indent=2,
                sort_keys=True,
            )
        )
        return 1
    if args.provenance_out:
        out_path = Path(args.provenance_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
