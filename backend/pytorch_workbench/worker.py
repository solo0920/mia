"""Isolated worker process for workbench training and acceptance evaluation.

The API server never imports submitted model code. It starts this module in a
fresh Python process (``python -m backend.pytorch_workbench.worker --spec``)
with a timeout and minimal environment. The worker statically validates the
source again, loads the nn.Module, trains on train/validation subjects only,
or evaluates a frozen checkpoint on reserved test subjects of real EEG data.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import inspect
import json
import os
import platform
import random
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

from .datasets import extract_epochs, resolve_dataset_files, select_subject_files
from .errors import WorkbenchError
from .metrics import compute_classification_metrics
from .validation import validate_model_source

_PARAM_ALIASES: dict[str, tuple[str, ...]] = {
    "n_classes": ("n_classes", "num_classes", "classes", "nclasses", "output_dim"),
    "channels": ("channels", "in_channels", "n_channels", "num_channels"),
    "samples": ("samples", "sequence_length", "seq_len", "time_samples", "input_samples", "sample_count"),
    "F1": ("F1", "f1", "temporal_filters"),
    "D": ("D", "d", "depth_multiplier"),
    "F2": ("F2", "f2", "pointwise_filters"),
    "kernel_length": ("kernel_length", "kernel_size", "temporal_kernel"),
    "dropout": ("dropout", "drop_rate", "dropout_rate", "p"),
}


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json(path: Path, payload: Any) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _set_seed(seed: int) -> None:
    import torch

    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def _device() -> Any:
    import torch

    requested = os.environ.get("MIA_PYTORCH_WORKBENCH_DEVICE", "cpu").strip().lower()
    if requested == "cuda" and torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("cpu")


def _load_entry_class(source_path: Path, entry_class: str | None) -> tuple[type, str, str]:
    source = source_path.read_text(encoding="utf-8")
    info = validate_model_source(source, entry_class=entry_class)
    resolved = info.entry_class
    if not resolved:
        raise WorkbenchError("MODEL_ENTRY_NOT_FOUND", "無法判定模型入口類別")
    spec = importlib.util.spec_from_file_location("mia_submitted_model", source_path)
    if spec is None or spec.loader is None:
        raise WorkbenchError("MODEL_LOAD_FAILED", "無法載入模型原始碼")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
    except Exception as exc:
        raise WorkbenchError("MODEL_LOAD_FAILED", f"模型原始碼載入失敗：{type(exc).__name__}: {exc}") from exc
    import torch.nn as nn

    cls = getattr(module, resolved, None)
    if cls is None or not isinstance(cls, type) or not issubclass(cls, nn.Module):
        raise WorkbenchError("MODEL_ENTRY_NOT_FOUND", f"找不到 nn.Module 入口類別：{resolved}")
    return cls, resolved, info.sha256


def _constructor_kwargs(
    cls: type,
    *,
    config: dict[str, Any],
    n_classes: int,
    channels: int,
    samples: int,
) -> dict[str, Any]:
    import torch

    values: dict[str, Any] = {
        "n_classes": int(n_classes),
        "channels": int(channels),
        "samples": int(samples),
        "F1": int(config.get("f1", 8)),
        "D": int(config.get("d", 2)),
        "F2": int(config.get("f2", 16)),
        "kernel_length": int(config.get("kernelLength", 64)),
        "dropout": float(config.get("dropout", 0.25)),
    }
    signature = inspect.signature(cls.__init__)
    kwargs: dict[str, Any] = {}
    for name, parameter in signature.parameters.items():
        if name == "self" or parameter.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        for canonical, aliases in _PARAM_ALIASES.items():
            if name in aliases:
                kwargs[name] = values[canonical]
                break
    missing = [
        name
        for name, parameter in signature.parameters.items()
        if name != "self"
        and parameter.default is inspect.Parameter.empty
        and parameter.kind not in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD)
        and name not in kwargs
    ]
    if missing:
        raise WorkbenchError(
            "MODEL_CONSTRUCTOR_UNSUPPORTED",
            f"{cls.__name__}.__init__ 有無法對應的必要參數：{', '.join(missing)}（可用 n_classes/channels/samples/F1/D/F2/kernel_length/dropout）",
        )
    del torch  # imported for availability check consistency
    return kwargs


def _instantiate(
    cls: type,
    *,
    config: dict[str, Any],
    n_classes: int,
    channels: int,
    samples: int,
) -> tuple[Any, dict[str, Any]]:
    import torch
    import torch.nn as nn

    kwargs = _constructor_kwargs(cls, config=config, n_classes=n_classes, channels=channels, samples=samples)
    try:
        model = cls(**kwargs)
    except Exception as exc:
        raise WorkbenchError("MODEL_BUILD_FAILED", f"無法建立模型 {cls.__name__}：{type(exc).__name__}: {exc}") from exc
    if not isinstance(model, nn.Module):
        raise WorkbenchError("MODEL_BUILD_FAILED", "模型入口不是 nn.Module")
    try:
        model.eval()
        with torch.no_grad():
            probe = model(torch.zeros(1, 1, channels, samples, dtype=torch.float32))
    except Exception as exc:
        raise WorkbenchError(
            "MODEL_FORWARD_FAILED",
            f"模型 forward 無法處理輸入 [1, 1, {channels}, {samples}]：{type(exc).__name__}: {exc}",
        ) from exc
    if not isinstance(probe, torch.Tensor) or probe.ndim != 2 or probe.shape[0] != 1:
        raise WorkbenchError("MODEL_OUTPUT_INVALID", "模型輸出必須是 [batch, n_classes] 的 tensor")
    if int(probe.shape[1]) != n_classes:
        raise WorkbenchError(
            "MODEL_OUTPUT_INVALID",
            f"模型輸出類別數 {int(probe.shape[1])} 與資料類別數 {n_classes} 不一致",
        )
    return model, kwargs


def _environment() -> dict[str, Any]:
    import mne
    import torch

    return {
        "python": platform.python_version(),
        "torch": torch.__version__,
        "mne": mne.__version__,
        "numpy": np.__version__,
        "device": "cpu",
        "cudaAvailable": bool(torch.cuda.is_available()),
        "platform": platform.platform(),
        "worker": "backend.pytorch_workbench.worker",
    }


def _normalize(train_epochs: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
    means = train_epochs.mean(axis=(0, 2), dtype=np.float64).astype(np.float32)
    stds = train_epochs.std(axis=(0, 2), dtype=np.float64).astype(np.float32)
    stds = np.where(stds < 1e-5, 1.0, stds).astype(np.float32)
    normalized_train = ((train_epochs - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
    normalized_target = ((target - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
    return normalized_train, normalized_target, {
        "schema_version": 1,
        "frozen": True,
        "fit_scope": "train_only",
        "method": "zscore_per_channel_train_fit",
        "channel_count": int(train_epochs.shape[1]),
        "channel_means": [float(value) for value in means],
        "channel_stds": [float(value) for value in stds],
    }


def _predict(model: Any, x: np.ndarray, device: Any, batch_size: int = 32) -> np.ndarray:
    import torch

    model.eval()
    outputs: list[np.ndarray] = []
    with torch.no_grad():
        for start in range(0, len(x), batch_size):
            batch = torch.from_numpy(x[start : start + batch_size]).unsqueeze(1).to(device)
            logits = model(batch)
            outputs.append(logits.detach().cpu().argmax(dim=1).numpy().astype(np.int64))
    return np.concatenate(outputs) if outputs else np.zeros((0,), dtype=np.int64)


def _training_loop(
    model: Any,
    x_train: np.ndarray,
    y_train: np.ndarray,
    x_val: np.ndarray,
    y_val: np.ndarray,
    *,
    config: dict[str, Any],
    seed: int,
    device: Any,
    class_names: list[str],
) -> dict[str, Any]:
    import torch
    import torch.nn as nn

    optimizer = torch.optim.Adam(model.parameters(), lr=float(config["learningRate"]))
    criterion = nn.CrossEntropyLoss()
    train_x = torch.from_numpy(x_train).unsqueeze(1).to(device)
    train_y = torch.from_numpy(y_train).long().to(device)
    val_x = torch.from_numpy(x_val).unsqueeze(1).to(device)
    epochs = int(config["epochs"])
    batch_size = int(config["batchSize"])
    best_state: dict[str, Any] | None = None
    best_score = -1.0
    best_metrics: dict[str, Any] | None = None
    history: list[dict[str, Any]] = []
    final_loss = 0.0
    started = time.monotonic()
    for epoch in range(1, epochs + 1):
        model.train()
        generator = torch.Generator()
        generator.manual_seed(seed + epoch)
        permutation = torch.randperm(len(train_x), generator=generator).to(device)
        epoch_loss = 0.0
        seen = 0
        for start in range(0, len(train_x), batch_size):
            index = permutation[start : start + batch_size]
            optimizer.zero_grad()
            logits = model(train_x[index])
            loss = criterion(logits, train_y[index])
            loss.backward()
            optimizer.step()
            count = int(len(index))
            epoch_loss += float(loss.item()) * count
            seen += count
        final_loss = epoch_loss / max(1, seen)
        model.eval()
        with torch.no_grad():
            val_pred = model(val_x).argmax(dim=1).cpu().numpy()
        val_metrics = compute_classification_metrics(y_val, val_pred, class_names)
        history.append(
            {
                "epoch": epoch,
                "trainLoss": round(final_loss, 6),
                "validationAccuracy": val_metrics["accuracy"],
                "validationBalancedAccuracy": val_metrics["balancedAccuracy"],
            }
        )
        score = float(val_metrics["balancedAccuracy"])
        if score > best_score:
            best_score = score
            best_metrics = val_metrics
            best_state = {key: value.detach().cpu().clone() for key, value in model.state_dict().items()}
    if best_state is None or best_metrics is None:
        raise WorkbenchError("TRAINING_FAILED", "訓練未產生任何可用 epoch")
    model.load_state_dict(best_state)
    return {
        "best_state": best_state,
        "best_metrics": best_metrics,
        "history": history,
        "final_train_loss": final_loss,
        "training_seconds": round(time.monotonic() - started, 3),
    }


def run_training(spec: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    started = _now()
    source_path = Path(spec["source_path"])
    output_dir = Path(spec["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    config = dict(spec["config"])
    seed = int(config["seed"])
    _set_seed(seed)
    device = _device()
    classes, entry_class, source_sha = _load_entry_class(source_path, spec.get("entry_class"))
    data_root = Path(spec["data_root"])
    _, entries = resolve_dataset_files(data_root, str(config["datasetId"]), str(config["version"]))
    split = dict(spec["split"])
    train_files = select_subject_files(
        entries, list(split["train"]), max_files_per_subject=int(config["maxFilesPerSubject"])
    )
    val_files = select_subject_files(
        entries, list(split["validation"]), max_files_per_subject=int(config["maxFilesPerSubject"])
    )
    if not train_files or not val_files:
        raise WorkbenchError("DATASET_SPLIT_INVALID", "train 或 validation 受試者沒有可用 EEG 檔案")
    max_epochs = int(config["maxEpochsPerRecording"])
    train_data = extract_epochs(train_files, max_epochs_per_recording=max_epochs)
    val_data = extract_epochs(val_files, max_epochs_per_recording=max_epochs)
    if list(train_data["channel_names"]) != list(val_data["channel_names"]):
        raise WorkbenchError("DATASET_CHANNEL_MISMATCH", "train 與 validation 的 EEG 通道不一致")
    channels = int(train_data["epochs"].shape[1])
    samples = int(train_data["epochs"].shape[2])
    normalized_train, normalized_val, preprocessing = _normalize(train_data["epochs"], val_data["epochs"])
    class_names = list(train_data["class_names"])
    model, kwargs = _instantiate(
        classes,
        config=config,
        n_classes=len(class_names),
        channels=channels,
        samples=samples,
    )
    model = model.to(device)
    loop = _training_loop(
        model,
        normalized_train,
        np.asarray(train_data["labels"], dtype=np.int64),
        normalized_val,
        np.asarray(val_data["labels"], dtype=np.int64),
        config=config,
        seed=seed,
        device=device,
        class_names=class_names,
    )
    import torch

    checkpoint_path = output_dir / "checkpoint.pt"
    torch.save(loop["best_state"], checkpoint_path)
    model_snapshot = output_dir / "model.py"
    model_snapshot.write_text(source_path.read_text(encoding="utf-8"), encoding="utf-8")
    meta = {
        "schema_version": 1,
        "entry_class": entry_class,
        "constructor_kwargs": kwargs,
        "channels": channels,
        "samples": samples,
        "n_classes": len(class_names),
        "class_names": class_names,
        "channel_names": list(train_data["channel_names"]),
        "source_sha256": source_sha,
        "checkpoint_sha256": _sha256_file(checkpoint_path),
        "config": config,
        "seed": seed,
        "preprocessing": preprocessing,
        "created_at": started,
    }
    _write_json(output_dir / "model_meta.json", meta)
    _write_json(output_dir / "training_history.json", {"history": loop["history"]})
    metrics = [
        {"name": "validation_balanced_accuracy", "label": "驗證 balanced accuracy", "value": loop["best_metrics"]["balancedAccuracy"], "split": "validation"},
        {"name": "validation_accuracy", "label": "驗證準確率", "value": loop["best_metrics"]["accuracy"], "split": "validation"},
        {"name": "validation_macro_f1", "label": "驗證 macro F1", "value": loop["best_metrics"]["macroF1"], "split": "validation"},
        {"name": "final_train_loss", "label": "最終訓練損失", "value": round(float(loop["final_train_loss"]), 6), "split": "train"},
        {"name": "epochs", "label": "Epochs", "value": int(config["epochs"])},
        {"name": "train_epochs", "label": "訓練 epochs 數", "value": int(len(train_data["labels"]))},
        {"name": "validation_epochs", "label": "驗證 epochs 數", "value": int(len(val_data["labels"]))},
        {"name": "training_seconds", "label": "訓練秒數", "value": float(loop["training_seconds"])},
    ]
    return {
        "ok": True,
        "status": "completed",
        "entryClass": entry_class,
        "metrics": metrics,
        "checkpointPath": str(checkpoint_path),
        "checkpointSha256": meta["checkpoint_sha256"],
        "environment": {**_environment(), "device": str(device)},
        "dataset": {
            "channels": channels,
            "samples": samples,
            "classNames": class_names,
            "trainSubjects": list(split["train"]),
            "validationSubjects": list(split["validation"]),
            "testSubjects": list(split["test"]),
            "trainFiles": len(train_files),
            "validationFiles": len(val_files),
        },
        "preprocessing": preprocessing,
        "warnings": list(train_data["warnings"]) + list(val_data["warnings"]),
    }


def run_evaluation(spec: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    started_at = _now()
    started = time.monotonic()
    job_dir = Path(spec["job_dir"])
    source_path = job_dir / "model.py"
    checkpoint_path = job_dir / "checkpoint.pt"
    meta = _read_json(job_dir / "model_meta.json")
    if not source_path.is_file() or not checkpoint_path.is_file():
        raise WorkbenchError("CHECKPOINT_NOT_FOUND", "找不到訓練產生的模型快照或 checkpoint", 404)
    if _sha256_file(checkpoint_path) != meta.get("checkpoint_sha256"):
        raise WorkbenchError("CHECKPOINT_HASH_MISMATCH", "checkpoint SHA-256 與訓練紀錄不符", 409)
    classes, entry_class, source_sha = _load_entry_class(source_path, meta.get("entry_class"))
    if source_sha != meta.get("source_sha256"):
        raise WorkbenchError("MODEL_SNAPSHOT_MODIFIED", "模型快照 SHA-256 與訓練紀錄不符", 409)
    config = dict(meta["config"])
    seed = int(config["seed"])
    _set_seed(seed)
    device = _device()
    n_classes = int(meta["n_classes"])
    channels = int(meta["channels"])
    samples = int(meta["samples"])
    # Rebuild with the exact constructor kwargs used during training.
    try:
        model = classes(**dict(meta.get("constructor_kwargs", {})))
    except Exception as exc:
        raise WorkbenchError("MODEL_BUILD_FAILED", f"無法重建模型：{type(exc).__name__}: {exc}") from exc
    import torch

    try:
        state = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    except Exception as exc:
        raise WorkbenchError("CHECKPOINT_INVALID", f"checkpoint 無法以 weights_only=True 載入：{exc}") from exc
    if not isinstance(state, dict) or not all(isinstance(value, torch.Tensor) for value in state.values()):
        raise WorkbenchError("CHECKPOINT_INVALID", "checkpoint 必須是純 tensor state_dict")
    try:
        model.load_state_dict(state, strict=True)
    except Exception as exc:
        raise WorkbenchError("CHECKPOINT_STATE_MISMATCH", f"checkpoint 與模型架構不符：{exc}") from exc
    model = model.to(device)
    model.eval()

    data_root = Path(spec["data_root"])
    _, entries = resolve_dataset_files(data_root, str(spec["dataset_id"]), str(spec["dataset_version"]))
    test_subjects = list(spec["test_subjects"])
    files = select_subject_files(entries, test_subjects, max_files_per_subject=int(spec.get("max_files_per_subject", 6)))
    if not files:
        raise WorkbenchError("DATASET_SPLIT_INVALID", "test 受試者沒有可用 EEG 檔案")
    max_epochs = int(spec.get("max_epochs_per_recording") or config.get("maxEpochsPerRecording", 8))
    data = extract_epochs(files, max_epochs_per_recording=max_epochs)
    if int(data["epochs"].shape[1]) != channels or int(data["epochs"].shape[2]) != samples:
        raise WorkbenchError(
            "MODEL_INPUT_MISMATCH",
            f"驗收 EEG shape（{data['epochs'].shape[1]}×{data['epochs'].shape[2]}）與模型訓練輸入（{channels}×{samples}）不一致",
        )
    preprocessing = meta["preprocessing"]
    means = np.asarray(preprocessing["channel_means"], dtype=np.float32)
    stds = np.asarray(preprocessing["channel_stds"], dtype=np.float32)
    if len(means) != channels or len(stds) != channels or list(data["channel_names"]) != list(meta["channel_names"]):
        raise WorkbenchError("PREPROCESSING_CHANNEL_MISMATCH", "驗收 EEG 通道順序與訓練時 frozen preprocessing 不一致")
    normalized = ((data["epochs"] - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
    predictions = _predict(model, normalized, device, batch_size=int(config.get("batchSize", 32)))
    truth = np.asarray(data["labels"], dtype=np.int64)
    classification = compute_classification_metrics(truth, predictions, list(meta["class_names"]))
    duration_ms = round((time.monotonic() - started) * 1000.0, 1)
    metrics = [
        {"name": "balanced_accuracy", "label": "平衡準確率", "value": classification["balancedAccuracy"], "split": "test", "higherIsBetter": True},
        {"name": "accuracy", "label": "準確率", "value": classification["accuracy"], "split": "test", "higherIsBetter": True},
        {"name": "macro_f1", "label": "Macro F1", "value": classification["macroF1"], "split": "test", "higherIsBetter": True},
        {"name": "cohen_kappa", "label": "Cohen's κ", "value": classification["cohenKappa"], "split": "test", "higherIsBetter": True},
        {"name": "test_epochs", "label": "驗收 epochs 數", "value": classification["epochCount"], "split": "test"},
        {"name": "test_files", "label": "驗收檔案數", "value": len(files), "split": "test"},
    ]
    return {
        "ok": True,
        "status": "completed",
        "createdAt": started_at,
        "finishedAt": _now(),
        "durationMs": duration_ms,
        "entryClass": entry_class,
        "subjects": sorted({item["subject"] for item in data["metadata"]}),
        "fileCount": len(files),
        "epochCount": classification["epochCount"],
        "metrics": metrics,
        "accuracy": classification["accuracy"],
        "balancedAccuracy": classification["balancedAccuracy"],
        "macroF1": classification["macroF1"],
        "cohenKappa": classification["cohenKappa"],
        "confusionMatrix": classification["confusionMatrix"],
        "perClass": classification["perClass"],
        "environment": {**_environment(), "device": str(device)},
        "warnings": list(data["warnings"]),
    }


def execute(spec_path: Path) -> tuple[int, Path]:
    spec = _read_json(spec_path)
    result_path = Path(spec["result_path"])
    mode = spec.get("mode")
    work_dir = Path(spec.get("work_dir", str(spec_path.parent)))
    started = time.monotonic()
    try:
        if mode == "train":
            result = run_training(spec, work_dir)
        elif mode == "evaluate":
            result = run_evaluation(spec, work_dir)
        else:
            raise WorkbenchError("WORKER_MODE_INVALID", f"未知 worker 模式：{mode}")
        result["workerElapsedMs"] = round((time.monotonic() - started) * 1000.0, 1)
        _write_json(result_path, result)
        return 0, result_path
    except WorkbenchError as exc:
        payload = {"ok": False, "status": "failed", "error": exc.message, "code": exc.code, "finishedAt": _now()}
        _write_json(result_path, payload)
        return 2, result_path
    except Exception as exc:  # noqa: BLE001 - report readable failure to manager
        payload = {
            "ok": False,
            "status": "failed",
            "error": f"{type(exc).__name__}: {exc}",
            "code": "WORKER_FAILED",
            "traceback": traceback.format_exc(limit=4),
            "finishedAt": _now(),
        }
        _write_json(result_path, payload)
        return 3, result_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MIA PyTorch workbench isolated worker")
    parser.add_argument("--spec", required=True)
    args = parser.parse_args(argv)
    code, _ = execute(Path(args.spec))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
