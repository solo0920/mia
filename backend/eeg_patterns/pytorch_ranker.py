"""Phase 3 5.9 PyTorch candidate ranker integration.

The heuristic detectors remain the baseline candidate generator. When the
`pytorch` engine is requested, a compact PyTorch 1D-CNN ranker re-scores the
heuristic candidates using their existing feature dicts before NMS/Top-N
ranking. Outputs stay on the existing EegPatternCandidate contract; model
metadata is attached to every search result. Any model load/inference failure
falls back to the heuristic scores without losing candidates.
"""

from __future__ import annotations

import hashlib
import math
import os
from typing import Any

HEURISTIC_ENGINE = "heuristic"
PYTORCH_ENGINE = "pytorch"
PATTERN_ENGINE_VALUES = (HEURISTIC_ENGINE, PYTORCH_ENGINE)
HEURISTIC_ENGINE_VERSION = "heuristic-baseline-1.0.0"
PYTORCH_ENGINE_VERSION = "pattern-ranker-1.0.0"
PATTERN_RANKER_MODEL_ID = "eeg-pattern-ranker"
PATTERN_RANKER_MODEL_VERSION = "0.1.0"
PATTERN_RANKER_FEATURE_SCHEMA_VERSION = "pattern-ranker-features-1"
PATTERN_RANKER_WEIGHTS_VERSION = "seeded-20261222"
PATTERN_RANKER_SEED = 20261222
FEATURE_DIM = 18
CHECKPOINT_ENV = "MIA_PATTERN_RANKER_CHECKPOINT"
FORCE_FAILURE_ENV = "MIA_PATTERN_RANKER_FORCE_FAILURE"

_KIND_ORDER = (
    "spike_sharp",
    "focal_delta",
    "generalized_slow",
    "low_voltage_flat",
    "spike_wave_3hz",
    "burst_suppression",
)


def normalize_engine(value: Any) -> str:
    if value is None or value == "":
        return HEURISTIC_ENGINE
    if not isinstance(value, str) or value not in PATTERN_ENGINE_VALUES:
        raise ValueError("engine 必須是 heuristic 或 pytorch")
    return value


def _safe_float(value: Any, default: float = 0.0) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if math.isfinite(number) else default


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, value))


