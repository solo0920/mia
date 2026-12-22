"""Phase 1A 2.10 candidate ranking and NMS tests (backend-only)."""

from __future__ import annotations

import copy
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.contracts import (  # noqa: E402
    pattern_parameters,
    pattern_parameters_hash,
)
from backend.eeg_patterns.ranking import (  # noqa: E402
    dedupe_and_rank_group,
    nms_parameters,
    rank_and_dedupe_groups,
)


def candidate(
    kind: str,
    *,
    maturity: str | None = None,
    onset: float,
    duration: float,
    channels: list[str],
    peak_channel: str,
    score: float,
    peak_time: float | None = None,
    peak_amplitude: float = 50.0,
    features: dict[str, Any] | None = None,
    warnings: list[str] | None = None,
    artifacts: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "id": "",
        "kind": kind,
        "maturity": maturity or ("priority" if kind in {
            "spike_sharp",
            "focal_delta",
            "generalized_slow",
            "low_voltage_flat",
        } else "experimental"),
        "onsetSec": onset,
        "durationSec": duration,
        "channels": list(channels),
        "peakChannel": peak_channel,
        "peakTimeSec": onset if peak_time is None else peak_time,
        "peakAmplitudeUv": peak_amplitude,
        "score": score,
        "features": dict(features or {}),
        "qualityWarnings": list(warnings or []),
        "artifactEvidence": list(artifacts or []),
    }


def test_point_like_nms_merges_and_keeps_boundaries() -> None:
    group = {
        "kind": "spike_sharp",
        "maturity": "priority",
        "candidates": [
            candidate(
                "spike_sharp",
                onset=1.0,
                duration=0.05,
                channels=["F3", "C3"],
                peak_channel="F3",
                score=0.9,
                peak_time=1.01,
                peak_amplitude=80.0,
                features={"subtype": "spike", "channelSupport": 2},
                warnings=["C3: line-noise"],
                artifacts=["eye_movement_like"],
            ),
            candidate(
                "spike_sharp",
                onset=1.08,
                duration=0.05,
                channels=["C3", "F3", "O1"],
                peak_channel="C3",
                score=0.7,
                peak_time=1.09,
                peak_amplitude=60.0,
                features={"subtype": "sharp_wave", "channelSupport": 3},
                warnings=["F3: high-frequency-noise", "C3: line-noise"],
                artifacts=["muscle_like"],
            ),
            # onset 1.131 is more than 0.10 s from merged onset 1.0: no merge.
            candidate(
                "spike_sharp",
                onset=1.131,
                duration=0.05,
                channels=["F3", "C3"],
                peak_channel="F3",
                score=0.6,
            ),
            # Exact 0.10 s boundary with overlapping channels merges.
            candidate(
                "spike_sharp",
                onset=2.0,
                duration=0.04,
                channels=["P3", "P4"],
                peak_channel="P3",
                score=0.5,
            ),
            candidate(
                "spike_sharp",
                onset=2.10,
                duration=0.04,
                channels=["P3", "P4"],
                peak_channel="P4",
                score=0.4,
            ),
            # Same peakChannel merges even when channel overlap ratio is 0.25.
            candidate(
                "spike_sharp",
                onset=3.0,
                duration=0.04,
                channels=["F3", "C3", "P3", "O1"],
                peak_channel="F3",
                score=0.8,
            ),
            candidate(
                "spike_sharp",
                onset=3.05,
                duration=0.04,
                channels=["F3", "C4", "P4", "O2"],
                peak_channel="F3",
                score=0.7,
            ),
            # Close in time but disjoint channels and different peak channel.
            candidate(
                "spike_sharp",
                onset=4.0,
                duration=0.04,
                channels=["F3", "C3", "P3", "O1"],
                peak_channel="F3",
                score=0.8,
            ),
            candidate(
                "spike_sharp",
                onset=4.05,
                duration=0.04,
                channels=["F4", "C4", "P4", "O2"],
                peak_channel="F4",
                score=0.7,
            ),
        ],
    }
    result = dedupe_and_rank_group(group, top_n=50)
    assert result["kind"] == "spike_sharp"
    assert result["maturity"] == "priority"
    assert result["totalCount"] == 6
    assert result["returnedCount"] == 6
    assert result["truncated"] is False

    merged = result["candidates"][0]
    assert merged["score"] == 0.9
    assert merged["onsetSec"] == 1.0
    assert abs(merged["durationSec"] - 0.13) < 1e-9
    assert merged["channels"] == ["C3", "F3", "O1"]
    assert merged["peakChannel"] == "F3"
    assert merged["peakTimeSec"] == 1.01
    assert merged["peakAmplitudeUv"] == 80.0
    assert merged["features"] == {"subtype": "spike", "channelSupport": 2}
    assert merged["qualityWarnings"] == [
        "C3: line-noise",
        "F3: high-frequency-noise",
    ]
    assert merged["artifactEvidence"] == ["eye_movement_like", "muscle_like"]
    assert merged["id"] == "spike_sharp-1"

    boundary_merge = next(
        item for item in result["candidates"] if abs(item["onsetSec"] - 2.0) < 1e-9
    )
    assert "{:.6f}".format(boundary_merge["durationSec"]) == "0.140000"
    assert boundary_merge["channels"] == ["P3", "P4"]
    assert boundary_merge["peakChannel"] == "P3"

    same_peak_merge = next(
        item for item in result["candidates"] if abs(item["onsetSec"] - 3.0) < 1e-9
    )
    assert same_peak_merge["channels"] == ["C3", "C4", "F3", "O1", "O2", "P3", "P4"]
    assert abs(same_peak_merge["durationSec"] - 0.09) < 1e-9

    disjoint = [
        item
        for item in result["candidates"]
        if 4.0 - 1e-9 <= item["onsetSec"] <= 4.05 + 1e-9
    ]
    assert len(disjoint) == 2
    assert [item["channels"] for item in disjoint] == [
        ["C3", "F3", "O1", "P3"],
        ["C4", "F4", "O2", "P4"],
    ]


