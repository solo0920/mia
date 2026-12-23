"""Build A2 interpretability reports from isolated PyTorch workbench checkpoints."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Mapping

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import InterpretabilityError
from .geometry import resolve_positions_from_montage
from .methods import build_interpretability_report

_JOB_ID_RE = re.compile(r"^PTJOB-[0-9]{4,}$")
REPORT_VERSION = "a2-report-1"


def extract_spatial_filters_from_state_dict(
    state_dict: Mapping[str, Any],
    *,
    channel_count: int,
) -> tuple[str, np.ndarray]:
    try:
        import torch
    except Exception as exc:  # pragma: no cover
        raise InterpretabilityError("TORCH_UNAVAILABLE", f"缺少 PyTorch：{exc}") from exc
    candidates: list[tuple[str, np.ndarray]] = []
    for key, value in state_dict.items():
        if not isinstance(value, torch.Tensor):
            continue
        if value.ndim != 4:
            continue
        shape = tuple(int(dim) for dim in value.shape)
        # Depthwise spatial kernel: (K, 1, C, 1) or (K, 1, 1, C).
        if shape[1] == 1 and shape[2] == channel_count and shape[3] == 1:
            array = value.detach().cpu().numpy()[:, 0, :, 0]
        elif shape[1] == 1 and shape[2] == 1 and shape[3] == channel_count:
            array = value.detach().cpu().numpy()[:, 0, 0, :]
        else:
            continue
        if array.ndim == 2 and array.shape[1] == channel_count and np.all(np.isfinite(array)):
            candidates.append((str(key), np.asarray(array, dtype=np.float64)))
    if not candidates:
        raise InterpretabilityError(
            "NO_SPATIAL_FILTERS",
            "checkpoint 找不到 (K, 1, C, 1) 形式的空間濾波器權重",
            {"channel_count": channel_count},
        )
    # Prefer the candidate with the largest number of filters (usually the spatial block).
    key, array = max(candidates, key=lambda item: (item[1].shape[0], item[0]))
    return key, array


def build_interpretability_report_for_job(
    job_dir: Path | str,
    *,
    data_root: Path | str | None = None,
    max_filters: int = 16,
    montage_name: str = "standard_1005",
) -> dict[str, Any]:
    job_path = Path(job_dir)
    meta_path = job_path / "model_meta.json"
    checkpoint_path = job_path / "checkpoint.pt"
    if not meta_path.is_file() or not checkpoint_path.is_file():
        raise InterpretabilityError("JOB_ARTIFACTS_MISSING", "找不到 job model_meta.json 或 checkpoint.pt")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    channels = list(meta.get("channel_names") or [])
    if not channels:
        raise InterpretabilityError("INVALID_CHANNEL_LIST", "model_meta 缺少 channel_names")
    try:
        import torch

        state = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    except Exception as exc:
        raise InterpretabilityError("CHECKPOINT_INVALID", f"checkpoint 無法載入：{exc}") from exc
    if not isinstance(state, dict):
        raise InterpretabilityError("CHECKPOINT_INVALID", "checkpoint 必須是 state_dict")
    weight_key, spatial_filters = extract_spatial_filters_from_state_dict(state, channel_count=len(channels))
    if spatial_filters.shape[0] > int(max_filters):
        spatial_filters = spatial_filters[: int(max_filters)]
    try:
        resolved = resolve_positions_from_montage(channels, montage_name=montage_name)
    except InterpretabilityError:
        try:
            resolved = resolve_positions_from_montage(channels, montage_name="standard_1020")
        except InterpretabilityError:
            raise
    covariance = np.cov(spatial_filters, rowvar=False) if spatial_filters.shape[0] > 1 else np.eye(len(channels))
    report = build_interpretability_report(
        model_id=str(meta.get("model_id") or "eegnet"),
        version=str(meta.get("version") or "0.0.0"),
        checkpoint_sha256=str(meta.get("checkpoint_sha256") or ""),
        contract_sha256=str(meta.get("contract_sha256") or ""),
        channel_names=channels,
        positions=resolved["positions"],
        spatial_filters=spatial_filters,
        covariance=covariance,
        dataset={
            "dataset_id": (meta.get("config") or {}).get("datasetId") if isinstance(meta.get("config"), Mapping) else None,
            "version": (meta.get("config") or {}).get("version") if isinstance(meta.get("config"), Mapping) else None,
        },
    )
    report["job_id"] = job_path.name
    report["spatial_filter_key"] = weight_key
    report["positions_source"] = resolved["montage"]
    report["filter_count"] = int(spatial_filters.shape[0])
    report["saved_report_version"] = REPORT_VERSION
    body = {key: value for key, value in report.items() if key != "report_sha256"}
    report["report_sha256"] = sha256_canonical(body)
    if data_root is not None:
        reports_dir = Path(data_root) / "model-trust" / "interpretability-reports"
        reports_dir.mkdir(parents=True, exist_ok=True)
        target = reports_dir / f"{job_path.name}.json"
        tmp = target.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(report, ensure_ascii=False, sort_keys=True, separators=(",", ":")), encoding="utf-8")
        tmp.replace(target)
    return report
