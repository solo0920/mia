#!/usr/bin/env python3
"""Trial-read a Routine Scalp EEG Waveform DICOM against the Viewer data contract.

This is the T1 pre-check for the future TypeScript ``DicomWaveformSummary``
contract: it verifies that channel descriptors, sampling/time range and
annotations are all present before T2/T3 work starts.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_dicom import EegDicomError, decode_waveform  # noqa: E402
from backend.eeg_dicom.converter import WAVEFORM_SOP_CLASS_UID  # noqa: E402


def read_contract(path: Path | str) -> dict[str, Any]:
    decoded = decode_waveform(path)
    channels = []
    required_channel_fields = (
        "index",
        "label",
        "coded_source",
        "unit",
        "sensitivity",
        "correction_factor",
        "baseline",
        "bits_stored",
    )
    for channel in decoded["channels"]:
        missing = [field for field in required_channel_fields if channel.get(field) is None]
        if missing:
            raise EegDicomError(
                "CONTRACT_FIELD_MISSING",
                f"channel {channel.get('index')} 缺少欄位：{', '.join(missing)}",
            )
        channels.append(
            {
                "index": channel["index"],
                "label": channel["label"],
                "codedSource": channel["coded_source"],
                "unit": channel["unit"],
                "sensitivity": channel["sensitivity"],
                "correctionFactor": channel["correction_factor"],
                "baseline": channel["baseline"],
                "bitsStored": channel["bits_stored"],
            }
        )
    annotations = []
    for annot in decoded["annotations"]:
        annotations.append(
            {
                "onsetSec": annot["onset"],
                "durationSec": annot["duration"],
                "text": annot["text"],
                "samplePositions": annot["sample_positions"],
                "channelIndexes": [0],
            }
        )
    contract = {
        "contractVersion": 1,
        "sopClassUid": decoded["sop_class_uid"],
        "sopInstanceUid": decoded["sop_instance_uid"],
        "studyInstanceUid": decoded["study_instance_uid"],
        "seriesInstanceUid": decoded["series_instance_uid"],
        "modality": decoded["modality"],
        "hasWaveformData": True,
        "multiplexGroups": decoded["multiplex_groups"],
        "channels": channels,
        "samplingFrequency": decoded["sampling_frequency"],
        "sampleCount": decoded["sample_count"],
        "durationSec": decoded["duration_sec"],
        "timeRange": {"startSec": 0.0, "endSec": decoded["duration_sec"]},
        "bitsAllocated": decoded["bits_allocated"],
        "bitsStored": decoded["bits_stored"],
        "sampleInterpretation": decoded["sample_interpretation"],
        "annotations": annotations,
    }
    if contract["sopClassUid"] != WAVEFORM_SOP_CLASS_UID:
        raise EegDicomError("CONTRACT_SOP_CLASS_MISMATCH", "不是 Routine Scalp EEG Waveform")
    if not contract["channels"] or contract["samplingFrequency"] <= 0 or contract["durationSec"] <= 0:
        raise EegDicomError("CONTRACT_FIELD_MISSING", "Waveform summary 必要欄位不完整")
    return contract


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read T1 waveform DICOM via Viewer data contract")
    parser.add_argument("dicom")
    parser.add_argument("--summary-only", action="store_true")
    args = parser.parse_args(argv)
    try:
        contract = read_contract(args.dicom)
    except EegDicomError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2, sort_keys=True))
        return 1
    if args.summary_only:
        output = {
            **{k: contract[k] for k in (
                "contractVersion",
                "sopClassUid",
                "sopInstanceUid",
                "modality",
                "hasWaveformData",
                "multiplexGroups",
                "samplingFrequency",
                "sampleCount",
                "durationSec",
                "timeRange",
                "bitsAllocated",
                "bitsStored",
                "sampleInterpretation",
            )},
            "channelCount": len(contract["channels"]),
            "firstChannel": contract["channels"][0],
            "lastChannel": contract["channels"][-1],
            "annotationCount": len(contract["annotations"]),
            "firstAnnotation": contract["annotations"][0] if contract["annotations"] else None,
        }
    else:
        output = contract
    print(json.dumps(output, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
