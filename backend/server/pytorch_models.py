"""FastAPI endpoints for the PyTorch model workbench catalog and runtime."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from backend.pytorch_models.registry import (
    PyTorchModelError,
    get_model,
    get_source,
    overview,
)
from backend.pytorch_workbench import WorkbenchError, WorkbenchManager

router = APIRouter(tags=["pytorch-models"])


def _token_dependency(authorization: str | None = Header(default=None)) -> None:
    from backend.server.app import require_token

    require_token(authorization)


def _workspace_root() -> Path:
    configured = os.environ.get("MIA_WORKSPACE_ROOT", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    return Path(__file__).resolve().parents[2]


def _models_root() -> str | None:
    configured = os.environ.get("MIA_PYTORCH_MODELS_ROOT", "").strip()
    return configured or None


def _data_root() -> Path:
    configured = (
        os.environ.get("MIA_AI_PLATFORM_DATA_ROOT", "").strip()
        or os.environ.get("MIA_DATA_ROOT", "").strip()
    )
    if configured:
        return Path(configured).expanduser().resolve()
    return _workspace_root() / "var" / "mia-data"


def _manager() -> WorkbenchManager:
    return WorkbenchManager(
        data_root=_data_root(),
        workspace_root=_workspace_root(),
        models_root=_models_root(),
    )


def _wb_error(exc: WorkbenchError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


class TrainingJobBody(BaseModel):
    modelId: Any = None
    version: Any = None
    source: Any = None
    entryClass: Any = None
    notes: Any = None
    config: Any = None


class EvaluationBody(BaseModel):
    jobId: Any = None
    datasetId: Any = None
    version: Any = None
    maxEpochsPerRecording: Any = None
    notes: Any = None


@router.get("/models")
def list_models(_: None = Depends(_token_dependency)) -> dict[str, object]:
    return overview(_workspace_root(), _models_root())


@router.get("/models/{model_id}")
def get_model_detail(model_id: str, _: None = Depends(_token_dependency)) -> dict[str, object]:
    try:
        model = get_model(model_id, _workspace_root(), _models_root())
    except PyTorchModelError as exc:
        raise HTTPException(status_code=400, detail=exc.message) from exc
    if model is None:
        raise HTTPException(status_code=404, detail=f"找不到模型：{model_id}")
    return {"ok": True, "model": model}


@router.get("/models/{model_id}/source")
def get_model_source(model_id: str, _: None = Depends(_token_dependency)) -> dict[str, object]:
    try:
        source = get_source(model_id, _workspace_root(), _models_root())
    except PyTorchModelError as exc:
        status = 404 if exc.code in ("MODEL_NOT_FOUND", "SOURCE_NOT_FOUND") else 400
        raise HTTPException(status_code=status, detail=exc.message) from exc
    return {"ok": True, "source": source}


# -- Workbench runtime: backend training, real EEG acceptance, comparison --


@router.get("/workbench/context")
def workbench_context(_: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, **_manager().context()}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/datasets")
def workbench_datasets(_: None = Depends(_token_dependency)) -> Any:
    try:
        manager = _manager()
        return {"ok": True, "datasets": manager.discover_datasets()}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/training-jobs")
def submit_training_job(body: TrainingJobBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        job = _manager().submit_training(body.model_dump())
        return {"ok": True, "job": job}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/training-jobs")
def list_training_jobs(_: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "jobs": _manager().list_jobs()}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/training-jobs/{job_id}")
def get_training_job(job_id: str, _: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "job": _manager().get_job(job_id)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/evaluations")
def create_evaluation(body: EvaluationBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        report = _manager().evaluate(body.model_dump())
        return {"ok": True, "report": report}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/evaluations")
def list_evaluations(_: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "evaluations": _manager().list_evaluations()}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/comparison")
def workbench_comparison(_: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "comparison": _manager().comparison_report()}
    except WorkbenchError as exc:
        return _wb_error(exc)
