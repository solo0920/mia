"""Authenticated Model Trust Gate API (A1)."""

from __future__ import annotations

import json
import os
import uuid
from pathlib import Path
from typing import Any, Mapping

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from backend.model_trust import (
    ModelLifecycleStore,
    ModelTrustError,
    ModelTrustReportStore,
    build_gate_report,
    build_threshold_policy,
    confirm_threshold_policy,
    validate_threshold_policy,
)
from backend.pytorch_workbench import WorkbenchError, WorkbenchManager
from backend.model_trust.governance import (
    ModelCardStore,
    ModelTrustAudit,
    build_evaluation_lineage,
    build_model_card,
)
from backend.model_trust.runner import evaluate_a1_bundle
from backend.preprocessing_contract import PreprocessingContractError, parse_json_strict

router = APIRouter(tags=["model-trust"])


def _token_dependency(authorization: str | None = Header(default=None)) -> None:
    from backend.server.app import require_token

    require_token(authorization)


def _data_root() -> Path:
    configured = (
        os.environ.get("MIA_AI_PLATFORM_DATA_ROOT", "").strip()
        or os.environ.get("MIA_DATA_ROOT", "").strip()
    )
    if configured:
        return Path(configured).expanduser().resolve()
    workspace = os.environ.get("MIA_WORKSPACE_ROOT", "").strip()
    root = Path(workspace).expanduser().resolve() if workspace else Path(__file__).resolve().parents[2]
    return root / "var" / "mia-data"


