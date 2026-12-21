"""EEG baseline training entry with governance gate, MNE preprocessing and EEGNet."""

from __future__ import annotations

import json
import os
import platform
import random
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn

from backend.governance import GovernanceError, GovernanceService, load_manifest
from backend.governance.checksum import sha256_file

from .eegnet import build_eegnet
from .preprocess import build_subject_splits, extract_epochs

DEFAULT_CONFIG: dict[str, Any] = {
    "l_freq": 1.0,
    "h_freq": 40.0,
    "resample": 128.0,
    "tmin": 0.5,
    "tmax": 3.5,
    "event_id": {"T1": 0, "T2": 1},
    "n_classes": 2,
    "k_folds": 5,
    "seed": 42,
    "epochs": 12,
    "batch_size": 32,
    "learning_rate": 0.001,
    "kernel_length": 64,
    "F1": 8,
    "D": 2,
    "F2": 16,
    "dropout": 0.25,
    "max_epochs_per_recording": None,
    "max_channels": None,
    "device": "auto",
}

NON_CLINICAL_NOTICE = "非臨床診斷用途；EEG baseline 不用於情緒辨識或任何臨床診斷。"


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)


def _train_fold(
    x_train: np.ndarray,
    y_train: np.ndarray,
    x_val: np.ndarray,
    y_val: np.ndarray,
    *,
    config: dict[str, Any],
    seed: int,
    device: torch.device,
) -> tuple[torch.nn.Module, dict[str, Any]]:
    _set_seed(seed)
    model = build_eegnet(
        n_classes=int(config["n_classes"]),
        channels=int(x_train.shape[1]),
        samples=int(x_train.shape[2]),
        config=config,
    ).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=float(config["learning_rate"]))
    criterion = nn.CrossEntropyLoss()
    train_x = torch.from_numpy(x_train).unsqueeze(1).float()
    train_y = torch.from_numpy(y_train).long()
    val_x = torch.from_numpy(x_val).unsqueeze(1).float()
    val_y = torch.from_numpy(y_val).long()
    batch_size = int(config["batch_size"])
    epochs = int(config["epochs"])
    final_loss = 0.0
    for _epoch in range(epochs):
        model.train()
        permutation = torch.randperm(len(train_x))
        epoch_loss = 0.0
        for start in range(0, len(train_x), batch_size):
            index = permutation[start : start + batch_size]
            optimizer.zero_grad()
            logits = model(train_x[index].to(device))
            loss = criterion(logits, train_y[index].to(device))
            loss.backward()
            optimizer.step()
            epoch_loss += float(loss.item()) * len(index)
        final_loss = epoch_loss / max(1, len(train_x))
    model.eval()
    with torch.no_grad():
        predictions = model(val_x.to(device)).argmax(dim=1).cpu()
        accuracy = float((predictions == val_y).float().mean().item()) if len(val_y) else 0.0
    return model, {"validation_accuracy": accuracy, "final_train_loss": final_loss, "train_samples": int(len(train_x)), "val_samples": int(len(val_y))}