def _checkpoint_info() -> tuple[str | None, str | None]:
    checkpoint = os.environ.get(CHECKPOINT_ENV, "").strip()
    if not checkpoint:
        return None, None
    try:
        digest = hashlib.sha256()
        with open(checkpoint, "rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return checkpoint, f"{PATTERN_RANKER_WEIGHTS_VERSION}-ckpt-{digest.hexdigest()[:12]}"
    except OSError:
        return checkpoint, f"{PATTERN_RANKER_WEIGHTS_VERSION}-ckpt-unreadable"


def static_metadata(engine: str) -> dict[str, Any]:
    resolved = normalize_engine(engine)
    if resolved == HEURISTIC_ENGINE:
        return {
            "engine": HEURISTIC_ENGINE,
            "engineVersion": HEURISTIC_ENGINE_VERSION,
            "modelId": None,
            "modelVersion": None,
            "weightsVersion": None,
            "weightSource": None,
            "featureSchemaVersion": None,
        }
    checkpoint, checkpoint_weights = _checkpoint_info()
    if checkpoint is not None:
        weight_source = f"checkpoint:{checkpoint}"
        weights_version = checkpoint_weights or PATTERN_RANKER_WEIGHTS_VERSION
    else:
        weight_source = f"deterministic-seed:{PATTERN_RANKER_SEED}"
        weights_version = PATTERN_RANKER_WEIGHTS_VERSION
    return {
        "engine": PYTORCH_ENGINE,
        "engineVersion": PYTORCH_ENGINE_VERSION,
        "modelId": PATTERN_RANKER_MODEL_ID,
        "modelVersion": PATTERN_RANKER_MODEL_VERSION,
        "weightsVersion": weights_version,
        "weightSource": weight_source,
        "featureSchemaVersion": PATTERN_RANKER_FEATURE_SCHEMA_VERSION,
    }


def heuristic_metadata() -> dict[str, Any]:
    return {
        **static_metadata(HEURISTIC_ENGINE),
        "torchVersion": None,
        "device": None,
        "fallbackToHeuristic": False,
        "fallbackReason": None,
    }


def fallback_metadata(reason: str) -> dict[str, Any]:
    return {
        **static_metadata(PYTORCH_ENGINE),
        "torchVersion": None,
        "device": None,
        "fallbackToHeuristic": True,
        "fallbackReason": str(reason)[:300],
    }


def _candidate_vector(candidate: dict[str, Any]) -> list[float]:
    features = candidate.get("features") if isinstance(candidate.get("features"), dict) else {}
    kind = str(candidate.get("kind", ""))
    values = [
        _clamp01(_safe_float(candidate.get("score"))),
        _clamp01(math.log1p(abs(_safe_float(candidate.get("peakAmplitudeUv")))) / 5.0),
        _clamp01(math.log1p(max(0.0, _safe_float(candidate.get("durationSec")) * 1000.0)) / 7.0),
        _clamp01(len(candidate.get("channels", []) or []) / 8.0),
        _clamp01(len(candidate.get("qualityWarnings", []) or []) / 4.0),
        _clamp01(len(candidate.get("artifactEvidence", []) or []) / 4.0),
        _clamp01(_safe_float(features.get("artifactPenalty"))),
        _clamp01(_safe_float(features.get("channelSupport")) / 8.0),
        _clamp01(math.log1p(abs(_safe_float(features.get("peakAbsAmplitudeUv")))) / 5.0),
        _clamp01(math.log1p(abs(_safe_float(features.get("backgroundSigmaUv")))) / 3.0),
        _clamp01(_safe_float(features.get("durationMs")) / 1000.0),
        _clamp01(
            math.log1p(
                abs(
                    _safe_float(
                        features.get("ratio", features.get("amplitudeUv", 0.0))
                    )
                )
            )
            / 5.0
        ),
    ]
    one_hot = [1.0 if kind == item else 0.0 for item in _KIND_ORDER]
    vector = values + one_hot
    if len(vector) < FEATURE_DIM:
        vector.extend([0.0] * (FEATURE_DIM - len(vector)))
    return vector[:FEATURE_DIM]


def _load_model() -> tuple[Any, dict[str, Any]]:
    if os.environ.get(FORCE_FAILURE_ENV, "").strip().lower() in {"1", "true", "yes", "on"}:
        raise RuntimeError("PyTorch ranker 強制失敗（測試用環境變數）")
    import torch

    class PatternRankerNet(torch.nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.conv1 = torch.nn.Conv1d(1, 8, kernel_size=3, padding=1)
            self.conv2 = torch.nn.Conv1d(8, 8, kernel_size=3, padding=1)
            self.head = torch.nn.Sequential(
                torch.nn.Flatten(),
                torch.nn.Linear(8 * FEATURE_DIM, 24),
                torch.nn.ReLU(),
                torch.nn.Linear(24, 1),
                torch.nn.Sigmoid(),
            )

        def forward(self, inputs: Any) -> Any:
            hidden = torch.relu(self.conv1(inputs))
            hidden = torch.relu(self.conv2(hidden))
            return self.head(hidden).squeeze(-1)

    with torch.random.fork_rng(devices=[]):
        torch.manual_seed(PATTERN_RANKER_SEED)
        model = PatternRankerNet()
    metadata = static_metadata(PYTORCH_ENGINE)
    checkpoint = os.environ.get(CHECKPOINT_ENV, "").strip()
    if checkpoint:
        state = torch.load(checkpoint, map_location="cpu", weights_only=True)
        if isinstance(state, dict) and isinstance(state.get("state_dict"), dict):
            state = state["state_dict"]
        model.load_state_dict(state)
    model.eval()
    metadata.update(
        {
            "torchVersion": getattr(torch, "__version__", None),
            "device": "cpu",
            "fallbackToHeuristic": False,
            "fallbackReason": None,
        }
    )
    return model, metadata


def apply_pytorch_ranker(
    groups: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Re-score heuristic candidate groups using the PyTorch ranker model."""

    model, metadata = _load_model()
    import torch

    with torch.no_grad():
        for group in groups:
            candidates = group.get("candidates", []) or []
            if not candidates:
                continue
            scores: list[float] = []
            for start in range(0, len(candidates), 256):
                batch = candidates[start : start + 256]
                vectors = [_candidate_vector(candidate) for candidate in batch]
                tensor = torch.tensor(vectors, dtype=torch.float32).unsqueeze(1)
                outputs = model(tensor).tolist()
                if isinstance(outputs, (int, float)):
                    outputs = [outputs]
                scores.extend(float(value) for value in outputs)
            for candidate, model_score in zip(candidates, scores):
                heuristic_score = _clamp01(_safe_float(candidate.get("score")))
                ranker_score = _clamp01(model_score)
                final_score = round(
                    _clamp01(0.5 * heuristic_score + 0.5 * ranker_score), 4
                )
                features = (
                    dict(candidate.get("features"))
                    if isinstance(candidate.get("features"), dict)
                    else {}
                )
                features["heuristicScore"] = round(heuristic_score, 4)
                features["rankerScore"] = round(ranker_score, 4)
                features["rankerModelId"] = metadata["modelId"]
                features["rankerModelVersion"] = metadata["modelVersion"]
                features["rankerWeightsVersion"] = metadata["weightsVersion"]
                candidate["score"] = final_score
                candidate["features"] = features
    return groups, metadata
