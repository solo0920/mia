"""A2 interpretability methods: topomap interpolation, Haufe patterns, integrated gradients."""

from __future__ import annotations

import math
from typing import Any, Callable, Mapping, Sequence

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import InterpretabilityError
from .geometry import (
    align_channel_positions,
    project_positions_2d,
    validate_channel_positions,
)


def _weights_2d(weights: Any, channels: int) -> np.ndarray:
    try:
        array = np.asarray(weights, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise InterpretabilityError("INVALID_WEIGHTS", f"weights 無法轉為數值：{exc}") from exc
    if array.ndim == 1:
        array = array[None, :]
    if array.ndim != 2 or array.shape[1] != channels or array.shape[0] < 1:
        raise InterpretabilityError("INVALID_WEIGHTS", f"weights 形狀必須是 (K, {channels})")
    if not np.all(np.isfinite(array)):
        raise InterpretabilityError("INVALID_WEIGHTS", "weights 含非有限數值")
    return array


def compute_topomap(
    weights: Any,
    channel_names: Sequence[str],
    positions: Any,
    *,
    grid_resolution: int = 40,
) -> dict[str, Any]:
    if isinstance(grid_resolution, bool) or not isinstance(grid_resolution, int) or not (4 <= grid_resolution <= 128):
        raise InterpretabilityError("INVALID_GRID", "grid_resolution 必須介於 4–128")
    aligned = align_channel_positions(channel_names, positions, channel_names)
    pos2d = project_positions_2d(aligned["positions"])
    w = _weights_2d(weights, len(aligned["channel_names"]))
    from scipy.interpolate import griddata

    x = pos2d[:, 0]
    y = pos2d[:, 1]
    pad = max(float(np.ptp(x)), float(np.ptp(y))) * 0.08 + 1e-6
    gx = np.linspace(float(x.min()) - pad, float(x.max()) + pad, grid_resolution)
    gy = np.linspace(float(y.min()) - pad, float(y.max()) + pad, grid_resolution)
    grid_x, grid_y = np.meshgrid(gx, gy)
    points = np.column_stack([x, y])
    filters: list[dict[str, Any]] = []
    for index, row in enumerate(w):
        try:
            linear = griddata(points, row, (grid_x, grid_y), method="linear")
        except Exception:  # too few/non-planar points for Delaunay
            linear = None
        nearest = griddata(points, row, (grid_x, grid_y), method="nearest")
        values = np.where(np.isfinite(linear), linear, nearest) if linear is not None else nearest
        peak_index = int(np.argmax(np.abs(row)))
        filters.append(
            {
                "index": index,
                "values": np.round(values, 6).tolist(),
                "min": float(np.min(values)),
                "max": float(np.max(values)),
                "peak_channel": aligned["channel_names"][peak_index],
                "peak_value": float(row[peak_index]),
            }
        )
    return {
        "method": "linear_topomap_interpolation",
        "channel_names": list(aligned["channel_names"]),
        "positions_2d": np.round(pos2d, 8).tolist(),
        "grid_x": np.round(gx, 8).tolist(),
        "grid_y": np.round(gy, 8).tolist(),
        "filters": filters,
        "coordinate_sha256": aligned["coordinate_sha256"],
        "research_note": "空間濾波器權重圖非因果定位，僅供研究除錯與人工判讀；非臨床診斷。",
    }


def haufe_activation_patterns(
    spatial_filters: Any,
    *,
    covariance: Any = None,
    data: Any = None,
    channel_names: Sequence[str] | None = None,
    epsilon: float = 1e-12,
) -> dict[str, Any]:
    try:
        w = np.asarray(spatial_filters, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise InterpretabilityError("INVALID_WEIGHTS", f"spatial_filters 無效：{exc}") from exc
    if w.ndim == 1:
        w = w[None, :]
    if w.ndim != 2 or w.shape[0] < 1 or w.shape[1] < 1:
        raise InterpretabilityError("INVALID_WEIGHTS", "spatial_filters 必須是 (K, C)")
    if not np.all(np.isfinite(w)):
        raise InterpretabilityError("INVALID_WEIGHTS", "spatial_filters 含非有限數值")
    channels = int(w.shape[1])
    if covariance is not None:
        cov = np.asarray(covariance, dtype=np.float64)
        if cov.shape != (channels, channels):
            raise InterpretabilityError("INVALID_COVARIANCE", f"covariance 形狀必須是 ({channels}, {channels})")
    elif data is not None:
        array = np.asarray(data, dtype=np.float64)
        if array.ndim != 2 or array.shape[0] != channels or array.shape[1] < 2:
            raise InterpretabilityError("INVALID_DATA", f"data 形狀必須是 ({channels}, T)，T>=2")
        centered = array - array.mean(axis=1, keepdims=True)
        cov = (centered @ centered.T) / float(array.shape[1] - 1)
    else:
        cov = np.eye(channels, dtype=np.float64)
    if not np.all(np.isfinite(cov)):
        raise InterpretabilityError("INVALID_COVARIANCE", "covariance 含非有限數值")
    cov = 0.5 * (cov + cov.T)
    denominator = w @ cov @ w.T + float(epsilon) * np.eye(w.shape[0])
    try:
        a = cov @ w.T @ np.linalg.pinv(denominator, rcond=1e-12)
    except np.linalg.LinAlgError as exc:
        raise InterpretabilityError("PATTERN_FAILED", f"Haufe 活化模式計算失敗：{exc}") from exc
    patterns = a.T
    if not np.all(np.isfinite(patterns)):
        raise InterpretabilityError("PATTERN_FAILED", "Haufe 活化模式結果含非有限數值")
    return {
        "method": "haufe_activation_pattern",
        "formula": "A = Sigma_Z W^T (W Sigma_Z W^T + eps I)^-1",
        "patterns": np.round(patterns, 12).tolist(),
        "covariance": np.round(cov, 12).tolist(),
        "channel_names": list(channel_names) if channel_names is not None else [f"C{index}" for index in range(channels)],
        "pattern_sha256": sha256_canonical(np.round(patterns, 12).tolist()),
        "research_note": "活化模式僅供研究判讀；不代表因果或臨床定位；非臨床診斷。",
    }


def integrated_gradients(
    model: Callable[[Any], Any],
    inputs: Any,
    *,
    baseline: Any = None,
    target: int | None = None,
    steps: int = 50,
) -> dict[str, Any]:
    try:
        import torch
    except Exception as exc:  # pragma: no cover
        raise InterpretabilityError("TORCH_UNAVAILABLE", f"缺少 PyTorch：{exc}") from exc
    if isinstance(steps, bool) or not isinstance(steps, int) or not (2 <= steps <= 1024):
        raise InterpretabilityError("INVALID_STEPS", "steps 必須介於 2–1024")
    if isinstance(inputs, torch.Tensor):
        x0 = inputs.detach().clone()
        if not x0.is_floating_point():
            x0 = x0.to(dtype=torch.get_default_dtype())
    else:
        x0 = torch.as_tensor(inputs, dtype=torch.get_default_dtype())
    if x0.numel() == 0:
        raise InterpretabilityError("INVALID_INPUT", "inputs 不可為空")
    base = torch.zeros_like(x0) if baseline is None else torch.as_tensor(baseline, dtype=x0.dtype).to(x0.device)
    if base.shape != x0.shape:
        raise InterpretabilityError("INVALID_INPUT", "baseline 形狀必須與 inputs 相同")
    if not torch.isfinite(x0).all() or not torch.isfinite(base).all():
        raise InterpretabilityError("INVALID_INPUT", "inputs／baseline 含非有限數值")

    def _scalar_output(tensor: Any) -> Any:
        out = model(tensor)
        if not isinstance(out, torch.Tensor):
            out = torch.as_tensor(out)
        if target is not None:
            if out.ndim >= 2 and out.shape[1] > target:
                return out[..., target].sum()
            if out.ndim == 1 and out.shape[0] > target:
                return out[target]
            return out.reshape(-1)[target]
        if out.ndim >= 2 and out.shape[-1] >= 1:
            return out.max(dim=-1).values.sum()
        return out.sum()

    total = torch.zeros_like(x0)
    alphas = torch.linspace(0.0, 1.0, steps, dtype=x0.dtype, device=x0.device)
    for alpha in alphas:
        x = (base + alpha * (x0 - base)).detach().clone().requires_grad_(True)
        value = _scalar_output(x)
        grad = torch.autograd.grad(value, x)[0]
        if grad is None:
            raise InterpretabilityError("GRADIENT_FAILED", "模型輸出對輸入沒有梯度")
        total = total + grad
    avg_grad = total / float(steps)
    attribution = (x0 - base) * avg_grad
    with torch.no_grad():
        base_value = _scalar_output(base)
        input_value = _scalar_output(x0)
    delta = float((input_value - base_value).item())
    attr_sum = float(attribution.sum().item())
    convergence = abs(attr_sum - delta) / max(abs(delta), 1e-12)
    if attribution.ndim == 2:
        time_importance = np.abs(attribution.detach().cpu().numpy()).sum(axis=0)
        peak_time_index = int(np.argmax(time_importance))
    elif attribution.ndim == 4:
        arr = attribution.detach().cpu().numpy()
        time_importance = np.abs(arr).sum(axis=(0, 1, 2))
        peak_time_index = int(np.argmax(time_importance))
    else:
        arr = attribution.detach().cpu().numpy()
        time_importance = np.abs(arr).reshape(-1)
        peak_time_index = int(np.argmax(time_importance))
    return {
        "method": "integrated_gradients_trapezoid",
        "steps": steps,
        "target": target,
        "attributions": attribution.detach().cpu().numpy().copy(),
        "attribution_shape": list(attribution.shape),
        "convergence_delta": convergence,
        "attribute_sum": attr_sum,
        "output_delta": delta,
        "peak_time_index": peak_time_index,
        "time_importance": time_importance.tolist(),
        "baseline": base.detach().cpu().numpy().copy(),
        "research_note": "單筆 attribution 僅供研究除錯，非臨床診斷，不作為臨床定位。",
    }


def build_interpretability_report(
    *,
    model_id: str,
    version: str,
    checkpoint_sha256: str,
    contract_sha256: str,
    channel_names: Sequence[str],
    positions: Any,
    spatial_filters: Any | None = None,
    covariance: Any | None = None,
    data: Any | None = None,
    ig_result: Mapping[str, Any] | None = None,
    dataset: Mapping[str, Any] | None = None,
    generated_at: str | None = None,
) -> dict[str, Any]:
    from .geometry import project_positions_2d
    from backend.model_trust.policy import now_iso

    aligned_names, position_array = validate_channel_positions(channel_names, positions)
    pos2d = project_positions_2d(position_array)
    coordinate_sha = sha256_canonical(
        {"channel_names": aligned_names, "positions": np.round(position_array, 12).tolist()}
    )
    report: dict[str, Any] = {
        "schema_version": 1,
        "report_version": "a2-report-1",
        "generated_at": generated_at or now_iso(),
        "model": {
            "model_id": model_id,
            "version": version,
            "checkpoint_sha256": checkpoint_sha256,
            "contract_sha256": contract_sha256,
        },
        "channel_names": aligned_names,
        "positions_2d": np.round(pos2d, 8).tolist(),
        "coordinate_sha256": coordinate_sha,
        "dataset": dict(dataset) if dataset is not None else None,
        "research_disclaimer": "研究／模型設計參考，非臨床診斷；單一圖形不構成臨床結論。",
        "read_only": True,
    }
    if spatial_filters is not None:
        report["topomap"] = compute_topomap(spatial_filters, aligned_names, position_array)
        report["haufe"] = haufe_activation_patterns(
            spatial_filters,
            covariance=covariance,
            data=data,
            channel_names=aligned_names,
        )
    if ig_result is not None:
        ig_clean: dict[str, Any] = {}
        for key, value in ig_result.items():
            if isinstance(value, np.ndarray):
                ig_clean[key] = np.round(value, 12).tolist()
            elif key == "time_importance" and isinstance(value, list):
                ig_clean[key] = [round(float(item), 12) for item in value]
            else:
                ig_clean[key] = value
        report["integrated_gradients"] = ig_clean
    body = {key: value for key, value in report.items() if key != "report_sha256"}
    report["report_sha256"] = sha256_canonical(body)
    return report
