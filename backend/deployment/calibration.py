"""Cross-subject adaptation helpers: AdaBN, light fine-tuning, frozen stats."""

from __future__ import annotations

import copy
from typing import Any, Iterable

import numpy as np

from .errors import DeploymentError


def adapt_batchnorm(model: Any, data: Any, *, momentum: float = 0.1, steps: int = 20) -> dict[str, Any]:
    """Update BatchNorm running stats on unlabeled target data (AdaBN)."""
    try:
        import torch
        import torch.nn as nn
    except Exception as exc:  # pragma: no cover
        raise DeploymentError("TORCH_UNAVAILABLE", f"缺少 PyTorch：{exc}") from exc
    if not isinstance(model, torch.nn.Module):
        raise DeploymentError("INVALID_MODEL", "model 必須是 torch.nn.Module")
    if isinstance(momentum, bool) or not (0.0 <= float(momentum) <= 1.0):
        raise DeploymentError("INVALID_PARAMETER", "momentum 必須介於 0 與 1")
    if isinstance(steps, bool) or not isinstance(steps, int) or steps < 1:
        raise DeploymentError("INVALID_PARAMETER", "steps 必須是正整數")
    tensor = data if isinstance(data, torch.Tensor) else torch.as_tensor(data, dtype=torch.float32)
    if tensor.ndim < 2 or not torch.isfinite(tensor).all():
        raise DeploymentError("INVALID_DATA", "data 必須是有限張量")
    batchnorm_layers = [module for module in model.modules() if isinstance(module, (nn.BatchNorm1d, nn.BatchNorm2d, nn.BatchNorm3d))]
    if not batchnorm_layers:
        raise DeploymentError("NO_BATCHNORM", "model 沒有 BatchNorm 層可供 AdaBN")
    was_training = model.training
    # Reset running stats to target-domain batch stats accumulated from forward passes.
    for layer in batchnorm_layers:
        layer.reset_running_stats()
        layer.momentum = float(momentum)
    model.train()
    with torch.no_grad():
        for _ in range(int(steps)):
            model(tensor)
    model.train(was_training)
    stats = []
    for layer in batchnorm_layers:
        stats.append(
            {
                "name": layer.__class__.__name__,
                "running_mean": None if layer.running_mean is None else layer.running_mean.detach().cpu().numpy().tolist(),
                "running_var": None if layer.running_var is None else layer.running_var.detach().cpu().numpy().tolist(),
            }
        )
    return {"layers": stats, "momentum": float(momentum), "steps": int(steps), "research_only": True}


def fine_tune_model(
    model: Any,
    x: Any,
    y: Any,
    *,
    steps: int = 10,
    learning_rate: float = 1e-3,
    freeze_prefixes: Iterable[str] = (),
) -> dict[str, Any]:
    """Copy a model and run deterministic few-label fine-tuning without mutating source."""
    try:
        import torch
        import torch.nn as nn
    except Exception as exc:  # pragma: no cover
        raise DeploymentError("TORCH_UNAVAILABLE", f"缺少 PyTorch：{exc}") from exc
    if not isinstance(model, torch.nn.Module):
        raise DeploymentError("INVALID_MODEL", "model 必須是 torch.nn.Module")
    if isinstance(steps, bool) or not isinstance(steps, int) or steps < 1:
        raise DeploymentError("INVALID_PARAMETER", "steps 必須是正整數")
    if isinstance(learning_rate, bool) or not isinstance(learning_rate, (int, float)) or float(learning_rate) <= 0:
        raise DeploymentError("INVALID_PARAMETER", "learning_rate 必須是正數")
    adapted = copy.deepcopy(model)
    frozen_prefixes = tuple(str(prefix) for prefix in freeze_prefixes)
    for name, parameter in adapted.named_parameters():
        if any(name.startswith(prefix) for prefix in frozen_prefixes):
            parameter.requires_grad_(False)
    optimizer = torch.optim.Adam(
        [parameter for parameter in adapted.parameters() if parameter.requires_grad],
        lr=float(learning_rate),
    )
    criterion = nn.CrossEntropyLoss()
    x_tensor = x if isinstance(x, torch.Tensor) else torch.as_tensor(x, dtype=torch.float32)
    y_tensor = torch.as_tensor(y, dtype=torch.long)
    if x_tensor.ndim < 2 or y_tensor.ndim != 1 or y_tensor.shape[0] != x_tensor.shape[0]:
        raise DeploymentError("INVALID_DATA", "x／y 形狀無效")
    losses = []
    adapted.train()
    for _ in range(int(steps)):
        optimizer.zero_grad()
        logits = adapted(x_tensor)
        loss = criterion(logits, y_tensor)
        loss.backward()
        optimizer.step()
        losses.append(float(loss.item()))
    return {
        "model": adapted,
        "losses": losses,
        "steps": int(steps),
        "learning_rate": float(learning_rate),
        "frozen_prefixes": list(frozen_prefixes),
        "source_model_unchanged": True,
    }


def apply_ea_calibration_matrix(data: Any, calibration_matrix: Any) -> dict[str, Any]:
    try:
        array = np.asarray(data, dtype=np.float64)
        matrix = np.asarray(calibration_matrix, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise DeploymentError("INVALID_DATA", f"EA 資料無法轉為 float64：{exc}") from exc
    if array.ndim != 2 or matrix.shape != (array.shape[0], array.shape[0]):
        raise DeploymentError("INVALID_DATA", "data (C,T) 與 calibration matrix (C,C) 形狀不符")
    if not (np.all(np.isfinite(array)) and np.all(np.isfinite(matrix))):
        raise DeploymentError("INVALID_DATA", "data／matrix 含非有限數值")
    aligned = matrix @ array
    return {
        "data": aligned,
        "matrix_sha256": __import__("hashlib").sha256(np.round(matrix, 12).tobytes()).hexdigest(),
    }
