"""Authenticated APIs for A2/B1/B2/D advanced analysis helpers."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, Depends, Header
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from backend.denoising import DenoisingError
from backend.eeg_offline_foundation import OfflineFoundationError
from backend.interpretability import InterpretabilityError
from backend.deployment import DeploymentError

router = APIRouter(tags=["advanced-eeg"])


def _token_dependency(authorization: str | None = Header(default=None)) -> None:
    from backend.server.app import require_token

    require_token(authorization)


class Payload(BaseModel):
    payload: Any = None


def _jsonable(value: Any) -> Any:
    if isinstance(value, np.ndarray):
        return _jsonable(value.tolist())
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    return value


def _body(body: Any) -> dict[str, Any]:
    return body if isinstance(body, dict) else {}


@router.post("/interpretability/topomap")
def interpretability_topomap(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.interpretability import compute_topomap

    try:
        p = _body(body)
        result = compute_topomap(
            p.get("weights"),
            p.get("channelNames") or p.get("channel_names") or [],
            p.get("positions"),
            grid_resolution=int(p.get("gridResolution", 40)),
        )
        return {"ok": True, "result": _jsonable(result)}
    except InterpretabilityError as exc:
        return JSONResponse(status_code=400, content=exc.to_dict())


@router.post("/interpretability/haufe")
def interpretability_haufe(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.interpretability import haufe_activation_patterns

    try:
        p = _body(body)
        result = haufe_activation_patterns(
            p.get("spatialFilters") or p.get("spatial_filters"),
            covariance=p.get("covariance"),
            data=p.get("data"),
            channel_names=p.get("channelNames") or p.get("channel_names"),
        )
        return {"ok": True, "result": _jsonable(result)}
    except InterpretabilityError as exc:
        return JSONResponse(status_code=400, content=exc.to_dict())


@router.post("/interpretability/workbench/{job_id}")
def interpretability_workbench(job_id: str, _: None = Depends(_token_dependency)) -> Any:
    from backend.interpretability.workbench import build_interpretability_report_for_job

    import os
    import re

    if not re.match(r"^PTJOB-[0-9]{4,}$", job_id):
        return JSONResponse(status_code=400, content={"ok": False, "code": "INVALID_JOB_ID", "message": "無效的訓練工作 id"})
    data_root = os.environ.get("MIA_AI_PLATFORM_DATA_ROOT", "").strip() or os.environ.get("MIA_DATA_ROOT", "").strip()
    if not data_root:
        workspace = os.environ.get("MIA_WORKSPACE_ROOT", "").strip()
        root = Path(workspace).expanduser().resolve() if workspace else Path(__file__).resolve().parents[2]
        data_root_path = root / "var" / "mia-data"
    else:
        data_root_path = Path(data_root).expanduser().resolve()
    job_dir = data_root_path / "pytorch-workbench" / "jobs" / job_id
    try:
        report = build_interpretability_report_for_job(job_dir, data_root=data_root_path)
        return {"ok": True, "report": _jsonable(report)}
    except InterpretabilityError as exc:
        status = 404 if exc.code in {"JOB_ARTIFACTS_MISSING", "NO_SPATIAL_FILTERS"} else 400
        return JSONResponse(status_code=status, content=exc.to_dict())


@router.post("/interpretability/report")
def interpretability_report(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.interpretability import build_interpretability_report

    try:
        p = _body(body)
        report = build_interpretability_report(
            model_id=p.get("modelId") or "",
            version=p.get("version") or "",
            checkpoint_sha256=p.get("checkpointSha256") or "",
            contract_sha256=p.get("contractSha256") or "",
            channel_names=p.get("channelNames") or [],
            positions=p.get("positions"),
            spatial_filters=p.get("spatialFilters") or p.get("spatial_filters"),
            covariance=p.get("covariance"),
            data=p.get("data"),
            dataset=p.get("dataset"),
        )
        return {"ok": True, "report": _jsonable(report)}
    except InterpretabilityError as exc:
        return JSONResponse(status_code=400, content=exc.to_dict())


@router.post("/eeg-analysis/foundation/quality")
def foundation_quality(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.eeg_offline_foundation import analyze_channel_quality

    try:
        p = _body(body)
        report = analyze_channel_quality(
            p.get("data"),
            p.get("sfreq"),
            p.get("channelNames") or p.get("channel_names"),
        )
        return {"ok": True, "report": _jsonable(report)}
    except OfflineFoundationError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/eeg-analysis/foundation/interpolate")
def foundation_interpolate(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.eeg_offline_foundation import interpolate_bad_channels

    try:
        p = _body(body)
        result = interpolate_bad_channels(
            p.get("data"),
            sfreq=p.get("sfreq"),
            channel_names=p.get("channelNames") or p.get("channel_names"),
            bad_channels=p.get("badChannels") or p.get("bad_channels") or [],
            method=str(p.get("method") or "regression"),
        )
        return {"ok": True, "result": _jsonable(result)}
    except OfflineFoundationError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/eeg-analysis/foundation/resample")
def foundation_resample(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.eeg_offline_foundation import resample_data

    try:
        p = _body(body)
        result = resample_data(
            p.get("data"),
            source_sfreq=p.get("sourceSfreq"),
            target_sfreq=p.get("targetSfreq"),
        )
        return {"ok": True, "result": _jsonable(result)}
    except OfflineFoundationError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/eeg-analysis/foundation/epochs")
def foundation_epochs(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.eeg_offline_foundation import extract_epochs_half_open

    try:
        p = _body(body)
        result = extract_epochs_half_open(
            p.get("data"),
            sfreq=p.get("sfreq"),
            events=p.get("events") or [],
            tmin_sec=p.get("tminSec", 0.0),
            tmax_sec=p.get("tmaxSec", 4.0),
            baseline=tuple(p["baseline"]) if isinstance(p.get("baseline"), list) else None,
        )
        return {"ok": True, "result": _jsonable(result)}
    except OfflineFoundationError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/eeg-analysis/foundation/compare")
def foundation_compare(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.eeg_offline_foundation import compare_processing

    try:
        p = _body(body)
        report = compare_processing(
            p.get("before"),
            p.get("after"),
            sfreq=p.get("sfreq"),
            channel_names=p.get("channelNames") or p.get("channel_names"),
        )
        return {"ok": True, "report": _jsonable(report)}
    except OfflineFoundationError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/denoising/regress")
def denoising_regress(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.denoising import regress_reference

    try:
        p = _body(body)
        result = regress_reference(
            p.get("data"),
            p.get("references"),
            method=str(p.get("method") or "ols"),
            learning_rate=float(p.get("learningRate", 1e-3)),
            iterations=int(p.get("iterations", 2000)),
        )
        return {"ok": True, "result": _jsonable(result)}
    except DenoisingError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/denoising/wavelet")
def denoising_wavelet(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.denoising import wavelet_denoise

    try:
        p = _body(body)
        result = wavelet_denoise(
            p.get("data"),
            level=int(p.get("level", 3)),
            threshold=p.get("threshold"),
            mode=str(p.get("mode") or "soft"),
        )
        return {"ok": True, "result": _jsonable(result)}
    except DenoisingError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/denoising/ica")
def denoising_ica(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.denoising import apply_ica_clean, find_artifact_components, fit_ica

    try:
        p = _body(body)
        model = fit_ica(
            p.get("data"),
            channel_names=p.get("channelNames") or p.get("channel_names"),
            n_components=p.get("nComponents"),
            seed=int(p.get("seed", 42)),
        )
        review = find_artifact_components(model, p.get("data"), eog_data=p.get("eogData"), correlation_threshold=float(p.get("correlationThreshold", 0.7)))
        exclude = p.get("exclude")
        if exclude is None:
            exclude = review["flagged_components"]
        cleaned = apply_ica_clean(model, p.get("data"), exclude=exclude) if exclude else None
        return {
            "ok": True,
            "review": _jsonable(review),
            "cleaned": _jsonable(cleaned) if cleaned else None,
        }
    except DenoisingError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


@router.post("/deployment/parity")
def deployment_parity(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    from backend.deployment import validate_parity

    try:
        p = _body(body)
        reference = np.asarray(p.get("reference"), dtype=np.float64)
        candidate = np.asarray(p.get("candidate"), dtype=np.float64)
        result = validate_parity(
            lambda _ignored: reference,
            lambda _ignored: candidate,
            np.zeros(1),
            atol=float(p.get("atol", 1e-4)),
            rtol=float(p.get("rtol", 0.0)),
        )
        return {"ok": True, "result": _jsonable(result)}
    except DeploymentError as exc:
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())
    except (TypeError, ValueError) as exc:
        return JSONResponse(status_code=400, content={"ok": False, "code": "INVALID_DATA", "message": str(exc)})