def _error_response(exc: ModelTrustError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


def _audit(data_root: Path) -> ModelTrustAudit:
    return ModelTrustAudit(data_root / "audit")


def _policy_path(data_root: Path) -> Path:
    return data_root / "model-trust" / "threshold-policy.json"


def _active_policy(data_root: Path) -> dict[str, Any]:
    path = _policy_path(data_root)
    if not path.is_file() or path.is_symlink():
        return build_threshold_policy()
    try:
        payload = parse_json_strict(path.read_text(encoding="utf-8"))
        return validate_threshold_policy(payload)
    except (OSError, PreprocessingContractError, ModelTrustError) as exc:
        raise ModelTrustError("THRESHOLD_POLICY_INVALID", f"已儲存的門檻政策無法讀取：{exc}", status_code=409) from exc


class PolicyConfirmBody(BaseModel):
    baselineModelId: Any = None
    baselineEvidenceSha256: Any = None
    confirmedBy: Any = None
    confirmedAt: Any = None


class GateReportBody(BaseModel):
    modelMetadata: Any = None
    thresholdPolicy: Any = None
    checks: Any = None
    reportScope: Any = "formal"
    finalHoldout: Any = None
    dataset: Any = None
    split: Any = None
    environment: Any = None
    seeds: Any = None


@router.get("/policy")
def get_threshold_policy(_: None = Depends(_token_dependency)) -> Any:
    try:
        policy = _active_policy(_data_root())
        return {"ok": True, "policy": policy}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/policy/confirm")
def confirm_policy(body: PolicyConfirmBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        data_root = _data_root()
        current = _active_policy(data_root)
        confirmed = confirm_threshold_policy(
            current,
            baseline_model_id=str(body.baselineModelId or ""),
            baseline_evidence_sha256=str(body.baselineEvidenceSha256 or ""),
            confirmed_by=str(body.confirmedBy or ""),
            confirmed_at=str(body.confirmedAt or ""),
        )
        path = _policy_path(data_root)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        tmp.write_text(json.dumps(confirmed, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        try:
            tmp.replace(path)
        except FileExistsError as exc:
            raise ModelTrustError("THRESHOLD_POLICY_IMMUTABLE", "門檻政策已 confirmed", status_code=409) from exc
        _audit(data_root).record(
            "model_trust_threshold_confirmed",
            threshold_policy_version=confirmed.get("threshold_policy_version"),
            threshold_policy_sha256=confirmed.get("threshold_policy_sha256"),
            threshold_status=confirmed.get("threshold_status"),
            actor=confirmed.get("confirmation", {}).get("confirmed_by"),
        )
        return {"ok": True, "policy": confirmed}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.get("/reports")
def list_reports(_: None = Depends(_token_dependency)) -> Any:
    try:
        reports = ModelTrustReportStore(_data_root()).list_reports()
        return {"ok": True, "reports": reports}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.get("/reports/{report_id}")
def get_report(report_id: str, _: None = Depends(_token_dependency)) -> Any:
    try:
        report = ModelTrustReportStore(_data_root()).get_report(report_id)
        return {"ok": True, "report": report}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/reports/evaluate")
def evaluate_and_store_report(body: GateReportBody, _: None = Depends(_token_dependency)) -> Any:
    try:
        data_root = _data_root()
        policy = body.thresholdPolicy if isinstance(body.thresholdPolicy, dict) else _active_policy(data_root)
        if not isinstance(body.modelMetadata, dict):
            raise ModelTrustError("INVALID_MODEL_METADATA", "modelMetadata 必須是物件")
        checks = body.checks if isinstance(body.checks, dict) else None
        report = build_gate_report(
            model_metadata=body.modelMetadata,
            threshold_policy=policy,
            checks=checks,
            report_scope=str(body.reportScope or "formal"),
            final_holdout=body.finalHoldout if isinstance(body.finalHoldout, dict) else None,
            dataset=body.dataset if isinstance(body.dataset, dict) else None,
            split=body.split if isinstance(body.split, dict) else None,
            environment=body.environment if isinstance(body.environment, dict) else None,
            seeds=list(body.seeds) if isinstance(body.seeds, list) else None,
        )
        stored = ModelTrustReportStore(data_root).create_report(report)
        _audit(data_root).record(
            "a1_report_created",
            report_id=stored.get("report_id"),
            report_sha256=stored.get("report_sha256"),
            model_id=(stored.get("model") or {}).get("model_id") if isinstance(stored.get("model"), dict) else None,
            contract_sha256=stored.get("contract_sha256"),
            stats_sha256=stored.get("stats_sha256"),
            checkpoint_sha256=stored.get("checkpoint_sha256"),
            gate_status=(stored.get("overall") or {}).get("status") if isinstance(stored.get("overall"), dict) else None,
            reason=(stored.get("overall") or {}).get("reason") if isinstance(stored.get("overall"), dict) else None,
            threshold_status=stored.get("threshold_status"),
            threshold_policy_version=stored.get("threshold_policy_version"),
            threshold_policy_sha256=stored.get("threshold_policy_sha256"),
        )
        return {"ok": True, "report": stored}
    except ModelTrustError as exc:
        return _error_response(exc)
    except PreprocessingContractError as exc:
        return JSONResponse(status_code=400, content=exc.to_dict())
    except HTTPException:
        raise


@router.post("/a1/evaluate")
def evaluate_a1_from_metrics(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    try:
        data_root = _data_root()
        policy = body.get("thresholdPolicy") if isinstance(body.get("thresholdPolicy"), dict) else _active_policy(data_root)
        model_metadata = body.get("modelMetadata")
        if not isinstance(model_metadata, dict):
            raise ModelTrustError("INVALID_MODEL_METADATA", "modelMetadata 必須是物件")
        report = evaluate_a1_bundle(
            model_metadata=model_metadata,
            threshold_policy=policy,
            primary_subject_seed_metrics=body.get("primarySubjectSeedMetrics")
            if isinstance(body.get("primarySubjectSeedMetrics"), dict)
            else None,
            ablation_full=body.get("ablationFull") if isinstance(body.get("ablationFull"), dict) else None,
            ablation_ablated=body.get("ablationAblated") if isinstance(body.get("ablationAblated"), dict) else None,
            available_electrodes=body.get("availableElectrodes")
            if isinstance(body.get("availableElectrodes"), list)
            else None,
            stress_bands=body.get("stressBands") if isinstance(body.get("stressBands"), dict) else None,
            stress_unavailable_reasons=body.get("stressUnavailableReasons")
            if isinstance(body.get("stressUnavailableReasons"), dict)
            else None,
            final_holdout=body.get("finalHoldout") if isinstance(body.get("finalHoldout"), dict) else None,
            dataset=body.get("dataset") if isinstance(body.get("dataset"), dict) else None,
            split=body.get("split") if isinstance(body.get("split"), dict) else None,
            environment=body.get("environment") if isinstance(body.get("environment"), dict) else None,
            seeds=list(body.get("seeds")) if isinstance(body.get("seeds"), list) else None,
            n_classes=int(body.get("nClasses", 2)),
            report_scope=str(body.get("reportScope") or "formal"),
        )
        stored = ModelTrustReportStore(data_root).create_report(report)
        _audit(data_root).record(
            "a1_report_created",
            report_id=stored.get("report_id"),
            report_sha256=stored.get("report_sha256"),
            model_id=(stored.get("model") or {}).get("model_id") if isinstance(stored.get("model"), dict) else None,
            contract_sha256=stored.get("contract_sha256"),
            stats_sha256=stored.get("stats_sha256"),
            checkpoint_sha256=stored.get("checkpoint_sha256"),
            gate_status=(stored.get("overall") or {}).get("status") if isinstance(stored.get("overall"), dict) else None,
            reason=(stored.get("overall") or {}).get("reason") if isinstance(stored.get("overall"), dict) else None,
            threshold_status=stored.get("threshold_status"),
            threshold_policy_version=stored.get("threshold_policy_version"),
            threshold_policy_sha256=stored.get("threshold_policy_sha256"),
        )
        return {"ok": True, "report": stored}
    except ModelTrustError as exc:
        return _error_response(exc)
    except (TypeError, ValueError) as exc:
        return JSONResponse(status_code=400, content={"ok": False, "code": "VALIDATION_ERROR", "message": str(exc)})


@router.get("/model-cards")
def list_model_cards(_: None = Depends(_token_dependency)) -> Any:
    try:
        cards = ModelCardStore(_data_root()).list_cards()
        return {"ok": True, "modelCards": cards}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/model-cards")
def create_model_card(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    try:
        data_root = _data_root()
        gate_report = body.get("gateReport") if isinstance(body.get("gateReport"), dict) else None
        if gate_report is not None and not gate_report.get("report_sha256"):
            report_id = gate_report.get("report_id")
            if isinstance(report_id, str):
                gate_report = ModelTrustReportStore(data_root).get_report(report_id)
        card = build_model_card(
            model_id=str(body.get("modelId") or ""),
            version=str(body.get("version") or ""),
            intended_use=str(body.get("intendedUse") or ""),
            training_dataset=body.get("trainingDataset") if isinstance(body.get("trainingDataset"), dict) else {},
            split=body.get("split") if isinstance(body.get("split"), dict) else {},
            contract_sha256=body.get("contractSha256"),
            stats_sha256=body.get("statsSha256"),
            source_sha256=body.get("sourceSha256"),
            checkpoint_sha256=body.get("checkpointSha256"),
            gate_report=gate_report,
            limitations=list(body.get("limitations") or []) if isinstance(body.get("limitations"), list) else None,
            authors=list(body.get("authors") or []) if isinstance(body.get("authors"), list) else None,
            environment=body.get("environment") if isinstance(body.get("environment"), dict) else None,
            created_at=str(body.get("createdAt")) if body.get("createdAt") else None,
        )
        stored = ModelCardStore(data_root).write(card)
        _audit(data_root).record(
            "model_card_created",
            model_id=card.get("model_id"),
            version=card.get("version"),
            contract_sha256=card.get("lineage", {}).get("contract_sha256"),
            checkpoint_sha256=card.get("lineage", {}).get("checkpoint_sha256"),
            gate_status=card.get("a1_gate", {}).get("status"),
            report_sha256=(card.get("a1_gate", {}).get("report") or {}).get("report_sha256")
            if isinstance(card.get("a1_gate", {}).get("report"), dict)
            else None,
        )
        return {"ok": True, "card": card, "stored": stored}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/lineage")
def evaluation_lineage(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    try:
        gate_report = body.get("gateReport")
        model_card = body.get("modelCard")
        if not isinstance(gate_report, dict) or not isinstance(model_card, dict):
            raise ModelTrustError("INVALID_LINEAGE", "需要 gateReport 與 modelCard")
        lineage = build_evaluation_lineage(gate_report=gate_report, model_card=model_card)
        return {"ok": True, "lineage": lineage}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.get("/audit")
def list_model_trust_audit(limit: int = 50, _: None = Depends(_token_dependency)) -> Any:
    try:
        events = _audit(_data_root()).recent(limit=limit)
        return {"ok": True, "events": events}
    except ModelTrustError as exc:
        return _error_response(exc)


def _lifecycle_workbench() -> WorkbenchManager:
    return WorkbenchManager(data_root=_data_root())


def _resolve_gate_report(data_root: Path, body: Mapping[str, Any]) -> dict[str, Any] | None:
    raw = body.get("gateReport")
    gate_id = body.get("gateReportId")
    if gate_id is not None and not isinstance(gate_id, str):
        raise ModelTrustError("INVALID_GATE_REPORT", "gateReportId 必須是字串", status_code=400)
    if raw is not None and not isinstance(raw, Mapping):
        raise ModelTrustError("INVALID_GATE_REPORT", "gateReport 必須是物件", status_code=400)
    report_id = gate_id or (raw.get("report_id") if isinstance(raw, Mapping) else None)
    if not report_id:
        if raw is not None:
            raise ModelTrustError(
                "INVALID_GATE_REPORT",
                "gateReport 必須引用已儲存報告 report_id，禁止傳入未儲存內容",
                status_code=400,
            )
        return None
    report = ModelTrustReportStore(data_root).get_report(str(report_id))
    if (
        isinstance(raw, Mapping)
        and isinstance(raw.get("report_sha256"), str)
        and raw.get("report_sha256") != report.get("report_sha256")
    ):
        raise ModelTrustError(
            "REPORT_INTEGRITY_FAILED",
            "gateReport.report_sha256 與不可變報告不符",
            status_code=409,
        )
    return report


@router.get("/lifecycle/versions")
def list_lifecycle_versions(_: None = Depends(_token_dependency)) -> Any:
    try:
        versions = ModelLifecycleStore(_data_root()).list_versions()
        return {"ok": True, "versions": versions}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/lifecycle/versions")
def create_lifecycle_version(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    try:
        data_root = _data_root()
        job_id = body.get("jobId")
        evaluation_id = body.get("evaluationId")
        if not isinstance(job_id, str) or not job_id.strip():
            raise ModelTrustError("VALIDATION_ERROR", "需要 jobId", status_code=400)
        if not isinstance(evaluation_id, str) or not evaluation_id.strip():
            raise ModelTrustError("VALIDATION_ERROR", "需要 evaluationId", status_code=400)
        manager = _lifecycle_workbench()
        try:
            job = manager.get_job(job_id.strip())
        except WorkbenchError as exc:
            code = "TRAINING_JOB_NOT_FOUND" if exc.code == "JOB_NOT_FOUND" else exc.code
            raise ModelTrustError(code, exc.message, status_code=exc.status_code) from exc
        try:
            evaluation = manager.get_evaluation(evaluation_id.strip())
        except WorkbenchError as exc:
            code = "EVALUATION_NOT_FOUND" if exc.code == "EVALUATION_NOT_FOUND" else exc.code
            raise ModelTrustError(code, exc.message, status_code=exc.status_code) from exc
        gate_report = _resolve_gate_report(data_root, body)
        limitations = (
            [str(item) for item in body.get("limitations") if isinstance(item, str)]
            if isinstance(body.get("limitations"), list)
            else []
        )
        authors = (
            [str(item) for item in body.get("authors") if isinstance(item, str)]
            if isinstance(body.get("authors"), list)
            else []
        )
        intended_use = body.get("intendedUse")
        if not isinstance(intended_use, str) or not intended_use.strip():
            intended_use = "研究用途模型驗證；非臨床診斷"
        version = ModelLifecycleStore(data_root).create_candidate(
            job=job,
            evaluation=evaluation,
            intended_use=intended_use,
            gate_report=gate_report,
            limitations=limitations,
            authors=authors,
            actor=str(body.get("actor") or "governance"),
            reason=body.get("reason") if isinstance(body.get("reason"), str) else None,
        )
        _audit(data_root).record(
            "model_lifecycle_version_created",
            model_version_id=version.get("model_version_id"),
            model_id=version.get("model_id"),
            version=version.get("version"),
            status=version.get("status"),
            gate_status=version.get("gate_status"),
            actor=(version.get("history") or [{}])[0].get("actor"),
            training_job_id=version.get("training_job_id"),
            evaluation_id=version.get("evaluation_id"),
            contract_sha256=version.get("contract_sha256"),
            checkpoint_sha256=version.get("checkpoint_sha256"),
            report_id=version.get("gate_report_id"),
            report_sha256=version.get("gate_report_sha256"),
        )
        return {"ok": True, "version": version}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/lifecycle/versions/{model_version_id}/transition")
def transition_lifecycle_version(
    model_version_id: str,
    body: dict[str, Any],
    _: None = Depends(_token_dependency),
) -> Any:
    try:
        data_root = _data_root()
        version = ModelLifecycleStore(data_root).transition(
            model_version_id,
            to_status=body.get("toStatus"),
            actor=body.get("actor"),
            reason=body.get("reason"),
            timestamp=body.get("timestamp") if isinstance(body.get("timestamp"), str) else None,
        )
        last = (version.get("history") or [{}])[-1]
        _audit(data_root).record(
            "model_lifecycle_transition",
            model_version_id=version.get("model_version_id"),
            model_id=version.get("model_id"),
            version=version.get("version"),
            from_status=last.get("from_status"),
            to_status=version.get("status"),
            status=version.get("status"),
            gate_status=version.get("gate_status"),
            actor=last.get("actor"),
            timestamp=last.get("timestamp"),
        )
        return {"ok": True, "version": version}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.get("/artifacts")
def list_registry_artifacts(_: None = Depends(_token_dependency)) -> Any:
    try:
        from backend.model_trust.registry import ArtifactRegistry

        return {"ok": True, "artifacts": ArtifactRegistry(_data_root()).list_artifacts()}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.get("/artifacts/{artifact_id}")
def get_registry_artifact(artifact_id: str, _: None = Depends(_token_dependency)) -> Any:
    try:
        from backend.model_trust.registry import ArtifactRegistry

        return {"ok": True, "artifact": ArtifactRegistry(_data_root()).get_artifact(artifact_id)}
    except ModelTrustError as exc:
        return _error_response(exc)


@router.post("/artifacts")
def register_registry_artifact(body: dict[str, Any], _: None = Depends(_token_dependency)) -> Any:
    try:
        from backend.model_trust.registry import ArtifactRegistry

        data_root = _data_root()
        record = ArtifactRegistry(data_root).register(body)
        _audit(data_root).record(
            "artifact_registered",
            artifact_id=record.get("artifact_id"),
            artifact_type=record.get("artifact_type"),
            artifact_format=record.get("format"),
            artifact_sha256=record.get("sha256"),
            artifact_size_bytes=record.get("sizeBytes"),
            training_job_id=record.get("jobId"),
            model_id=record.get("modelId"),
            version=record.get("version"),
            contract_sha256=record.get("contractSha256"),
            checkpoint_sha256=record.get("checkpointSha256"),
            registered_by=record.get("registeredBy"),
        )
        return {"ok": True, "artifact": record}
    except ModelTrustError as exc:
        return _error_response(exc)