def test_interval_like_nms_time_and_channel_overlap_rules() -> None:
    group = {
        "kind": "focal_delta",
        "maturity": "priority",
        "candidates": [
            # Overlap 1 / min(3,3) = 0.333 < 0.5: no merge despite channels.
            candidate(
                "focal_delta",
                onset=10.0,
                duration=3.0,
                channels=["C3", "C4"],
                peak_channel="C3",
                score=0.8,
                features={"deltaRatio": 0.6},
            ),
            candidate(
                "focal_delta",
                onset=12.0,
                duration=3.0,
                channels=["C3"],
                peak_channel="C3",
                score=0.7,
                features={"deltaRatio": 0.5},
            ),
            # Overlap 2 / 4 = 0.5 and channel overlap 1.0: merge.
            candidate(
                "focal_delta",
                onset=20.0,
                duration=4.0,
                channels=["C3", "C4"],
                peak_channel="C3",
                score=0.9,
                features={"deltaRatio": 0.8, "source": "high"},
                warnings=["C4: line-noise"],
                artifacts=["eye_movement_like"],
            ),
            candidate(
                "focal_delta",
                onset=22.0,
                duration=4.0,
                channels=["C3", "C4"],
                peak_channel="C4",
                score=0.6,
                features={"deltaRatio": 0.5, "source": "low"},
                warnings=["C3: high-frequency-noise"],
                artifacts=["muscle_like"],
            ),
            # Time overlap 0.75 but disjoint channels: no merge.
            candidate(
                "focal_delta",
                onset=30.0,
                duration=4.0,
                channels=["C3", "C4"],
                peak_channel="C3",
                score=0.8,
            ),
            candidate(
                "focal_delta",
                onset=31.0,
                duration=4.0,
                channels=["P3", "P4"],
                peak_channel="P3",
                score=0.7,
            ),
        ],
    }
    result = dedupe_and_rank_group(group, top_n=50)
    assert result["kind"] == "focal_delta"
    assert result["totalCount"] == 5
    assert result["returnedCount"] == 5
    assert result["truncated"] is False

    merged = result["candidates"][0]
    assert merged["score"] == 0.9
    assert merged["onsetSec"] == 20.0
    assert abs(merged["durationSec"] - 6.0) < 1e-9
    assert merged["channels"] == ["C3", "C4"]
    assert merged["peakChannel"] == "C3"
    assert merged["features"] == {"deltaRatio": 0.8, "source": "high"}
    assert merged["qualityWarnings"] == [
        "C3: high-frequency-noise",
        "C4: line-noise",
    ]
    assert merged["artifactEvidence"] == ["eye_movement_like", "muscle_like"]

    onset10 = [item for item in result["candidates"] if item["onsetSec"] == 10.0]
    onset12 = [item for item in result["candidates"] if item["onsetSec"] == 12.0]
    assert len(onset10) == 1 and len(onset12) == 1
    onset30 = [item for item in result["candidates"] if item["onsetSec"] == 30.0]
    onset31 = [item for item in result["candidates"] if item["onsetSec"] == 31.0]
    assert len(onset30) == 1 and len(onset31) == 1


def test_interval_like_transitive_merge_updates_bounds() -> None:
    group = {
        "kind": "generalized_slow",
        "maturity": "priority",
        "candidates": [
            candidate(
                "generalized_slow",
                onset=40.0,
                duration=2.0,
                channels=["F3", "F4"],
                peak_channel="F3",
                score=0.9,
            ),
            candidate(
                "generalized_slow",
                onset=41.0,
                duration=3.0,
                channels=["F3", "F4"],
                peak_channel="F3",
                score=0.8,
            ),
            candidate(
                "generalized_slow",
                onset=43.0,
                duration=2.0,
                channels=["F3", "F4"],
                peak_channel="F4",
                score=0.7,
            ),
            candidate(
                "generalized_slow",
                onset=46.0,
                duration=2.0,
                channels=["F3", "F4"],
                peak_channel="F3",
                score=0.6,
            ),
        ],
    }
    result = dedupe_and_rank_group(group, top_n=50)
    assert result["totalCount"] == 2
    first = result["candidates"][0]
    assert first["onsetSec"] == 40.0
    assert abs(first["durationSec"] - 5.0) < 1e-9
    assert first["score"] == 0.9
    second = result["candidates"][1]
    assert second["onsetSec"] == 46.0
    assert abs(second["durationSec"] - 2.0) < 1e-9


