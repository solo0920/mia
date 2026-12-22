"""Phase 1A 2.11 float32 snapshot vs float64 reference precision tests."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.phase1a_benchmark import (  # noqa: E402
    PRECISION_TOLERANCES,
    build_precision_fixtures,
    measure_float32_precision,
)


def test_precision_fixtures_cover_all_six_kinds() -> None:
    fixtures = build_precision_fixtures()
    assert [fixture["kind"] for fixture in fixtures] == [
        "spike_sharp",
        "focal_delta",
        "generalized_slow",
        "low_voltage_flat",
        "spike_wave_3hz",
        "burst_suppression",
    ]
    assert all(fixture["snapshot64"].ndim == 2 for fixture in fixtures)
    assert all(fixture["snapshot64"].dtype.name == "float64" for fixture in fixtures)


def test_float32_detectors_and_ranking_match_float64_reference() -> None:
    summary = measure_float32_precision()
    overall = summary["overall"]
    assert overall["qualityStatusesIdentical"] is True
    assert overall["countsIdentical"] is True
    assert overall["channelsIdentical"] is True
    assert overall["idsIdentical"] is True
    assert overall["allWithinTolerance"] is True
    assert overall["maxOnsetDiffSec"] <= PRECISION_TOLERANCES["onsetSecAbs"]
    assert (
        overall["maxDurationDiffSec"] <= PRECISION_TOLERANCES["durationSecAbs"]
    )
    assert (
        overall["maxPeakTimeDiffSec"] <= PRECISION_TOLERANCES["peakTimeSecAbs"]
    )
    assert overall["maxScoreDiff"] <= PRECISION_TOLERANCES["scoreAbs"]
    assert (
        overall["maxPeakAmplitudeRelDiff"]
        <= PRECISION_TOLERANCES["peakAmplitudeRelative"]
        or overall["maxPeakAmplitudeAbsDiff"]
        <= PRECISION_TOLERANCES["peakAmplitudeAbs"]
    )

    by_kind = {item["kind"]: item for item in summary["perKind"]}
    assert set(by_kind) == {
        "spike_sharp",
        "focal_delta",
        "generalized_slow",
        "low_voltage_flat",
        "spike_wave_3hz",
        "burst_suppression",
    }
    for item in by_kind.values():
        assert item["countsIdentical"] is True
        assert item["totalCount32"] == item["totalCount64"]
        assert item["totalCount32"] >= 1
        assert item["returnedCount32"] == item["totalCount32"]
        assert item["channelsIdentical"] is True
        assert item["peakChannelsIdentical"] is True
        assert item["idsIdentical"] is True
        assert item["qualityStatusesIdentical"] is True
        assert item["maxOnsetDiffSec"] <= PRECISION_TOLERANCES["onsetSecAbs"]
        assert item["maxDurationDiffSec"] <= PRECISION_TOLERANCES["durationSecAbs"]
        assert item["maxPeakTimeDiffSec"] <= PRECISION_TOLERANCES["peakTimeSecAbs"]
        assert item["maxScoreDiff"] <= PRECISION_TOLERANCES["scoreAbs"]

    # Duplicate candidates were merged under NMS for every kind, and Top-N
    # truncation agreed between float32 and float64 ranking.
    for kind, counts in summary["nmsDuplicateCounts"].items():
        assert counts["float32TotalCount"] == counts["float64TotalCount"]
        assert counts["float32TotalCount"] == by_kind[kind]["totalCount32"]
    for kind, item in summary["topN2Truncated"].items():
        expected_returned = min(by_kind[kind]["totalCount32"], 2)
        assert item["float32Truncated"] == item["float64Truncated"]
        assert item["float32Truncated"] == (by_kind[kind]["totalCount32"] > 2)
        assert item["returnedCount"] == expected_returned
    assert any(
        item["float32Truncated"]
        for item in summary["topN2Truncated"].values()
    )
