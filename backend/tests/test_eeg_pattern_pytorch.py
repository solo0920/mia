"""Phase 3 5.9 PyTorch detector/ranker contract and comparison tests."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.contracts import PATTERN_KINDS, pattern_parameters_hash  # noqa: E402
from backend.eeg_patterns.phase1a_benchmark import BenchmarkSidecarClient  # noqa: E402
from backend.eeg_patterns.pytorch_ranker import (  # noqa: E402
    FORCE_FAILURE_ENV,
    PATTERN_RANKER_MODEL_ID,
    PATTERN_RANKER_MODEL_VERSION,
    PYTORCH_ENGINE,
    apply_pytorch_ranker,
    static_metadata,
)

FIXTURE_EDF = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"


def _sample_group() -> list[dict[str, Any]]:
    return [
        {
            "kind": "spike_sharp",
            "maturity": "priority",
            "candidates": [
                {
                    "id": "",
                    "kind": "spike_sharp",
                    "maturity": "priority",
                    "onsetSec": 1.0,
                    "durationSec": 0.05,
                    "channels": ["Fz", "Cz"],
                    "peakChannel": "Fz",
                    "peakTimeSec": 1.02,
                    "peakAmplitudeUv": 100.0,
                    "score": 0.8,
                    "features": {
                        "artifactPenalty": 0.0,
                        "channelSupport": 2,
                        "peakAbsAmplitudeUv": 100.0,
                        "backgroundSigmaUv": 4.0,
                        "durationMs": 50.0,
                    },
                    "qualityWarnings": [],
                    "artifactEvidence": [],
                },
                {
                    "id": "",
                    "kind": "spike_sharp",
                    "maturity": "priority",
                    "onsetSec": 3.0,
                    "durationSec": 0.05,
                    "channels": ["Cz"],
                    "peakChannel": "Cz",
                    "peakTimeSec": 3.02,
                    "peakAmplitudeUv": 50.0,
                    "score": 0.4,
                    "features": {
                        "artifactPenalty": 0.05,
                        "channelSupport": 1,
                        "peakAbsAmplitudeUv": 50.0,
                        "backgroundSigmaUv": 4.0,
                        "durationMs": 50.0,
                    },
                    "qualityWarnings": ["single-channel-support"],
                    "artifactEvidence": [],
                },
            ],
        }
    ]


def test_pytorch_ranker_preserves_candidate_contract_and_metadata() -> None:
    groups = _sample_group()
    ranked, metadata = apply_pytorch_ranker(groups)
    assert metadata["engine"] == PYTORCH_ENGINE
    assert metadata["modelId"] == PATTERN_RANKER_MODEL_ID
    assert metadata["modelVersion"] == PATTERN_RANKER_MODEL_VERSION
    assert metadata["fallbackToHeuristic"] is False
    assert metadata["torchVersion"]
    assert metadata["weightsVersion"]
    assert metadata["featureSchemaVersion"] == "pattern-ranker-features-1"
    static = static_metadata(PYTORCH_ENGINE)
    assert static["engineVersion"] == metadata["engineVersion"]
    assert static["modelId"] == metadata["modelId"]
    for candidate in ranked[0]["candidates"]:
        heuristic_score = candidate["features"]["heuristicScore"]
        ranker_score = candidate["features"]["rankerScore"]
        assert abs(candidate["score"] - (0.5 * heuristic_score + 0.5 * ranker_score)) <= 0.0002
        assert candidate["features"]["rankerModelId"] == PATTERN_RANKER_MODEL_ID
        assert candidate["features"]["rankerModelVersion"] == PATTERN_RANKER_MODEL_VERSION
        assert 0.0 <= candidate["score"] <= 1.0
        assert {
            "id",
            "kind",
            "maturity",
            "onsetSec",
            "durationSec",
            "channels",
            "peakChannel",
            "peakTimeSec",
            "peakAmplitudeUv",
            "score",
            "features",
            "qualityWarnings",
            "artifactEvidence",
        } <= set(candidate)


def _make_spike_fifo(path: Path) -> None:
    import mne

    sfreq = 160.0
    n_times = int(6 * sfreq)
    channels = ["C3", "C4", "Cz", "Pz"]
    rng = np.random.default_rng(11)
    data = np.stack(
        [np.convolve(rng.normal(0, 1, n_times), np.ones(7) / 7.0, mode="same") * 4.0 for _ in range(4)]
    )
    start = int(round(2.0 * sfreq))
    width = max(4, int(round(0.04 * sfreq)))
    up = max(2, width // 2)
    down = width - up
    pulse = np.concatenate(
        [np.linspace(0.0, 100.0, up, endpoint=False), np.linspace(100.0, 0.0, down)]
    )
    data[0, start : start + width] += pulse
    data[1, start : start + width] += pulse * 0.95
    info = mne.create_info(channels, sfreq, ch_types="eeg")
    raw = mne.io.RawArray(data * 1e-6, info, verbose="ERROR")
    raw.save(str(path), overwrite=True, verbose="ERROR")


def _search_with_client(client: BenchmarkSidecarClient, file_id: str, search_id: str, engine: str) -> dict[str, Any]:
    response = client.request(
        "detect_patterns",
        {"searchId": search_id, "fileId": file_id, "topN": 50, "engine": engine},
        timeout=30.0,
    )
    assert response.get("ok") is True, response
    return response["result"]


def test_sidecar_engine_switch_comparison_and_fallback(tmp_path: Path) -> None:
    fixture = tmp_path / "spike.fif"
    _make_spike_fifo(fixture)
    client = BenchmarkSidecarClient()
    try:
        loaded = client.request("load", {"path": str(fixture)})
        assert loaded.get("ok") is True, loaded
        file_id = loaded["result"]["fileId"]
        heuristic = _search_with_client(client, file_id, "heuristic-1", "heuristic")
        pytorch = _search_with_client(client, file_id, "pytorch-1", "pytorch")

        assert heuristic["engine"] == "heuristic"
        assert heuristic["modelMetadata"]["engine"] == "heuristic"
        assert heuristic["parameters"]["engine"] == "heuristic"
        assert heuristic["parametersHash"] == pattern_parameters_hash(heuristic["parameters"])
        assert pytorch["engine"] == "pytorch"
        assert pytorch["modelMetadata"]["engine"] == "pytorch"
        assert pytorch["modelMetadata"]["modelId"] == PATTERN_RANKER_MODEL_ID
        assert pytorch["modelMetadata"]["modelVersion"] == PATTERN_RANKER_MODEL_VERSION
        assert pytorch["modelMetadata"]["fallbackToHeuristic"] is False
        assert pytorch["parameters"]["engine"] == "pytorch"
        assert pytorch["parametersHash"] == pattern_parameters_hash(pytorch["parameters"])
        assert pytorch["parametersHash"] != heuristic["parametersHash"]
        assert set(pytorch["detectorVersions"]) == {kind for kind, _ in PATTERN_KINDS}

        def spike_candidates(result: dict[str, Any]) -> list[dict[str, Any]]:
            group = next(group for group in result["results"] if group["kind"] == "spike_sharp")
            return group["candidates"]

        heuristic_spikes = spike_candidates(heuristic)
        pytorch_spikes = spike_candidates(pytorch)
        assert heuristic_spikes, "synthetic spike should be detected"
        assert len(pytorch_spikes) == len(heuristic_spikes)
        for candidate in pytorch_spikes:
            assert {
                "id",
                "kind",
                "maturity",
                "onsetSec",
                "durationSec",
                "channels",
                "peakChannel",
                "peakTimeSec",
                "peakAmplitudeUv",
                "score",
                "features",
                "qualityWarnings",
                "artifactEvidence",
            } <= set(candidate)
            assert "heuristicScore" in candidate["features"]
            assert "rankerScore" in candidate["features"]
            assert candidate["features"]["rankerModelId"] == PATTERN_RANKER_MODEL_ID
            assert candidate["kind"] == "spike_sharp"
            assert 0.0 <= candidate["score"] <= 1.0
    finally:
        client.close()

    fallback_client = BenchmarkSidecarClient(env={FORCE_FAILURE_ENV: "1"})
    try:
        loaded = fallback_client.request("load", {"path": str(fixture)})
        assert loaded.get("ok") is True, loaded
        fallback = _search_with_client(
            fallback_client, loaded["result"]["fileId"], "pytorch-fallback", "pytorch"
        )
        assert fallback["engine"] == "pytorch"
        assert fallback["modelMetadata"]["fallbackToHeuristic"] is True
        assert fallback["modelMetadata"]["fallbackReason"]
        fallback_spikes = next(
            group for group in fallback["results"] if group["kind"] == "spike_sharp"
        )["candidates"]
        assert fallback_spikes
        assert all("rankerScore" not in candidate["features"] for candidate in fallback_spikes)
    finally:
        fallback_client.close()