def test_different_kinds_are_never_merged() -> None:
    spike = {
        "kind": "spike_sharp",
        "maturity": "priority",
        "candidates": [
            candidate(
                "spike_sharp",
                onset=5.0,
                duration=0.05,
                channels=["C3", "C4"],
                peak_channel="C3",
                score=0.9,
            )
        ],
    }
    delta = {
        "kind": "focal_delta",
        "maturity": "priority",
        "candidates": [
            candidate(
                "focal_delta",
                onset=5.0,
                duration=0.05,
                channels=["C3", "C4"],
                peak_channel="C3",
                score=0.9,
            )
        ],
    }
    results = rank_and_dedupe_groups([spike, delta], top_n=50)
    assert [group["kind"] for group in results] == ["spike_sharp", "focal_delta"]
    assert [group["totalCount"] for group in results] == [1, 1]
    assert all(group["returnedCount"] == 1 for group in results)
    assert [group["candidates"][0]["kind"] for group in results] == [
        "spike_sharp",
        "focal_delta",
    ]


def test_ranking_tie_break_top_n_and_repeated_stability() -> None:
    candidates = [
        candidate(
            "focal_delta",
            onset=5.0,
            duration=0.5,
            channels=["C3", "C4", "P3"],
            peak_channel="C3",
            score=0.8,
        ),
        candidate(
            "focal_delta",
            onset=6.0,
            duration=0.5,
            channels=["C3", "C4", "P3"],
            peak_channel="C3",
            score=0.9,
        ),
        candidate(
            "focal_delta",
            onset=4.0,
            duration=0.5,
            channels=["C3", "C4", "P3"],
            peak_channel="C3",
            score=0.8,
        ),
        candidate(
            "focal_delta",
            onset=4.0,
            duration=0.5,
            channels=["P4", "O1", "O2"],
            peak_channel="P4",
            score=0.8,
        ),
        candidate(
            "focal_delta",
            onset=4.0,
            duration=0.5,
            channels=["P4", "C4", "T4"],
            peak_channel="P4",
            score=0.8,
        ),
    ]
    group = {"kind": "focal_delta", "maturity": "priority", "candidates": candidates}
    snapshot = copy.deepcopy(group)

    result = dedupe_and_rank_group(group, top_n=50)
    assert result["totalCount"] == 5
    assert result["returnedCount"] == 5
    assert result["truncated"] is False
    assert [item["onsetSec"] for item in result["candidates"]] == [
        6.0,
        4.0,
        4.0,
        4.0,
        5.0,
    ]
    assert [item["peakChannel"] for item in result["candidates"][1:4]] == [
        "C3",
        "P4",
        "P4",
    ]
    assert [item["id"] for item in result["candidates"]] == [
        f"focal_delta-{idx}" for idx in range(1, 6)
    ]

    limited = dedupe_and_rank_group(group, top_n=3)
    assert limited["totalCount"] == 5
    assert limited["returnedCount"] == 3
    assert limited["truncated"] is True
    assert [item["id"] for item in limited["candidates"]] == [
        "focal_delta-1",
        "focal_delta-2",
        "focal_delta-3",
    ]
    assert [item["peakChannel"] for item in limited["candidates"]] == [
        "C3",
        "C3",
        "P4",
    ]

    repeated = dedupe_and_rank_group(group, top_n=50)
    assert repeated == result
    # Input candidates are not mutated by dedupe/ranking.
    assert group == snapshot


def test_nms_parameters_are_exposed_in_pattern_parameters() -> None:
    expected = {
        "pointLikeMaxOnsetDiffSec": 0.1,
        "timeOverlapRatio": 0.5,
        "channelOverlapRatio": 0.5,
        "pointLikeKinds": ["spike_sharp"],
        "intervalLikeKinds": [
            "focal_delta",
            "generalized_slow",
            "low_voltage_flat",
            "spike_wave_3hz",
            "burst_suppression",
        ],
    }
    assert nms_parameters() == expected
    parameters = pattern_parameters({"topN": 50, "blockChannels": 2})
    assert parameters["nms"] == expected
    assert len(pattern_parameters_hash(parameters)) == 64
    changed = copy.deepcopy(parameters)
    changed["nms"]["timeOverlapRatio"] = 0.6
    assert pattern_parameters_hash(changed) != pattern_parameters_hash(parameters)
