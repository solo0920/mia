"""Versioned model loading and dual-branch inference for the EEG demo."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn

from backend.server.analysis import compute_band_features
from backend.training.eegnet import build_eegnet

from .errors import PipelineError
from .preprocessing import BAND_NAMES, CANONICAL_CHANNELS, CLASS_CODES, SFREQ_HZ

ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"
MODEL_MANIFEST_NAME = "model_manifest.json"
PSD_ARTIFACT_NAME = "psd_classifier.pt"
EEGNET_ARTIFACT_NAME = "eegnet.pt"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sd_round(value: float, digits: int = 6) -> float:
    return round(float(value), digits)


def psd_feature_vector(band_features: dict[str, Any]) -> np.ndarray:
    """Flatten per-channel log absolute + relative band powers (16 * 5 * 2 = 160)."""
    values: list[float] = []
    n_channels = len(CANONICAL_CHANNELS)
    absolute = band_features["abs"]
    relative = band_features["rel"]
    for channel_index in range(n_channels):
        for band in BAND_NAMES:
            absolute_power = max(float(absolute[band][channel_index]), 0.0)
            values.append(float(np.log10(absolute_power + 1e-6)))
            values.append(float(relative[band][channel_index]))
    return np.asarray(values, dtype=np.float32)


def psd_features_from_epochs(epochs_volts: np.ndarray, sfreq: float = SFREQ_HZ) -> np.ndarray:
    rows: list[np.ndarray] = []
    device = torch.device("cpu")
    for epoch in epochs_volts:
        features = compute_band_features(np.asarray(epoch, dtype=np.float64), float(sfreq), device)
        rows.append(psd_feature_vector(features))
    if not rows:
        return np.zeros((0, len(CANONICAL_CHANNELS) * len(BAND_NAMES) * 2), dtype=np.float32)
    return np.stack(rows, axis=0)


def normalize_epochs_for_eegnet(epochs_volts: np.ndarray) -> np.ndarray:
    """Per-epoch, per-channel z-score used by both training and inference."""
    array = np.asarray(epochs_volts, dtype=np.float32)
    mean = array.mean(axis=2, keepdims=True)
    std = array.std(axis=2, keepdims=True)
    std = np.where(std < 1e-6, 1.0, std)
    return ((array - mean) / std).astype(np.float32)


class PSDClassifier(nn.Module):
    def __init__(self, input_dim: int, n_classes: int = 2) -> None:
        super().__init__()
        self.linear = nn.Linear(input_dim, n_classes)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.linear(x)


@dataclass
class LoadedModel:
    model_id: str
    version: str
    artifact_sha256: str
    metrics: dict[str, Any]
    metadata: dict[str, Any]
    module: Any


@dataclass
class ModelBundle:
    manifest: dict[str, Any]
    manifest_sha256: str
    psd_model: LoadedModel
    eegnet_model: LoadedModel
    psd_mean: torch.Tensor
    psd_std: torch.Tensor

    def info(self) -> dict[str, Any]:
        return {
            "manifest_sha256": self.manifest_sha256,
            "created_at": self.manifest.get("created_at"),
            "dataset": self.manifest.get("dataset"),
            "task": self.manifest.get("task"),
            "artifacts": {
                "psd_ml": {
                    "id": self.psd_model.model_id,
                    "version": self.psd_model.version,
                    "artifact_sha256": self.psd_model.artifact_sha256,
                    "metrics": self.psd_model.metrics,
                },
                "eegnet": {
                    "id": self.eegnet_model.model_id,
                    "version": self.eegnet_model.version,
                    "artifact_sha256": self.eegnet_model.artifact_sha256,
                    "metrics": self.eegnet_model.metrics,
                },
            },
            "evaluation": self.manifest.get("evaluation"),
        }


def _torch_load(path: Path) -> dict[str, Any]:
    try:
        return torch.load(path, map_location="cpu", weights_only=True)  # type: ignore[return-value]
    except TypeError:
        return torch.load(path, map_location="cpu")  # type: ignore[return-value]


def _verify_artifact(artifacts_dir: Path, entry: dict[str, Any]) -> Path:
    raw_path = str(entry.get("path") or "")
    if not raw_path or Path(raw_path).name != raw_path:
        raise PipelineError("MODEL_ARTIFACT_INVALID", "model manifest artifact path 無效", status_code=500)
    path = (artifacts_dir / raw_path).resolve()
    if artifacts_dir.resolve() not in path.parents:
        raise PipelineError("MODEL_ARTIFACT_INVALID", "model artifact 路徑跳脫 artifacts 目錄", status_code=500)
    if not path.is_file():
        raise PipelineError("MODEL_ARTIFACT_MISSING", f"缺少模型檔案：{raw_path}", status_code=500)
    expected = str(entry.get("sha256") or "")
    actual = sha256_file(path)
    if not expected or actual != expected:
        raise PipelineError(
            "MODEL_ARTIFACT_HASH_MISMATCH",
            f"模型檔案 SHA-256 不符：{raw_path}",
            status_code=500,
            details={"expected": expected, "actual": actual, "artifact": raw_path},
        )
    return path


def load_model_bundle(artifacts_dir: str | Path | None = None) -> ModelBundle:
    directory = Path(artifacts_dir) if artifacts_dir else ARTIFACTS_DIR
    manifest_path = directory / MODEL_MANIFEST_NAME
    if not manifest_path.is_file():
        raise PipelineError("MODEL_MANIFEST_MISSING", "找不到 model_manifest.json", status_code=500)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_sha = sha256_file(manifest_path)
    artifacts = manifest.get("artifacts") or []
    by_role = {str(item.get("role")): item for item in artifacts}
    for role in ("psd_ml", "eegnet"):
        if role not in by_role:
            raise PipelineError("MODEL_MANIFEST_INVALID", f"model manifest 缺少 {role} artifact", status_code=500)

    psd_entry = by_role["psd_ml"]
    eegnet_entry = by_role["eegnet"]
    psd_path = _verify_artifact(directory, psd_entry)
    eegnet_path = _verify_artifact(directory, eegnet_entry)

    try:
        psd_checkpoint = _torch_load(psd_path)
        psd_config = psd_checkpoint["config"]
        psd_module = PSDClassifier(int(psd_config["input_dim"]), int(psd_config.get("n_classes", 2)))
        psd_module.load_state_dict(psd_checkpoint["state_dict"])
        psd_module.eval()
        psd_mean = torch.as_tensor(psd_checkpoint["mean"], dtype=torch.float32)
        psd_std = torch.as_tensor(psd_checkpoint["std"], dtype=torch.float32)
        psd_std = torch.where(psd_std.abs() < 1e-8, torch.ones_like(psd_std), psd_std)

        eegnet_checkpoint = _torch_load(eegnet_path)
        eegnet_config = eegnet_checkpoint["config"]
        eegnet_module = build_eegnet(
            n_classes=int(eegnet_config.get("n_classes", 2)),
            channels=int(eegnet_config["channels"]),
            samples=int(eegnet_config["samples"]),
            config=eegnet_config,
        )
        eegnet_module.load_state_dict(eegnet_checkpoint["state_dict"])
        eegnet_module.eval()
    except PipelineError:
        raise
    except Exception as exc:
        raise PipelineError("MODEL_LOAD_FAILED", f"模型載入失敗：{exc}", status_code=500) from exc

    psd_model = LoadedModel(
        model_id="psd_ml_logreg",
        version=str(psd_entry.get("version", "0.1.0")),
        artifact_sha256=str(psd_entry["sha256"]),
        metrics=dict(psd_entry.get("metrics") or {}),
        metadata=psd_config,
        module=psd_module,
    )
    eegnet_model = LoadedModel(
        model_id="eegnet",
        version=str(eegnet_entry.get("version", "0.1.0")),
        artifact_sha256=str(eegnet_entry["sha256"]),
        metrics=dict(eegnet_entry.get("metrics") or {}),
        metadata=eegnet_config,
        module=eegnet_module,
    )
    return ModelBundle(
        manifest=manifest,
        manifest_sha256=manifest_sha,
        psd_model=psd_model,
        eegnet_model=eegnet_model,
        psd_mean=psd_mean,
        psd_std=psd_std,
    )


def _softmax_np(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=1, keepdims=True)
    exps = np.exp(shifted)
    return exps / np.sum(exps, axis=1, keepdims=True)


def predict_psd(bundle: ModelBundle, features: np.ndarray) -> np.ndarray:
    tensor = torch.as_tensor(features, dtype=torch.float32)
    normalized = (tensor - bundle.psd_mean) / bundle.psd_std
    with torch.no_grad():
        logits = bundle.psd_model.module(normalized).cpu().numpy()
    return _softmax_np(np.asarray(logits, dtype=np.float64))


def predict_eegnet(bundle: ModelBundle, epochs_volts: np.ndarray) -> np.ndarray:
    normalized = normalize_epochs_for_eegnet(epochs_volts)
    tensor = torch.from_numpy(normalized).unsqueeze(1)  # [N, 1, C, T]
    with torch.no_grad():
        logits = bundle.eegnet_model.module(tensor).cpu().numpy()
    return _softmax_np(np.asarray(logits, dtype=np.float64))


def aggregate_predictions(
    probabilities: np.ndarray,
    labels: np.ndarray,
    onsets_sec: np.ndarray,
    codes: list[str],
) -> dict[str, Any]:
    probs = np.asarray(probabilities, dtype=np.float64)
    labels_array = np.asarray(labels, dtype=np.int64)
    if probs.ndim != 2 or probs.shape[1] != 2 or not np.all(np.isfinite(probs)):
        raise PipelineError("PREDICTION_INVALID", "模型輸出機率格式無效", status_code=500)
    mean_probs = probs.mean(axis=0)
    mean_probs = mean_probs / mean_probs.sum()
    predicted_index = int(np.argmax(mean_probs))
    predicted_labels = np.argmax(probs, axis=1)
    per_trial: list[dict[str, Any]] = []
    for index in range(len(probs)):
        label_index = int(labels_array[index])
        per_trial.append(
            {
                "trial": index + 1,
                "onset_sec": round(float(onsets_sec[index]), 5),
                "label_code": str(codes[index]),
                "label_index": label_index,
                "probabilities": {
                    CLASS_CODES[0]: sd_round(probs[index, 0]),
                    CLASS_CODES[1]: sd_round(probs[index, 1]),
                },
                "predicted_code": CLASS_CODES[int(predicted_labels[index])],
                "correct": bool(int(predicted_labels[index]) == label_index),
            }
        )
    accuracy = float(np.mean(predicted_labels == labels_array)) if len(labels_array) else 0.0
    return {
        "mean_probabilities": {
            CLASS_CODES[0]: sd_round(mean_probs[0]),
            CLASS_CODES[1]: sd_round(mean_probs[1]),
        },
        "predicted_index": predicted_index,
        "predicted_code": CLASS_CODES[predicted_index],
        "confidence": sd_round(float(np.max(mean_probs))),
        "trial_accuracy": sd_round(accuracy),
        "n_trials": int(len(probs)),
        "per_trial": per_trial,
    }
