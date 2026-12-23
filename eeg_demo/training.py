"""Reproducible training and subject-wise evaluation CLI for the EEG demo.

Usage:
    python -m eeg_demo.training \
      --manifest datasets/manifests/eegmmidb/1.0.0.json \
      --data-root var/mia-data/raw/eegmmidb/1.0.0 \
      --out eeg_demo/artifacts \
      --demo-subject S030
"""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import random
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import mne
import numpy as np
import torch
import torch.nn as nn

from backend.pytorch_workbench.automation.baselines import evaluate_csp_lda
from backend.pytorch_workbench.metrics import compute_classification_metrics
from backend.training.eegnet import build_eegnet
from backend.training.preprocess import build_subject_splits

from .models import (
    PSDClassifier,
    normalize_epochs_for_eegnet,
    psd_features_from_epochs,
    sha256_file,
)
from .preprocessing import (
    CANONICAL_CHANNELS,
    CLASS_CODES,
    EPOCH_SAMPLES,
    ICA_CONFIG,
    SFREQ_HZ,
    TASK_CLASSES,
    TMAX_SEC,
    TMIN_SEC,
    extract_epochs,
    prepare_file,
)

SUPPORTED_RUNS = (4, 8, 12)
RUN_PATTERN = re.compile(r"^(S\d{3})/(S\d{3})R(\d{2})\.edf$")
PREPROCESS_CACHE_VERSION = "eeg-demo-preprocess-v2-rank-aware"
ARTIFACT_VERSION = "0.2.0"
PREREGISTRATION_PATH = Path(__file__).resolve().parent / "A1_PREREGISTRATION.md"
PSD_TRAIN_CONFIG = {
    "input_dim": len(CANONICAL_CHANNELS) * 5 * 2,
    "n_classes": 2,
    "epochs": 200,
    "learning_rate": 0.01,
    "weight_decay": 1e-4,
    "seed": 42,
    "normalization": "train_fold_zscore",
    "optimizer": "Adam",
    "loss": "cross_entropy",
    "model": "linear_softmax",
}
EEGNET_TRAIN_CONFIG = {
    "n_classes": 2,
    "channels": len(CANONICAL_CHANNELS),
    "samples": EPOCH_SAMPLES,
    "epochs": 12,
    "batch_size": 32,
    "learning_rate": 0.001,
    "seed": 42,
    "optimizer": "Adam",
    "loss": "cross_entropy",
    "F1": 8,
    "D": 2,
    "F2": 16,
    "kernel_length": 64,
    "dropout": 0.25,
    "input_normalization": "per_epoch_channel_zscore",
}
DATASET_ATTRIBUTION = (
    "EEG Motor Movement/Imagery Dataset (eegmmidb 1.0.0), Schalk et al., PhysioNet, "
    "DOI 10.13026/C28G6P, licensed under ODC-By-1.0."
)
RESEARCH_NOTICE = (
    "Research and education demo only. Not a clinical diagnostic device; "
    "not for emotion recognition; no clinical accuracy is claimed."
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _seed_everything(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)


@dataclass
class ManifestRecord:
    subject: str
    run: int
    relative_path: str
    path: Path
    sha256: str
    size_bytes: int
    license_id: str


def load_training_records(
    manifest_path: str | Path,
    data_root: str | Path,
    *,
    runs: tuple[int, ...] = SUPPORTED_RUNS,
) -> tuple[list[ManifestRecord], str, dict[str, Any]]:
    manifest_file = Path(manifest_path)
    if not manifest_file.is_file():
        raise FileNotFoundError(f"manifest 不存在：{manifest_file}")
    raw_bytes = manifest_file.read_bytes()
    manifest_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    manifest = json.loads(raw_bytes.decode("utf-8"))
    root = Path(data_root)
    records: list[ManifestRecord] = []
    missing_files: list[str] = []
    for entry in manifest.get("entries", []):
        relative = str(entry.get("path", ""))
        match = RUN_PATTERN.match(relative)
        if not match:
            continue
        subject = match.group(1)
        run_number = int(match.group(3))
        if run_number not in runs:
            continue
        file_path = root / relative
        if not file_path.is_file():
            missing_files.append(relative)
            continue
        expected = str(entry.get("source_sha256", ""))
        actual = sha256_file(file_path)
        if not expected or actual != expected:
            raise ValueError(
                f"MANIFEST_SHA256_MISMATCH: {relative} expected={expected} actual={actual}"
            )
        size_expected = entry.get("size_bytes")
        if isinstance(size_expected, int) and size_expected != file_path.stat().st_size:
            raise ValueError(f"MANIFEST_SIZE_MISMATCH: {relative}")
        records.append(
            ManifestRecord(
                subject=subject,
                run=run_number,
                relative_path=relative,
                path=file_path,
                sha256=actual,
                size_bytes=int(file_path.stat().st_size),
                license_id=str(entry.get("license_id", "ODC-By-1.0")),
            )
        )
    if missing_files:
        preview = ", ".join(missing_files[:5])
        raise FileNotFoundError(
            f"資料根目錄缺少 {len(missing_files)} 個 manifest 檔案（例如 {preview}）"
        )
    records.sort(key=lambda item: (item.subject, item.run, item.relative_path))
    subjects = sorted({item.subject for item in records})
    if not records:
        raise ValueError("manifest 中找不到 run 4/8/12 的 EEGMMIDB 檔案")
    meta = {
        "manifest_path": str(manifest_file),
        "manifest_sha256": manifest_sha256,
        "dataset_id": manifest.get("dataset_id", "eegmmidb"),
        "version": manifest.get("version", "1.0.0"),
        "attribution": manifest.get("attribution", DATASET_ATTRIBUTION),
        "citation": manifest.get("citation"),
        "license": "ODC-By-1.0",
        "runs": list(runs),
        "subjects": subjects,
        "file_count": len(records),
    }
    return records, manifest_sha256, meta


def _cache_key(record: ManifestRecord) -> str:
    config = {
        "version": PREPROCESS_CACHE_VERSION,
        "sha256": record.sha256,
        "channels": CANONICAL_CHANNELS,
        "sfreq": SFREQ_HZ,
        "epoch": [TMIN_SEC, TMAX_SEC, EPOCH_SAMPLES],
        "ica": ICA_CONFIG,
        "ica_mode": "flagged",
    }
    return hashlib.sha256(
        json.dumps(config, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def preprocess_record_cached(
    record: ManifestRecord,
    cache_dir: Path | None,
) -> dict[str, np.ndarray]:
    key = _cache_key(record)
    cache_path = (cache_dir / f"{key}.npz") if cache_dir is not None else None
    if cache_path is not None and cache_path.is_file():
        with np.load(cache_path) as data:
            return {
                "epochs": np.asarray(data["epochs"], dtype=np.float32),
                "labels": np.asarray(data["labels"], dtype=np.int64),
                "onsets": np.asarray(data["onsets"], dtype=np.float64),
                "features": np.asarray(data["features"], dtype=np.float32),
            }
    prepared = prepare_file(record.path, ica_mode="flagged")
    epoch_data = extract_epochs(prepared)
    features = psd_features_from_epochs(epoch_data.data_volts, SFREQ_HZ)
    payload = {
        "epochs": np.asarray(epoch_data.data_volts, dtype=np.float32),
        "labels": np.asarray(epoch_data.labels, dtype=np.int64),
        "onsets": np.asarray(epoch_data.onsets_sec, dtype=np.float64),
        "features": np.asarray(features, dtype=np.float32),
    }
    if cache_path is not None:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = cache_path.with_suffix(".tmp.npz")
        np.savez_compressed(tmp_path, **payload)
        tmp_path.replace(cache_path)
    return payload


def build_training_dataset(
    records: list[ManifestRecord],
    *,
    cache_dir: Path | None,
    progress: bool = True,
) -> dict[str, Any]:
    all_epochs: list[np.ndarray] = []
    all_labels: list[np.ndarray] = []
    all_features: list[np.ndarray] = []
    subjects: list[str] = []
    runs: list[int] = []
    files: list[dict[str, Any]] = []
    started = time.perf_counter()
    for index, record in enumerate(records, start=1):
        payload = preprocess_record_cached(record, cache_dir)
        n = int(payload["labels"].shape[0])
        all_epochs.append(payload["epochs"])
        all_labels.append(payload["labels"])
        all_features.append(payload["features"])
        subjects.extend([record.subject] * n)
        runs.extend([record.run] * n)
        files.append(
            {
                "path": record.relative_path,
                "sha256": record.sha256,
                "size_bytes": record.size_bytes,
                "subject": record.subject,
                "run": record.run,
                "license_id": record.license_id,
                "epochs": n,
            }
        )
        if progress and (index % 10 == 0 or index == len(records)):
            print(
                f"[preprocess] {index}/{len(records)} files, "
                f"subjects={len(set(subjects))}, elapsed={time.perf_counter()-started:.1f}s",
                flush=True,
            )
    epochs = np.concatenate(all_epochs, axis=0).astype(np.float32)
    labels = np.concatenate(all_labels, axis=0).astype(np.int64)
    features = np.concatenate(all_features, axis=0).astype(np.float32)
    return {
        "epochs": epochs,
        "labels": labels,
        "features": features,
        "subjects": np.asarray(subjects),
        "runs": np.asarray(runs, dtype=np.int64),
        "files": files,
    }


def _train_psd_module(
    features: np.ndarray,
    labels: np.ndarray,
    *,
    seed: int = 42,
    epochs: int = 200,
    learning_rate: float = 0.01,
    weight_decay: float = 1e-4,
) -> tuple[PSDClassifier, np.ndarray, np.ndarray, float]:
    x = np.asarray(features, dtype=np.float32)
    y = np.asarray(labels, dtype=np.int64)
    mean = x.mean(axis=0)
    std = x.std(axis=0)
    std = np.where(std < 1e-6, 1.0, std).astype(np.float32)
    normalized = (x - mean) / std
    _seed_everything(seed)
    model = PSDClassifier(x.shape[1], n_classes=2)
    optimizer = torch.optim.Adam(model.parameters(), lr=learning_rate, weight_decay=weight_decay)
    criterion = nn.CrossEntropyLoss()
    tensor_x = torch.from_numpy(normalized).float()
    tensor_y = torch.from_numpy(y).long()
    loss_value = 0.0
    for _ in range(epochs):
        optimizer.zero_grad()
        logits = model(tensor_x)
        loss = criterion(logits, tensor_y)
        loss.backward()
        optimizer.step()
        loss_value = float(loss.item())
    model.eval()
    return model, mean.astype(np.float32), std.astype(np.float32), loss_value


def _predict_psd_np(
    model: PSDClassifier,
    mean: np.ndarray,
    std: np.ndarray,
    features: np.ndarray,
) -> np.ndarray:
    x = (np.asarray(features, dtype=np.float32) - mean) / std
    with torch.no_grad():
        logits = model(torch.from_numpy(x).float()).numpy().astype(np.float64)
    shifted = logits - logits.max(axis=1, keepdims=True)
    exps = np.exp(shifted)
    return exps / exps.sum(axis=1, keepdims=True)


def _train_eegnet_module(
    epochs_array: np.ndarray,
    labels: np.ndarray,
    *,
    seed: int = 42,
    epochs: int = 12,
    batch_size: int = 32,
    learning_rate: float = 0.001,
    config: dict[str, Any] | None = None,
) -> nn.Module:
    cfg = dict(EEGNET_TRAIN_CONFIG)
    if config:
        cfg.update(config)
    _seed_everything(seed)
    x = normalize_epochs_for_eegnet(epochs_array)
    y = np.asarray(labels, dtype=np.int64)
    model = build_eegnet(
        n_classes=int(cfg["n_classes"]),
        channels=int(cfg["channels"]),
        samples=int(cfg["samples"]),
        config=cfg,
    )
    optimizer = torch.optim.Adam(model.parameters(), lr=learning_rate)
    criterion = nn.CrossEntropyLoss()
    tensor_x = torch.from_numpy(x).unsqueeze(1)  # [N, 1, C, T]
    tensor_y = torch.from_numpy(y).long()
    n = len(tensor_x)
    for epoch_index in range(epochs):
        model.train()
        generator = torch.Generator().manual_seed(seed + epoch_index)
        permutation = torch.randperm(n, generator=generator)
        for start in range(0, n, batch_size):
            index = permutation[start : start + batch_size]
            optimizer.zero_grad()
            logits = model(tensor_x[index])
            loss = criterion(logits, tensor_y[index])
            loss.backward()
            optimizer.step()
    model.eval()
    return model


def _predict_eegnet_np(model: nn.Module, epochs_array: np.ndarray) -> np.ndarray:
    x = normalize_epochs_for_eegnet(epochs_array)
    with torch.no_grad():
        logits = model(torch.from_numpy(x).unsqueeze(1)).numpy().astype(np.float64)
    shifted = logits - logits.max(axis=1, keepdims=True)
    exps = np.exp(shifted)
    return exps / exps.sum(axis=1, keepdims=True)


def _metric_subset(y_true: np.ndarray, probabilities: np.ndarray) -> dict[str, Any]:
    predicted = np.argmax(probabilities, axis=1).astype(np.int64)
    result = compute_classification_metrics(
        np.asarray(y_true, dtype=np.int64),
        predicted,
        list(CLASS_CODES),
        probabilities=probabilities,
    )
    return {
        "accuracy": result["accuracy"],
        "balancedAccuracy": result["balancedAccuracy"],
        "macroF1": result["macroF1"],
        "aurocMacro": result.get("aurocMacro"),
        "logLoss": result.get("logLoss"),
        "ece": result.get("ece"),
        "epochCount": result["epochCount"],
        "confusionMatrix": result["confusionMatrix"],
    }


def _csp_metric_subset(train_epochs, train_labels, test_epochs, test_labels) -> dict[str, Any]:
    result = evaluate_csp_lda(
        np.asarray(train_epochs, dtype=np.float64),
        np.asarray(train_labels, dtype=np.int64),
        np.asarray(test_epochs, dtype=np.float64),
        np.asarray(test_labels, dtype=np.int64),
        list(CLASS_CODES),
    )
    if not result.get("available"):
        return {"available": False, "reason": result.get("reason")}
    metrics = dict(result.get("metrics") or {})
    return {"available": True, "metrics": metrics}


def _mean_std(folds: list[dict[str, Any]], model_key: str, metric: str) -> dict[str, float | None]:
    values: list[float] = []
    for fold in folds:
        entry = fold.get(model_key) or {}
        value = None
        if model_key == "csp_lda":
            if entry.get("available"):
                value = (entry.get("metrics") or {}).get(metric)
        else:
            value = entry.get(metric)
        if isinstance(value, (int, float)) and np.isfinite(value):
            values.append(float(value))
    if not values:
        return {"mean": None, "std": None, "n": 0}
    return {
        "mean": round(float(np.mean(values)), 6),
        "std": round(float(np.std(values)), 6),
        "n": len(values),
    }


def _summary_metrics(folds: list[dict[str, Any]], model_key: str) -> dict[str, Any]:
    keys = ("accuracy", "balancedAccuracy", "macroF1", "logLoss", "ece")
    out = {key: _mean_std(folds, model_key, key) for key in keys}
    if model_key != "csp_lda":
        out["aurocMacro"] = _mean_std(folds, model_key, "aurocMacro")
    return out


def train_and_export(
    *,
    manifest_path: str | Path,
    data_root: str | Path,
    out_dir: str | Path,
    cache_dir: str | Path | None,
    demo_subject: str = "S030",
    k_folds: int = 5,
    seed: int = 42,
    skip_cv: bool = False,
) -> dict[str, Any]:
    started_at = _utc_now()
    records, manifest_sha256, dataset_meta = load_training_records(manifest_path, data_root)
    demo_subject = demo_subject.strip().upper()
    training_records = [record for record in records if record.subject != demo_subject]
    holdout_records = [record for record in records if record.subject == demo_subject]
    if not holdout_records:
        raise ValueError(f"manifest 中找不到 demo subject {demo_subject} 的檔案")
    if not training_records:
        raise ValueError("排除 demo subject 後沒有訓練資料")
    cache_path = Path(cache_dir) if cache_dir else None
    print(
        f"[dataset] files={len(records)} training_files={len(training_records)} "
        f"holdout_files={len(holdout_records)} subjects={len(dataset_meta['subjects'])} runs={SUPPORTED_RUNS}",
        flush=True,
    )
    dataset = build_training_dataset(training_records, cache_dir=cache_path)
    holdout_dataset = build_training_dataset(holdout_records, cache_dir=cache_path)
    print(
        f"[dataset] training epochs={dataset['epochs'].shape} holdout epochs={holdout_dataset['epochs'].shape}",
        flush=True,
    )

    folds_report: list[dict[str, Any]] = []
    if not skip_cv:
        metadata = [{"subject": subject} for subject in sorted(set(dataset["subjects"].tolist()))]
        splits = build_subject_splits(metadata, k_folds=k_folds, seed=seed)
        for split in splits:
            fold_index = int(split["fold"])
            train_mask = np.isin(dataset["subjects"], split["train_subjects"])
            val_mask = np.isin(dataset["subjects"], split["val_subjects"])
            assert not set(split["train_subjects"]).intersection(split["val_subjects"])
            train_epochs = dataset["epochs"][train_mask]
            train_labels = dataset["labels"][train_mask]
            val_epochs = dataset["epochs"][val_mask]
            val_labels = dataset["labels"][val_mask]
            train_features = dataset["features"][train_mask]
            val_features = dataset["features"][val_mask]
            _seed_everything(seed + fold_index)
            psd_model, psd_mean, psd_std, _ = _train_psd_module(
                train_features,
                train_labels,
                seed=seed + fold_index,
                epochs=int(PSD_TRAIN_CONFIG["epochs"]),
                learning_rate=float(PSD_TRAIN_CONFIG["learning_rate"]),
                weight_decay=float(PSD_TRAIN_CONFIG["weight_decay"]),
            )
            psd_probs = _predict_psd_np(psd_model, psd_mean, psd_std, val_features)
            psd_metrics = _metric_subset(val_labels, psd_probs)
            eegnet_model = _train_eegnet_module(
                train_epochs,
                train_labels,
                seed=seed + fold_index,
                epochs=int(EEGNET_TRAIN_CONFIG["epochs"]),
                batch_size=int(EEGNET_TRAIN_CONFIG["batch_size"]),
                learning_rate=float(EEGNET_TRAIN_CONFIG["learning_rate"]),
            )
            eegnet_probs = _predict_eegnet_np(eegnet_model, val_epochs)
            eegnet_metrics = _metric_subset(val_labels, eegnet_probs)
            csp_metrics = _csp_metric_subset(train_epochs, train_labels, val_epochs, val_labels)
            fold_entry = {
                "fold": fold_index,
                "train_subjects": split["train_subjects"],
                "val_subjects": split["val_subjects"],
                "train_epochs": int(len(train_labels)),
                "val_epochs": int(len(val_labels)),
                "psd_ml": psd_metrics,
                "eegnet": eegnet_metrics,
                "csp_lda": csp_metrics,
            }
            folds_report.append(fold_entry)
            print(
                f"[cv fold {fold_index}] psd_bal_acc={psd_metrics['balancedAccuracy']:.4f} "
                f"eegnet_bal_acc={eegnet_metrics['balancedAccuracy']:.4f} "
                f"csp_bal_acc={(csp_metrics.get('metrics') or {}).get('balancedAccuracy')}",
                flush=True,
            )

    print("[final] training PSD+ML and EEGNet on subjects excluding " + demo_subject, flush=True)
    final_psd, psd_mean, psd_std, final_psd_loss = _train_psd_module(
        dataset["features"],
        dataset["labels"],
        seed=seed,
        epochs=int(PSD_TRAIN_CONFIG["epochs"]),
        learning_rate=float(PSD_TRAIN_CONFIG["learning_rate"]),
        weight_decay=float(PSD_TRAIN_CONFIG["weight_decay"]),
    )
    final_eegnet = _train_eegnet_module(
        dataset["epochs"],
        dataset["labels"],
        seed=seed,
        epochs=int(EEGNET_TRAIN_CONFIG["epochs"]),
        batch_size=int(EEGNET_TRAIN_CONFIG["batch_size"]),
        learning_rate=float(EEGNET_TRAIN_CONFIG["learning_rate"]),
    )
    holdout_psd_probs = _predict_psd_np(
        final_psd, psd_mean, psd_std, holdout_dataset["features"]
    )
    holdout_eegnet_probs = _predict_eegnet_np(final_eegnet, holdout_dataset["epochs"])
    holdout_psd_metrics = _metric_subset(holdout_dataset["labels"], holdout_psd_probs)
    holdout_eegnet_metrics = _metric_subset(holdout_dataset["labels"], holdout_eegnet_probs)
    holdout_csp_metrics = _csp_metric_subset(
        dataset["epochs"],
        dataset["labels"],
        holdout_dataset["epochs"],
        holdout_dataset["labels"],
    )

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    psd_artifact = out_path / "psd_classifier.pt"
    eegnet_artifact = out_path / "eegnet.pt"

    psd_config = {
        **PSD_TRAIN_CONFIG,
        "seed": seed,
        "feature_layout": "for channel in channels: for band in [delta,theta,alpha,beta,gamma]: log10(abs_uv2+1e-6), relative",
    }
    torch.save(
        {
            "state_dict": final_psd.state_dict(),
            "mean": torch.from_numpy(np.asarray(psd_mean, dtype=np.float32)),
            "std": torch.from_numpy(np.asarray(psd_std, dtype=np.float32)),
            "config": psd_config,
            "final_training_loss": final_psd_loss,
        },
        psd_artifact,
    )
    eegnet_config = {**EEGNET_TRAIN_CONFIG, "seed": seed}
    torch.save(
        {
            "state_dict": final_eegnet.state_dict(),
            "config": eegnet_config,
        },
        eegnet_artifact,
    )

    cv_summary = {
        "psd_ml": _summary_metrics(folds_report, "psd_ml") if folds_report else None,
        "eegnet": _summary_metrics(folds_report, "eegnet") if folds_report else None,
        "csp_lda": _summary_metrics(folds_report, "csp_lda") if folds_report else None,
    }
    evaluation = {
        "protocol": (
            f"{k_folds}-fold subject-wise cross-validation on subjects S001-S029; "
            f"{demo_subject} held out from final training and evaluated once as demo subject."
        ),
        "cv_folds": k_folds,
        "cv_subjects": sorted(set(dataset["subjects"].tolist())),
        "holdout_subject": demo_subject,
        "cv_mean_std": cv_summary,
        "folds": folds_report,
        "models": {
            "psd_ml": {
                "cv": cv_summary["psd_ml"],
                "holdout": holdout_psd_metrics,
                "training_epochs": int(dataset["epochs"].shape[0]),
                "holdout_epochs": int(holdout_dataset["epochs"].shape[0]),
            },
            "eegnet": {
                "cv": cv_summary["eegnet"],
                "holdout": holdout_eegnet_metrics,
                "training_epochs": int(dataset["epochs"].shape[0]),
                "holdout_epochs": int(holdout_dataset["epochs"].shape[0]),
            },
            "csp_lda": {
                "cv": cv_summary["csp_lda"],
                "holdout": holdout_csp_metrics,
            },
        },
        "baseline_csp_lda": {
            "cv": cv_summary["csp_lda"],
            "holdout": holdout_csp_metrics,
            "method": "backend.pytorch_workbench.automation.baselines.evaluate_csp_lda",
        },
        "notes": [
            "Hyperparameters (including EEGNet epochs=12, copied from the existing MIA default in backend/training/train.py) were held fixed across all folds and the final holdout evaluation in this run; no early stopping or per-fold selection is used.",
            "There is no independent pre-registration or tuning log proving the initial WIP constants were chosen before seeing CV/holdout results; A1_PREREGISTRATION.md only constrains future experiments and does not retroactively prove initial provenance.",
            "Subject-wise splits prevent same-subject leakage between train and validation.",
            "S030 is a single-subject holdout / demo fixture (45 trials; bundled R04 has 15 trials), not evidence of model generalisation.",
            "Research metrics only; not clinical accuracy or evidence that ocular/gaze/EMG/cue-processing confounds are absent.",
        ],
        "confound_caveat": (
            "EEGMMIDB cues are lateralized visual targets; scores may reflect ocular, gaze, blink, "
            "EMG, cue-processing, attention or other non-motor sources. Fp1/Fp2 are only a frontal "
            "proxy, not EOG ground truth. See eeg_demo/A1_PREREGISTRATION.md for planned channel "
            "ablation/confound checks."
        ),
    }

    def artifact_entry(role: str, path: Path, version: str, metrics: dict[str, Any]) -> dict[str, Any]:
        return {
            "role": role,
            "path": path.name,
            "version": version,
            "sha256": sha256_file(path),
            "size_bytes": path.stat().st_size,
            "metrics": metrics,
        }

    manifest = {
        "schema_version": 1,
        "artifact_version": ARTIFACT_VERSION,
        "demo": "MIA EEG Research Demo",
        "created_at": started_at,
        "a1_preregistration_sha256": (
            sha256_file(PREREGISTRATION_PATH) if PREREGISTRATION_PATH.is_file() else None
        ),
        "supersedes_note": (
            "Supersedes initial WIP artifacts (16-component ICA before rank-aware fix; commit 19a2fed). "
            "All artifacts were retrained after the rank-aware fix; hyperparameters were not tuned to match old metrics."
        ),
        "dataset": {
            "id": dataset_meta["dataset_id"],
            "version": dataset_meta["version"],
            "license": dataset_meta["license"],
            "attribution": dataset_meta["attribution"],
            "citation": dataset_meta.get("citation"),
            "manifest_path": dataset_meta["manifest_path"],
            "manifest_sha256": manifest_sha256,
            "runs": list(SUPPORTED_RUNS),
            "file_count": len(records),
            "subject_count": len(dataset_meta["subjects"]),
            "subjects": dataset_meta["subjects"],
        },
        "task": {
            "name": "EEGMMIDB left/right fist motor imagery",
            "classes": TASK_CLASSES,
            "runs": list(SUPPORTED_RUNS),
            "label_mapping": {"T1": 0, "T2": 1},
        },
        "preprocessing": {
            "channels": CANONICAL_CHANNELS,
            "sfreq_hz": SFREQ_HZ,
            "filter": {"type": "fir", "high_pass_hz": 1.0, "low_pass_hz": 40.0, "phase": "zero"},
            "average_reference": True,
            "ica": {
                **ICA_CONFIG,
                "mode_for_training": "flagged",
                "effective_rank_all16": 15,
                "note": "Components = effective numerical rank after average reference (16 ch -> 15), not fixed 16. Shared backend/denoising/ica.py is not modified.",
            },
            "epoch": {"tmin_sec": TMIN_SEC, "tmax_sec": TMAX_SEC, "samples": EPOCH_SAMPLES},
        },
        "training_subjects": sorted(set(dataset["subjects"].tolist())),
        "holdout_subjects": [demo_subject],
        "files": dataset["files"] + holdout_dataset["files"],
        "evaluation": evaluation,
        "artifacts": [
            artifact_entry(
                "psd_ml",
                psd_artifact,
                ARTIFACT_VERSION,
                {"cv": cv_summary["psd_ml"], "holdout": holdout_psd_metrics, "config": psd_config},
            ),
            artifact_entry(
                "eegnet",
                eegnet_artifact,
                ARTIFACT_VERSION,
                {"cv": cv_summary["eegnet"], "holdout": holdout_eegnet_metrics, "config": eegnet_config},
            ),
        ],
        "environment": {
            "python": platform.python_version(),
            "platform": platform.platform(),
            "mne": mne.__version__,
            "torch": torch.__version__,
            "numpy": np.__version__,
            "device": "cpu",
        },
        "notices": [RESEARCH_NOTICE],
        "reproduction_command": (
            "python -m eeg_demo.training --manifest datasets/manifests/eegmmidb/1.0.0.json "
            "--data-root var/mia-data/raw/eegmmidb/1.0.0 --out eeg_demo/artifacts"
        ),
    }
    manifest_path_out = out_path / "model_manifest.json"
    manifest_path_out.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    model_card = build_model_card(manifest)
    (out_path / "MODEL_CARD.md").write_text(model_card, encoding="utf-8")
    print(f"[done] artifacts written to {out_path}", flush=True)
    return manifest


def build_model_card(manifest: dict[str, Any]) -> str:
    evaluation = manifest["evaluation"]
    models = evaluation["models"]
    cv = evaluation["cv_mean_std"]

    def fmt(metric: dict[str, Any] | None, key: str = "balancedAccuracy") -> str:
        if not metric or metric.get(key) is None:
            return "n/a"
        if isinstance(metric[key], dict):
            mean = metric[key].get("mean")
            std = metric[key].get("std")
            return "n/a" if mean is None else f"{mean:.3f} ± {std:.3f}"
        return f"{float(metric[key]):.3f}"

    lines = [
        "# Model Card — MIA EEG Research Demo",
        "",
        f"Generated: {manifest['created_at']}",
        f"Artifact version: {manifest.get('artifact_version', 'n/a')}",
        "",
        "> **Research and education demo only.** Not a clinical diagnostic device; not for emotion recognition; no clinical accuracy is claimed.",
        "",
        "## Task and Data",
        "",
        "- Dataset: EEG Motor Movement/Imagery Dataset (EEGMMIDB) 1.0.0, runs 4/8/12 only (T1 = left fist motor imagery, T2 = right fist motor imagery).",
        "- Subjects: 30 total; final models trained on S001–S029; **S030 is held out** and used as the bundled demo sample (`S030R04.edf`).",
        "- License: ODC-By 1.0. Attribution: Schalk et al., PhysioNet, DOI 10.13026/C28G6P.",
        f"- Dataset manifest SHA-256: `{manifest['dataset']['manifest_sha256']}`.",
        f"- Training/evaluation manifest referenced {len(manifest['files'])} EDF files (87 training S001–S029 + 3 holdout evaluation S030); this repository commit bundles only the single public demo fixture `samples/S030R04.edf`. Full raw data is not included.",
        f"- Epochs: training {models['psd_ml']['training_epochs']}, holdout {models['psd_ml']['holdout_epochs']} (post-epoching counts). The single bundled R04 EDF has ~15 trials and is a demo fixture, not evidence of model generalisation.",
        "",
        "## Preprocessing",
        "",
        "- Fixed 16 channels: " + ", ".join(manifest["preprocessing"]["channels"]) + ".",
        "- 1–40 Hz zero-phase FIR, average reference, resample 128 Hz.",
        "- Rank-aware FastICA: component count = effective numerical rank after average reference (16 channels → 15 components; relative eigenvalue tolerance 1e-9), seed 42; never floors near-zero eigenvalues to fit extra components. The shared `backend/denoising/ica.py` module is not modified in this phase.",
        "- Rule-based candidates: Fp1/Fp2 frontal proxy |correlation| ≥ 0.8 or kurtosis ≥ 8. **Auto-exclusion disclosure:** in `ica_mode=flagged` (training and default inference), rule-flagged candidates are automatically excluded as an un-reviewed research-demo rule. This differs from the shared backend module's manual-review contract and is used consistently in training/inference; it is not a clinical artifact classifier.",
        "- `ica_mode=none` is review-only in this demo: it returns waveforms and ICA diagnostics but disables model predictions, confidence, PSD scoring and evaluation references. It cannot be used to compare ICA vs no-ICA; those comparisons require separately trained, mode-consistent models (see `A1_PREREGISTRATION.md`).",
        "- Epochs: T1/T2 events, 0.5–3.5 s (385 samples at 128 Hz), baseline=None, reject_by_annotation=True.",
        "",
        "## Evaluation Protocol",
        "",
        f"- {evaluation['protocol']}",
        "- Same-subject data never appears in both train and validation folds.",
        "- CSP+LDA baseline: MIA `evaluate_csp_lda` (research baseline, 1–40 Hz epochs).",
        "- Hyperparameters (including EEGNet epochs=12, copied from the existing MIA default in `backend/training/train.py`) were fixed in code before this run and held fixed across folds/holdout; there is no independent pre-registration or tuning log proving initial WIP constants were chosen before seeing prior CV/holdout results. `A1_PREREGISTRATION.md` only constrains future experiments.",
        "",
        "## Metrics (research only)",
        "",
        "| Model | CV balanced accuracy (mean ± std) | CV AUROC (macro) | Holdout S030 balanced accuracy | Holdout accuracy |",
        "| --- | --- | --- | --- | --- |",
        f"| PSD+ML (one-layer linear softmax on Welch band features; trained with Adam) | {fmt(cv['psd_ml'])} | {fmt(cv['psd_ml'], 'aurocMacro')} | {fmt(models['psd_ml']['holdout'])} | {fmt(models['psd_ml']['holdout'], 'accuracy')} |",
        f"| EEGNet (time-domain, 16×385) | {fmt(cv['eegnet'])} | {fmt(cv['eegnet'], 'aurocMacro')} | {fmt(models['eegnet']['holdout'])} | {fmt(models['eegnet']['holdout'], 'accuracy')} |",
        f"| CSP+LDA baseline | {fmt(cv['csp_lda'])} | n/a | {fmt((models['csp_lda'].get('holdout') or {}).get('metrics'))} | {fmt((models['csp_lda'].get('holdout') or {}).get('metrics'), 'accuracy')} |",
        "",
        "## Limitations and Confound Disclosure",
        "",
        "- Small number of subjects/trials; single-subject holdout (S030, 45 trials; bundled R04 has ~15 trials) is high variance and is demo-only, not evidence of generalisation or clinical validity.",
        "- **Possible non-motor confounds:** EEGMMIDB cues are lateralized visual targets; left/right motor-imagery scores may reflect ocular movements, gaze direction, blinks, EMG, cue-processing, attention or other non-motor sources. Fp1/Fp2 are only a frontal proxy, not EOG ground truth; central-channel performance alone cannot prove absence of eye influence.",
        "- A1 pre-registered channel ablation and confound checks (raw-first per-group preprocessing; frontal/central/pure-motor groups; subject-level bootstrap risk-warning rule) are documented in `eeg_demo/A1_PREREGISTRATION.md`; results were executed post-v0.2.0 without changing model weights and the risk-warning rule **TRIGGERED** (see `eeg_demo/a1_results/A1_REPORT.md`).",
        "- Fixed channel set, fixed task (left/right fist motor imagery), EDF only; no other EEG tasks or clinical populations.",
        "- ICA artifact flags are heuristic research candidates; auto-exclusion is an un-reviewed research-demo rule, not a clinical artifact classifier.",
        "- No claims of generalisation to new subjects, devices, sessions, or clinical use. Research/education only.",
        "",
        "## Reproducibility",
        "",
        f"```bash\n{manifest['reproduction_command']}\n```",
        "",
        "- Demo fixture `samples/S030R04.edf` is a single held-out subject run 4 EDF for offline UI/Docker/tests; it is not clinical validation data.",
        "",
    ]
    return "\n".join(lines)


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Train MIA EEG Research Demo models (EEGMMIDB runs 4/8/12).")
    parser.add_argument("--manifest", default="datasets/manifests/eegmmidb/1.0.0.json")
    parser.add_argument("--data-root", default="var/mia-data/raw/eegmmidb/1.0.0")
    parser.add_argument("--out", default="eeg_demo/artifacts")
    parser.add_argument("--cache-dir", default="var/eeg-demo/training-cache")
    parser.add_argument("--demo-subject", default="S030")
    parser.add_argument("--folds", type=int, default=5)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--skip-cv", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    train_and_export(
        manifest_path=args.manifest,
        data_root=args.data_root,
        out_dir=args.out,
        cache_dir=args.cache_dir,
        demo_subject=args.demo_subject,
        k_folds=args.folds,
        seed=args.seed,
        skip_cv=args.skip_cv,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
