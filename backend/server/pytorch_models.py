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
from backend.pytorch_workbench.automation.service import AutomationService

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


def _automation_service() -> AutomationService:
    return AutomationService(_manager())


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


class ExperimentBody(BaseModel):
    modelId: Any = None
    version: Any = None
    source: Any = None
    entryClass: Any = None
    notes: Any = None
    config: Any = None
    kind: Any = None
    seeds: Any = None
    folds: Any = None
    ablationChannels: Any = None
    sweepParameter: Any = None
    sweepValues: Any = None
    jobId: Any = None


class ExportBody(BaseModel):
    format: Any = None
    atol: Any = 1e-4


class BenchmarkBody(BaseModel):
    iterations: Any = 8
    warmup: Any = 2
    batchSize: Any = None


class AdaptBody(BaseModel):
    method: Any = None
    steps: Any = 10
    learningRate: Any = 0.001
    momentum: Any = 0.1
    freezePrefixes: Any = None
    datasetId: Any = None
    version: Any = None
    calibrationSubjects: Any = None
    maxFilesPerSubject: Any = None
    maxEpochsPerRecording: Any = None


class AutomationProvenanceBody(BaseModel):
    datasetId: Any = None
    version: Any = None
    holdoutSubjects: Any = None
    manifestSha256: Any = None
    provenanceSha256: Any = None
    operator: Any = None


class AutomationQualityBody(BaseModel):
    jobId: Any = None
    datasetId: Any = None
    version: Any = None
    subjects: Any = None
    split: Any = None
    maxFilesPerSubject: Any = None
    maxEpochsPerRecording: Any = None
    flatlineStdUv: Any = None
    iqrK: Any = None


class AutomationHpoBody(BaseModel):
    jobId: Any = None
    baseJobId: Any = None
    parameterSpace: Any = None
    maxTrials: Any = None
    stages: Any = None
    epochsPerStage: Any = None
    epochs: Any = None


class AutomationEvaluationBody(BaseModel):
    jobId: Any = None
    datasetId: Any = None
    version: Any = None
    datasetVersion: Any = None
    gatePolicy: Any = None
    policy: Any = None
    atol: Any = None
    latencyWarmup: Any = None
    latencyIterations: Any = None
    maxEpochsPerRecording: Any = None
    challengerMetrics: Any = None
    operator: Any = None
    registeredBy: Any = None
    notes: Any = None


class AutomationPromotionBody(BaseModel):
    evaluationId: Any = None
    id: Any = None
    minImprovement: Any = None
    autoReload: Any = None
    operator: Any = None
    notes: Any = None


class AutomationDeployBody(BaseModel):
    evaluationId: Any = None
    jobId: Any = None
    operator: Any = None
    reason: Any = None


class AutomationTriggerBody(BaseModel):
    jobId: Any = None
    driftThreshold: Any = None
    driftChannelFraction: Any = None
    autoSubmit: Any = None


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


@router.post("/workbench/experiments")
def submit_experiment(body: ExperimentBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        experiment = _manager().submit_experiment(body.model_dump())
        return {"ok": True, "experiment": experiment}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/experiments")
def list_experiments(_: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "experiments": _manager().list_experiments()}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/experiments/{experiment_id}")
def get_experiment(experiment_id: str, _: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "experiment": _manager().get_experiment(experiment_id)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.get("/workbench/training-jobs/{job_id}/inference-bundle")
def get_inference_bundle(job_id: str, _: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "bundle": _manager().get_inference_bundle(job_id)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/training-jobs/{job_id}/resume")
def resume_training_job(job_id: str, _: None = Depends(_token_dependency)) -> Any:
    try:
        return {"ok": True, "job": _manager().resume_training(job_id)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/training-jobs/{job_id}/export")
def export_trained_model(job_id: str, body: ExportBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        report = _manager().export_model(job_id, body.model_dump())
        return {"ok": True, "export": report}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/training-jobs/{job_id}/benchmark")
def benchmark_trained_model(job_id: str, body: BenchmarkBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        report = _manager().benchmark_job(job_id, body.model_dump())
        return {"ok": True, "benchmark": report}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/training-jobs/{job_id}/adapt")
def adapt_trained_model(job_id: str, body: AdaptBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        report = _manager().adapt_model(job_id, body.model_dump())
        return {"ok": True, "adaptation": report}
    except WorkbenchError as exc:
        return _wb_error(exc)


# -- Automation: provenance, quality, HPO, gates, promotion and triggers --


@router.get("/workbench/automation/context")
def automation_context(_: None = Depends(_token_dependency)) -> Any:
    try:
        context = _automation_service().context()
        return {"ok": True, "automation": context, "context": context}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/provenance")
def automation_record_provenance(
    body: AutomationProvenanceBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        result = _automation_service().record_provenance(payload)
        return {"ok": True, **result}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/provenance/verify")
def automation_verify_provenance(
    body: AutomationProvenanceBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        result = _automation_service().verify_provenance(payload)
        return {"ok": True, **result}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/provenance/holdout")
def automation_lock_holdout(
    body: AutomationProvenanceBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        result = _automation_service().lock_holdout(payload)
        return {"ok": True, **result}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/quality")
def automation_quality(
    body: AutomationQualityBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        result = _automation_service().check_quality(payload)
        return {"ok": True, **result}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/hpo")
def automation_hpo(
    body: AutomationHpoBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        study = _automation_service().run_hpo(payload)
        return {"ok": True, "study": study, "hpo": study}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/evaluations")
def automation_evaluate(
    body: AutomationEvaluationBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        report = _automation_service().evaluate_automation(payload)
        return {"ok": True, "evaluation": report, "report": report}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/promotions")
def automation_promote(
    body: AutomationPromotionBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        return {"ok": True, **_automation_service().decide_promotion(payload)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/deploy/reload")
def automation_reload(
    body: AutomationDeployBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        return {"ok": True, **_automation_service().deploy_reload(payload)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/deploy/rollback")
def automation_rollback(
    body: AutomationDeployBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        return {"ok": True, **_automation_service().rollback(payload)}
    except WorkbenchError as exc:
        return _wb_error(exc)


@router.post("/workbench/automation/triggers/check")
def automation_check_triggers(
    body: AutomationTriggerBody | None = None,
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        payload = body.model_dump() if body is not None else {}
        return {"ok": True, **_automation_service().check_retrain_triggers(payload)}
    except WorkbenchError as exc:
        return _wb_error(exc)
