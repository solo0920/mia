"""Phase 3 5.9 heuristic vs PyTorch ranker comparison report generator.

Creates a synthetic multi-event FIF, runs the real sidecar worker with
`engine=heuristic` and `engine=pytorch`, and reports contract/metadata plus
candidate overlap and score differences. No clinical accuracy claim is made.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.eeg_patterns.phase1a_benchmark import BenchmarkSidecarClient  # noqa: E402
from backend.eeg_patterns.pytorch_ranker import PATTERN_RANKER_MODEL_ID, PATTERN_RANKER_MODEL_VERSION  # noqa: E402


def _build_fixture(path: Path) -> None:
    import mne

    sfreq = 160.0
    n_times = int(20 * sfreq)
    channels = ["C3", "C4", "Cz", "Pz"]
    rng = np.random.default_rng(11)
    kernel = np.ones(7) / 7.0
    data = np.stack(
        [np.convolve(rng.normal(0, 1, n_times), kernel, mode="same") * 4.0 for _ in range(4)]
    )
    width = max(4, int(round(0.04 * sfreq)))
    up = max(2, width // 2)
    down = width - up
    pulse = np.concatenate(
        [np.linspace(0.0, 100.0, up, endpoint=False), np.linspace(100.0, 0.0, down)]
    )
    for onset in (2.0, 7.5, 13.0):
        start = int(round(onset * sfreq))
        data[0, start : start + width] += pulse
        data[1, start : start + width] += pulse * 0.95
    # Low-voltage stretch to exercise a second pattern family.
    low = np.random.default_rng(23).normal(0.0, 1.2, n_times)
    for channel in range(4):
        data[channel, int(15 * sfreq) : int(17 * sfreq)] = low[int(15 * sfreq) : int(17 * sfreq)]
    info = mne.create_info(channels, sfreq, ch_types="eeg")
    raw = mne.io.RawArray(data * 1e-6, info, verbose="ERROR")
    raw.save(str(path), overwrite=True, verbose="ERROR")


def _search(client: BenchmarkSidecarClient, file_id: str, search_id: str, engine: str) -> dict[str, Any]:
    response = client.request(
        "detect_patterns",
        {"searchId": search_id, "fileId": file_id, "topN": 50, "engine": engine},
        timeout=60.0,
    )
    if response.get("ok") is not True:
        raise RuntimeError(f"search failed: {response}")
    return response["result"]


def _summary(result: dict[str, Any]) -> dict[str, Any]:
    groups = {}
    for group in result["results"]:
        candidates = group["candidates"]
        groups[group["kind"]] = {
            "totalCount": group["totalCount"],
            "returnedCount": group["returnedCount"],
            "topCandidates": [
                {
                    "id": candidate["id"],
                    "onsetSec": candidate["onsetSec"],
                    "durationSec": candidate["durationSec"],
                    "channels": candidate["channels"],
                    "score": candidate["score"],
                    "heuristicScore": candidate["features"].get("heuristicScore"),
                    "rankerScore": candidate["features"].get("rankerScore"),
                }
                for candidate in candidates[:5]
            ],
        }
    return {
        "engine": result.get("engine"),
        "parametersHash": result.get("parametersHash"),
        "modelMetadata": result.get("modelMetadata"),
        "groups": groups,
    }


def run_comparison() -> dict[str, Any]:
    temp_dir = Path(tempfile.mkdtemp(prefix="mia-pattern-pytorch-comparison-"))
    fixture = temp_dir / "comparison.fif"
    try:
        _build_fixture(fixture)
        client = BenchmarkSidecarClient()
        try:
            loaded = client.request("load", {"path": str(fixture)})
            if loaded.get("ok") is not True:
                raise RuntimeError(f"load failed: {loaded}")
            file_id = loaded["result"]["fileId"]
            heuristic = _search(client, file_id, "compare-heuristic", "heuristic")
            pytorch = _search(client, file_id, "compare-pytorch", "pytorch")
        finally:
            client.close()
        heuristic_summary = _summary(heuristic)
        pytorch_summary = _summary(pytorch)
        total_h = sum(group["totalCount"] for group in heuristic["results"])
        total_p = sum(group["totalCount"] for group in pytorch["results"])
        score_diffs: list[float] = []
        for kind in [group["kind"] for group in heuristic["results"]]:
            h_group = next(group for group in heuristic["results"] if group["kind"] == kind)
            p_group = next(group for group in pytorch["results"] if group["kind"] == kind)
            h_by_id = {candidate["id"]: candidate for candidate in h_group["candidates"]}
            for candidate in p_group["candidates"]:
                h_candidate = h_by_id.get(candidate["id"])
                if h_candidate:
                    score_diffs.append(
                        round(abs(candidate["score"] - h_candidate["score"]), 6)
                    )
        return {
            "fixture": {
                "name": "synthetic comparison (4ch x 20s @160Hz, 3 spikes + low-voltage segment)",
                "sizeBytes": fixture.stat().st_size,
            },
            "model": {
                "modelId": PATTERN_RANKER_MODEL_ID,
                "modelVersion": PATTERN_RANKER_MODEL_VERSION,
            },
            "heuristic": heuristic_summary,
            "pytorch": pytorch_summary,
            "comparison": {
                "totalCandidateCountHeuristic": total_h,
                "totalCandidateCountPytorch": total_p,
                "candidateCountEqual": total_h == total_p,
                "scoreDifferenceByReturnedId": {
                    "n": len(score_diffs),
                    "max": max(score_diffs) if score_diffs else None,
                    "mean": round(sum(score_diffs) / len(score_diffs), 6) if score_diffs else None,
                },
            },
            "note": "候選分數僅供同一 pattern 排序，不是機率；此為契約與差異對照，不宣稱準確度。",
        }
    finally:
        fixture.unlink(missing_ok=True)
        temp_dir.rmdir()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()
    result = run_comparison()
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
