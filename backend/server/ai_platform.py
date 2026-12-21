"""FastAPI endpoints for the MIA Evaluation Center."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, File, Form, Header, Query, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from backend.ai_platform.control_plane import ROOT as EXECUTION_ROOT, ControlPlane
from backend.ai_platform.errors import PlatformError
from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.service import EvaluationService
from backend.ai_platform.snapshots import SnapshotService

router = APIRouter(tags=["ai-evaluation"])


def _auth(authorization: str | None = Header(default=None)) -> None:
    from backend.server.app import require_token

    require_token(authorization)


def _service() -> EvaluationService:
    store_path = os.environ.get("MIA_AI_PLATFORM_STORE", "").strip()
    data_root = os.environ.get("MIA_AI_PLATFORM_DATA_ROOT", "").strip() or os.environ.get("MIA_DATA_ROOT", "").strip()
    if store_path:
        return EvaluationService(store_path=store_path)
    if data_root:
        return EvaluationService(data_root=data_root)
    return EvaluationService()


def _service_dep():
    service = _service()
    try:
        yield service
    finally:
        service.close()


_STATUS_BY_CODE = {
    "EVALUATION_MANIFEST_NOT_FOUND": 404,
    "EVALUATION_REPORT_NOT_FOUND": 404,
    "TEST_USAGE_NOT_FOUND": 404,
    "MODEL_VERSION_NOT_FOUND": 404,
    "TEMPLATE_NOT_APPROVED": 403,
    "TEMPLATE_MISMATCH": 403,
    "CONFIRMATORY_APPROVAL_REQUIRED": 403,
    "REPEAT_APPROVAL_REUSED": 409,
    "TEST_CONTAMINATION_RISK_MISMATCH": 409,
    "TEMPLATE_ALREADY_APPROVED": 409,
    "IMMUTABLE_RECORD_MODIFIED": 409,
    "EVALUATION_REPORT_HASH_MISMATCH": 409,
    "EVALUATION_MANIFEST_HASH_MISMATCH": 409,
    "TOLERANCE_POLICY_NOT_FIXED": 409,
    "TOLERANCE_POLICY_HASH_MISMATCH": 409,
    "EVALUATION_NOT_COMPLETE": 409,
    "EVALUATION_SANDBOX_UNAVAILABLE": 503,
    "EVALUATION_SANDBOX_FAILED": 500,
    "EVALUATION_TIMEOUT": 504,
    "EVALUATION_FAILED": 500,
    "APPROVAL_REQUIRED": 400,
}


class TemplateApproveBody(BaseModel):
    template_id: str | None = None
    template_version: str | None = None
    approved_by: str | None = None
    approval_record_id: str | None = None
    expected_sha256: str | None = None
    timestamp: str | None = None


class TemplateRevokeBody(BaseModel):
    reason: str | None = None
    timestamp: str | None = None


class EvaluationCreateBody(BaseModel):
    snapshot: dict[str, Any] | None = None
    snapshot_status: dict[str, Any] | None = None
    label_spec: dict[str, Any] | None = None
    preprocessing_spec: dict[str, Any] | None = None
    template_id: str | None = None
    template_version: str | None = None
    model_package_dir: str | None = None
    environment: dict[str, Any] | None = None
    model_version_id: str | None = None
    purpose: str = "confirmatory"
    approval_id: str | None = None
    project_id: str = "PRJ-0001"
    experiment_id: str = "EXP-0001"
    evaluation_manifest_id: str | None = None
    resource_limits: dict[str, Any] | None = None
    timeout_seconds: int = 300
    evaluator_version: str | None = None
    tolerance_policy: dict[str, Any] | None = None
    training_manifest: dict[str, Any] | None = None
    source_data_root: str | None = None
    timestamp: str | None = None
    actor: str = "evaluation-api"


class EvaluationRunBody(BaseModel):
    tolerance_policy: dict[str, Any] | None = None
    source_data_root: str | None = None
    model_package_dir: str | None = None
    test_snapshot_dir: str | None = None
    training_manifest: dict[str, Any] | None = None
    training_self_report: dict[str, Any] | None = None
    baseline_reference: dict[str, Any] | None = None
    operator: str = "evaluation-api"
    evaluation_id: str | None = None
    timestamp: str | None = None
    device: str | None = None
    actor: str = "evaluation-api"


class CandidateCreateBody(BaseModel):
    source_run_id: str | None = None
    artifact_id: str | None = None
    artifact_record: dict[str, Any] | None = None
    model_id: str = "MODEL-0001"
    version: str = "v1"
    timestamp: str | None = None
    actor: str = "evaluation-api"


def _error(exc: EvaluationError) -> JSONResponse:
    payload = exc.to_dict()
    return JSONResponse(
        status_code=_STATUS_BY_CODE.get(exc.code, 400),
        content={**payload, "detail": payload},
    )


def _require_fields(**fields: Any) -> None:
    missing = [name for name, value in fields.items() if value is None]
    if missing:
        raise EvaluationError("EVALUATION_INPUT_INVALID", f"缺少必要欄位：{', '.join(sorted(missing))}")


@router.post("/templates")
def approve_template(body: TemplateApproveBody, _: None = Depends(_auth), service: EvaluationService = Depends(_service_dep)) -> Any:
    try:
        _require_fields(
            template_id=body.template_id,
            approved_by=body.approved_by,
            approval_record_id=body.approval_record_id,
        )
        record = service.approve_template(
            template_id=body.template_id,
            template_version=body.template_version,
            approved_by=body.approved_by,
            approval_record_id=body.approval_record_id,
            expected_sha256=body.expected_sha256,
            timestamp=body.timestamp,
            actor=body.actor if hasattr(body, "actor") else "evaluation-api",
        )
        return {"ok": True, "template": record}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/templates")
def list_templates(
    include_revoked: bool = Query(default=True),
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        return {"ok": True, "templates": service.list_templates(include_revoked=include_revoked)}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/templates/{template_id}")
def get_template(
    template_id: str,
    version: str | None = Query(default=None),
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        return {"ok": True, "template": service.get_template(template_id, version)}
    except EvaluationError as exc:
        return _error(exc)


@router.post("/templates/{approval_record_id}/revoke")
def revoke_template(
    approval_record_id: str,
    body: TemplateRevokeBody,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        _require_fields(reason=body.reason)
        record = service.revoke_template(
            approval_record_id=approval_record_id,
            reason=body.reason,
            timestamp=body.timestamp,
            actor="evaluation-api",
        )
        return {"ok": True, "template": record}
    except EvaluationError as exc:
        return _error(exc)


@router.post("/evaluations")
def create_evaluation(
    body: EvaluationCreateBody,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        _require_fields(
            snapshot=body.snapshot,
            snapshot_status=body.snapshot_status,
            label_spec=body.label_spec,
            preprocessing_spec=body.preprocessing_spec,
            template_id=body.template_id,
            model_package_dir=body.model_package_dir,
            environment=body.environment,
            model_version_id=body.model_version_id,
        )
        manifest = service.create_manifest(
            snapshot=body.snapshot,
            snapshot_status=body.snapshot_status,
            label_spec=body.label_spec,
            preprocessing_spec=body.preprocessing_spec,
            template_id=body.template_id,
            template_version=body.template_version,
            model_package_dir=body.model_package_dir,
            environment=body.environment,
            model_version_id=body.model_version_id,
            purpose=body.purpose,
            approval_id=body.approval_id,
            project_id=body.project_id,
            experiment_id=body.experiment_id,
            evaluation_manifest_id=body.evaluation_manifest_id,
            resource_limits=body.resource_limits,
            timeout_seconds=body.timeout_seconds,
            evaluator_version=body.evaluator_version or "mia-evaluation-center-1.0.0",
            tolerance_policy=body.tolerance_policy,
            training_manifest=body.training_manifest,
            source_data_root=body.source_data_root,
            timestamp=body.timestamp,
            actor=body.actor,
        )
        return {"ok": True, "evaluation_manifest_id": manifest["evaluation_manifest_id"], "manifest": manifest}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/evaluations")
def list_evaluations(_: None = Depends(_auth), service: EvaluationService = Depends(_service_dep)) -> Any:
    try:
        return {"ok": True, "evaluations": service.list_evaluations()}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/evaluations/usage")
def usage_query_compat(
    test_split_hash: str | None = Query(default=None),
    evaluation_id: str | None = Query(default=None),
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        return {"ok": True, **service.usage_history(test_split_hash=test_split_hash, evaluation_id=evaluation_id)}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/usage")
@router.get("/usage/history")
def usage_history(
    test_split_hash: str | None = Query(default=None),
    evaluation_id: str | None = Query(default=None),
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        return {"ok": True, **service.usage_history(test_split_hash=test_split_hash, evaluation_id=evaluation_id)}
    except EvaluationError as exc:
        return _error(exc)


@router.post("/evaluations/{manifest_id}/run")
def run_evaluation(
    manifest_id: str,
    body: EvaluationRunBody,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        _require_fields(tolerance_policy=body.tolerance_policy)
        result = service.run_manifest(
            manifest_id,
            tolerance_policy=body.tolerance_policy,
            source_data_root=body.source_data_root,
            model_package_dir=body.model_package_dir,
            test_snapshot_dir=body.test_snapshot_dir,
            training_manifest=body.training_manifest,
            training_self_report=body.training_self_report,
            baseline_reference=body.baseline_reference,
            operator=body.operator,
            evaluation_id=body.evaluation_id,
            timestamp=body.timestamp,
            device=body.device,
            actor=body.actor,
        )
        return {"ok": True, **result}
    except EvaluationError as exc:
        return _error(exc)


@router.post("/evaluations/{identifier}/candidate")
def create_candidate(
    identifier: str,
    body: CandidateCreateBody,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        _require_fields(source_run_id=body.source_run_id, artifact_id=body.artifact_id)
        record = service.create_candidate(
            identifier,
            source_run_id=body.source_run_id,
            artifact_id=body.artifact_id,
            artifact_record=body.artifact_record,
            model_id=body.model_id,
            version=body.version,
            timestamp=body.timestamp,
            actor=body.actor,
        )
        return {"ok": True, "model_version": record, "model_version_id": record["model_version_id"]}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/evaluations/{identifier}")
def get_evaluation(
    identifier: str,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        return {"ok": True, **service.get_evaluation(identifier)}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/evaluations/{identifier}/report")
def get_report(
    identifier: str,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        if identifier.startswith("EM-"):
            evaluation = service.get_evaluation(identifier)
            reports = evaluation["reports"]
            if not reports:
                raise EvaluationError("EVALUATION_REPORT_NOT_FOUND", "此 manifest 尚無 EvaluationReport")
            report = reports[-1]
        else:
            report = service.get_report(identifier)
        return {"ok": True, "report": report}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/evaluations/{identifier}/usage")
def get_usage(
    identifier: str,
    _: None = Depends(_auth),
    service: EvaluationService = Depends(_service_dep),
) -> Any:
    try:
        if identifier.startswith("EM-"):
            reports = service.get_evaluation(identifier)["reports"]
            if not reports:
                raise EvaluationError("EVALUATION_REPORT_NOT_FOUND", "此 manifest 尚無 report/usage")
            identifier = reports[-1]["evaluation_id"]
        return {"ok": True, "usage": service.get_usage(identifier)}
    except EvaluationError as exc:
        return _error(exc)


@router.get("/audit/verify")
def verify_audit(_: None = Depends(_auth), service: EvaluationService = Depends(_service_dep)) -> Any:
    try:
        return service.verify_audit()
    except EvaluationError as exc:
        return _error(exc)


# ---------------------------------------------------------------------------
# Execution control plane / Training Worker endpoints (add-execution-manifest)
# ---------------------------------------------------------------------------


def _execution_service() -> SnapshotService:
    workspace = os.environ.get("MIA_GOVERNANCE_ROOT", "").strip() or str(EXECUTION_ROOT)
    store_path = os.environ.get("MIA_AI_PLATFORM_STORE", "").strip()
    data_root = (
        os.environ.get("MIA_AI_PLATFORM_DATA_ROOT", "").strip()
        or os.environ.get("MIA_DATA_ROOT", "").strip()
        or None
    )
    if data_root:
        cp = ControlPlane(
            data_root=data_root,
            store_path=store_path or None,
            workspace_root=workspace,
        )
    elif store_path:
        cp = ControlPlane(store_path=store_path, workspace_root=workspace)
    else:
        cp = ControlPlane(workspace_root=workspace)
    return SnapshotService(workspace_root=workspace, control_plane=cp)


def _execution_service_dep():
    service = _execution_service()
    try:
        yield service
    finally:
        service.close()


_EXEC_STATUS_BY_CODE = {
    "SNAPSHOT_NOT_FOUND": 404,
    "SNAPSHOT_STATUS_NOT_FOUND": 404,
    "MANIFEST_NOT_FOUND": 404,
    "MODEL_SPEC_NOT_FOUND": 404,
    "PROJECTION_NOT_FOUND": 404,
    "JOB_NOT_FOUND": 404,
    "RUN_NOT_FOUND": 404,
    "LEASE_NOT_FOUND": 404,
    "UPLOAD_NOT_FOUND": 404,
    "ARTIFACT_NOT_FOUND": 404,
    "WORKER_NOT_REGISTERED": 403,
    "GOVERNANCE_ELIGIBILITY_DENIED": 403,
    "GATE_DENIED": 403,
    "TRAINING_ACCESS_DENIED": 403,
    "ARTIFACT_ACCESS_DENIED": 403,
    "FENCING_TOKEN_REJECTED": 409,
    "LEASE_INACTIVE": 409,
    "LEASE_EXPIRED": 409,
    "RUN_STATE_TRANSITION_INVALID": 409,
    "JOB_STATE_TRANSITION_INVALID": 409,
    "JOB_NOT_QUEUED": 409,
    "JOB_RETRY_LIMIT_REACHED": 409,
    "NO_QUEUED_JOB": 409,
    "ARTIFACT_ALREADY_FINALIZED": 409,
    "ARTIFACT_ORPHANED": 409,
    "ARTIFACT_UPLOAD_STATE_INVALID": 409,
    "ARTIFACT_UPLOAD_NOT_STAGED": 409,
    "IMMUTABLE_RECORD_MODIFIED": 409,
    "SNAPSHOT_HASH_MISMATCH": 409,
    "SNAPSHOT_FILE_HASH_MISMATCH": 409,
    "MANIFEST_HASH_MISMATCH": 409,
    "ARTIFACT_HASH_MISMATCH": 409,
    "ARTIFACT_SIZE_MISMATCH": 409,
    "ARTIFACT_TOO_LARGE": 413,
    "ENVIRONMENT_SPEC_MISMATCH": 400,
}


def _execution_error(exc: PlatformError) -> JSONResponse:
    payload = exc.to_dict()
    return JSONResponse(
        status_code=_EXEC_STATUS_BY_CODE.get(exc.code, 400),
        content={**payload, "detail": payload},
    )


class SnapshotCreateBody(BaseModel):
    dataset_id: str
    version: str
    label_spec: dict[str, Any]
    preprocessing_spec: dict[str, Any]
    split: dict[str, Any]
    pseudonym_namespace: str | None = None
    cohort_definition: dict[str, Any] | None = None
    snapshot_id: str | None = None
    model_spec: dict[str, Any] | None = None
    timestamp: str | None = None
    actor: str = "snapshot-api"


class SnapshotStatusBody(BaseModel):
    lifecycle_status: str | None = None
    governance_eligibility: str | None = None
    reason: str
    timestamp: str | None = None
    actor: str = "governance-api"


class ManifestCreateBody(BaseModel):
    snapshot_id: str
    model_spec: dict[str, Any]
    environment: dict[str, Any]
    project_id: str = "PRJ-0001"
    experiment_id: str = "EXP-0001"
    label_spec: dict[str, Any] | None = None
    preprocessing_spec: dict[str, Any] | None = None
    code_bundle_hash: str | None = None
    git_commit: str | None = None
    worker_requirements: dict[str, Any] | None = None
    resource_limits: dict[str, Any] | None = None
    timeout_policy: dict[str, Any] | None = None
    timeout_seconds: int | None = None
    retry_policy: dict[str, Any] | None = None
    cancellation_policy: str = "cooperative_then_terminate"
    artifact_upload_policy: dict[str, Any] | None = None
    approval_ids: list[str] | None = None
    tracker_config: dict[str, Any] | None = None
    execution_manifest_id: str | None = None
    timestamp: str | None = None
    actor: str = "manifest-api"


class WorkerRegisterBody(BaseModel):
    worker_id: str
    display_name: str
    device: str
    gpu_model: str
    cpu_cores: int
    ram_gb: float
    credential_fingerprint: str
    timestamp: str | None = None


class JobCreateBody(BaseModel):
    execution_manifest_id: str
    timestamp: str | None = None
    actor: str = "job-api"


class JobClaimBody(BaseModel):
    worker_id: str
    job_id: str | None = None
    lease_seconds: int | None = None
    timestamp: str | None = None


class HeartbeatBody(BaseModel):
    worker_id: str
    fencing_token: int
    lease_seconds: int | None = None


class RunUpdateBody(BaseModel):
    worker_id: str
    lease_id: str
    fencing_token: int
    status: str
    exit_reason: str | None = None
    tracking_status: str | None = None
    timestamp: str | None = None


class ArtifactAuthorizeBody(BaseModel):
    worker_id: str
    run_id: str
    lease_id: str
    fencing_token: int
    artifact_type: str
    filename: str
    size_bytes: int
    source_path_class: str = "approved_run_workspace"
    ttl_seconds: int | None = None
    timestamp: str | None = None


class ArtifactFinalizeBody(BaseModel):
    schema_version: int = 1
    upload_id: str | None = None
    job_id: str | None = None
    run_id: str | None = None
    worker_id: str
    lease_id: str
    fencing_token: int
    sha256: str
    size_bytes: int
    timestamp: str | None = None


@router.post("/workers/register")
def register_worker(
    body: WorkerRegisterBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        record = service.cp.register_worker(
            worker_id=body.worker_id,
            display_name=body.display_name,
            device=body.device,
            gpu_model=body.gpu_model,
            cpu_cores=body.cpu_cores,
            ram_gb=body.ram_gb,
            credential_fingerprint=body.credential_fingerprint,
            timestamp=body.timestamp,
            actor=body.worker_id,
        )
        return {"ok": True, "worker": record}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/snapshots")
def create_snapshot(
    body: SnapshotCreateBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        result = service.create_snapshot(
            dataset_id=body.dataset_id,
            version=body.version,
            label_spec=body.label_spec,
            preprocessing_spec=body.preprocessing_spec,
            split=body.split,
            pseudonym_namespace=body.pseudonym_namespace,
            cohort_definition=body.cohort_definition,
            snapshot_id=body.snapshot_id,
            model_spec=body.model_spec,
            timestamp=body.timestamp,
            actor=body.actor,
        )
        return {"ok": True, **result}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/snapshots")
def list_snapshots(
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        snapshots = []
        for item in service.cp.list_snapshots():
            snapshots.append(
                {
                    "snapshot_id": item["snapshot"]["snapshot_id"],
                    "snapshot_manifest_hash": item["snapshot"]["snapshot_manifest_hash"],
                    "status": item["status"],
                }
            )
        return {"ok": True, "snapshots": snapshots}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/snapshots/{snapshot_id}")
def get_snapshot(
    snapshot_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        snapshot = service.get_snapshot(snapshot_id)
        status = service.get_status(snapshot_id)
        return {"ok": True, "snapshot": snapshot, "status": status}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/snapshots/{snapshot_id}/status")
def get_snapshot_status(
    snapshot_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "status": service.get_status(snapshot_id)}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/snapshots/{snapshot_id}/status")
def update_snapshot_status(
    snapshot_id: str,
    body: SnapshotStatusBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        status = service.update_status(
            snapshot_id,
            lifecycle_status=body.lifecycle_status,
            governance_eligibility=body.governance_eligibility,
            reason=body.reason,
            timestamp=body.timestamp,
            actor=body.actor,
        )
        return {"ok": True, "status": status}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/snapshots/{snapshot_id}/materialize")
def materialize_snapshot(
    snapshot_id: str,
    force: bool = Query(default=False),
    timestamp: str | None = Query(default=None),
    actor: str = Query(default="snapshot-api"),
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return service.materialize(snapshot_id, timestamp=timestamp, actor=actor, force=force)
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/snapshots/{snapshot_id}/verify")
def verify_snapshot(
    snapshot_id: str,
    mode: str = Query(default="quick"),
    timestamp: str | None = Query(default=None),
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return service.verify_materialization(snapshot_id, mode=mode, timestamp=timestamp, actor="snapshot-api")
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/manifests")
def create_manifest(
    body: ManifestCreateBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        manifest = service.cp.create_execution_manifest(
            snapshot_id=body.snapshot_id,
            model_spec=body.model_spec,
            environment=body.environment,
            project_id=body.project_id,
            experiment_id=body.experiment_id,
            label_spec=body.label_spec,
            preprocessing_spec=body.preprocessing_spec,
            code_bundle_hash=body.code_bundle_hash,
            git_commit=body.git_commit,
            worker_requirements=body.worker_requirements,
            resource_limits=body.resource_limits,
            timeout_policy=body.timeout_policy,
            timeout_seconds=body.timeout_seconds,
            retry_policy=body.retry_policy,
            cancellation_policy=body.cancellation_policy,
            artifact_upload_policy=body.artifact_upload_policy,
            approval_ids=body.approval_ids,
            tracker_config=body.tracker_config,
            execution_manifest_id=body.execution_manifest_id,
            timestamp=body.timestamp,
            actor=body.actor,
        )
        return {
            "ok": True,
            "execution_manifest_id": manifest["execution_manifest_id"],
            "manifest": manifest,
        }
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/manifests")
def list_manifests(
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "manifests": service.cp.list_execution_manifests()}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/manifests/{manifest_id}")
def get_manifest(
    manifest_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "manifest": service.cp.get_execution_manifest(manifest_id)}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/manifests/{manifest_id}/validate")
def validate_manifest_endpoint(
    manifest_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        manifest = service.cp.revalidate_execution_manifest(manifest_id)
        return {"ok": True, "valid": True, "manifest": manifest}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/manifests/{manifest_id}/model-spec")
def get_manifest_model_spec(
    manifest_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        spec = service.cp.get_manifest_model_spec(manifest_id)
        return {"ok": True, "model_spec": spec}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/manifests/{manifest_id}/projection")
def create_projection(
    manifest_id: str,
    projection_id: str | None = Query(default=None),
    timestamp: str | None = Query(default=None),
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        projection = service.build_training_projection(
            manifest_id,
            projection_id=projection_id,
            timestamp=timestamp,
            actor="projection-api",
        )
        return {"ok": True, "projection": projection}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/projections/{projection_id}")
def get_projection(
    projection_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "projection": service.get_training_projection(projection_id)}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/jobs")
def create_job(
    body: JobCreateBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        job = service.cp.create_job(
            execution_manifest_id=body.execution_manifest_id,
            timestamp=body.timestamp,
            actor=body.actor,
        )
        return {"ok": True, "job": job, "job_id": job["job_id"]}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/jobs")
def list_jobs(
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "jobs": service.cp.list_jobs()}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/jobs/claim")
def claim_job(
    body: JobClaimBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        result = service.cp.claim_job(
            worker_id=body.worker_id,
            job_id=body.job_id,
            lease_seconds=body.lease_seconds,
            timestamp=body.timestamp,
        )
        manifest = result["manifest"]
        manifest_id = manifest["execution_manifest_id"]
        projection = service.build_training_projection(manifest_id, actor=body.worker_id)
        projection_id = projection["projection_id"]
        model_spec = service.cp.get_manifest_model_spec(manifest_id)
        specs = service.cp.get_snapshot_specs(manifest["dataset_snapshot_id"])
        return {
            **result,
            "projection_id": projection_id,
            "projection": projection,
            "model_spec": model_spec,
            "label_spec": specs["label_spec"],
            "preprocessing_spec": specs["preprocessing_spec"],
        }
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/jobs/{job_id}")
def get_job(
    job_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "job": service.cp.get_job(job_id)}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/jobs/{job_id}/retry")
def retry_job(
    job_id: str,
    timestamp: str | None = Query(default=None),
    actor: str = Query(default="retry-api"),
    reason: str = Query(default="manual_retry"),
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return service.cp.retry_job(job_id=job_id, timestamp=timestamp, actor=actor, reason=reason)
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/leases/{lease_id}/heartbeat")
def lease_heartbeat(
    lease_id: str,
    body: HeartbeatBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        heartbeat = service.cp.heartbeat(
            worker_id=body.worker_id,
            lease_id=lease_id,
            fencing_token=body.fencing_token,
            lease_seconds=body.lease_seconds,
        )
        return heartbeat
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/runs/{run_id}")
def update_run(
    run_id: str,
    body: RunUpdateBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return service.cp.update_run(
            run_id=run_id,
            worker_id=body.worker_id,
            lease_id=body.lease_id,
            fencing_token=body.fencing_token,
            status=body.status,
            exit_reason=body.exit_reason,
            tracking_status=body.tracking_status,
            timestamp=body.timestamp,
            actor=body.worker_id,
        )
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/runs/{run_id}")
def get_run(
    run_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return {"ok": True, "run": service.cp.get_run(run_id)}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/artifacts/authorize")
def authorize_artifact(
    body: ArtifactAuthorizeBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        authorization = service.cp.artifacts.authorize_upload(
            worker_id=body.worker_id,
            run_id=body.run_id,
            lease_id=body.lease_id,
            fencing_token=body.fencing_token,
            artifact_type=body.artifact_type,
            filename=body.filename,
            size_bytes=body.size_bytes,
            source_path_class=body.source_path_class,
            ttl_seconds=body.ttl_seconds,
            timestamp=body.timestamp,
            actor=body.worker_id,
        )
        return {"ok": True, "authorization": authorization, **authorization}
    except PlatformError as exc:
        return _execution_error(exc)


@router.post("/artifacts/{upload_id}/upload")
async def upload_artifact(
    upload_id: str,
    file: UploadFile = File(...),
    worker_id: str = Form(...),
    lease_id: str = Form(...),
    fencing_token: int = Form(...),
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        await file.seek(0)
        result = await run_in_threadpool(
            service.cp.artifacts.receive_upload,
            upload_id,
            file.file,
            worker_id=worker_id,
            lease_id=lease_id,
            fencing_token=int(fencing_token),
            actor=worker_id,
        )
        return result
    except PlatformError as exc:
        return _execution_error(exc)
    finally:
        try:
            await file.close()
        except Exception:
            pass


@router.post("/artifacts/{upload_id}/finalize")
def finalize_artifact(
    upload_id: str,
    body: ArtifactFinalizeBody,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        if body.upload_id is not None and body.upload_id != upload_id:
            raise PlatformError("UPLOAD_AUTH_MISMATCH", "upload_id 不一致")
        return service.cp.artifacts.finalize_upload(
            upload_id,
            job_id=body.job_id,
            run_id=body.run_id,
            worker_id=body.worker_id,
            lease_id=body.lease_id,
            fencing_token=body.fencing_token,
            sha256=body.sha256,
            size_bytes=body.size_bytes,
            timestamp=body.timestamp,
            actor=body.worker_id,
        )
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/artifacts")
def list_artifacts(
    run_id: str | None = Query(default=None),
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        artifacts = service.cp.artifacts.list_artifacts(run_id=run_id, role="project_reviewer")
        return {"ok": True, "artifacts": artifacts}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/artifacts/{artifact_id}")
def get_artifact(
    artifact_id: str,
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        record = service.cp.artifacts.get_artifact(artifact_id, role="project_reviewer")
        return {"ok": True, "artifact": record}
    except PlatformError as exc:
        return _execution_error(exc)


@router.get("/control-plane/audit/verify")
def verify_control_plane_audit(
    _: None = Depends(_auth),
    service: SnapshotService = Depends(_execution_service_dep),
) -> Any:
    try:
        return service.cp.verify_audit()
    except PlatformError as exc:
        return _execution_error(exc)


__all__ = ["router"]
