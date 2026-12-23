"""Isolated worker process for workbench training and acceptance evaluation.

The API server never imports submitted model code. It starts this module in a
fresh Python process (``python -m backend.pytorch_workbench.worker --spec``)
with a timeout and minimal environment. The worker statically validates the
source again, loads the nn.Module, trains on train/validation subjects only,
or evaluates a frozen checkpoint on reserved test subjects of real EEG data.
"""

from __future__ import annotations

import argparse
import contextlib
import copy
import hashlib
import importlib.util
import inspect
import json
import os
import platform
import random
import resource
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

from .datasets import extract_epochs, resolve_dataset_files, select_subject_files
from .errors import WorkbenchError
from .metrics import compute_classification_metrics, summarize_subject_metrics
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
        "dropout": float(config.get("dropout", 0.5)),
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


def _build_workbench_contract(
    channel_names: list[str],
    stats_sha256: str,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    from backend.preprocessing_contract import default_contract, validate_contract

    options = dict(config or {})
    contract = default_contract(channel_names=channel_names, sampling_rate_hz=128.0)
    reference_type = str(options.get("referenceType") or "none")
    contract["reference"] = (
        {"type": "average_reference", "channels": []}
        if reference_type == "average_reference"
        else {"type": "none", "channels": []}
    )
    filter_mode = str(options.get("filterMode") or "zero_phase")
    if filter_mode == "causal":
        contract["filters"] = [
            {
                "kind": "bandpass",
                "family": "iir",
                "phase": "causal",
                "low_hz": 1.0,
                "high_hz": 40.0,
                "order": 4,
            }
        ]
    else:
        contract["filters"] = [
            {
                "kind": "bandpass",
                "family": "fir",
                "phase": "zero_phase",
                "low_hz": 1.0,
                "high_hz": 40.0,
                "order": 4,
            }
        ]
    contract["resample"] = {"enabled": True, "target_hz": 128.0}
    contract["epoch"] = {
        "tmin_sec": 0.5,
        "tmax_sec": 3.5,
        "n_times": 384,
        "endpoint_inclusive": False,
        "stride_sec": 0.0,
        "baseline": None,
    }
    ea_enabled = bool(options.get("eaEnabled"))
    if ea_enabled:
        contract["spatial_alignment"] = {
            "enabled": True,
            "order": "reference_before_ea",
            "eigenvalue_policy": "truncate",
            "relative_eigen_floor": 1e-6,
            "relative_psd_tolerance": 1e-9,
            "covariance_estimator": "center_sample",
            "calibration": None,
        }
    steps: list[dict[str, Any]] = []
    if reference_type == "average_reference":
        steps.append({"id": "step-reference", "op": "reference", "op_version": "1"})
    steps.append({"id": "step-filter", "op": "filter", "op_version": "1"})
    if ea_enabled:
        steps.append({"id": "step-ea", "op": "ea", "op_version": "1"})
    steps.extend(
        [
            {"id": "step-resample", "op": "resample", "op_version": "1"},
            {"id": "step-epoch", "op": "epoch", "op_version": "1"},
            {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        ]
    )
    contract["pipeline_steps"] = steps
    contract["normalization"] = {
        "profile": "frozen_train_zscore",
        "fit_scope": "train_only",
        "stats_sha256": stats_sha256,
    }
    contract["model_input"] = {
        "shape": [1, 1, len(channel_names), 384],
        "num_classes": 2,
        "class_order": ["T1", "T2"],
    }
    contract["events"] = {
        "timebase": "relative_seconds",
        "marker_map": {"T1": 1, "T2": 2},
        "late_marker_policy": "pending_next_flush",
    }
    return validate_contract(contract)


def _contract_error(exc: Exception, status_code: int = 409) -> WorkbenchError:
    code = str(getattr(exc, "code", "CONTRACT_MISMATCH") or "CONTRACT_MISMATCH")
    message = str(getattr(exc, "message", str(exc)))
    return WorkbenchError(code, message, status_code)


def _apply_frozen_ea_from_meta(
    epochs: np.ndarray,
    contract: dict[str, Any],
    meta: dict[str, Any],
) -> np.ndarray:
    from backend.preprocessing_contract import (
        FrozenEACalibration,
        PreprocessingContractError,
        apply_frozen_ea,
        contract_sha256,
        validate_contract,
    )

    payload = meta.get("ea_calibration")
    if payload is None and isinstance(meta.get("stats_artifact"), dict):
        payload = meta["stats_artifact"].get("ea_calibration")
    if not isinstance(payload, dict) or not isinstance(payload.get("matrix"), list):
        raise WorkbenchError("EA_CALIBRATION_MISSING", "模型缺少凍結 EA 校準矩陣", 409)
    metadata = payload.get("metadata")
    if not isinstance(metadata, dict):
        raise WorkbenchError("EA_CALIBRATION_MISSING", "模型缺少凍結 EA 校準 metadata", 409)
    try:
        metadata_copy = dict(metadata)
        if "contract_sha256" not in metadata_copy:
            metadata_copy["contract_sha256"] = contract_sha256(validate_contract(contract))
        matrix = np.asarray(payload["matrix"], dtype=np.float64)
        calibration = FrozenEACalibration(metadata=metadata_copy, matrix=matrix)
        result = apply_frozen_ea(epochs, contract, calibration)
    except PreprocessingContractError as exc:
        raise _contract_error(exc, 409) from exc
    return np.asarray(result.data, dtype=np.float32)


def _ea_calibration_source(
    config: dict[str, Any],
    split: dict[str, Any],
    files: list[dict[str, Any]],
) -> dict[str, Any]:
    from .automation.provenance import sha256_file

    hashes = []
    for entry in sorted(files, key=lambda item: str(item.get("path") or "")):
        path = Path(str(entry["absolute_path"]))
        if not path.is_file():
            raise WorkbenchError("EA_INVALID_CALIBRATION_SOURCE", f"校準檔案不存在：{entry.get('path')}", 409)
        hashes.append(sha256_file(path))
    if not hashes:
        raise WorkbenchError("EA_INVALID_CALIBRATION_SOURCE", "train 沒有可用於 EA 校準的檔案", 409)
    return {
        "dataset_id": str(config["datasetId"]),
        "version": str(config["version"]),
        "split": "train",
        "subject_ids": list(split.get("train") or []),
        "file_sha256s": hashes,
    }


def _build_provisional_contract(channel_names: list[str], config: dict[str, Any]) -> dict[str, Any]:
    return _build_workbench_contract(channel_names, "0" * 64, config)


def _discover_channel_names(files: list[dict[str, Any]], max_channels: int = 64) -> list[str]:
    import mne

    from .datasets import _read_raw

    for entry in files:
        try:
            raw = _read_raw(Path(str(entry["absolute_path"])))
            drop_names = [ch for ch in raw.ch_names if ch.upper().startswith("EOG") or ch in {"STI 014", "STI014"}]
            if drop_names:
                raw.drop_channels(drop_names)
            picks = mne.pick_types(raw.info, eeg=True, exclude=[])
            if len(picks) == 0:
                picks = np.arange(len(raw.ch_names))
            names = [raw.ch_names[int(index)] for index in picks[:max_channels]]
            if names:
                return names
        except Exception:
            continue
    raise WorkbenchError("EEG_EXTRACTION_FAILED", "無法讀取任何 EEG 檔案的通道名稱")


def _predict(model: Any, x: np.ndarray, device: Any, batch_size: int = 32) -> np.ndarray:
    predictions, _probabilities = _predict_with_probabilities(model, x, device, batch_size=batch_size)
    return predictions


def _predict_with_probabilities(
    model: Any, x: np.ndarray, device: Any, batch_size: int = 32
) -> tuple[np.ndarray, np.ndarray]:
    import torch

    model.eval()
    predictions: list[np.ndarray] = []
    probabilities: list[np.ndarray] = []
    with torch.no_grad():
        for start in range(0, len(x), batch_size):
            batch = torch.from_numpy(x[start : start + batch_size]).unsqueeze(1).to(device)
            logits = model(batch)
            if logits.ndim != 2:
                raise WorkbenchError("MODEL_OUTPUT_INVALID", "模型輸出必須是 [batch, n_classes] 的 tensor")
            probs = torch.softmax(logits.float(), dim=1).detach().cpu().numpy().astype(np.float64)
            probabilities.append(probs)
            predictions.append(np.argmax(probs, axis=1).astype(np.int64))
    if not predictions:
        return np.zeros((0,), dtype=np.int64), np.zeros((0, 0), dtype=np.float64)
    return np.concatenate(predictions), np.concatenate(probabilities, axis=0)


def _class_weight_tensor(y_train: np.ndarray, n_classes: int, device: Any) -> Any | None:
    import torch

    counts = np.bincount(y_train.astype(np.int64), minlength=n_classes).astype(np.float64)
    if np.any(counts == 0):
        return None
    weights = float(len(y_train)) / (float(n_classes) * counts)
    weights = np.where(counts > 0, weights, 0.0).astype(np.float32)
    return torch.tensor(weights, dtype=torch.float32, device=device)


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
    resume_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    import torch
    import torch.nn as nn

    n_classes = len(class_names)
    criterion_weight = None
    class_weight_mode = str(config.get("classWeight") or "none")
    if class_weight_mode == "balanced":
        criterion_weight = _class_weight_tensor(y_train, n_classes, device)
        if criterion_weight is None:
            class_weight_mode = "none"
    label_smoothing = float(config.get("labelSmoothing", 0.0) or 0.0)
    criterion = nn.CrossEntropyLoss(weight=criterion_weight, label_smoothing=label_smoothing)
    optimizer_type = str(config.get("optimizerType") or "adam")
    weight_decay = float(config.get("weightDecay", 0.01) or 0.0)
    base_learning_rate = float(config["learningRate"])
    if optimizer_type == "adamw":
        optimizer = torch.optim.AdamW(model.parameters(), lr=base_learning_rate, weight_decay=weight_decay)
        weight_decay_effective = weight_decay
    else:
        optimizer = torch.optim.Adam(model.parameters(), lr=base_learning_rate)
        weight_decay_effective = 0.0
    warmup_epochs = int(config.get("lrWarmupEpochs", 0) or 0)
    warmup_epochs = max(0, min(warmup_epochs, int(config["epochs"])))

    scheduler_name = str(config.get("lrScheduler") or "none")
    scheduler = None
    scheduler_reason: str | None = None
    if scheduler_name == "step":
        scheduler = torch.optim.lr_scheduler.StepLR(
            optimizer,
            step_size=int(config.get("lrSchedulerStepSize", 5)),
            gamma=float(config.get("lrSchedulerGamma", 0.5)),
        )
    elif scheduler_name == "cosine":
        cosine_epochs = max(1, int(config["epochs"]) - warmup_epochs + (1 if warmup_epochs > 0 else 0))
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
            optimizer,
            T_max=cosine_epochs,
            eta_min=base_learning_rate * 0.01,
        )
    elif scheduler_name == "plateau":
        scheduler = torch.optim.lr_scheduler.ReduceLROnPlateau(
            optimizer,
            mode="max",
            patience=max(1, int(config.get("lrSchedulerStepSize", 5))),
            factor=float(config.get("lrSchedulerGamma", 0.5)),
        )
    elif scheduler_name != "none":
        scheduler_name = "none"
        scheduler_reason = "unsupported_scheduler"

    amp_requested = bool(config.get("amp"))
    amp_effective = bool(amp_requested and device.type == "cuda" and torch.cuda.is_available())
    scaler = None
    if amp_effective:
        try:
            scaler = torch.amp.GradScaler("cuda", enabled=True)
        except Exception:  # older torch fallback
            scaler = torch.cuda.amp.GradScaler(enabled=True)

    compile_requested = bool(config.get("torchCompile"))
    compile_effective = False
    compile_reason: str | None = None
    forward_model: Any = model
    if compile_requested:
        if hasattr(torch, "compile"):
            try:
                forward_model = torch.compile(model)
                compile_effective = True
            except Exception as exc:  # noqa: BLE001 - optional optimization
                compile_reason = f"{type(exc).__name__}: {exc}"
                forward_model = model
        else:
            compile_reason = "torch.compile unavailable"

    from .automation.quality import (
        apply_max_norm_constraints,
        apply_training_augmentation,
        run_overfit_sanity_check,
    )

    sanity_requested = bool(config.get("overfitSanityCheck"))
    sanity_result: dict[str, Any] | None = None
    if sanity_requested:
        sanity_result = run_overfit_sanity_check(
            model,
            x_train,
            y_train,
            device=device,
            steps=int(config.get("overfitSanitySteps", 8) or 8),
            learning_rate=base_learning_rate,
        )
        if not sanity_result.get("passed"):
            raise WorkbenchError(
                "SANITY_CHECK_FAILED",
                f"單 batch 過擬合 sanity check 失敗：{sanity_result.get('reason') or 'loss_did_not_decrease'}",
                409,
            )

    sampler_requested = str(config.get("sampler") or "none")
    sampler_effective = False
    sampler_reason: str | None = None
    sample_probs: np.ndarray | None = None
    if sampler_requested == "weighted":
        sampler_counts = np.bincount(y_train.astype(np.int64), minlength=n_classes).astype(np.float64)
        if np.any(sampler_counts == 0):
            sampler_reason = "missing_class"
        else:
            sample_weights = 1.0 / sampler_counts[y_train.astype(np.int64)]
            total_weight = float(sample_weights.sum())
            if total_weight <= 0.0 or not np.isfinite(total_weight):
                sampler_reason = "invalid_sample_weights"
            else:
                sample_probs = (sample_weights / total_weight).astype(np.float64)
                sampler_effective = True

    max_norm = float(config.get("eegnetMaxNorm", 0.0) or 0.0)
    previous_effective = (
        resume_state.get("effectiveOptions")
        if isinstance(resume_state, dict) and isinstance(resume_state.get("effectiveOptions"), dict)
        else {}
    )
    max_norm_layers = int(previous_effective.get("maxNormLayerCount", 0) or 0) if max_norm > 0.0 else 0
    augmentation_requested = bool(
        float(config.get("augmentTimeMaskProb", 0.0) or 0.0) > 0.0
        or float(config.get("augmentChannelDropoutProb", 0.0) or 0.0) > 0.0
        or float(config.get("augmentGaussianNoiseStd", 0.0) or 0.0) > 0.0
    )
    swa_epochs = int(config.get("swaEpochs", 0) or 0)
    recent_states: list[dict[str, Any]] = []

    train_x = torch.from_numpy(x_train).unsqueeze(1).to(device)
    train_y = torch.from_numpy(y_train).long().to(device)
    val_x = torch.from_numpy(x_val).unsqueeze(1).to(device)
    epochs = int(config["epochs"])
    batch_size = int(config["batchSize"])
    accum_steps = max(1, int(config.get("gradientAccumulationSteps", 1)))
    clip_norm = float(config.get("gradientClipNorm", 0.0))
    early_patience = int(config.get("earlyStoppingPatience", 0))
    early_min_delta = float(config.get("earlyStoppingMinDelta", 0.0))

    best_state: dict[str, Any] | None = None
    best_score = -1.0
    best_metrics: dict[str, Any] | None = None
    history: list[dict[str, Any]] = []
    start_epoch = 1
    last_state: dict[str, Any] | None = None
    if resume_state:
        try:
            if isinstance(resume_state.get("last_state"), dict):
                model.load_state_dict(resume_state["last_state"])
                last_state = resume_state["last_state"]
            if isinstance(resume_state.get("best_state"), dict):
                best_state = resume_state["best_state"]
            if isinstance(resume_state.get("best_metrics"), dict):
                best_metrics = resume_state["best_metrics"]
            best_score = float(resume_state.get("best_score", -1.0))
            history = list(resume_state.get("history") or [])
            start_epoch = int(resume_state.get("epoch", 0)) + 1
            opt_state = resume_state.get("optimizer_state_dict")
            if isinstance(opt_state, dict):
                optimizer.load_state_dict(opt_state)
                for state in optimizer.state.values():
                    for key, value in list(state.items()):
                        if isinstance(value, torch.Tensor):
                            state[key] = value.to(device)
        except Exception as exc:
            raise WorkbenchError("RESUME_STATE_INVALID", f"checkpoint 續訓狀態無效：{type(exc).__name__}: {exc}") from exc

    final_loss = float(history[-1]["trainLoss"]) if history else 0.0
    epochs_without_improvement = 0
    stopped_early_epoch: int | None = None
    epochs_completed = len(history)
    started = time.monotonic()
    for epoch in range(start_epoch, epochs + 1):
        model.train()
        generator = torch.Generator()
        generator.manual_seed(seed + epoch)
        if sampler_effective and sample_probs is not None:
            probabilities_tensor = torch.from_numpy(sample_probs).to(device)
            permutation = torch.multinomial(
                probabilities_tensor, len(train_x), replacement=True, generator=generator
            ).to(device)
        else:
            permutation = torch.randperm(len(train_x), generator=generator).to(device)
        if warmup_epochs > 0 and epoch <= warmup_epochs:
            warm_lr = base_learning_rate * (float(epoch) / float(warmup_epochs))
            for group in optimizer.param_groups:
                group["lr"] = warm_lr
        epoch_loss = 0.0
        seen = 0
        optimizer.zero_grad(set_to_none=True)
        num_batches = max(1, (len(train_x) + batch_size - 1) // batch_size)
        for batch_index, start in enumerate(range(0, len(train_x), batch_size)):
            index = permutation[start : start + batch_size]
            batch_x = train_x[index]
            if augmentation_requested:
                batch_x, _augmentation_stats = apply_training_augmentation(
                    batch_x,
                    time_mask_prob=float(config.get("augmentTimeMaskProb", 0.0) or 0.0),
                    time_mask_width=int(config.get("augmentTimeMaskWidth", 32) or 32),
                    channel_dropout_prob=float(config.get("augmentChannelDropoutProb", 0.0) or 0.0),
                    gaussian_noise_std=float(config.get("augmentGaussianNoiseStd", 0.0) or 0.0),
                    generator=generator,
                )
            logits = forward_model(batch_x)
            raw_loss = criterion(logits, train_y[index])
            scaled_loss = raw_loss / float(accum_steps)
            if scaler is not None:
                scaler.scale(scaled_loss).backward()
            else:
                scaled_loss.backward()
            is_boundary = ((batch_index + 1) % accum_steps == 0) or (batch_index + 1 == num_batches)
            if is_boundary:
                if clip_norm > 0.0:
                    if scaler is not None:
                        scaler.unscale_(optimizer)
                    torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=clip_norm)
                if scaler is not None:
                    scaler.step(optimizer)
                    scaler.update()
                else:
                    optimizer.step()
                if max_norm > 0.0:
                    constrained = apply_max_norm_constraints(model, max_norm)
                    if constrained > 0:
                        max_norm_layers = constrained
                optimizer.zero_grad(set_to_none=True)
            count = int(len(index))
            epoch_loss += float(raw_loss.item()) * count
            seen += count
        final_loss = epoch_loss / max(1, seen)
        model.eval()
        with torch.no_grad():
            if amp_effective:
                try:
                    amp_ctx = torch.amp.autocast("cuda", enabled=True)
                except Exception:
                    amp_ctx = torch.cuda.amp.autocast(enabled=True)
                with amp_ctx:
                    val_logits = forward_model(val_x)
            else:
                val_logits = forward_model(val_x)
            val_pred = val_logits.argmax(dim=1).cpu().numpy()
        val_metrics = compute_classification_metrics(y_val, val_pred, class_names)
        score = float(val_metrics["balancedAccuracy"])
        current_lr = float(optimizer.param_groups[0]["lr"])
        improved = score > best_score + early_min_delta
        if improved:
            best_score = score
            best_metrics = val_metrics
            best_state = {key: value.detach().cpu().clone() for key, value in model.state_dict().items()}
            epochs_without_improvement = 0
        else:
            epochs_without_improvement += 1
        history.append(
            {
                "epoch": epoch,
                "trainLoss": round(final_loss, 6),
                "validationAccuracy": val_metrics["accuracy"],
                "validationBalancedAccuracy": val_metrics["balancedAccuracy"],
                "learningRate": current_lr,
            }
        )
        last_state = {key: value.detach().cpu().clone() for key, value in model.state_dict().items()}
        if swa_epochs > 0:
            recent_states.append(last_state)
            if len(recent_states) > swa_epochs:
                recent_states = recent_states[-swa_epochs:]
        epochs_completed = epoch
        if scheduler is not None:
            if warmup_epochs == 0 or epoch >= warmup_epochs:
                if scheduler_name == "plateau":
                    scheduler.step(score)
                else:
                    scheduler.step()
        if early_patience > 0 and epochs_without_improvement >= early_patience:
            stopped_early_epoch = epoch
            break
    if best_state is None or best_metrics is None:
        # Resumed run with no new epochs still has a best state.
        if resume_state and isinstance(resume_state.get("best_state"), dict) and isinstance(resume_state.get("best_metrics"), dict):
            best_state = resume_state["best_state"]
            best_metrics = resume_state["best_metrics"]
        else:
            raise WorkbenchError("TRAINING_FAILED", "訓練未產生任何可用 epoch")
    swa_detail: dict[str, Any] = {
        "requestedEpochs": swa_epochs,
        "effective": False,
        "epochsAveraged": 0,
        "validationScore": None,
        "previousBestScore": round(float(best_score), 6),
        "reason": None,
    }
    if swa_epochs > 0:
        if not recent_states:
            swa_detail["reason"] = "no_epochs_completed"
        else:
            selected_states = recent_states[-min(swa_epochs, len(recent_states)) :]
            try:
                averaged: dict[str, Any] = {}
                count = float(len(selected_states))
                for key, reference in selected_states[-1].items():
                    tensors = [state[key] for state in selected_states if isinstance(state.get(key), torch.Tensor)]
                    if len(tensors) != len(selected_states):
                        averaged[key] = reference
                    elif reference.is_floating_point():
                        averaged[key] = (sum(tensor.float() for tensor in tensors) / count).to(reference.dtype)
                    else:
                        averaged[key] = reference
                model.load_state_dict(averaged)
                model.eval()
                with torch.no_grad():
                    swa_logits = model(val_x)
                    swa_pred = swa_logits.argmax(dim=1).cpu().numpy()
                swa_metrics = compute_classification_metrics(y_val, swa_pred, class_names)
                swa_score = float(swa_metrics["balancedAccuracy"])
                swa_detail["epochsAveraged"] = len(selected_states)
                swa_detail["validationScore"] = round(swa_score, 6)
                if swa_score >= float(best_score):
                    best_state = averaged
                    best_metrics = swa_metrics
                    best_score = swa_score
                    swa_detail["effective"] = True
                else:
                    swa_detail["reason"] = "swa_not_better_than_best"
            except Exception as exc:  # noqa: BLE001 - report readable SWA fallback
                swa_detail["reason"] = f"swa_failed: {type(exc).__name__}: {exc}"
    model.load_state_dict(best_state)
    effective_options = {
        "lrScheduler": scheduler_name,
        "lrSchedulerStepSize": int(config.get("lrSchedulerStepSize", 5)),
        "lrSchedulerGamma": float(config.get("lrSchedulerGamma", 0.5)),
        "lrSchedulerReason": scheduler_reason,
        "optimizerType": optimizer_type,
        "weightDecay": round(float(weight_decay_effective), 8),
        "lrWarmupEpochs": warmup_epochs,
        "labelSmoothing": round(float(label_smoothing), 6),
        "sampler": sampler_requested if sampler_effective else "none",
        "samplerRequested": sampler_requested,
        "samplerEffective": sampler_effective,
        "samplerReason": sampler_reason,
        "eegnetMaxNorm": max_norm,
        "maxNormLayerCount": max_norm_layers,
        "augmentation": {
            "requested": augmentation_requested,
            "effective": augmentation_requested,
            "timeMaskProb": float(config.get("augmentTimeMaskProb", 0.0) or 0.0),
            "timeMaskWidth": int(config.get("augmentTimeMaskWidth", 32) or 32),
            "channelDropoutProb": float(config.get("augmentChannelDropoutProb", 0.0) or 0.0),
            "gaussianNoiseStd": float(config.get("augmentGaussianNoiseStd", 0.0) or 0.0),
            "reason": None if augmentation_requested else "disabled_by_config",
        },
        "swa": swa_detail,
        "swaEffective": bool(swa_detail["effective"]),
        "swaEpochsAveraged": int(swa_detail["epochsAveraged"]),
        "swaValidationScore": swa_detail["validationScore"],
        "overfitSanityCheck": {
            "requested": sanity_requested,
            "executed": bool(sanity_result and sanity_result.get("executed")),
            "passed": bool(sanity_result and sanity_result.get("passed")) if sanity_requested else None,
        },
        "sanityCheck": sanity_result,
        "earlyStoppingPatience": early_patience,
        "earlyStoppingMinDelta": early_min_delta,
        "stoppedEarlyEpoch": stopped_early_epoch,
        "classWeight": class_weight_mode,
        "classWeights": criterion_weight.detach().cpu().tolist() if criterion_weight is not None else None,
        "ampRequested": amp_requested,
        "ampEffective": amp_effective,
        "ampReason": None if amp_effective or not amp_requested else "requires_cuda",
        "gradientAccumulationSteps": accum_steps,
        "gradientClipNorm": clip_norm,
        "torchCompileRequested": compile_requested,
        "torchCompileEffective": compile_effective,
        "torchCompileReason": compile_reason,
        "resumedFromEpoch": int(resume_state.get("epoch", 0)) if resume_state else None,
        "epochsCompleted": epochs_completed,
        "device": str(device),
    }
    return {
        "best_state": best_state,
        "best_metrics": best_metrics,
        "history": history,
        "final_train_loss": final_loss,
        "training_seconds": round(time.monotonic() - started, 3),
        "effective_options": effective_options,
        "optimizer_state_dict": optimizer.state_dict(),
        "last_state": last_state,
        "stopped_early_epoch": stopped_early_epoch,
        "best_score": best_score,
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
    from backend.preprocessing_contract import (
        PreprocessingContractError,
        apply_frozen_ea,
        compute_stats_sha256,
        contract_sha256,
        freeze_ea_calibration,
    )

    filter_mode = str(config.get("filterMode") or "zero_phase")
    reference_type = str(config.get("referenceType") or "none")
    ea_enabled = bool(config.get("eaEnabled"))
    use_contract_extraction = filter_mode == "causal" or reference_type == "average_reference" or ea_enabled
    provisional_contract: dict[str, Any] | None = None
    if use_contract_extraction:
        peek_names = _discover_channel_names(train_files, max_channels=64)
        provisional_contract = _build_provisional_contract(peek_names, config)
        train_data = extract_epochs(
            train_files, max_epochs_per_recording=max_epochs, contract=provisional_contract
        )
        val_data = extract_epochs(
            val_files, max_epochs_per_recording=max_epochs, contract=provisional_contract
        )
    else:
        train_data = extract_epochs(train_files, max_epochs_per_recording=max_epochs, drop_endpoint=True)
        val_data = extract_epochs(val_files, max_epochs_per_recording=max_epochs, drop_endpoint=True)
    if list(train_data["channel_names"]) != list(val_data["channel_names"]):
        raise WorkbenchError("DATASET_CHANNEL_MISMATCH", "train 與 validation 的 EEG 通道不一致")
    channel_names = list(train_data["channel_names"])
    if (
        use_contract_extraction
        and provisional_contract is not None
        and list(provisional_contract["channel_names"]) != channel_names
    ):
        provisional_contract = _build_provisional_contract(channel_names, config)
    channels = int(train_data["epochs"].shape[1])
    samples = int(train_data["epochs"].shape[2])
    if channels != len(channel_names):
        raise WorkbenchError("MODEL_INPUT_MISMATCH", "EEG 通道數與 channel_names 不一致")

    from .automation.quality import check_channel_quality, reject_iqr_epochs

    warnings = list(train_data["warnings"]) + list(val_data["warnings"])
    data_quality: dict[str, Any] = {
        "train": check_channel_quality(train_data["epochs"], channel_names),
        "validation": check_channel_quality(val_data["epochs"], channel_names),
        "iqr": None,
    }
    if int(data_quality["train"]["nonFiniteCount"]) > 0 or int(data_quality["validation"]["nonFiniteCount"]) > 0:
        raise WorkbenchError("EEG_QUALITY_INVALID", "EEG epochs 含非有限數值，無法訓練", 422)
    if bool(config.get("rejectIqrOutliers")):
        iqr_result = reject_iqr_epochs(
            train_data["epochs"],
            train_data["labels"],
            train_data.get("metadata"),
            k=float(config.get("iqrK", 3.0)),
        )
        train_data["epochs"] = iqr_result["keptEpochs"]
        train_data["labels"] = iqr_result["keptLabels"]
        train_data["metadata"] = iqr_result["keptMetadata"]
        data_quality["iqr"] = {
            key: value
            for key, value in iqr_result.items()
            if key not in {"keptEpochs", "keptLabels", "keptMetadata", "mask"}
        }
        data_quality["iqr"]["keptCount"] = int(len(train_data["labels"]))
        warnings.extend(iqr_result["warnings"])

    train_epochs = np.asarray(train_data["epochs"], dtype=np.float32)
    val_epochs = np.asarray(val_data["epochs"], dtype=np.float32)
    ea_source = _ea_calibration_source(config, split, train_files) if ea_enabled else None
    eval_subject_ids = sorted(set(split.get("validation") or []) | set(split.get("test") or []))
    calibration_train_epochs: np.ndarray | None = None
    provisional_calibration: Any = None
    if ea_enabled:
        assert provisional_contract is not None and ea_source is not None
        calibration_train_epochs = np.array(train_epochs, copy=True)
        try:
            provisional_calibration = freeze_ea_calibration(
                calibration_train_epochs,
                contract=provisional_contract,
                calibration_source=ea_source,
                evaluation_subject_ids=eval_subject_ids,
            )
            train_epochs = np.asarray(
                apply_frozen_ea(train_epochs, provisional_contract, provisional_calibration).data,
                dtype=np.float32,
            )
            val_epochs = np.asarray(
                apply_frozen_ea(val_epochs, provisional_contract, provisional_calibration).data,
                dtype=np.float32,
            )
        except PreprocessingContractError as exc:
            raise _contract_error(exc, 409) from exc

    normalized_train, normalized_val, preprocessing = _normalize(train_epochs, val_epochs)
    stats_artifact = dict(preprocessing)
    ea_payload: dict[str, Any] | None = None
    if ea_enabled:
        assert provisional_calibration is not None and ea_source is not None and calibration_train_epochs is not None
        stored_metadata = {
            key: value
            for key, value in provisional_calibration.metadata.items()
            if key != "contract_sha256"
        }
        ea_payload = {
            "metadata": stored_metadata,
            "matrix": provisional_calibration.matrix.tolist(),
        }
        stats_artifact["ea_calibration"] = ea_payload
    stats_sha256 = compute_stats_sha256(stats_artifact)
    preprocessing_contract = _build_workbench_contract(channel_names, stats_sha256, config)
    contract_hash = contract_sha256(preprocessing_contract)
    if ea_enabled:
        assert ea_source is not None and calibration_train_epochs is not None and provisional_calibration is not None
        try:
            final_calibration = freeze_ea_calibration(
                calibration_train_epochs,
                contract=preprocessing_contract,
                calibration_source=ea_source,
                evaluation_subject_ids=eval_subject_ids,
            )
        except PreprocessingContractError as exc:
            raise _contract_error(exc, 409) from exc
        if not np.allclose(provisional_calibration.matrix, final_calibration.matrix, rtol=1e-9, atol=1e-9):
            raise WorkbenchError("EA_CALIBRATION_MISMATCH", "EA 校準矩陣在契約凍結前後不一致", 409)
        final_metadata = {
            key: value
            for key, value in final_calibration.metadata.items()
            if key != "contract_sha256"
        }
        if final_metadata != ea_payload["metadata"]:
            raise WorkbenchError("EA_CALIBRATION_MISMATCH", "EA 校準 metadata 在契約凍結前後不一致", 409)
        if final_calibration.metadata.get("contract_sha256") != contract_hash:
            raise WorkbenchError("EA_CALIBRATION_MISMATCH", "EA 校準 contract hash 與最終契約不一致", 409)
    if channels != preprocessing_contract["channel_count"] or samples != preprocessing_contract["epoch"]["n_times"]:
        raise WorkbenchError("MODEL_INPUT_MISMATCH", "訓練 epochs shape 與 PreprocessingContract 不一致")
    class_names = list(train_data["class_names"])
    model, kwargs = _instantiate(
        classes,
        config=config,
        n_classes=len(class_names),
        channels=channels,
        samples=samples,
    )
    model = model.to(device)
    import torch

    resume_state: dict[str, Any] | None = None
    resume_from = spec.get("resume_from")
    if resume_from:
        resume_path = Path(str(resume_from))
        if resume_path.is_dir():
            resume_path = resume_path / "resume_state.pt"
        if not resume_path.is_file():
            raise WorkbenchError("RESUME_STATE_MISSING", "找不到 checkpoint 續訓狀態", 404)
        try:
            loaded_resume = torch.load(resume_path, map_location="cpu", weights_only=True)
        except Exception as exc:
            raise WorkbenchError("RESUME_STATE_INVALID", f"checkpoint 續訓狀態無法載入：{type(exc).__name__}: {exc}") from exc
        if not isinstance(loaded_resume, dict):
            raise WorkbenchError("RESUME_STATE_INVALID", "checkpoint 續訓狀態格式無效")
        resume_state = loaded_resume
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
        resume_state=resume_state,
    )
    checkpoint_path = output_dir / "checkpoint.pt"
    torch.save(loop["best_state"], checkpoint_path)
    resume_payload = {
        "schema_version": 1,
        "epoch": int(loop["effective_options"].get("epochsCompleted") or 0),
        "best_score": float(loop["best_score"]),
        "best_metrics": loop["best_metrics"],
        "best_state": loop["best_state"],
        "last_state": loop["last_state"] or loop["best_state"],
        "optimizer_state_dict": loop["optimizer_state_dict"],
        "history": loop["history"],
        "effectiveOptions": loop["effective_options"],
        "seed": seed,
    }
    resume_path_out = output_dir / "resume_state.pt"
    try:
        torch.save(resume_payload, resume_path_out)
    except Exception as exc:
        raise WorkbenchError("RESUME_STATE_SAVE_FAILED", f"無法保存 checkpoint 續訓狀態：{exc}") from exc
    model_snapshot = output_dir / "model.py"
    model_snapshot.write_text(source_path.read_text(encoding="utf-8"), encoding="utf-8")
    meta = {
        "schema_version": 2,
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
        "preprocessing_contract": preprocessing_contract,
        "contract_sha256": contract_hash,
        "stats_sha256": stats_sha256,
        "stats_artifact": stats_artifact,
        "dataQuality": data_quality,
        "contract_status": "contract_bound",
        "training_options": {
            key: config.get(key)
            for key in (
                "lrScheduler",
                "lrSchedulerStepSize",
                "lrSchedulerGamma",
                "earlyStoppingPatience",
                "earlyStoppingMinDelta",
                "classWeight",
                "amp",
                "gradientAccumulationSteps",
                "gradientClipNorm",
                "torchCompile",
                "optimizerType",
                "weightDecay",
                "lrWarmupEpochs",
                "labelSmoothing",
                "sampler",
                "eegnetMaxNorm",
                "augmentTimeMaskProb",
                "augmentTimeMaskWidth",
                "augmentChannelDropoutProb",
                "augmentGaussianNoiseStd",
                "swaEpochs",
                "overfitSanityCheck",
                "overfitSanitySteps",
                "filterMode",
                "referenceType",
                "eaEnabled",
                "rejectIqrOutliers",
                "iqrK",
            )
        },
        "effective_training_options": loop["effective_options"],
        "resumed_from": spec.get("resume_from_job_id"),
        "created_at": started,
    }
    _write_json(output_dir / "model_meta.json", meta)
    _write_json(output_dir / "training_history.json", {"history": loop["history"], "effective_options": loop["effective_options"]})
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
        "contractStatus": "contract_bound",
        "contractSha256": contract_hash,
        "contract_sha256": contract_hash,
        "statsSha256": stats_sha256,
        "stats_sha256": stats_sha256,
        "effectiveTrainingOptions": loop["effective_options"],
        "trainingOptions": meta["training_options"],
        "resumedFrom": spec.get("resume_from_job_id"),
        "resumeStateSaved": True,
        "trainingHistoryCount": len(loop["history"]),
        "dataQuality": data_quality,
        "warnings": warnings,
    }