def train_baseline(
    service: GovernanceService,
    dataset_id: str,
    version: str,
    *,
    config: dict[str, Any] | None = None,
    run_id: str | None = None,
    output_dir: Path | str | None = None,
) -> dict[str, Any]:
    """Gate + hash revalidation, preprocess, train subject-wise EEGNet, save lineage."""
    merged_config = dict(DEFAULT_CONFIG)
    if config:
        merged_config.update(config)
    seed = int(merged_config["seed"])
    _set_seed(seed)

    # Single gate implementation re-verifies manifest/approval/actual file hashes.
    read = service.read_for_use(dataset_id, version, action="training")
    loaded_manifest = load_manifest(service.workspace_root, dataset_id, version)
    manifest = loaded_manifest.manifest

    supported_suffixes = {".edf", ".fif", ".bdf"}
    files = [item for item in read["files"] if Path(item["path"]).suffix.lower() in supported_suffixes]
    if not files:
        raise ValueError("資料集沒有可訓練的 EEG 檔案")
    # Re-check actual hashes immediately before handing files to MNE (TOCTOU guard).
    for item in files:
        actual = sha256_file(Path(item["absolute_path"]))
        if actual != item["sha256"]:
            service.audit.record(
                "training_checksum_failed",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "path": item["path"],
                    "expected_sha256": item["sha256"],
                    "actual_sha256": actual,
                },
            )
            raise GovernanceError("CHECKSUM_MISMATCH", f"訓練前 actual_sha256 不符：{item['path']}")

    started_at = _now()
    _set_seed(seed)
    epochs_data, labels, metadata = extract_epochs(files, merged_config)
    splits = build_subject_splits(metadata, k_folds=int(merged_config["k_folds"]), seed=seed)
    subjects = sorted({item["subject"] for item in metadata})
    x = epochs_data.astype(np.float32)
    y = labels.astype(np.int64)
    subjects_array = np.asarray([item["subject"] for item in metadata])

    device_name = str(merged_config.get("device", "auto"))
    if device_name == "auto":
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    else:
        device = torch.device(device_name)

    resolved_run_id = run_id or datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    if output_dir is not None:
        run_dir = Path(output_dir)
    else:
        run_dir = service.storage.models_dir() / dataset_id / version / resolved_run_id
    run_dir.mkdir(parents=True, exist_ok=True)

    fold_results: list[dict[str, Any]] = []
    checkpoints: list[dict[str, Any]] = []
    for split in splits:
        fold_index = int(split["fold"])
        train_mask = np.isin(subjects_array, split["train_subjects"])
        val_mask = np.isin(subjects_array, split["val_subjects"])
        model, metrics = _train_fold(
            x[train_mask],
            y[train_mask],
            x[val_mask],
            y[val_mask],
            config=merged_config,
            seed=seed + fold_index,
            device=device,
        )
        checkpoint_path = run_dir / f"fold-{fold_index}.pt"
        torch.save(
            {
                "state_dict": model.state_dict(),
                "config": merged_config,
                "seed": seed,
                "dataset_id": dataset_id,
                "version": version,
                "fold": fold_index,
                "channels": int(x.shape[1]),
                "samples": int(x.shape[2]),
                "manifest_sha256": loaded_manifest.manifest_sha256,
            },
            checkpoint_path,
        )
        checkpoint_sha = sha256_file(checkpoint_path)
        checkpoints.append(
            {
                "fold": fold_index,
                "path": str(checkpoint_path),
                "sha256": checkpoint_sha,
                "size_bytes": checkpoint_path.stat().st_size,
            }
        )
        fold_results.append(
            {
                "fold": fold_index,
                "train_subjects": split["train_subjects"],
                "val_subjects": split["val_subjects"],
                **metrics,
                "checkpoint_sha256": checkpoint_sha,
            }
        )

    import mne

    try:
        decision = service.verify_and_gate(dataset_id, version, "training")
        obligations = decision.obligations
    except Exception:
        obligations = read.get("obligations", [])

    lineage = {
        "schema_version": 1,
        "run_id": resolved_run_id,
        "dataset_id": dataset_id,
        "version": version,
        "manifest_sha256": loaded_manifest.manifest_sha256,
        "approval_sha256": read["approval_sha256"],
        "license_id": manifest["license"]["id"],
        "obligations": obligations,
        "source": manifest["source"],
        "config": merged_config,
        "seed": seed,
        "splits": splits,
        "subjects": subjects,
        "preprocessing": {
            "l_freq": merged_config["l_freq"],
            "h_freq": merged_config["h_freq"],
            "resample": merged_config["resample"],
            "tmin": merged_config["tmin"],
            "tmax": merged_config["tmax"],
            "event_id": merged_config["event_id"],
            "n_epochs": int(x.shape[0]),
            "channels": int(x.shape[1]),
            "samples": int(x.shape[2]),
            "class_counts": {str(label): int(np.sum(y == label)) for label in sorted(set(labels.tolist()))},
        },
        "input_files": [{"path": item["path"], "sha256": item["sha256"], "size_bytes": item["size_bytes"]} for item in files],
        "folds": fold_results,
        "mean_validation_accuracy": float(np.mean([item["validation_accuracy"] for item in fold_results])) if fold_results else 0.0,
        "checkpoint_sha256": checkpoints[-1]["sha256"] if checkpoints else None,
        "checkpoints": checkpoints,
        "environment": {
            "python": platform.python_version(),
            "mne": mne.__version__,
            "torch": torch.__version__,
            "numpy": np.__version__,
            "device": str(device),
        },
        "started_at": started_at,
        "finished_at": _now(),
        "non_clinical_notice": NON_CLINICAL_NOTICE,
        "privacy_note": "通過指定自動檢查，非去識別化保證。",
        "emotion_recognition_claimed": False,
    }
    lineage_path = run_dir / "lineage.json"
    lineage_path.write_text(json.dumps(lineage, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    service.audit.record(
        "training_completed",
        {
            "dataset_id": dataset_id,
            "version": version,
            "run_id": resolved_run_id,
            "manifest_sha256": loaded_manifest.manifest_sha256,
            "approval_sha256": read["approval_sha256"],
            "config": merged_config,
            "seed": seed,
            "checkpoint_sha256": lineage["checkpoint_sha256"],
            "lineage_path": str(lineage_path),
        },
    )
    return {
        "ok": True,
        "run_dir": str(run_dir),
        "lineage_path": str(lineage_path),
        "checkpoint_sha256": lineage["checkpoint_sha256"],
        "mean_validation_accuracy": lineage["mean_validation_accuracy"],
        "lineage": lineage,
    }
