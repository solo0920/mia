"""Manifest-driven EEGNet training runner for the MIA Training Worker.

The runner reads only a validated train/validation projection, applies the
declarative label and preprocessing specs, fits normalization statistics on
the train split only, trains the existing EEGNet architecture and writes a
complete, hash-verifiable model package into a controlled run workspace. It
never reads test/external_test data or produces formal test metrics.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import random
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from .canonical import canonical_hash, canonical_json, record_hash, sha256_file
from .domain import (
    apply_label_spec,
    is_safe_relative_path,
    validate_label_spec,
    validate_model_package_manifest,
    validate_preprocessing_spec,
    validate_preprocessing_spec_against_environment,
)
from .errors import PlatformError, as_platform_error

ROOT = Path(__file__).resolve().parents[2]
_RUN_RE = re.compile(r"R([0-9]{2})", re.IGNORECASE)
_SUPPORTED_SUFFIXES = {".edf", ".fif", ".bdf"}


def _now_utc() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _probe_environment(seed: int, deterministic: bool, cudnn_deterministic: bool, cudnn_benchmark: bool) -> dict[str, Any]:
    import mne
    import torch

    cuda_available = bool(torch.cuda.is_available())
    gpu_model = str(torch.cuda.get_device_name(0)) if cuda_available else "none"
    capability = ".".join(str(part) for part in torch.cuda.get_device_capability(0)) if cuda_available else "none"
    driver = "unknown"
    try:
        text = Path("/proc/driver/nvidia/version").read_text(encoding="utf-8")
        match = re.search(r"Kernel Module\s+([0-9.]+)", text)
        if match:
            driver = match.group(1)
    except OSError:
        pass
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "python_version": platform.python_version(),
        "gpu_model": gpu_model,
        "gpu_compute_capability": capability,
        "nvidia_driver_version": driver,
        "cuda_runtime_version": str(torch.version.cuda) if torch.version.cuda else "none",
        "cudnn_version": str(torch.backends.cudnn.version()) if torch.backends.cudnn.is_available() else "none",
        "pytorch_version": str(torch.__version__),
        "mne_version": str(mne.__version__),
        "deterministic_algorithms": bool(deterministic),
        "cudnn_deterministic": bool(cudnn_deterministic),
        "cudnn_benchmark": bool(cudnn_benchmark),
        "random_seed": int(seed),
        "cuda_available": cuda_available,
    }


def _apply_determinism(seed: int) -> tuple[bool, bool, bool]:
    import torch

    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)
    try:
        torch.use_deterministic_algorithms(True)
    except Exception:
        pass
    torch.backends.cudnn.deterministic = True
    torch.backends.cudnn.benchmark = False
    return (
        bool(torch.are_deterministic_algorithms_enabled()),
        bool(torch.backends.cudnn.deterministic),
        bool(torch.backends.cudnn.benchmark),
    )


def _validate_manifest_and_projection(
    manifest: Mapping[str, Any],
    projection: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    model_spec: Mapping[str, Any],
) -> None:
    if manifest.get("execution_manifest_hash") != record_hash(manifest, "execution_manifest_hash"):
        raise PlatformError("MANIFEST_HASH_MISMATCH", "ExecutionManifest hash 不一致")
    if manifest.get("network_access_policy") != "deny_all":
        raise PlatformError("MANIFEST_INPUT_INVALID", "network_access_policy 必須為 deny_all")
    try:
        validate_label_spec(label_spec)
        validate_preprocessing_spec(preprocessing_spec)
        validate_preprocessing_spec_against_environment(preprocessing_spec, manifest["environment"])
    except Exception as exc:
        raise as_platform_error(exc, "MANIFEST_INPUT_INVALID") from exc
    if canonical_hash(label_spec) != manifest.get("label_spec_hash"):
        raise PlatformError("MANIFEST_LABEL_SPEC_MISMATCH", "label spec hash 與 manifest 不一致")
    if canonical_hash(preprocessing_spec) != manifest.get("preprocessing_spec_hash"):
        raise PlatformError("MANIFEST_PREPROCESSING_SPEC_MISMATCH", "preprocessing spec hash 與 manifest 不一致")
    if canonical_hash(model_spec) != manifest.get("model_spec_hash"):
        raise PlatformError("MODEL_SPEC_HASH_MISMATCH", "model spec hash 與 manifest 不一致")
    if model_spec.get("model_spec_id") != manifest.get("model_spec_id"):
        raise PlatformError("MODEL_SPEC_HASH_MISMATCH", "model_spec_id 與 manifest 不一致")
    if projection.get("projection_hash") != record_hash(projection, "projection_hash"):
        raise PlatformError("PROJECTION_HASH_MISMATCH", "projection_hash 不一致")
    if projection.get("source_execution_manifest_id") != manifest.get("execution_manifest_id"):
        raise PlatformError("PROJECTION_MANIFEST_MISMATCH", "projection manifest id 不一致")
    if projection.get("execution_manifest_hash") != manifest.get("execution_manifest_hash"):
        raise PlatformError("PROJECTION_MANIFEST_MISMATCH", "projection manifest hash 不一致")
    if projection.get("dataset_snapshot_id") != manifest.get("dataset_snapshot_id"):
        raise PlatformError("PROJECTION_SNAPSHOT_MISMATCH", "projection snapshot id 不一致")
    mounts = {(item.get("split"), item.get("mount_path"), item.get("read_only")) for item in projection.get("mounts", [])}
    if mounts != {
        ("train", "/data/snapshot/train", True),
        ("validation", "/data/snapshot/validation", True),
    }:
        raise PlatformError("PROJECTION_MOUNT_MISMATCH", "projection mounts 只允許 train/validation 唯讀掛載")
    train_ids = set(projection.get("train_subject_ids", []))
    val_ids = set(projection.get("validation_subject_ids", []))
    if not train_ids or not val_ids or train_ids & val_ids:
        raise PlatformError("PROJECTION_SPLIT_MISMATCH", "projection train/validation subject 無效")
    for item in projection.get("files", []):
        path = item.get("path")
        if not is_safe_relative_path(path):
            raise PlatformError("TRAINING_ACCESS_DENIED", "projection 含不安全路徑")
        subject = item.get("subject_id")
        if subject not in train_ids and subject not in val_ids:
            raise PlatformError("TRAINING_ACCESS_DENIED", "projection 含 train/validation 以外 subject")
        if set(item.keys()) - {"path", "subject_id", "size_bytes", "sha256"}:
            raise PlatformError("TRAINING_ACCESS_DENIED", "projection 檔案含禁止欄位")


def _load_projection_files(
    projection: Mapping[str, Any],
    train_root: Path | str,
    validation_root: Path | str,
) -> dict[str, list[dict[str, Any]]]:
    train_ids = set(projection["train_subject_ids"])
    val_ids = set(projection["validation_subject_ids"])
    roots = {"train": Path(train_root).resolve(), "validation": Path(validation_root).resolve()}
    expected: dict[str, dict[str, dict[str, Any]]] = {"train": {}, "validation": {}}
    for item in projection["files"]:
        path = item["path"]
        subject = item["subject_id"]
        if not is_safe_relative_path(path):
            raise PlatformError("TRAINING_ACCESS_DENIED", f"拒絕不安全路徑：{path!r}")
        if subject in train_ids:
            split = "train"
        elif subject in val_ids:
            split = "validation"
        else:
            raise PlatformError("TRAINING_ACCESS_DENIED", "projection 檔案 subject 不在 train/validation")
        if path in expected[split]:
            raise PlatformError("PROJECTION_FILES_MISMATCH", "projection 路徑重複")
        expected[split][path] = dict(item)
    if not expected["train"] or not expected["validation"]:
        raise PlatformError("PROJECTION_FILES_MISMATCH", "projection 缺少 train 或 validation 檔案")
    loaded: dict[str, list[dict[str, Any]]] = {"train": [], "validation": []}
    for split, root in roots.items():
        if not root.is_dir() or root.is_symlink():
            raise PlatformError("TRAINING_ACCESS_DENIED", f"{split} 資料根目錄不可用")
        # Reject any extra files (including injected test files) or symlinks.
        found: set[str] = set()
        for current, dirs, files in os.walk(root, followlinks=False):
            current_path = Path(current)
            for name in [*dirs, *files]:
                candidate = current_path / name
                if candidate.is_symlink():
                    raise PlatformError("TRAINING_ACCESS_DENIED", "訓練資料目錄含 symlink")
            for name in files:
                candidate = current_path / name
                relative = candidate.relative_to(root).as_posix()
                if relative not in expected[split]:
                    raise PlatformError("TRAINING_ACCESS_DENIED", "訓練資料目錄含 projection 以外檔案")
                found.add(relative)
        if found != set(expected[split]):
            raise PlatformError("TRAINING_ACCESS_DENIED", "訓練資料目錄缺少 projection 檔案")
        for relative in sorted(expected[split]):
            entry = expected[split][relative]
            target = root / relative
            try:
                resolved = target.resolve(strict=True)
                resolved.relative_to(root)
            except FileNotFoundError as exc:
                raise PlatformError("TRAINING_ACCESS_DENIED", "找不到 projection 檔案") from exc
            except ValueError as exc:
                raise PlatformError("TRAINING_ACCESS_DENIED", "projection 路徑越界") from exc
            if target.is_symlink() or not resolved.is_file():
                raise PlatformError("TRAINING_ACCESS_DENIED", "projection 檔案必須為一般檔案")
            if resolved.stat().st_size != int(entry["size_bytes"]):
                raise PlatformError("TRAINING_DATA_HASH_MISMATCH", "projection 檔案大小不符")
            if sha256_file(resolved) != entry["sha256"]:
                raise PlatformError("TRAINING_DATA_HASH_MISMATCH", "projection 檔案 SHA-256 不符")
            loaded[split].append(
                {
                    "path": relative,
                    "absolute_path": str(resolved),
                    "subject_id": entry["subject_id"],
                    "size_bytes": int(entry["size_bytes"]),
                    "sha256": entry["sha256"],
                    "split": split,
                }
            )
    return loaded


def _parse_run_number(relative_path: str) -> str:
    match = _RUN_RE.search(Path(relative_path).name)
    if not match:
        raise PlatformError("LABEL_RUN_UNKNOWN", "無法由檔名判定 run 編號")
    return match.group(1)


def _read_raw(path: Path) -> Any:
    import mne

    mne.set_log_level("ERROR")
    suffix = path.suffix.lower()
    if suffix == ".edf":
        return mne.io.read_raw_edf(str(path), preload=True, verbose="ERROR")
    if suffix == ".fif":
        return mne.io.read_raw_fif(str(path), preload=True, verbose="ERROR")
    if suffix == ".bdf":
        return mne.io.read_raw_bdf(str(path), preload=True, verbose="ERROR")
    raise PlatformError("TRAINING_PREPROCESSING_FAILED", f"不支援的 EEG 格式：{suffix}")


def _extract_file_epochs(
    item: Mapping[str, Any],
    *,
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    model_spec: Mapping[str, Any],
    max_epochs: int | None,
) -> tuple[list[np.ndarray], list[int], list[str], list[dict[str, Any]]]:
    import mne

    mne.set_log_level("ERROR")
    channels = int(model_spec["input"]["channels"])
    samples = int(model_spec["input"]["samples"])
    raw = _read_raw(Path(item["absolute_path"]))
    picks = mne.pick_types(raw.info, eeg=True, exclude=[])
    if len(picks) == 0:
        picks = np.arange(len(raw.ch_names))
    raw.pick(list(picks))
    if len(raw.ch_names) != channels:
        raise PlatformError(
            "MODEL_SPEC_MISMATCH",
            f"來源 channels={len(raw.ch_names)} 與 model spec channels={channels} 不一致",
        )
    epoch_op: Mapping[str, Any] | None = None
    for operator in preprocessing_spec["operators"]:
        kind = operator["operator"]
        if kind == "bandpass":
            raw.filter(
                l_freq=float(operator["l_freq_hz"]),
                h_freq=float(operator["h_freq_hz"]),
                method=str(operator.get("method", "fir")),
                phase=str(operator.get("phase", "zero")),
                fir_design=str(operator.get("fir_design", "firwin")),
                fir_window=str(operator.get("fir_window", "hamming")),
                pad=str(operator.get("padding", "reflect_limited")),
                verbose="ERROR",
            )
        elif kind == "resample":
            target = float(operator["sampling_rate_hz"])
            if abs(float(raw.info["sfreq"]) - target) > 1e-3:
                raw.resample(target, method=str(operator.get("method", "fft")), verbose="ERROR")
        elif kind == "epoch":
            epoch_op = operator
        elif kind == "normalization":
            continue
        else:  # pragma: no cover - schema restricts enum
            raise PlatformError("PREPROCESSING_OPERATOR_INVALID", f"未知 operator：{kind}")
    if epoch_op is None:
        raise PlatformError("PREPROCESSING_OPERATOR_INVALID", "preprocessing spec 缺少 epoch operator")
    descriptions = sorted({str(text).strip() for text in raw.annotations.description if str(text).strip()})
    if not descriptions:
        raise PlatformError("TRAINING_NO_EPOCHS", f"檔案沒有 annotation：{item['path']}")
    event_id = {description: index + 1 for index, description in enumerate(descriptions)}
    events, _ = mne.events_from_annotations(raw, event_id=event_id, verbose="ERROR")
    if len(events) == 0:
        raise PlatformError("TRAINING_NO_EPOCHS", f"檔案沒有 events：{item['path']}")
    epochs = mne.Epochs(
        raw,
        events,
        event_id=event_id,
        tmin=float(epoch_op["tmin_s"]),
        tmax=float(epoch_op["tmax_s"]),
        baseline=None,
        preload=True,
        reject_by_annotation=bool(epoch_op.get("reject_by_annotation", True)),
        verbose="ERROR",
    )
    data = np.asarray(epochs.get_data(copy=True), dtype=np.float64) * 1e6
    if data.ndim != 3 or data.shape[1] != channels:
        raise PlatformError("MODEL_SPEC_MISMATCH", "epoch channel 數與 model spec 不一致")
    if data.shape[2] != samples:
        raise PlatformError(
            "MODEL_SPEC_MISMATCH",
            f"epoch samples={data.shape[2]} 與 model spec samples={samples} 不一致",
        )
    run_number = _parse_run_number(str(item["path"]))
    code_to_desc = {code: description for description, code in event_id.items()}
    label_to_index = {str(label): index for index, label in enumerate(label_spec["task_labels"])}
    arrays: list[np.ndarray] = []
    labels: list[int] = []
    metadata: list[dict[str, Any]] = []
    for epoch_index, event in enumerate(epochs.events):
        description = code_to_desc.get(int(event[2]), "")
        try:
            mapped = apply_label_spec(label_spec, run_number, description)
        except Exception as exc:
            code = getattr(exc, "code", "UNMAPPED_ANNOTATION")
            raise PlatformError(str(code), "label spec 映射失敗（unmapped_policy=reject）") from exc
        if mapped == "rest":
            continue
        if mapped not in label_to_index:
            raise PlatformError("LABEL_UNKNOWN", f"label spec 映射到未定義標籤：{mapped}")
        arrays.append(data[epoch_index])
        labels.append(label_to_index[mapped])
        metadata.append(
            {
                "subject_id": item["subject_id"],
                "path": item["path"],
                "split": item["split"],
                "run_number": run_number,
                "annotation_code": description,
                "mapped_label": mapped,
                "label_index": label_to_index[mapped],
            }
        )
        if max_epochs is not None and len(arrays) >= int(max_epochs):
            break
    return arrays, labels, [item["subject_id"]] * len(labels), metadata


def prepare_training_data(
    *,
    manifest: Mapping[str, Any],
    projection: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    model_spec: Mapping[str, Any],
    train_root: Path | str,
    validation_root: Path | str,
) -> dict[str, Any]:
    """Load projection epochs, map run-conditioned labels and freeze normalization."""
    _validate_manifest_and_projection(manifest, projection, label_spec, preprocessing_spec, model_spec)
    files = _load_projection_files(projection, train_root, validation_root)
    normalization_ops = [op for op in preprocessing_spec["operators"] if op["operator"] == "normalization"]
    if len(normalization_ops) != 1:
        raise PlatformError("PREPROCESSING_OPERATOR_INVALID", "preprocessing spec 需要恰好一個 normalization operator")
    norm_op = normalization_ops[0]
    training_cfg = model_spec.get("training") or {}
    max_epochs = training_cfg.get("max_epochs_per_recording")
    if max_epochs is not None:
        max_epochs = int(max_epochs)
    split_data: dict[str, dict[str, Any]] = {}
    for split in ("train", "validation"):
        arrays: list[np.ndarray] = []
        labels: list[int] = []
        metadata: list[dict[str, Any]] = []
        for item in files[split]:
            file_arrays, file_labels, _subjects, file_meta = _extract_file_epochs(
                item,
                label_spec=label_spec,
                preprocessing_spec=preprocessing_spec,
                model_spec=model_spec,
                max_epochs=max_epochs,
            )
            arrays.extend(file_arrays)
            labels.extend(file_labels)
            metadata.extend(file_meta)
        if not arrays:
            raise PlatformError("TRAINING_NO_EPOCHS", f"{split} split 沒有可用 epochs")
        split_data[split] = {
            "data": np.stack(arrays, axis=0).astype(np.float64),
            "labels": np.asarray(labels, dtype=np.int64),
            "metadata": metadata,
        }
    train_data = split_data["train"]["data"]
    means = train_data.mean(axis=(0, 2))
    stds = train_data.std(axis=(0, 2))
    stds = np.where(stds < 1e-6, 1.0, stds)
    channels = int(model_spec["input"]["channels"])
    preprocessing_state = {
        "schema_version": 1,
        "method": str(norm_op.get("normalization_method", "zscore_per_channel_train_fit")),
        "fit_scope": "train_only",
        "frozen": True,
        "channel_count": channels,
        "channel_means": [float(value) for value in means],
        "channel_stds": [float(value) for value in stds],
        "training_epoch_count": int(train_data.shape[0]),
        "training_file_count": len(files["train"]),
        "normalized_splits": ["train", "validation"],
        "frozen_state_path": norm_op.get("frozen_state_path", "preprocessing_state.json"),
        "note": "Normalization statistics fitted on train split only and frozen; validation/test never refit.",
    }
    if preprocessing_state["method"] != "zscore_per_channel_train_fit":
        raise PlatformError("PREPROCESSING_OPERATOR_INVALID", "只支援 zscore_per_channel_train_fit")
    normalized: dict[str, np.ndarray] = {}
    for split, payload in split_data.items():
        normalized[split] = ((payload["data"] - means[None, :, None]) / stds[None, :, None]).astype(np.float32)
        if not np.all(np.isfinite(normalized[split])):
            raise PlatformError("PREPROCESSING_FAILED", "preprocessing 後資料含 NaN/Inf")
    label_counts: dict[str, dict[str, int]] = {}
    for split in ("train", "validation"):
        counts: dict[str, int] = {}
        names = list(label_spec["task_labels"])
        for label_index in split_data[split]["labels"].tolist():
            name = names[int(label_index)]
            counts[name] = counts.get(name, 0) + 1
        label_counts[split] = counts
    return {
        "train_data": normalized["train"],
        "train_labels": split_data["train"]["labels"],
        "train_metadata": split_data["train"]["metadata"],
        "validation_data": normalized["validation"],
        "validation_labels": split_data["validation"]["labels"],
        "validation_metadata": split_data["validation"]["metadata"],
        "preprocessing_state": preprocessing_state,
        "label_counts": label_counts,
        "files": files,
    }


def _classification_metrics(y_true: np.ndarray, y_pred: np.ndarray, n_classes: int) -> dict[str, float]:
    if len(y_true) == 0:
        return {"accuracy": 0.0, "balanced_accuracy": 0.0, "macro_f1": 0.0, "cohen_kappa": 0.0}
    accuracy = float(np.mean(y_true == y_pred))
    recalls: list[float] = []
    f1s: list[float] = []
    for cls in range(n_classes):
        tp = int(np.sum((y_true == cls) & (y_pred == cls)))
        fn = int(np.sum((y_true == cls) & (y_pred != cls)))
        fp = int(np.sum((y_true != cls) & (y_pred == cls)))
        support = tp + fn
        if support > 0:
            recall = tp / support
            recalls.append(float(recall))
            precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
            f1s.append(float(2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0)
        else:
            f1s.append(0.0)
    balanced = float(np.mean(recalls)) if recalls else 0.0
    macro_f1 = float(np.mean(f1s)) if f1s else 0.0
    total = len(y_true)
    po = accuracy
    pe = 0.0
    for cls in range(n_classes):
        expected_true = float(np.mean(y_true == cls))
        expected_pred = float(np.mean(y_pred == cls))
        pe += expected_true * expected_pred
    kappa = float((po - pe) / (1.0 - pe)) if abs(1.0 - pe) > 1e-12 else 0.0
    return {
        "accuracy": accuracy,
        "balanced_accuracy": balanced,
        "macro_f1": macro_f1,
        "cohen_kappa": kappa,
    }


def _write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with temp.open("wb") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, path)


def run_training_job(
    *,
    manifest: Mapping[str, Any],
    projection: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    model_spec: Mapping[str, Any],
    train_root: Path | str,
    validation_root: Path | str,
    output_dir: Path | str,
    device: str | None = None,
    template_id: str = "TPL-0001",
    timestamp: str | None = None,
) -> dict[str, Any]:
    """Execute manifest-driven EEGNet training and write model package outputs."""
    import torch
    import torch.nn as nn

    from backend.training.eegnet import build_eegnet

    prepared = prepare_training_data(
        manifest=manifest,
        projection=projection,
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        model_spec=model_spec,
        train_root=train_root,
        validation_root=validation_root,
    )
    env_manifest = dict(manifest["environment"])
    training_cfg = dict(model_spec.get("training") or {})
    seed = int(training_cfg.get("seed", env_manifest.get("random_seed", 42)))
    det_flags = _apply_determinism(seed)
    measured_env = _probe_environment(seed, *det_flags)
    if env_manifest.get("mne_version") not in (None, "fixture", measured_env["mne_version"]):
        raise PlatformError("ENVIRONMENT_SPEC_MISMATCH", "實際 MNE 版本與 manifest environment 不一致")
    if env_manifest.get("pytorch_version") not in (None, "fixture", measured_env["pytorch_version"]):
        raise PlatformError("ENVIRONMENT_SPEC_MISMATCH", "實際 PyTorch 版本與 manifest environment 不一致")
    requested_device = str(device or os.environ.get("MIA_TRAINING_DEVICE", "auto")).strip().lower()
    if requested_device == "auto":
        requested_device = "cuda" if torch.cuda.is_available() else "cpu"
    if requested_device not in {"cpu", "cuda"}:
        raise PlatformError("TRAINING_DEVICE_INVALID", f"未知 device：{requested_device}")
    if requested_device == "cuda" and not torch.cuda.is_available():
        raise PlatformError("TRAINING_DEVICE_UNAVAILABLE", "要求 CUDA 但環境無可用 CUDA")
    device_obj = torch.device(requested_device)

    n_classes = int(model_spec["n_classes"])
    label_names = list(label_spec["task_labels"])
    if n_classes != len(label_names):
        raise PlatformError("MODEL_SPEC_MISMATCH", "model spec n_classes 與 label spec task_labels 不一致")
    train_x = torch.from_numpy(prepared["train_data"]).unsqueeze(1).float()
    train_y = torch.from_numpy(prepared["train_labels"]).long()
    val_x = torch.from_numpy(prepared["validation_data"]).unsqueeze(1).float()
    val_y = torch.from_numpy(prepared["validation_labels"]).long()
    batch_size = int(training_cfg.get("batch_size", 32))
    epochs = int(training_cfg.get("epochs", 1))
    learning_rate = float(training_cfg.get("learning_rate", 0.001))
    if batch_size < 1 or epochs < 1 or learning_rate <= 0:
        raise PlatformError("MODEL_SPEC_MISMATCH", "training config 無效")
    model = build_eegnet(
        n_classes=n_classes,
        channels=int(train_x.shape[2]),
        samples=int(train_x.shape[3]),
        config=dict(model_spec.get("params") or {}),
    ).to(device_obj)
    optimizer = torch.optim.Adam(model.parameters(), lr=learning_rate)
    criterion = nn.CrossEntropyLoss()
    log_lines: list[str] = [
        f"model_spec_id={model_spec['model_spec_id']}",
        f"dataset_snapshot_id={manifest['dataset_snapshot_id']}",
        f"execution_manifest_id={manifest['execution_manifest_id']}",
        f"seed={seed} device={requested_device} epochs={epochs} batch_size={batch_size}",
        f"train_samples={len(train_x)} validation_samples={len(val_x)}",
        f"label_counts={json.dumps(prepared['label_counts'], ensure_ascii=False, sort_keys=True)}",
    ]
    final_loss = 0.0
    for epoch_index in range(epochs):
        model.train()
        permutation = torch.randperm(len(train_x))
        epoch_loss = 0.0
        for start in range(0, len(train_x), batch_size):
            indices = permutation[start : start + batch_size]
            optimizer.zero_grad()
            logits = model(train_x[indices].to(device_obj))
            loss = criterion(logits, train_y[indices].to(device_obj))
            loss.backward()
            optimizer.step()
            epoch_loss += float(loss.item()) * len(indices)
        final_loss = epoch_loss / max(1, len(train_x))
        log_lines.append(f"epoch={epoch_index + 1} train_loss={final_loss:.6f}")
    model.eval()
    with torch.no_grad():
        logits = model(val_x.to(device_obj))
        predictions = logits.argmax(dim=1).cpu().numpy().astype(np.int64)
    val_metrics = _classification_metrics(
        prepared["validation_labels"], predictions, n_classes
    )

    now = timestamp or _now_utc()
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    model_spec_path = out / "model_spec.json"
    _write_bytes(model_spec_path, canonical_json(model_spec).encode("utf-8"))
    state_path = out / str(prepared["preprocessing_state"].get("frozen_state_path", "preprocessing_state.json"))
    if not is_safe_relative_path(str(prepared["preprocessing_state"]["frozen_state_path"])):
        raise PlatformError("UNSAFE_PATH", "frozen_state_path 不安全")
    _write_bytes(state_path, canonical_json(prepared["preprocessing_state"]).encode("utf-8"))
    weights_path = out / "weights.pt"
    torch.save(model.state_dict(), weights_path)
    fold_path = out / "fold-0.pt"
    torch.save(
        {
            "state_dict": model.state_dict(),
            "model_spec_id": model_spec["model_spec_id"],
            "model_spec_hash": manifest["model_spec_hash"],
            "execution_manifest_id": manifest["execution_manifest_id"],
            "dataset_snapshot_id": manifest["dataset_snapshot_id"],
            "seed": seed,
            "epochs": epochs,
            "validation_is_self_report_only": True,
        },
        fold_path,
    )
    metrics = {
        "schema_version": 1,
        "scope": "train_validation_self_report",
        "formal_test_metrics_included": False,
        "test_metrics": None,
        "labels": label_names,
        "epochs": epochs,
        "batch_size": batch_size,
        "learning_rate": learning_rate,
        "seed": seed,
        "device": requested_device,
        "train_loss": float(final_loss),
        "train_samples": int(len(train_x)),
        "validation_samples": int(len(val_x)),
        "validation_accuracy": float(val_metrics["accuracy"]),
        "balanced_accuracy": float(val_metrics["balanced_accuracy"]),
        "macro_f1": float(val_metrics["macro_f1"]),
        "cohen_kappa": float(val_metrics["cohen_kappa"]),
        "label_counts": prepared["label_counts"],
    }
    _write_bytes(out / "metrics.json", canonical_json(metrics).encode("utf-8"))
    log_lines.append(f"validation_accuracy={metrics['validation_accuracy']:.6f}")
    _write_bytes(out / "training.log", ("\n".join(log_lines) + "\n").encode("utf-8"))
    model_card_stub = {
        "schema_version": 1,
        "notice": "非臨床診斷用途；此模型僅供研究與後續獨立評鑑流程。",
        "intended_use": "research_training",
        "model_spec_id": model_spec["model_spec_id"],
        "dataset_snapshot_id": manifest["dataset_snapshot_id"],
        "trained_on_split": "train",
        "validation_used_for": "self_report_only",
        "formal_test_metrics_included": False,
    }
    _write_bytes(out / "model_card_stub.json", canonical_json(model_card_stub).encode("utf-8"))
    from .evaluation.loader import compute_source_bundle_hash, compute_template_sha256

    template_hash = compute_template_sha256(ROOT, template_id)
    source_bundle_hash = compute_source_bundle_hash(ROOT, template_id)
    preprocessing_sha = sha256_file(state_path)
    package = {
        "schema_version": 1,
        "model_spec_id": model_spec["model_spec_id"],
        "model_spec_hash": manifest["model_spec_hash"],
        "template_id": template_id,
        "template_hash": template_hash,
        "weights_path": "weights.pt",
        "weights_sha256": sha256_file(weights_path),
        "preprocessing_state_path": state_path.relative_to(out).as_posix(),
        "preprocessing_state_sha256": preprocessing_sha,
        "source_bundle_hash": source_bundle_hash,
        "environment_lock_hash": env_manifest["environment_lock_hash"],
        "container_digest": env_manifest["container_digest"],
        "model_card_stub_path": "model_card_stub.json",
        "created_at": now,
    }
    try:
        validate_model_package_manifest(package, environment=env_manifest)
    except Exception as exc:
        raise as_platform_error(exc, "MODEL_PACKAGE_INVALID") from exc
    package_path = out / "model_package_manifest.json"
    _write_bytes(package_path, canonical_json(package).encode("utf-8"))
    _write_bytes(
        out / "environment.json",
        canonical_json(
            {
                "schema_version": 1,
                "manifest_environment": env_manifest,
                "measured_environment": measured_env,
                "deterministic_record": {
                    "deterministic_algorithms": det_flags[0],
                    "cudnn_deterministic": det_flags[1],
                    "cudnn_benchmark": det_flags[2],
                    "random_seed": seed,
                },
            }
        ).encode("utf-8"),
    )
    files = {
        "weights": {"path": "weights.pt", "sha256": package["weights_sha256"], "size_bytes": weights_path.stat().st_size},
        "checkpoint": {"path": "fold-0.pt", "sha256": sha256_file(fold_path), "size_bytes": fold_path.stat().st_size},
        "metrics": {"path": "metrics.json", "sha256": sha256_file(out / "metrics.json"), "size_bytes": (out / "metrics.json").stat().st_size},
        "log": {"path": "training.log", "sha256": sha256_file(out / "training.log"), "size_bytes": (out / "training.log").stat().st_size},
        "preprocessing_state": {
            "path": state_path.relative_to(out).as_posix(),
            "sha256": preprocessing_sha,
            "size_bytes": state_path.stat().st_size,
        },
        "model_spec": {"path": "model_spec.json", "sha256": sha256_file(model_spec_path), "size_bytes": model_spec_path.stat().st_size},
        "model_card_stub": {
            "path": "model_card_stub.json",
            "sha256": sha256_file(out / "model_card_stub.json"),
            "size_bytes": (out / "model_card_stub.json").stat().st_size,
        },
        "model_package_manifest": {
            "path": "model_package_manifest.json",
            "sha256": sha256_file(package_path),
            "size_bytes": package_path.stat().st_size,
        },
    }
    return {
        "ok": True,
        "output_dir": str(out),
        "metrics": metrics,
        "preprocessing_state": prepared["preprocessing_state"],
        "environment": measured_env,
        "model_package_manifest": package,
        "files": files,
        "label_counts": prepared["label_counts"],
        "test_accessed": False,
    }


def _cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="MIA manifest-driven EEGNet training runner")
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--projection", required=True)
    parser.add_argument("--label-spec", required=True)
    parser.add_argument("--preprocessing-spec", required=True)
    parser.add_argument("--model-spec", required=True)
    parser.add_argument("--train-dir", required=True)
    parser.add_argument("--validation-dir", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--device", default=os.environ.get("MIA_TRAINING_DEVICE", "auto"))
    parser.add_argument("--template-id", default="TPL-0001")
    parser.add_argument("--timestamp")
    return parser


def _read_json(path: str) -> Any:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = _cli_parser()
    args = parser.parse_args(argv)
    try:
        result = run_training_job(
            manifest=_read_json(args.manifest),
            projection=_read_json(args.projection),
            label_spec=_read_json(args.label_spec),
            preprocessing_spec=_read_json(args.preprocessing_spec),
            model_spec=_read_json(args.model_spec),
            train_root=args.train_dir,
            validation_root=args.validation_dir,
            output_dir=args.output,
            device=args.device,
            template_id=args.template_id,
            timestamp=args.timestamp,
        )
        print(json.dumps({"ok": True, "output_dir": result["output_dir"], "files": result["files"]}, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except PlatformError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

__all__ = ["prepare_training_data", "run_training_job", "main"]