def _resolve_meta_preprocessing(
    meta: dict[str, Any], spec: dict[str, Any]
) -> tuple[dict[str, Any] | None, dict[str, Any], str, str | None, str | None]:
    from backend.preprocessing_contract import (
        PreprocessingContractError,
        compute_stats_sha256,
        contract_sha256,
        require_contract_for_strict_pipeline,
        validate_contract,
    )

    has_contract = any(key in meta for key in ("preprocessing_contract", "contract_sha256", "stats_sha256"))
    if not has_contract:
        preprocessing = meta.get("preprocessing")
        if not isinstance(preprocessing, dict):
            raise WorkbenchError("CONTRACT_MISSING", "legacy 模型缺少 preprocessing metadata", 409)
        return None, preprocessing, "legacy_unversioned", None, None
    if "preprocessing" in meta:
        raise WorkbenchError("LEGACY_METADATA_MIXED", "同一模型同時含 legacy preprocessing 與新契約，拒絕推論", 409)
    try:
        contract = validate_contract(meta.get("preprocessing_contract"))
    except PreprocessingContractError as exc:
        raise WorkbenchError(exc.code, exc.message, 409) from exc
    actual_hash = contract_sha256(contract)
    expected_hash = spec.get("expected_contract_sha256")
    if meta.get("contract_sha256") != actual_hash or (expected_hash and expected_hash != actual_hash):
        raise WorkbenchError("CONTRACT_MISMATCH", "模型 metadata contract_sha256 與契約內容不符", 409)
    if contract["normalization"]["profile"] != "frozen_train_zscore":
        raise WorkbenchError("CONTRACT_MISMATCH", "PyTorch worker 驗收僅支援 frozen_train_zscore 契約", 409)
    stats_artifact = meta.get("stats_artifact")
    if not isinstance(stats_artifact, dict):
        raise WorkbenchError("STATS_HASH_MISMATCH", "模型缺少凍結統計 stats_artifact", 409)
    actual_stats_sha = compute_stats_sha256(stats_artifact)
    if meta.get("stats_sha256") != actual_stats_sha or contract["normalization"].get("stats_sha256") != actual_stats_sha:
        raise WorkbenchError("STATS_HASH_MISMATCH", "凍結統計 hash 與模型／契約不符", 409)
    try:
        require_contract_for_strict_pipeline(meta)
    except PreprocessingContractError as exc:
        raise WorkbenchError(exc.code, exc.message, 409) from exc
    return contract, stats_artifact, "contract_bound", actual_hash, actual_stats_sha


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
    contract, stats_artifact, contract_status, contract_hash, stats_sha = _resolve_meta_preprocessing(meta, spec)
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
    if contract is not None:
        data = extract_epochs(files, max_epochs_per_recording=max_epochs, contract=contract)
        if list(data["channel_names"]) != list(contract["channel_names"]):
            raise WorkbenchError(
                "MODEL_INPUT_MISMATCH",
                "驗收 EEG 通道名稱／順序與 PreprocessingContract 不一致",
                409,
            )
        if int(data["epochs"].shape[1]) != int(contract["channel_count"]) or int(data["epochs"].shape[2]) != int(
            contract["epoch"]["n_times"]
        ):
            raise WorkbenchError(
                "MODEL_INPUT_MISMATCH",
                f"驗收 EEG shape 與契約不符：{data['epochs'].shape}",
                409,
            )
    else:
        data = extract_epochs(files, max_epochs_per_recording=max_epochs)
    if int(data["epochs"].shape[1]) != channels or int(data["epochs"].shape[2]) != samples:
        raise WorkbenchError(
            "MODEL_INPUT_MISMATCH",
            f"驗收 EEG shape（{data['epochs'].shape[1]}×{data['epochs'].shape[2]}）與模型訓練輸入（{channels}×{samples}）不一致",
        )
    preprocessing = stats_artifact
    means = np.asarray(preprocessing["channel_means"], dtype=np.float32)
    stds = np.asarray(preprocessing["channel_stds"], dtype=np.float32)
    expected_channel_names = list(contract["channel_names"]) if contract is not None else list(meta["channel_names"])
    if len(means) != channels or len(stds) != channels or list(data["channel_names"]) != expected_channel_names:
        raise WorkbenchError("PREPROCESSING_CHANNEL_MISMATCH", "驗收 EEG 通道順序與訓練時 frozen preprocessing 不一致")
    if contract is not None and contract["spatial_alignment"]["enabled"]:
        data["epochs"] = _apply_frozen_ea_from_meta(data["epochs"], contract, stats_artifact)
    normalized = ((data["epochs"] - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
    ablated_channels: list[str] = []
    raw_ablate = spec.get("ablate_channels")
    if raw_ablate is not None:
        if not isinstance(raw_ablate, list) or not raw_ablate:
            raise WorkbenchError("INVALID_ABLATION", "ablate_channels 必須是非空通道名稱陣列")
        normalized_names = [str(name).rstrip(".").strip().lower() for name in expected_channel_names]
        indices: list[int] = []
        for target in raw_ablate:
            key = str(target).rstrip(".").strip().lower()
            match_index = next((index for index, name in enumerate(normalized_names) if name == key), None)
            if match_index is not None and match_index not in indices:
                indices.append(match_index)
                ablated_channels.append(expected_channel_names[match_index])
        if not indices:
            raise WorkbenchError(
                "ABLATION_CHANNEL_NOT_FOUND",
                "找不到可遮蔽的指定通道；請確認通道名稱與合約一致",
            )
        # After z-score normalization the channel mean is zero, so zeroing here
        # replaces the selected channels with their training-set mean.
        normalized[:, indices, :] = 0.0
    predictions, probabilities = _predict_with_probabilities(
        model, normalized, device, batch_size=int(config.get("batchSize", 32))
    )
    truth = np.asarray(data["labels"], dtype=np.int64)
    class_names = list(meta["class_names"])
    classification = compute_classification_metrics(
        truth, predictions, class_names, probabilities=probabilities
    )
    per_subject: list[dict[str, Any]] = []
    metadata_list = list(data.get("metadata") or [])
    subject_names = sorted(
        {
            str(item.get("subject"))
            for item in metadata_list
            if isinstance(item, dict) and item.get("subject")
        }
    )
    for subject in subject_names:
        subject_indices = [
            index
            for index, item in enumerate(metadata_list)
            if isinstance(item, dict) and str(item.get("subject")) == subject
        ]
        if not subject_indices:
            continue
        subject_metrics = compute_classification_metrics(
            truth[subject_indices],
            predictions[subject_indices],
            class_names,
            probabilities=probabilities[subject_indices],
        )
        per_subject.append(
            {
                "subject": subject,
                "epochCount": subject_metrics["epochCount"],
                "balancedAccuracy": subject_metrics["balancedAccuracy"],
                "accuracy": subject_metrics["accuracy"],
                "macroF1": subject_metrics["macroF1"],
                "cohenKappa": subject_metrics["cohenKappa"],
            }
        )
    duration_ms = round((time.monotonic() - started) * 1000.0, 1)
    metrics = [
        {"name": "balanced_accuracy", "label": "平衡準確率", "value": classification["balancedAccuracy"], "split": "test", "higherIsBetter": True},
        {"name": "accuracy", "label": "準確率", "value": classification["accuracy"], "split": "test", "higherIsBetter": True},
        {"name": "macro_f1", "label": "Macro F1", "value": classification["macroF1"], "split": "test", "higherIsBetter": True},
        {"name": "cohen_kappa", "label": "Cohen's κ", "value": classification["cohenKappa"], "split": "test", "higherIsBetter": True},
    ]
    if classification.get("aurocMacro") is not None:
        metrics.append({"name": "auroc_macro", "label": "AUROC（macro）", "value": classification["aurocMacro"], "split": "test", "higherIsBetter": True})
    if classification.get("auprcMacro") is not None:
        metrics.append({"name": "auprc_macro", "label": "AUPRC（macro）", "value": classification["auprcMacro"], "split": "test", "higherIsBetter": True})
    if classification.get("ece") is not None:
        metrics.append({"name": "ece", "label": "ECE 校準誤差", "value": classification["ece"], "split": "test", "higherIsBetter": False})
    if classification.get("brierScore") is not None:
        metrics.append({"name": "brier_score", "label": "Brier score", "value": classification["brierScore"], "split": "test", "higherIsBetter": False})
    metrics.extend([
        {"name": "test_epochs", "label": "驗收 epochs 數", "value": classification["epochCount"], "split": "test"},
        {"name": "test_files", "label": "驗收檔案數", "value": len(files), "split": "test"},
    ])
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
        "aurocMacro": classification.get("aurocMacro"),
        "auprcMacro": classification.get("auprcMacro"),
        "ece": classification.get("ece"),
        "brierScore": classification.get("brierScore"),
        "perSubject": per_subject,
        "ablatedChannels": ablated_channels,
        "confusionMatrix": classification["confusionMatrix"],
        "confusionMatrixNormalized": classification.get("confusionMatrixNormalized"),
        "perClass": classification["perClass"],
        "calibration": classification.get("calibration"),
        "roc": classification.get("roc"),
        "environment": {**_environment(), "device": str(device)},
        "contractStatus": contract_status,
        "contractSha256": contract_hash,
        "contract_sha256": contract_hash,
        "statsSha256": stats_sha,
        "stats_sha256": stats_sha,
        "a1Eligible": contract_status == "contract_bound",
        "warnings": list(data["warnings"]),
    }


def _automation_metric_list(classification: dict[str, Any]) -> list[dict[str, Any]]:
    metrics = [
        {"name": "balanced_accuracy", "label": "平衡準確率", "value": classification["balancedAccuracy"], "split": "golden_holdout", "higherIsBetter": True},
        {"name": "accuracy", "label": "準確率", "value": classification["accuracy"], "split": "golden_holdout", "higherIsBetter": True},
        {"name": "macro_f1", "label": "Macro F1", "value": classification["macroF1"], "split": "golden_holdout", "higherIsBetter": True},
        {"name": "cohen_kappa", "label": "Cohen's κ", "value": classification["cohenKappa"], "split": "golden_holdout", "higherIsBetter": True},
    ]
    if classification.get("logLoss") is not None:
        metrics.append({"name": "log_loss", "label": "Log loss", "value": classification["logLoss"], "split": "golden_holdout", "higherIsBetter": False})
    if classification.get("aurocMacro") is not None:
        metrics.append({"name": "auroc_macro", "label": "AUROC（macro）", "value": classification["aurocMacro"], "split": "golden_holdout", "higherIsBetter": True})
    if classification.get("auprcMacro") is not None:
        metrics.append({"name": "auprc_macro", "label": "AUPRC（macro）", "value": classification["auprcMacro"], "split": "golden_holdout", "higherIsBetter": True})
    if classification.get("ece") is not None:
        metrics.append({"name": "ece", "label": "ECE 校準誤差", "value": classification["ece"], "split": "golden_holdout", "higherIsBetter": False})
    if classification.get("brierScore") is not None:
        metrics.append({"name": "brier_score", "label": "Brier score", "value": classification["brierScore"], "split": "golden_holdout", "higherIsBetter": False})
    metrics.append({"name": "test_epochs", "label": "golden holdout epochs 數", "value": classification["epochCount"], "split": "golden_holdout"})
    return metrics


def _mask_stress_result(
    model: Any,
    normalized: np.ndarray,
    labels: np.ndarray,
    channel_names: list[str],
    class_names: list[str],
    batch_size: int,
) -> dict[str, Any]:
    import torch

    normalized_keys = [str(name).rstrip(".").strip().lower() for name in channel_names]
    targets = {"fp1", "fp2"}
    indices = [index for index, name in enumerate(normalized_keys) if name in targets]
    if not indices:
        return {
            "executed": False,
            "reason": "channels_not_found",
            "maskedChannels": [],
            "balancedAccuracy": None,
            "accuracy": None,
            "macroF1": None,
            "epochCount": int(len(labels)),
        }
    masked = np.array(normalized, copy=True)
    masked[:, indices, :] = 0.0
    predictions, probabilities = _predict_with_probabilities(
        model, masked, torch.device("cpu"), batch_size=batch_size
    )
    metrics = compute_classification_metrics(labels, predictions, class_names, probabilities=probabilities)
    return {
        "executed": True,
        "reason": None,
        "maskedChannels": [channel_names[index] for index in indices],
        "balancedAccuracy": metrics["balancedAccuracy"],
        "accuracy": metrics["accuracy"],
        "macroF1": metrics["macroF1"],
        "logLoss": metrics.get("logLoss"),
        "epochCount": metrics["epochCount"],
    }


def _frequency_noise_stress_result(
    model: Any,
    normalized: np.ndarray,
    labels: np.ndarray,
    class_names: list[str],
    *,
    sampling_rate_hz: float,
    batch_size: int,
) -> dict[str, Any]:
    import torch

    n_epochs, channels, samples = normalized.shape
    rates = np.asarray([46.0, 52.0, 58.0], dtype=np.float64)
    rates = rates[rates < (float(sampling_rate_hz) * 0.49)]
    if rates.size == 0:
        return {
            "executed": False,
            "reason": "sampling_rate_too_low",
            "balancedAccuracy": None,
            "accuracy": None,
            "macroF1": None,
            "epochCount": int(len(labels)),
        }
    rng = np.random.default_rng(20260101)
    time_axis = np.arange(samples, dtype=np.float64) / float(sampling_rate_hz)
    noise = np.zeros_like(normalized, dtype=np.float32)
    for epoch in range(n_epochs):
        for channel in range(channels):
            rate = float(rates[(epoch + channel) % len(rates)])
            phase = float(rng.uniform(0.0, 2.0 * np.pi))
            amplitude = float(rng.uniform(0.7, 1.3))
            signal = amplitude * np.sin(2.0 * np.pi * rate * time_axis + phase)
            signal = signal + 0.15 * rng.normal(0.0, 1.0, size=samples)
            noise[epoch, channel, :] = signal.astype(np.float32)
    predictions, probabilities = _predict_with_probabilities(
        model, noise, torch.device("cpu"), batch_size=batch_size
    )
    metrics = compute_classification_metrics(labels, predictions, class_names, probabilities=probabilities)
    return {
        "executed": True,
        "reason": None,
        "method": "pure_noise_gt_40hz",
        "frequenciesHz": [round(float(rate), 3) for rate in rates],
        "balancedAccuracy": metrics["balancedAccuracy"],
        "accuracy": metrics["accuracy"],
        "macroF1": metrics["macroF1"],
        "logLoss": metrics.get("logLoss"),
        "epochCount": metrics["epochCount"],
    }


def run_automated_evaluation(spec: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    started_at = _now()
    started = time.monotonic()
    job_dir = Path(spec["job_dir"])
    model, runtime, meta, stats_artifact = _load_job_runtime_model(job_dir, spec)
    import torch

    contract = runtime["contract"]
    contract_status = runtime["contract_status"]
    if contract is None:
        raise WorkbenchError("CONTRACT_MISSING", "自動化評測需要 contract-bound 模型與凍結 stats", 409)
    if not isinstance(stats_artifact, dict):
        raise WorkbenchError("STATS_HASH_MISMATCH", "模型缺少凍結統計 stats_artifact", 409)
    device = torch.device("cpu")
    model = model.to(device)
    model.eval()
    config = dict(meta.get("config") or {})
    channels = int(meta["channels"])
    samples = int(meta["samples"])
    class_names = list(meta["class_names"])
    channel_names = list(contract["channel_names"])
    data_root = Path(spec["data_root"])
    dataset_id = str(spec.get("dataset_id") or config.get("datasetId"))
    dataset_version = str(spec.get("dataset_version") or config.get("version"))
    holdout_subjects = sorted(
        dict.fromkeys(str(item) for item in (spec.get("holdout_subjects") or spec.get("test_subjects") or []))
    )
    if not holdout_subjects:
        raise WorkbenchError("DATASET_SPLIT_INVALID", "自動化評測需要 golden holdout 受試者", 409)
    _, entries = resolve_dataset_files(data_root, dataset_id, dataset_version)
    max_files = int(spec.get("max_files_per_subject") or config.get("maxFilesPerSubject", 6))
    max_epochs = int(spec.get("max_epochs_per_recording") or config.get("maxEpochsPerRecording", 8))
    holdout_files = select_subject_files(entries, holdout_subjects, max_files_per_subject=max_files)
    if not holdout_files:
        raise WorkbenchError("DATASET_SPLIT_INVALID", "golden holdout 受試者沒有可用 EEG 檔案", 409)
    data = extract_epochs(holdout_files, max_epochs_per_recording=max_epochs, contract=contract)
    if list(data["channel_names"]) != channel_names:
        raise WorkbenchError("MODEL_INPUT_MISMATCH", "holdout EEG 通道名稱／順序與 PreprocessingContract 不一致", 409)
    if int(data["epochs"].shape[1]) != channels or int(data["epochs"].shape[2]) != samples:
        raise WorkbenchError(
            "MODEL_INPUT_MISMATCH",
            f"holdout EEG shape（{data['epochs'].shape[1]}×{data['epochs'].shape[2]}）與模型輸入（{channels}×{samples}）不一致",
            409,
        )
    if contract["spatial_alignment"]["enabled"]:
        data["epochs"] = _apply_frozen_ea_from_meta(data["epochs"], contract, stats_artifact)
    holdout_epochs = np.asarray(data["epochs"], dtype=np.float32)
    means = np.asarray(stats_artifact["channel_means"], dtype=np.float32)
    stds = np.asarray(stats_artifact["channel_stds"], dtype=np.float32)
    if len(means) != channels or len(stds) != channels:
        raise WorkbenchError("PREPROCESSING_CHANNEL_MISMATCH", "凍結統計通道數與模型不一致", 409)
    normalized = ((holdout_epochs - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
    labels = np.asarray(data["labels"], dtype=np.int64)
    batch_size = int(config.get("batchSize", 32))
    predictions, probabilities = _predict_with_probabilities(
        model, normalized, device, batch_size=batch_size
    )
    classification = compute_classification_metrics(
        labels, predictions, class_names, probabilities=probabilities
    )
    metadata_list = list(data.get("metadata") or [])
    subject_names = sorted(
        {
            str(item.get("subject"))
            for item in metadata_list
            if isinstance(item, dict) and item.get("subject")
        }
    )
    per_subject: list[dict[str, Any]] = []
    for subject in subject_names:
        indices = [
            index
            for index, item in enumerate(metadata_list)
            if isinstance(item, dict) and str(item.get("subject")) == subject
        ]
        if not indices:
            continue
        subject_metrics = compute_classification_metrics(
            labels[indices],
            predictions[indices],
            class_names,
            probabilities=probabilities[indices],
        )
        per_subject.append(
            {
                "subject": subject,
                "epochCount": subject_metrics["epochCount"],
                "balancedAccuracy": subject_metrics["balancedAccuracy"],
                "accuracy": subject_metrics["accuracy"],
                "macroF1": subject_metrics["macroF1"],
                "cohenKappa": subject_metrics["cohenKappa"],
                "logLoss": subject_metrics.get("logLoss"),
            }
        )
    subject_summary = summarize_subject_metrics(per_subject)

    # Baseline ladder is fit on the training split only (never golden holdout).
    from .automation.baselines import build_baseline_ladder

    train_subjects = [
        str(item) for item in (spec.get("train_subjects") or []) if str(item).strip()
    ]
    train_data: dict[str, Any] | None = None
    train_failure: str | None = None
    if train_subjects:
        try:
            train_files = select_subject_files(
                entries,
                train_subjects,
                max_files_per_subject=int(
                    spec.get("train_max_files_per_subject") or config.get("maxFilesPerSubject", 6)
                ),
            )
            if not train_files:
                train_failure = "train_files_unavailable"
            else:
                train_data = extract_epochs(
                    train_files,
                    max_epochs_per_recording=int(
                        spec.get("train_max_epochs_per_recording")
                        or config.get("maxEpochsPerRecording", 8)
                    ),
                    contract=contract,
                )
                if list(train_data["channel_names"]) != channel_names:
                    train_failure = "train_channel_mismatch"
                    train_data = None
                elif contract["spatial_alignment"]["enabled"]:
                    train_data["epochs"] = _apply_frozen_ea_from_meta(
                        train_data["epochs"], contract, stats_artifact
                    )
        except WorkbenchError as exc:
            train_failure = exc.code
            train_data = None
    else:
        train_failure = "train_split_not_provided"
    if train_data is not None:
        ladder = build_baseline_ladder(
            train_epochs=train_data["epochs"],
            train_labels=train_data["labels"],
            test_epochs=holdout_epochs,
            test_labels=labels,
            class_names=class_names,
            champion_metrics=classification,
            challenger_metrics=spec.get("challenger_metrics"),
        )
        ladder["fitSplit"] = "train"
        ladder["trainSubjectCount"] = len(train_subjects)
        ladder["trainEpochCount"] = int(len(train_data["labels"]))
    else:
        ladder = build_baseline_ladder(
            train_epochs=np.zeros((0, channels, samples), dtype=np.float32),
            train_labels=np.zeros((0,), dtype=np.int64),
            test_epochs=holdout_epochs,
            test_labels=labels,
            class_names=class_names,
            champion_metrics=classification,
            challenger_metrics=spec.get("challenger_metrics"),
        )
        for entry in ladder["entries"]:
            if entry["name"] in {"dummy", "csp_lda", "riemann_mdm"}:
                entry["reason"] = train_failure or "train_split_unavailable"
        ladder["fitSplit"] = "train"
        ladder["reason"] = train_failure or "train_split_unavailable"

    mask_stress = _mask_stress_result(
        model, normalized, labels, channel_names, class_names, batch_size
    )
    sampling_rate = float(contract.get("resample", {}).get("target_hz") or 128.0)
    frequency_stress = _frequency_noise_stress_result(
        model,
        normalized,
        labels,
        class_names,
        sampling_rate_hz=sampling_rate,
        batch_size=batch_size,
    )

    # ONNX re-export, numerical parity, and CPU P99 latency measurement.
    onnx_dir = Path(spec.get("onnx_dir") or (job_dir / "automation-onnx"))
    onnx_dir.mkdir(parents=True, exist_ok=True)
    evaluation_id = str(spec.get("evaluation_id") or "model")
    safe_eval = "".join(ch for ch in evaluation_id if ch.isalnum() or ch in "._-") or "model"
    onnx_path = onnx_dir / f"{safe_eval}.onnx"
    shape = _dummy_shape(runtime, meta)
    dummy_generator = torch.Generator().manual_seed(1234)
    dummy = torch.randn(shape, generator=dummy_generator, dtype=torch.float32)
    atol = float(spec.get("atol", 1e-4))
    if not (0.0 < atol <= 1.0):
        raise WorkbenchError("INVALID_EXPORT_PARAMS", "atol 必須介於 0 與 1 之間", 400)
    try:
        from backend.deployment import DeploymentError
        from backend.deployment.onnx_runtime import export_onnx_model, verify_onnx_parity
    except Exception as exc:
        raise WorkbenchError("DEPLOYMENT_UNAVAILABLE", f"無法載入 ONNX 部署模組：{exc}", 409) from exc
    try:
        exported = export_onnx_model(model, dummy, onnx_path)
        parity = verify_onnx_parity(model, onnx_path, dummy, atol=atol)
    except DeploymentError as exc:
        try:
            onnx_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise WorkbenchError(
            exc.code,
            exc.message,
            409 if exc.code in {"PARITY_TOLERANCE_EXCEEDED", "ONNX_UNAVAILABLE"} else 400,
        ) from exc
    latency_warmup = max(0, min(50, int(spec.get("latency_warmup", 3) or 0)))
    latency_iterations = max(1, min(200, int(spec.get("latency_iterations", 25) or 25)))
    try:
        import onnxruntime as ort

        session = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
        input_name = session.get_inputs()[0].name
        input_array = dummy.detach().cpu().numpy().astype(np.float32)
        for _ in range(latency_warmup):
            session.run(None, {input_name: input_array})
        latency_samples: list[float] = []
        for _ in range(latency_iterations):
            tick = time.perf_counter()
            session.run(None, {input_name: input_array})
            latency_samples.append((time.perf_counter() - tick) * 1000.0)
    except Exception as exc:
        raise WorkbenchError("ONNX_LATENCY_FAILED", f"ONNX P99 latency 量測失敗：{type(exc).__name__}: {exc}", 409) from exc
    latency_array = np.asarray(latency_samples, dtype=np.float64)
    p99_latency = float(np.percentile(latency_array, 99.0))
    onnx_report = {
        "path": str(onnx_path),
        "relativePath": (
            onnx_path.relative_to(job_dir).as_posix() if onnx_path.is_relative_to(job_dir) else onnx_path.name
        ),
        "filename": onnx_path.name,
        "sha256": str(exported.get("sha256") or _sha256_file(onnx_path)),
        "sizeBytes": int(onnx_path.stat().st_size),
        "inputShape": list(shape),
        "outputShape": list(parity.get("shape") or []),
        "maxAbsDiff": float(parity.get("max_abs_diff", 0.0)),
        "parityPassed": bool(parity.get("ok")),
        "atol": atol,
        "opsetVersion": int(exported.get("opset_version", 17)),
        "p99LatencyMs": round(p99_latency, 4),
        "latency": {
            "runtime": "onnxruntime-CPUExecutionProvider",
            "warmup": latency_warmup,
            "samples": latency_iterations,
            "p99Ms": round(p99_latency, 4),
            "p95Ms": round(float(np.percentile(latency_array, 95.0)), 4),
            "p50Ms": round(float(np.percentile(latency_array, 50.0)), 4),
            "meanMs": round(float(np.mean(latency_array)), 4),
            "minMs": round(float(np.min(latency_array)), 4),
            "maxMs": round(float(np.max(latency_array)), 4),
        },
    }

    from .automation.quality import check_channel_quality, reject_iqr_epochs

    data_quality = {
        "holdout": check_channel_quality(holdout_epochs, channel_names),
        "iqr": {
            key: value
            for key, value in reject_iqr_epochs(
                holdout_epochs,
                labels,
                metadata_list,
                k=float(config.get("iqrK", 3.0) or 3.0),
            ).items()
            if key not in {"keptEpochs", "keptLabels", "keptMetadata", "mask"}
        },
    }
    data_quality["iqr"]["applied"] = False
    duration_ms = round((time.monotonic() - started) * 1000.0, 1)
    return {
        "ok": True,
        "status": "completed",
        "createdAt": started_at,
        "finishedAt": _now(),
        "durationMs": duration_ms,
        "split": "golden_holdout",
        "evaluationSplit": "golden_holdout",
        "subjects": sorted({item["subject"] for item in metadata_list}) or holdout_subjects,
        "fileCount": len(holdout_files),
        "epochCount": classification["epochCount"],
        "metrics": _automation_metric_list(classification),
        "accuracy": classification["accuracy"],
        "balancedAccuracy": classification["balancedAccuracy"],
        "macroF1": classification["macroF1"],
        "cohenKappa": classification["cohenKappa"],
        "logLoss": classification.get("logLoss"),
        "aurocMacro": classification.get("aurocMacro"),
        "auprcMacro": classification.get("auprcMacro"),
        "ece": classification.get("ece"),
        "brierScore": classification.get("brierScore"),
        "confusionMatrix": classification["confusionMatrix"],
        "confusionMatrixNormalized": classification.get("confusionMatrixNormalized"),
        "perClass": classification["perClass"],
        "calibration": classification.get("calibration"),
        "roc": classification.get("roc"),
        "perSubject": per_subject,
        "subjectSummary": subject_summary,
        "baselineLadder": ladder,
        "pressureTests": {
            "channelMasking": mask_stress,
            "frequencyNoise": frequency_stress,
        },
        "onnx": onnx_report,
        "dataQuality": data_quality,
        "environment": {**_environment(), "device": str(device)},
        "contractStatus": contract_status,
        "contractSha256": runtime["contract_sha256"],
        "contract_sha256": runtime["contract_sha256"],
        "statsSha256": runtime["stats_sha256"],
        "stats_sha256": runtime["stats_sha256"],
        "checkpointSha256": meta.get("checkpoint_sha256"),
        "warnings": list(data.get("warnings") or []),
        "dataFilename": onnx_path.name,
        "dataSha256": onnx_report["sha256"],
        "outputShape": onnx_report["outputShape"],
        "researchOnly": True,
        "formalA1Gate": "not_executed",
        "thresholdPolicy": "provisional",
        "externalValidation": "blocked",
        "nonClinicalDisclaimer": "自動化評測僅供研究與模型選型；非臨床診斷或醫療器材聲明，正式 A1 Gate 尚未執行。",
    }


def _peak_rss_bytes() -> int | None:
    try:
        usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    except Exception:
        return None
    if sys.platform == "darwin":
        return int(usage)
    return int(usage) * 1024 if usage < 10**9 else int(usage)


def _load_job_runtime_model(job_dir: Path, spec: dict[str, Any]) -> tuple[Any, dict[str, Any], dict[str, Any], Any]:
    import torch

    source_path = job_dir / "model.py"
    checkpoint_path = job_dir / "checkpoint.pt"
    meta_path = job_dir / "model_meta.json"
    if not source_path.is_file() or not checkpoint_path.is_file() or not meta_path.is_file():
        raise WorkbenchError("CHECKPOINT_NOT_FOUND", "找不到訓練產生的模型快照、checkpoint 或 metadata", 404)
    meta = _read_json(meta_path)
    if _sha256_file(checkpoint_path) != meta.get("checkpoint_sha256"):
        raise WorkbenchError("CHECKPOINT_HASH_MISMATCH", "checkpoint SHA-256 與訓練紀錄不符", 409)
    contract, stats_artifact, contract_status, contract_hash, stats_sha = _resolve_meta_preprocessing(meta, spec)
    classes, entry_class, source_sha = _load_entry_class(source_path, meta.get("entry_class"))
    if source_sha != meta.get("source_sha256"):
        raise WorkbenchError("MODEL_SNAPSHOT_MODIFIED", "模型快照 SHA-256 與訓練紀錄不符", 409)
    try:
        model = classes(**dict(meta.get("constructor_kwargs", {})))
    except Exception as exc:
        raise WorkbenchError("MODEL_BUILD_FAILED", f"無法重建模型：{type(exc).__name__}: {exc}") from exc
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
    model.eval()
    runtime = {
        "meta": meta,
        "contract": contract,
        "contract_status": contract_status,
        "contract_sha256": contract_hash,
        "stats_artifact": stats_artifact,
        "stats_sha256": stats_sha,
        "entry_class": entry_class,
        "source_sha256": source_sha,
    }
    return model, runtime, meta, stats_artifact


def _dummy_shape(runtime: dict[str, Any], meta: dict[str, Any]) -> list[int]:
    contract = runtime.get("contract")
    if isinstance(contract, dict) and isinstance(contract.get("model_input"), dict):
        shape = contract["model_input"].get("shape")
        if isinstance(shape, list) and all(isinstance(item, int) and item > 0 for item in shape):
            return list(shape)
    return [1, 1, int(meta.get("channels", 1)), int(meta.get("samples", 1))]


def run_export(spec: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    started = _now()
    started_monotonic = time.monotonic()
    fmt = str(spec.get("format") or "").strip().lower()
    if fmt not in {"onnx", "torchscript"}:
        raise WorkbenchError("EXPORT_FORMAT_INVALID", "format 必須是 onnx 或 torchscript", 400)
    job_dir = Path(spec["job_dir"])
    output_dir = Path(spec["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    atol = float(spec.get("atol", 1e-4))
    if not (0.0 < atol <= 1.0):
        raise WorkbenchError("INVALID_EXPORT_PARAMS", "atol 必須介於 0 與 1 之間")
    model, runtime, meta, _stats = _load_job_runtime_model(job_dir, spec)
    import torch

    shape = _dummy_shape(runtime, meta)
    generator = torch.Generator().manual_seed(1234)
    dummy = torch.randn(shape, generator=generator, dtype=torch.float32)
    try:
        from backend.preprocessing_contract import sha256_canonical

        dummy_sha = sha256_canonical(np.round(dummy.numpy().astype(np.float64), 8).tolist())
    except Exception:
        dummy_sha = None
    env = _environment()
    if fmt == "onnx":
        from backend.deployment import DeploymentError
        from backend.deployment.onnx_runtime import export_onnx_model, verify_onnx_parity

        path = output_dir / "model.onnx"
        try:
            exported = export_onnx_model(model, dummy, path)
            parity = verify_onnx_parity(model, path, dummy, atol=atol)
        except DeploymentError as exc:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            raise WorkbenchError(exc.code, exc.message, 409 if exc.code == "PARITY_TOLERANCE_EXCEEDED" else 400) from exc
        result = {
            "ok": True,
            "status": "completed",
            "format": "onnx",
            "filename": path.name,
            "relativePath": path.relative_to(job_dir).as_posix() if path.is_relative_to(job_dir) else path.name,
            "sha256": exported["sha256"],
            "sizeBytes": path.stat().st_size,
            "inputShape": shape,
            "outputShape": list(parity.get("shape") or []),
            "maxAbsDiff": float(parity.get("max_abs_diff", 0.0)),
            "parityPassed": bool(parity.get("ok")),
            "atol": atol,
            "opsetVersion": int(exported.get("opset_version", 17)),
            "dummyInputSha256": dummy_sha,
            "contractStatus": runtime["contract_status"],
            "contractSha256": runtime["contract_sha256"],
            "checkpointSha256": runtime["meta"].get("checkpoint_sha256"),
            "environment": env,
            "createdAt": started,
            "durationMs": round((time.monotonic() - started_monotonic) * 1000.0, 1),
            "researchNote": "ONNX／TorchScript 匯出與 parity 僅確認數值一致性，不代表臨床效能或核准部署。",
        }
        return result
    from backend.deployment.errors import DeploymentError
    from backend.deployment.onnx_runtime import validate_parity

    path = output_dir / "model.ts"
    try:
        def _jit_script(candidate: Any) -> Any:
            fn = getattr(torch.jit, "script", None)
            if callable(fn):
                return fn(candidate)
            from torch.jit._script import script as private_script

            return private_script(candidate)

        def _jit_trace(candidate: Any, example: Any) -> Any:
            fn = getattr(torch.jit, "trace", None)
            if callable(fn):
                return fn(candidate, example)
            from torch.jit._trace import trace as private_trace

            return private_trace(candidate, example)

        def _jit_save(module: Any, target: str) -> None:
            fn = getattr(torch.jit, "save", None)
            if callable(fn):
                fn(module, target)
                return
            saver = getattr(module, "save", None)
            if callable(saver):
                saver(target)
                return
            from torch.jit._serialization import save as private_save

            private_save(module, target)

        def _jit_load(target: str) -> Any:
            fn = getattr(torch.jit, "load", None)
            if callable(fn):
                return fn(target, map_location="cpu")
            from torch.jit._serialization import load as private_load

            return private_load(target, map_location="cpu")

        try:
            scripted = _jit_script(model)
            script_kind = "script"
        except Exception:
            scripted = _jit_trace(model, dummy)
            script_kind = "trace"
        _jit_save(scripted, str(path))
        loaded = _jit_load(str(path))
        loaded.eval()
        with torch.no_grad():
            ref = model(dummy).detach().cpu().numpy()
            cand = loaded(dummy).detach().cpu().numpy()
        parity = validate_parity(lambda _x: ref, lambda _x: cand, dummy.numpy(), atol=atol)
    except DeploymentError as exc:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        raise WorkbenchError(exc.code, exc.message, 409 if exc.code == "PARITY_TOLERANCE_EXCEEDED" else 400) from exc
    except Exception as exc:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        raise WorkbenchError("TORCHSCRIPT_EXPORT_FAILED", f"TorchScript 匯出失敗：{type(exc).__name__}: {exc}") from exc
    result = {
        "ok": True,
        "status": "completed",
        "format": "torchscript",
        "filename": path.name,
        "relativePath": path.relative_to(job_dir).as_posix() if path.is_relative_to(job_dir) else path.name,
        "sha256": _sha256_file(path),
        "sizeBytes": path.stat().st_size,
        "inputShape": shape,
        "outputShape": list(parity.get("shape") or list(ref.shape)),
        "maxAbsDiff": float(parity.get("max_abs_diff", 0.0)),
        "parityPassed": bool(parity.get("ok")),
        "atol": atol,
        "torchScriptMethod": script_kind,
        "dummyInputSha256": dummy_sha,
        "contractStatus": runtime["contract_status"],
        "contractSha256": runtime["contract_sha256"],
        "checkpointSha256": runtime["meta"].get("checkpoint_sha256"),
        "environment": env,
        "createdAt": started,
        "durationMs": round((time.monotonic() - started_monotonic) * 1000.0, 1),
        "researchNote": "ONNX／TorchScript 匯出與 parity 僅確認數值一致性，不代表臨床效能或核准部署。",
    }
    return result


def _latency_stats(samples: list[float]) -> dict[str, Any]:
    if not samples:
        return {"count": 0, "meanMs": None, "p50Ms": None, "p95Ms": None, "minMs": None, "maxMs": None}
    arr = np.asarray(samples, dtype=np.float64)
    return {
        "count": int(len(arr)),
        "meanMs": round(float(np.mean(arr)), 4),
        "p50Ms": round(float(np.percentile(arr, 50)), 4),
        "p95Ms": round(float(np.percentile(arr, 95)), 4),
        "minMs": round(float(np.min(arr)), 4),
        "maxMs": round(float(np.max(arr)), 4),
    }


def run_profile(spec: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    started = _now()
    started_monotonic = time.monotonic()
    job_dir = Path(spec["job_dir"])
    model, runtime, meta, _stats = _load_job_runtime_model(job_dir, spec)
    import torch

    iterations = int(spec.get("iterations", 8))
    warmup = int(spec.get("warmup", 2))
    if isinstance(spec.get("iterations"), bool) or not (1 <= iterations <= 200):
        raise WorkbenchError("INVALID_BENCHMARK_PARAMS", "iterations 必須介於 1–200")
    if isinstance(spec.get("warmup"), bool) or not (0 <= warmup <= 50):
        raise WorkbenchError("INVALID_BENCHMARK_PARAMS", "warmup 必須介於 0–50")
    batch_size = int(spec.get("batchSize") or min(int(meta.get("config", {}).get("batchSize", 1)), 32))
    if not (1 <= batch_size <= 512):
        raise WorkbenchError("INVALID_BENCHMARK_PARAMS", "batchSize 必須介於 1–512")
    base_shape = _dummy_shape(runtime, meta)
    shape = [batch_size] + list(base_shape[1:])
    generator = torch.Generator().manual_seed(4321)
    dummy_cpu = torch.randn(shape, generator=generator, dtype=torch.float32)

    def measure(target_device: Any) -> dict[str, Any]:
        model_local = model.to(target_device)
        model_local.eval()
        input_tensor = dummy_cpu.to(target_device)
        with torch.no_grad():
            for _ in range(warmup):
                _ = model_local(input_tensor)
            if target_device.type == "cuda":
                torch.cuda.synchronize(target_device)
            samples: list[float] = []
            for _ in range(iterations):
                started_at = time.perf_counter()
                _ = model_local(input_tensor)
                if target_device.type == "cuda":
                    torch.cuda.synchronize(target_device)
                samples.append((time.perf_counter() - started_at) * 1000.0)
        model_local.to("cpu")
        return {
            "available": True,
            "device": str(target_device),
            "batchSize": batch_size,
            "warmup": warmup,
            "iterations": iterations,
            **_latency_stats(samples),
        }

    cpu = measure(torch.device("cpu"))
    gpu_available = bool(torch.cuda.is_available())
    if gpu_available:
        try:
            torch.cuda.reset_peak_memory_stats()
        except Exception:
            pass
        try:
            gpu = measure(torch.device("cuda"))
        except Exception as exc:
            gpu = {"available": False, "reason": f"{type(exc).__name__}: {exc}"}
    else:
        gpu = {"available": False, "reason": "cuda_unavailable"}
    cuda_peak = None
    if gpu_available:
        try:
            cuda_peak = int(torch.cuda.max_memory_allocated())
        except Exception:
            cuda_peak = None
    param_count = int(sum(parameter.numel() for parameter in model.parameters()))
    parameter_bytes = int(sum(parameter.numel() * parameter.element_size() for parameter in model.parameters()))
    checkpoint_path = job_dir / "checkpoint.pt"
    source_path = job_dir / "model.py"
    result = {
        "ok": True,
        "status": "completed",
        "jobId": spec.get("job_id"),
        "size": {
            "parameterCount": param_count,
            "parameterBytes": parameter_bytes,
            "checkpointBytes": checkpoint_path.stat().st_size if checkpoint_path.is_file() else None,
            "sourceBytes": source_path.stat().st_size if source_path.is_file() else None,
            "inputShape": shape,
        },
        "latency": {"cpu": cpu, "gpu": gpu},
        "memory": {
            "processPeakRssBytes": _peak_rss_bytes(),
            "cudaPeakAllocatedBytes": cuda_peak,
            "cudaAvailable": gpu_available,
        },
        "environment": {**_environment(), "device": str(torch.device("cuda" if gpu_available else "cpu"))},
        "contractStatus": runtime["contract_status"],
        "contractSha256": runtime["contract_sha256"],
        "statsSha256": runtime["stats_sha256"],
        "checkpointSha256": runtime["meta"].get("checkpoint_sha256"),
        "createdAt": started,
        "durationMs": round((time.monotonic() - started_monotonic) * 1000.0, 1),
        "researchNote": "CPU／GPU latency 與記憶體峰值受硬體、執行緒與快取影響；僅供研究量測，不宣稱臨床即時性或等價部署效能。",
    }
    return result


def run_adapt(spec: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    started = _now()
    method = str(spec.get("method") or "").strip().lower()
    if method not in {"adabn", "finetune"}:
        raise WorkbenchError("ADAPT_METHOD_INVALID", "method 必須是 adabn 或 finetune")
    job_dir = Path(spec["job_dir"])
    output_dir = Path(spec["output_dir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    model, runtime, meta, stats_artifact = _load_job_runtime_model(job_dir, spec)
    if runtime["contract"] is None or not isinstance(stats_artifact, dict):
        raise WorkbenchError("CONTRACT_MISSING", "跨受試者校準需要 contract-bound 模型與凍結 stats", 409)
    contract = runtime["contract"]
    steps = int(spec.get("steps", 10))
    momentum = float(spec.get("momentum", 0.1))
    learning_rate = float(spec.get("learningRate", 0.001))
    if isinstance(spec.get("steps"), bool) or not (1 <= steps <= 200):
        raise WorkbenchError("INVALID_ADAPT_PARAMS", "steps 必須介於 1–200")
    freeze_prefixes = spec.get("freezePrefixes") or []
    if not isinstance(freeze_prefixes, list) or len(freeze_prefixes) > 32 or any(not isinstance(item, str) or not item for item in freeze_prefixes):
        raise WorkbenchError("INVALID_ADAPT_PARAMS", "freezePrefixes 必須是字串陣列")
    data_root = Path(spec["data_root"])
    dataset_id = str(spec["dataset_id"])
    dataset_version = str(spec["dataset_version"])
    calibration_subjects = list(spec.get("calibration_subjects") or [])
    _, entries = resolve_dataset_files(data_root, dataset_id, dataset_version)
    files = select_subject_files(
        entries,
        calibration_subjects,
        max_files_per_subject=int(spec.get("max_files_per_subject", 6)),
    )
    if not files:
        raise WorkbenchError("DATASET_SPLIT_INVALID", "校準受試者沒有可用 EEG 檔案")
    data = extract_epochs(
        files,
        max_epochs_per_recording=int(spec.get("max_epochs_per_recording", 8)),
        contract=contract,
    )
    if list(data["channel_names"]) != list(contract["channel_names"]):
        raise WorkbenchError("MODEL_INPUT_MISMATCH", "校準 EEG 通道名稱／順序與契約不一致", 409)
    if contract["spatial_alignment"]["enabled"]:
        data["epochs"] = _apply_frozen_ea_from_meta(data["epochs"], contract, stats_artifact)
    means = np.asarray(stats_artifact["channel_means"], dtype=np.float32)
    stds = np.asarray(stats_artifact["channel_stds"], dtype=np.float32)
    normalized = ((data["epochs"] - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
    labels = np.asarray(data["labels"], dtype=np.int64)
    class_names = list(meta["class_names"])
    import torch

    def evaluate(candidate: Any) -> dict[str, Any]:
        predictions, probabilities = _predict_with_probabilities(candidate, normalized, torch.device("cpu"), batch_size=int(meta.get("config", {}).get("batchSize", 32)))
        return compute_classification_metrics(labels, predictions, class_names, probabilities=probabilities)

    before = evaluate(model)
    losses: list[float] | None = None
    adapted_model: Any
    adaptation_detail: dict[str, Any] = {}
    try:
        from backend.deployment import DeploymentError
        from backend.deployment.calibration import adapt_batchnorm, fine_tune_model
    except Exception as exc:
        raise WorkbenchError("DEPLOYMENT_UNAVAILABLE", f"無法載入部署校準模組：{exc}") from exc
    try:
        if method == "adabn":
            adapted_model = copy.deepcopy(model)
            adaptation_detail = adapt_batchnorm(
                adapted_model,
                torch.from_numpy(normalized).unsqueeze(1),
                momentum=momentum,
                steps=steps,
            )
            adapted_model.eval()
        else:
            fine = fine_tune_model(
                model,
                torch.from_numpy(normalized).unsqueeze(1),
                torch.from_numpy(labels).long(),
                steps=steps,
                learning_rate=learning_rate,
                freeze_prefixes=tuple(freeze_prefixes),
            )
            adapted_model = fine["model"]
            losses = [round(float(item), 8) for item in fine["losses"]]
            adaptation_detail = {
                "steps": steps,
                "learning_rate": learning_rate,
                "frozen_prefixes": list(freeze_prefixes),
                "source_model_unchanged": True,
            }
            adapted_model.eval()
    except DeploymentError as exc:
        code = exc.code
        raise WorkbenchError(code, exc.message, 409 if code in {"NO_BATCHNORM"} else 400) from exc
    after = evaluate(adapted_model)
    checkpoint_path = output_dir / "checkpoint.pt"
    torch.save({key: value.detach().cpu() for key, value in adapted_model.state_dict().items()}, checkpoint_path)
    model_snapshot = output_dir / "model.py"
    model_snapshot.write_text((job_dir / "model.py").read_text(encoding="utf-8"), encoding="utf-8")
    adapted_meta = copy.deepcopy(meta)
    adapted_meta["adaptation"] = {
        "method": method,
        "jobId": spec.get("job_id"),
        "steps": steps,
        "source_checkpoint_sha256": meta.get("checkpoint_sha256"),
        "source_model_unchanged": True,
        "calibration_subjects": calibration_subjects,
        "created_at": started,
    }
    adapted_meta["checkpoint_sha256"] = _sha256_file(checkpoint_path)
    _write_json(output_dir / "model_meta.json", adapted_meta)
    return {
        "ok": True,
        "status": "completed",
        "method": method,
        "jobId": spec.get("job_id"),
        "calibrationSubjects": calibration_subjects,
        "calibrationSplit": spec.get("calibration_split"),
        "epochCount": int(len(labels)),
        "fileCount": len(files),
        "steps": steps,
        "momentum": momentum,
        "learningRate": learning_rate,
        "freezePrefixes": freeze_prefixes,
        "before": {
            "balancedAccuracy": before["balancedAccuracy"],
            "accuracy": before["accuracy"],
            "macroF1": before["macroF1"],
            "ece": before.get("ece"),
            "brierScore": before.get("brierScore"),
        },
        "after": {
            "balancedAccuracy": after["balancedAccuracy"],
            "accuracy": after["accuracy"],
            "macroF1": after["macroF1"],
            "ece": after.get("ece"),
            "brierScore": after.get("brierScore"),
        },
        "deltaBalancedAccuracy": round(float(after["balancedAccuracy"]) - float(before["balancedAccuracy"]), 6),
        "losses": losses,
        "adaptationDetail": adaptation_detail,
        "sourceModelUnchanged": True,
        "adaptedCheckpointSha256": adapted_meta["checkpoint_sha256"],
        "outputDirName": output_dir.name,
        "createdAt": started,
        "researchNote": "AdaBN／fine-tune 僅使用非 test 校準受試者；前後指標僅在同一校準段比較，屬研究流程驗證，不代表臨床效益或測試集泛化。",
        "resumedFrom": None,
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
        elif mode == "automated_evaluate":
            result = run_automated_evaluation(spec, work_dir)
        elif mode == "export":
            result = run_export(spec, work_dir)
        elif mode == "profile":
            result = run_profile(spec, work_dir)
        elif mode == "adapt":
            result = run_adapt(spec, work_dir)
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
