"""Independent inference helpers used by the evaluation worker and calibrator."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from ..domain import apply_label_spec, validate_label_spec, validate_preprocessing_spec
from .errors import EvaluationError
from .loader import LoadedModelPackage
from .metrics import extract_epoch_features

_RUN_RE = re.compile(r"R([0-9]{2})", re.IGNORECASE)


def parse_run_number(relative_path: str) -> str:
    name = Path(relative_path).name
    match = _RUN_RE.search(name)
    if not match:
        raise EvaluationError("LABEL_RUN_UNKNOWN", f"無法由檔名判定 run 編號：{name}")
    return match.group(1)


def _operator(spec: Mapping[str, Any], name: str) -> Mapping[str, Any] | None:
    for operator in spec["operators"]:
        if operator["operator"] == name:
            return operator
    return None


def _preprocess_raw(raw: Any, preprocessing_spec: Mapping[str, Any]) -> Any:
    import mne

    mne.set_log_level("ERROR")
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
            continue
        elif kind == "normalization":
            continue
        else:  # pragma: no cover - schema restricts enum
            raise EvaluationError("PREPROCESSING_OPERATOR_INVALID", f"未知 preprocessing operator：{kind}")
    return raw


def _extract_file_epochs(
    file_record: Mapping[str, Any],
    *,
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    preprocessing_state: Mapping[str, Any],
    channels: int,
    samples: int,
) -> tuple[np.ndarray, list[int], list[str]]:
    import mne

    mne.set_log_level("ERROR")
    absolute = Path(str(file_record["absolute_path"]))
    relative = str(file_record["path"])
    subject_id = str(file_record["subject_id"])
    run_number = parse_run_number(relative)
    raw = mne.io.read_raw_edf(str(absolute), preload=True, verbose="ERROR")
    picks = mne.pick_types(raw.info, eeg=True, exclude=[])
    if len(picks) == 0:
        picks = np.arange(len(raw.ch_names))
    raw.pick(list(picks))
    if len(raw.ch_names) != channels:
        raise EvaluationError(
            "MODEL_SPEC_MISMATCH",
            f"測試檔案 channels={len(raw.ch_names)} 與 model spec channels={channels} 不一致",
        )
    raw = _preprocess_raw(raw, preprocessing_spec)
    epoch_op = _operator(preprocessing_spec, "epoch")
    if epoch_op is None:
        raise EvaluationError("PREPROCESSING_OPERATOR_INVALID", "preprocessing spec 缺少 epoch operator")
    descriptions = sorted({str(item).strip() for item in raw.annotations.description})
    if not descriptions:
        return np.zeros((0, channels, samples), dtype=np.float32), [], []
    event_id = {description: index + 1 for index, description in enumerate(descriptions)}
    try:
        events, _ = mne.events_from_annotations(raw, event_id=event_id, verbose="ERROR")
    except Exception as exc:
        raise EvaluationError("PREPROCESSING_FAILED", f"無法由 annotations 建立 events：{Path(relative).name}") from exc
    if len(events) == 0:
        return np.zeros((0, channels, samples), dtype=np.float32), [], []
    try:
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
    except Exception as exc:
        raise EvaluationError("PREPROCESSING_FAILED", f"Epoch 建立失敗：{Path(relative).name}") from exc
    data = np.asarray(epochs.get_data(copy=True), dtype=np.float64) * 1e6
    if data.ndim != 3 or data.shape[1] != channels:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "epoch channel 數與 model spec 不一致")
    if data.shape[2] != samples:
        # MNE can round window lengths by one sample depending on sfreq; keep a
        # strict contract so downstream shape mismatches fail loudly.
        raise EvaluationError(
            "MODEL_SPEC_MISMATCH",
            f"epoch samples={data.shape[2]} 與 model spec samples={samples} 不一致",
        )
    code_to_desc = {code: description for description, code in event_id.items()}
    kept_indices: list[int] = []
    kept_labels: list[int] = []
    label_to_index = {str(label): index for index, label in enumerate(label_spec["task_labels"])}
    for epoch_index, event in enumerate(epochs.events):
        code = int(event[2])
        description = code_to_desc.get(code, "")
        try:
            mapped = apply_label_spec(label_spec, run_number, description)
        except Exception as exc:
            code_name = getattr(exc, "code", "UNMAPPED_ANNOTATION")
            if str(code_name) == "UNMAPPED_ANNOTATION":
                continue
            raise EvaluationError(str(code_name), "label spec 映射失敗") from exc
        if mapped == "rest":
            continue
        if mapped not in label_to_index:
            raise EvaluationError("LABEL_UNKNOWN", f"label spec 映射到未定義標籤：{mapped}")
        kept_indices.append(epoch_index)
        kept_labels.append(label_to_index[mapped])
    if not kept_indices:
        return np.zeros((0, channels, samples), dtype=np.float32), [], []
    selected = data[kept_indices]
    means = np.asarray(preprocessing_state["channel_means"], dtype=np.float64)
    stds = np.asarray(preprocessing_state["channel_stds"], dtype=np.float64)
    if means.shape != (channels,) or stds.shape != (channels,):
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state channel 數不符")
    selected = (selected - means[None, :, None]) / stds[None, :, None]
    if not np.all(np.isfinite(selected)):
        raise EvaluationError("PREPROCESSING_FAILED", "preprocessing 後資料含 NaN/Inf")
    return selected.astype(np.float32), kept_labels, [subject_id] * len(kept_labels)


def extract_inference_epochs(
    file_records: Sequence[Mapping[str, Any]],
    *,
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    preprocessing_state: Mapping[str, Any],
    model_spec: Mapping[str, Any],
) -> tuple[np.ndarray, list[int], list[str]]:
    try:
        validate_label_spec(label_spec)
        validate_preprocessing_spec(preprocessing_spec)
    except Exception as exc:
        code = getattr(exc, "code", "EVALUATION_INPUT_INVALID")
        raise EvaluationError(str(code), getattr(exc, "message", str(exc))) from exc
    channels = int(model_spec["input"]["channels"])
    samples = int(model_spec["input"]["samples"])
    all_epochs: list[np.ndarray] = []
    all_labels: list[int] = []
    all_subjects: list[str] = []
    for record in file_records:
        epochs, labels, subjects = _extract_file_epochs(
            record,
            label_spec=label_spec,
            preprocessing_spec=preprocessing_spec,
            preprocessing_state=preprocessing_state,
            channels=channels,
            samples=samples,
        )
        if len(labels):
            all_epochs.append(epochs)
            all_labels.extend(labels)
            all_subjects.extend(subjects)
    if not all_epochs:
        raise EvaluationError("EVALUATION_NO_EPOCHS", "選取的資料中沒有可評鑑的 epochs")
    return np.concatenate(all_epochs, axis=0), all_labels, all_subjects


def run_model_inference(
    loaded: LoadedModelPackage,
    epochs: np.ndarray,
    *,
    batch_size: int = 64,
) -> list[int]:
    import torch

    model = loaded.model
    model.eval()
    try:
        device = next(model.parameters()).device
    except StopIteration:  # pragma: no cover - EEGNet always has parameters
        device = torch.device("cpu")
    predictions: list[int] = []
    with torch.no_grad():
        for start in range(0, len(epochs), batch_size):
            batch = torch.from_numpy(epochs[start : start + batch_size]).unsqueeze(1).float().to(device)
            logits = model(batch)
            if tuple(logits.shape[1:]) != (loaded.n_classes,):
                raise EvaluationError("MODEL_SPEC_MISMATCH", "推論輸出 shape 不符")
            predictions.extend(int(index) for index in logits.argmax(dim=1).cpu().tolist())
    return predictions


def run_worker_inference(
    *,
    loaded: LoadedModelPackage,
    file_records: Sequence[Mapping[str, Any]],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    selected_subjects: Sequence[str] | None = None,
    batch_size: int = 64,
) -> dict[str, Any]:
    epochs, true_labels, subject_ids = extract_inference_epochs(
        file_records,
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        preprocessing_state=loaded.preprocessing_state,
        model_spec=loaded.model_spec,
    )
    predictions = run_model_inference(loaded, epochs, batch_size=batch_size)
    features = extract_epoch_features(epochs)
    return {
        "labels": list(label_spec["task_labels"]),
        "true_labels": true_labels,
        "predictions": predictions,
        "subject_ids": subject_ids,
        "n_epochs": len(predictions),
        "test_features": features.tolist(),
        "model_spec_hash": canonical_hash_local(loaded.model_spec),
        "weights_sha256": loaded.weights_sha256,
        "preprocessing_state_sha256": loaded.preprocessing_state_sha256,
    }


def canonical_hash_local(value: Any) -> str:
    from ..canonical import canonical_hash

    return canonical_hash(value)


__all__ = [
    "canonical_hash_local",
    "extract_inference_epochs",
    "parse_run_number",
    "run_model_inference",
    "run_worker_inference",
]
