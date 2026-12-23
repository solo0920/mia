"""EEG data quality helpers, IQR outlier rejection and training augmentation.

All functions are deterministic given inputs/seed and are research-only. IQR
statistics must be computed from training epochs only; callers are responsible
for never passing validation/test/holdout data here for threshold fitting.
"""

from __future__ import annotations

import copy
import math
from typing import Any, Mapping, Sequence

import numpy as np

from ..errors import WorkbenchError


def check_channel_quality(
    epochs: Any,
    channel_names: Sequence[str],
    *,
    flatline_std_uv: float = 0.05,
) -> dict[str, Any]:
    array = np.asarray(epochs, dtype=np.float64)
    if array.ndim != 3 or array.shape[0] < 1 or array.shape[1] != len(channel_names):
        raise WorkbenchError("VALIDATION_ERROR", "epochs 形狀必須是 (epochs, channels, samples)", 400)
    finite_mask = np.isfinite(array)
    non_finite_count = int(finite_mask.size - int(finite_mask.sum()))
    safe = np.where(finite_mask, array, np.nan)
    stds = np.nanstd(safe, axis=(0, 2)) if non_finite_count < array.size else np.full(len(channel_names), np.nan)
    stds = np.where(np.isfinite(stds), stds, 0.0)
    flatline = [str(name) for name, std in zip(channel_names, stds) if float(std) < float(flatline_std_uv)]
    warnings: list[str] = []
    if non_finite_count:
        warnings.append(f"{non_finite_count} 個 epoch 樣本含非有限數值")
    if flatline:
        warnings.append(f"疑似 flatline 通道：{', '.join(flatline)}")
    return {
        "passed": non_finite_count == 0 and not flatline,
        "nonFiniteCount": non_finite_count,
        "flatlineChannels": flatline,
        "channelStds": {str(name): round(float(std), 6) for name, std in zip(channel_names, stds)},
        "flatlineThresholdUv": float(flatline_std_uv),
        "warnings": warnings,
    }


def _epoch_amplitudes(epochs: np.ndarray) -> np.ndarray:
    return np.sqrt(np.mean(np.square(epochs.astype(np.float64)), axis=(1, 2)))


def reject_iqr_epochs(
    epochs: Any,
    labels: Any,
    metadata: Sequence[Mapping[str, Any]] | None = None,
    *,
    k: float = 3.0,
) -> dict[str, Any]:
    """Flag epochs whose RMS amplitude is outside Tukey fences (train only)."""
    array = np.asarray(epochs)
    truth = np.asarray(labels)
    if array.ndim != 3 or truth.ndim != 1 or len(array) != len(truth) or len(array) < 1:
        raise WorkbenchError("VALIDATION_ERROR", "epochs 與 labels 形狀不一致", 400)
    if isinstance(k, bool) or not isinstance(k, (int, float)) or not math.isfinite(float(k)) or not (0.1 <= float(k) <= 20.0):
        raise WorkbenchError("VALIDATION_ERROR", "IQR k 必須介於 0.1–20", 400)
    amplitudes = _epoch_amplitudes(array)
    finite = amplitudes[np.isfinite(amplitudes)]
    if finite.size == 0:
        q1 = q3 = iqr = 0.0
        lower = upper = 0.0
        keep_mask = np.ones(len(array), dtype=bool)
    else:
        q1, q3 = (float(value) for value in np.percentile(finite, [25.0, 75.0]))
        iqr = max(0.0, q3 - q1)
        lower = q1 - float(k) * iqr
        upper = q3 + float(k) * iqr
        keep_mask = np.isfinite(amplitudes) & (amplitudes >= lower) & (amplitudes <= upper)
        if not np.any(keep_mask):
            # Never drop every training epoch: keep the least extreme sample(s).
            median = float(np.median(finite))
            distance = np.abs(amplitudes - median)
            nearest = int(np.nanargmin(distance))
            keep_mask = np.zeros(len(array), dtype=bool)
            keep_mask[nearest] = True
    removed_indices = [int(index) for index in np.flatnonzero(~keep_mask)]
    meta_list = list(metadata) if metadata is not None else [{} for _ in range(len(array))]
    kept_metadata = [dict(meta_list[index]) for index in range(len(array)) if keep_mask[index]]
    return {
        "keptEpochs": array[keep_mask],
        "keptLabels": truth[keep_mask],
        "keptMetadata": kept_metadata,
        "mask": keep_mask,
        "removedIndices": removed_indices,
        "removedCount": len(removed_indices),
        "totalCount": int(len(array)),
        "threshold": {"q1": round(q1, 6), "q3": round(q3, 6), "iqr": round(iqr, 6), "k": float(k), "lower": round(lower, 6), "upper": round(upper, 6)},
        "warnings": (
            [f"IQR 剔除 {len(removed_indices)}/{len(array)} 個訓練 epochs（k={k}）"] if removed_indices else []
        ),
    }


