"""ONNX export/parity helpers (optional runtime; deterministic parity checks)."""

from __future__ import annotations

import hashlib
import math
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .errors import DeploymentError


def validate_parity(
    reference: Callable[[Any], Any],
    candidate: Callable[[Any], Any],
    dummy_input: Any,
    *,
    atol: float = 1e-4,
    rtol: float = 0.0,
) -> dict[str, Any]:
    """Compare reference and candidate callables on the same dummy input."""
    try:
        ref_out = reference(dummy_input)
        cand_out = candidate(dummy_input)
        ref_array = np.asarray(ref_out.detach().cpu().numpy() if hasattr(ref_out, "detach") else ref_out, dtype=np.float64)
        cand_array = np.asarray(cand_out.detach().cpu().numpy() if hasattr(cand_out, "detach") else cand_out, dtype=np.float64)
    except Exception as exc:
        raise DeploymentError("PARITY_RUN_FAILED", f"parity 執行失敗：{type(exc).__name__}: {exc}") from exc
    if ref_array.shape != cand_array.shape:
        raise DeploymentError(
            "PARITY_SHAPE_MISMATCH",
            f"輸出 shape 不符：reference {ref_array.shape} vs candidate {cand_array.shape}",
            {"reference_shape": list(ref_array.shape), "candidate_shape": list(cand_array.shape)},
        )
    if not (np.all(np.isfinite(ref_array)) and np.all(np.isfinite(cand_array))):
        raise DeploymentError("PARITY_NON_FINITE", "parity 輸出含非有限數值")
    diff = np.abs(ref_array - cand_array)
    max_abs = float(np.max(diff)) if diff.size else 0.0
    passed = bool(np.all(diff <= float(atol) + float(rtol) * np.abs(ref_array)))
    result = {
        "ok": passed,
        "max_abs_diff": max_abs,
        "atol": float(atol),
        "rtol": float(rtol),
        "shape": list(ref_array.shape),
        "reference_sha256": hashlib.sha256(np.round(ref_array, 8).tobytes()).hexdigest(),
    }
    if not passed:
        raise DeploymentError("PARITY_TOLERANCE_EXCEEDED", "PyTorch／ONNX 輸出差異超出容差", result)
    return result


def export_onnx_model(
    model: Any,
    dummy_input: Any,
    output_path: Path | str,
    *,
    input_name: str = "input",
    output_name: str = "output",
    opset_version: int = 17,
) -> dict[str, Any]:
    """Export a torch model to ONNX when onnx tooling is installed."""
    try:
        import onnx  # noqa: F401
        import onnxruntime  # noqa: F401
    except Exception as exc:
        raise DeploymentError(
            "ONNX_UNAVAILABLE",
            "本機未安裝 onnx／onnxruntime；無法執行 ONNX 匯出與 parity",
            {"missing": "onnx/onnxruntime"},
        ) from exc
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        import torch

        was_training = getattr(model, "training", False)
        if hasattr(model, "eval"):
            model.eval()
        torch.onnx.export(
            model,
            dummy_input,
            str(path),
            input_names=[input_name],
            output_names=[output_name],
            opset_version=int(opset_version),
            do_constant_folding=True,
            dynamo=False,
        )
        if hasattr(model, "train"):
            model.train(was_training)
    except Exception as exc:
        raise DeploymentError("ONNX_EXPORT_FAILED", f"ONNX 匯出失敗：{type(exc).__name__}: {exc}") from exc
    try:
        import onnx

        graph = onnx.load(str(path))
        shapes = []
        for value in list(graph.graph.input) + list(graph.graph.output):
            dims = []
            for dim in value.type.tensor_type.shape.dim:
                dims.append(int(dim.dim_value) if dim.dim_value else None)
            shapes.append({"name": value.name, "shape": dims})
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
    except Exception as exc:
        raise DeploymentError("ONNX_EXPORT_FAILED", f"ONNX 檔案驗證失敗：{exc}") from exc
    return {"path": path.name, "sha256": sha, "shapes": shapes, "opset_version": int(opset_version)}


def verify_onnx_parity(
    torch_model: Any,
    onnx_path: Path | str,
    dummy_input: Any,
    *,
    input_name: str = "input",
    atol: float = 1e-4,
) -> dict[str, Any]:
    try:
        import onnxruntime as ort
        import torch
    except Exception as exc:
        raise DeploymentError("ONNX_UNAVAILABLE", "本機未安裝 onnxruntime；無法驗證 ONNX parity") from exc
    session = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    input_array = np.asarray(
        dummy_input.detach().cpu().numpy() if hasattr(dummy_input, "detach") else dummy_input,
        dtype=np.float32,
    )
    outputs = session.run(None, {input_name: input_array})
    if not outputs:
        raise DeploymentError("ONNX_EXPORT_FAILED", "ONNX session 沒有輸出")
    ort_output = outputs[0]
    result = validate_parity(
        lambda value: torch_model(torch.from_numpy(np.asarray(value, dtype=np.float32))),
        lambda value: ort_output,
        input_array,
        atol=atol,
    )
    result["onnx_sha256"] = hashlib.sha256(Path(onnx_path).read_bytes()).hexdigest()
    return result