def apply_training_augmentation(
    x: Any,
    *,
    time_mask_prob: float = 0.0,
    time_mask_width: int = 32,
    channel_dropout_prob: float = 0.0,
    gaussian_noise_std: float = 0.0,
    generator: Any = None,
) -> tuple[Any, dict[str, Any]]:
    """Apply time mask, channel dropout and Gaussian noise to normalized train batches."""
    import torch

    output = x.clone()
    was_4d = output.ndim == 4
    work = output[:, 0] if was_4d else output
    batch, channels, samples = work.shape
    applied = {
        "timeMasked": 0,
        "channelDropped": 0,
        "noiseApplied": bool(gaussian_noise_std > 0.0),
        "timeMaskProb": float(time_mask_prob),
        "timeMaskWidth": int(time_mask_width),
        "channelDropoutProb": float(channel_dropout_prob),
        "gaussianNoiseStd": float(gaussian_noise_std),
    }
    if time_mask_prob > 0.0 and samples > 1 and time_mask_width > 0:
        width = min(int(time_mask_width), samples)
        draws = torch.rand(batch, generator=generator).to(work.device)
        for index in range(batch):
            if float(draws[index]) < float(time_mask_prob):
                start = int(torch.randint(0, max(1, samples - width + 1), (1,), generator=generator).item())
                work[index, :, start : start + width] = 0.0
                applied["timeMasked"] += 1
    if channel_dropout_prob > 0.0 and channels > 1:
        draws = torch.rand(batch, generator=generator).to(work.device)
        for index in range(batch):
            if float(draws[index]) < float(channel_dropout_prob):
                channel = int(torch.randint(0, channels, (1,), generator=generator).item())
                work[index, channel, :] = 0.0
                applied["channelDropped"] += 1
    if gaussian_noise_std > 0.0:
        noise = torch.randn(work.shape, generator=generator).to(device=work.device, dtype=work.dtype)
        work = work + noise * float(gaussian_noise_std)
    if was_4d:
        output[:, 0] = work
        return output, applied
    return work, applied


def apply_max_norm_constraints(model: Any, max_norm: float) -> int:
    """Project depthwise Conv2d (EEGNet) filters to the given max L2 norm."""
    if max_norm <= 0.0:
        return 0
    import torch
    import torch.nn as nn

    constrained = 0
    with torch.no_grad():
        for module in model.modules():
            if isinstance(module, nn.Conv2d) and module.groups > 1 and module.weight.ndim >= 2:
                weight = module.weight
                flat = weight.reshape(weight.size(0), -1)
                norms = flat.norm(dim=1, keepdim=True).clamp(min=1e-12)
                scales = (float(max_norm) / norms).clamp(max=1.0)
                weight.data.copy_((flat * scales).reshape_as(weight))
                constrained += 1
    return constrained


def run_overfit_sanity_check(
    model: Any,
    x_train: np.ndarray,
    y_train: np.ndarray,
    *,
    device: Any,
    steps: int = 8,
    learning_rate: float = 0.05,
) -> dict[str, Any]:
    """Verify a single batch can be overfit before full training."""
    import torch
    import torch.nn as nn

    if len(x_train) < 1:
        return {"executed": False, "passed": False, "reason": "empty_train"}
    sample_x = torch.from_numpy(np.asarray(x_train[: min(4, len(x_train))], dtype=np.float32)).unsqueeze(1).to(device)
    sample_y = torch.from_numpy(np.asarray(y_train[: min(4, len(y_train))], dtype=np.int64)).to(device)
    probe = copy.deepcopy(model).to(device)
    probe.train()
    criterion = nn.CrossEntropyLoss()
    optimizer = torch.optim.Adam(probe.parameters(), lr=float(learning_rate))
    initial_loss: float | None = None
    final_loss = float("nan")
    try:
        for _ in range(max(1, int(steps))):
            optimizer.zero_grad(set_to_none=True)
            logits = probe(sample_x)
            loss = criterion(logits, sample_y)
            value = float(loss.item())
            if initial_loss is None:
                initial_loss = value
            if not math.isfinite(value):
                break
            loss.backward()
            optimizer.step()
            final_loss = float(loss.item())
    except Exception as exc:  # noqa: BLE001 - report as failed sanity check
        return {
            "executed": True,
            "passed": False,
            "reason": f"{type(exc).__name__}: {exc}",
            "initialLoss": initial_loss,
            "finalLoss": None,
            "steps": int(steps),
        }
    passed = bool(
        initial_loss is not None
        and math.isfinite(initial_loss)
        and math.isfinite(final_loss)
        and (final_loss < initial_loss or final_loss < 1e-4)
    )
    return {
        "executed": True,
        "passed": passed,
        "reason": None if passed else "loss_did_not_decrease",
        "initialLoss": round(float(initial_loss), 6) if initial_loss is not None else None,
        "finalLoss": round(float(final_loss), 6) if math.isfinite(final_loss) else None,
        "steps": int(steps),
    }


__all__ = [
    "apply_max_norm_constraints",
    "apply_training_augmentation",
    "check_channel_quality",
    "reject_iqr_epochs",
    "run_overfit_sanity_check",
]
