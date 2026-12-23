"""Authenticated runtime APIs for deployment (D) tooling.

These routes expose the existing ``backend.deployment`` core modules without
creating new unauthenticated entry points: Parquet session recording and epoch
reconstruction, stateless EA calibration, and a small deterministic hot-reload
registry used to exercise warm-up, rollback and contract-change guards.
"""

from __future__ import annotations

import os
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import JSONResponse

from backend.deployment import (
    DeploymentError,
    HotReloadService,
    ModelBundle,
    ParquetRecorder,
    apply_ea_calibration_matrix,
    reconstruct_epochs_from_parquet,
)

router = APIRouter(tags=["deployment-runtime"])

_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")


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


def _jsonable(value: Any) -> Any:
    if isinstance(value, np.ndarray):
        return value.tolist()
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    return value


def _error(status_code: int, code: str, message: str, **details: Any) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"ok": False, "code": code, "message": message, **details},
    )


def _deployment_error(exc: DeploymentError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.to_dict())


class _AffineModel:
    """Deterministic callable used by the hot-reload API tests/UI."""

    def __init__(self, scale: float, bias: float) -> None:
        self.scale = float(scale)
        self.bias = float(bias)

    def __call__(self, array: np.ndarray) -> np.ndarray:
        return np.asarray(array, dtype=np.float32) * self.scale + self.bias


def _bundle_from_body(body: dict[str, Any]) -> tuple[ModelBundle, np.ndarray | None]:
    model_id = body.get("modelId")
    version = body.get("version")
    if not isinstance(model_id, str) or not model_id.strip():
        raise DeploymentError("INVALID_BUNDLE", "modelId 必須是非空字串")
    if not isinstance(version, str) or not version.strip():
        raise DeploymentError("INVALID_BUNDLE", "version 必須是非空字串")
    scale = body.get("scale", 1.0)
    bias = body.get("bias", 0.0)
    if isinstance(scale, bool) or not isinstance(scale, (int, float)) or not np.isfinite(float(scale)):
        raise DeploymentError("INVALID_BUNDLE", "scale 必須是有限數字")
    if isinstance(bias, bool) or not isinstance(bias, (int, float)) or not np.isfinite(float(bias)):
        raise DeploymentError("INVALID_BUNDLE", "bias 必須是有限數字")
    contract = body.get("contractSha256")
    if contract is not None and (not isinstance(contract, str) or not _SHA256.match(contract)):
        raise DeploymentError("INVALID_BUNDLE", "contractSha256 必須是 64 位 hex")
    checkpoint = body.get("checkpointSha256")
    if checkpoint is not None and (not isinstance(checkpoint, str) or not _SHA256.match(checkpoint)):
        raise DeploymentError("INVALID_BUNDLE", "checkpointSha256 必須是 64 位 hex")
    raw_shape = body.get("inputShape")
    input_shape: tuple[int, ...] | None = None
    if raw_shape is not None:
        if not isinstance(raw_shape, list) or not raw_shape or any(
            isinstance(item, bool) or not isinstance(item, int) or item < 1 for item in raw_shape
        ):
            raise DeploymentError("INVALID_BUNDLE", "inputShape 必須是正整數陣列")
        input_shape = tuple(int(item) for item in raw_shape)
    dummy = body.get("dummyInput")
    dummy_array = None
    if dummy is not None:
        try:
            dummy_array = np.asarray(dummy, dtype=np.float32)
        except (TypeError, ValueError) as exc:
            raise DeploymentError("INVALID_WARMUP_INPUT", f"dummyInput 無效：{exc}") from exc
        if not np.all(np.isfinite(dummy_array)):
            raise DeploymentError("INVALID_WARMUP_INPUT", "dummyInput 含非有限數值")
    bundle = ModelBundle(
        model_id=model_id.strip(),
        version=version.strip(),
        model=_AffineModel(float(scale), float(bias)),
        contract_sha256=contract,
        checkpoint_sha256=checkpoint,
        input_shape=input_shape,
        metadata={"scale": float(scale), "bias": float(bias)},
    )
    return bundle, dummy_array


def _active_summary(service: HotReloadService) -> dict[str, Any] | None:
    active = service.active()
    if active is None:
        return None
    return {
        "model_id": active.model_id,
        "version": active.version,
        "contract_sha256": active.contract_sha256,
        "checkpoint_sha256": active.checkpoint_sha256,
        "input_shape": list(active.input_shape) if active.input_shape is not None else None,
        "metadata": active.metadata,
    }


class DeploymentRuntimeState:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.parquet_sessions: dict[str, dict[str, Any]] = {}
        self.hot_reload_sessions: dict[str, HotReloadService] = {}

    def clear(self) -> None:
        with self.lock:
            self.parquet_sessions.clear()
            self.hot_reload_sessions.clear()


STATE = DeploymentRuntimeState()


def _require_record(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise DeploymentError("VALIDATION_ERROR", "請求 body 必須是 JSON 物件")
    return raw


@router.post("/deployment/parquet/sessions")
async def create_parquet_session(request: Request, _: None = Depends(_token_dependency)) -> Any:
    try:
        body = _require_record(await request.json())
        channel_count = body.get("channelCount")
        sfreq = body.get("samplingRateHz")
        if isinstance(channel_count, bool) or not isinstance(channel_count, int) or channel_count < 1:
            raise DeploymentError("INVALID_RECORDER", "channelCount 必須是正整數")
        if isinstance(sfreq, bool) or not isinstance(sfreq, (int, float)) or float(sfreq) <= 0 or not np.isfinite(float(sfreq)):
            raise DeploymentError("INVALID_RECORDER", "samplingRateHz 必須是正數")
        batch_samples = body.get("batchSamples", 1600)
        max_pending = body.get("maxPendingBatches", 16)
        if isinstance(batch_samples, bool) or not isinstance(batch_samples, int) or batch_samples < 1:
            raise DeploymentError("INVALID_RECORDER", "batchSamples 必須是正整數")
        if isinstance(max_pending, bool) or not isinstance(max_pending, int) or max_pending < 1:
            raise DeploymentError("INVALID_RECORDER", "maxPendingBatches 必須是正整數")
        compression = body.get("compression", "zstd")
        if compression not in {"zstd", "snappy", "gzip", "none"}:
            raise DeploymentError("INVALID_RECORDER", "compression 無效")
        session_id = f"PARQ-{uuid.uuid4().hex[:16].upper()}"
        recordings_dir = _data_root() / "deployment" / "recordings"
        recordings_dir.mkdir(parents=True, exist_ok=True)
        path = recordings_dir / f"{session_id}.parquet"
        recorder = ParquetRecorder(
            path,
            channel_count=channel_count,
            sampling_rate_hz=float(sfreq),
            batch_samples=batch_samples,
            max_pending_batches=max_pending,
            compression=compression,
        )
        with STATE.lock:
            STATE.parquet_sessions[session_id] = {
                "recorder": recorder,
                "path": path,
                "channel_count": channel_count,
                "sampling_rate_hz": float(sfreq),
                "created_at": datetime.now(timezone.utc)
                .replace(microsecond=0)
                .isoformat()
                .replace("+00:00", "Z"),
            }
        return {
            "ok": True,
            "recording_id": session_id,
            "channel_count": channel_count,
            "sampling_rate_hz": float(sfreq),
        }
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")


@router.post("/deployment/parquet/sessions/{session_id}/batches")
async def append_parquet_batch(session_id: str, request: Request, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(session_id):
        return _error(400, "INVALID_RECORDER_ID", "recording id 無效")
    with STATE.lock:
        session = STATE.parquet_sessions.get(session_id)
    if session is None:
        return _error(404, "RECORDER_NOT_FOUND", "找不到 Parquet 錄製工作階段")
    try:
        body = _require_record(await request.json())
        if "timestamps" not in body or "raw" not in body or "filtered" not in body:
            return _error(422, "VALIDATION_ERROR", "需要 timestamps、raw 與 filtered")
        summary = session["recorder"].append(
            body["timestamps"],
            raw=body["raw"],
            filtered=body["filtered"],
            marker=body.get("marker"),
        )
        return {"ok": True, **summary}
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")


@router.post("/deployment/parquet/sessions/{session_id}/finalize")
def finalize_parquet_session(session_id: str, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(session_id):
        return _error(400, "INVALID_RECORDER_ID", "recording id 無效")
    with STATE.lock:
        session = STATE.parquet_sessions.pop(session_id, None)
    if session is None:
        return _error(404, "RECORDER_NOT_FOUND", "找不到 Parquet 錄製工作階段")
    try:
        summary = session["recorder"].finalize()
        return {
            "ok": True,
            "recording_id": session_id,
            **summary,
        }
    except DeploymentError as exc:
        return _deployment_error(exc)


@router.delete("/deployment/parquet/sessions/{session_id}")
def delete_parquet_session(session_id: str, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(session_id):
        return _error(400, "INVALID_RECORDER_ID", "recording id 無效")
    with STATE.lock:
        session = STATE.parquet_sessions.pop(session_id, None)
    if session is None:
        return _error(404, "RECORDER_NOT_FOUND", "找不到 Parquet 錄製工作階段")
    try:
        Path(session["path"]).unlink(missing_ok=True)
        Path(str(session["path"]) + ".tmp").unlink(missing_ok=True)
    except OSError:
        pass
    return {"ok": True, "deleted": True, "recording_id": session_id}


@router.post("/deployment/parquet/recordings/{recording_id}/epochs")
async def reconstruct_parquet_epochs(recording_id: str, request: Request, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(recording_id):
        return _error(400, "INVALID_RECORDER_ID", "recording id 無效")
    path = _data_root() / "deployment" / "recordings" / f"{recording_id}.parquet"
    if not path.is_file():
        return _error(404, "RECORDING_NOT_FOUND", "找不到 Parquet 錄製檔")
    try:
        body = await request.json()
        if not isinstance(body, dict):
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是 JSON 物件")
        tmin = body.get("tminSec", 0.0)
        tmax = body.get("tmaxSec", 4.0)
        field = body.get("field", "filtered")
        if field not in {"raw", "filtered"}:
            return _error(422, "VALIDATION_ERROR", "field 必須是 raw 或 filtered")
        if (
            isinstance(tmin, bool)
            or not isinstance(tmin, (int, float))
            or isinstance(tmax, bool)
            or not isinstance(tmax, (int, float))
            or float(tmax) <= float(tmin)
        ):
            return _error(422, "VALIDATION_ERROR", "tminSec/tmaxSec 無效")
        markers = body.get("markers")
        if markers is not None:
            if not isinstance(markers, list) or any(
                isinstance(item, bool) or not isinstance(item, int) for item in markers
            ):
                return _error(422, "VALIDATION_ERROR", "markers 必須是整數陣列")
        result = reconstruct_epochs_from_parquet(
            path,
            markers=markers,
            tmin_sec=float(tmin),
            tmax_sec=float(tmax),
            field=field,
        )
        include_data = body.get("includeData") is True
        response: dict[str, Any] = {
            "kind": "epochs",
            "epoch_count": int(result["epoch_count"]),
            "skipped_edges": int(result["skipped_edges"]),
            "n_times": int(result["n_times"]),
            "sampling_rate_hz": float(result["sampling_rate_hz"]),
            "field": result["field"],
            "labels": [int(item) for item in result["labels"]],
        }
        if include_data:
            response["epochs"] = _jsonable(result["epochs"][:10])
        return {"ok": True, "result": response}
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")


@router.post("/deployment/hot-reload/sessions")
async def create_hot_reload_session(request: Request, _: None = Depends(_token_dependency)) -> Any:
    try:
        body = _require_record(await request.json())
        initial = body.get("initial")
        service = HotReloadService()
        if initial is not None:
            if not isinstance(initial, dict):
                raise DeploymentError("INVALID_BUNDLE", "initial 必須是物件")
            bundle, dummy = _bundle_from_body(initial)
            if dummy is None:
                raise DeploymentError("INVALID_WARMUP_INPUT", "initial 需要 dummyInput")
            service = HotReloadService(initial=bundle)
            # initial bundle is treated as already loaded after warm-up validation.
            service.reload(bundle, dummy_input=dummy)
        session_id = f"HOT-{uuid.uuid4().hex[:16].upper()}"
        with STATE.lock:
            STATE.hot_reload_sessions[session_id] = service
        return {
            "ok": True,
            "session_id": session_id,
            "active": _active_summary(service),
            "history": _jsonable(service.history),
        }
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")


def _get_hot_session(session_id: str) -> HotReloadService | None:
    with STATE.lock:
        return STATE.hot_reload_sessions.get(session_id)


@router.get("/deployment/hot-reload/sessions/{session_id}")
def get_hot_reload_session(session_id: str, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(session_id):
        return _error(400, "INVALID_SESSION_ID", "session id 無效")
    service = _get_hot_session(session_id)
    if service is None:
        return _error(404, "HOT_RELOAD_NOT_FOUND", "找不到熱重載工作階段")
    return {
        "ok": True,
        "session_id": session_id,
        "active": _active_summary(service),
        "history": _jsonable(service.history),
        "reload_count": service.reload_count,
        "failed_reloads": service.failed_reloads,
    }


@router.post("/deployment/hot-reload/sessions/{session_id}/reload")
async def reload_hot_session(session_id: str, request: Request, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(session_id):
        return _error(400, "INVALID_SESSION_ID", "session id 無效")
    service = _get_hot_session(session_id)
    if service is None:
        return _error(404, "HOT_RELOAD_NOT_FOUND", "找不到熱重載工作階段")
    try:
        body = _require_record(await request.json())
        bundle, dummy = _bundle_from_body(body)
        if dummy is None:
            raise DeploymentError("INVALID_WARMUP_INPUT", "reload 需要 dummyInput")
        event = service.reload(
            bundle,
            dummy_input=dummy,
            operator=str(body.get("operator") or "api"),
            allow_contract_change=body.get("allowContractChange") is True,
        )
        return {"ok": True, "event": _jsonable(event), "active": _active_summary(service)}
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")


@router.post("/deployment/hot-reload/sessions/{session_id}/predict")
async def predict_hot_session(session_id: str, request: Request, _: None = Depends(_token_dependency)) -> Any:
    if not _SAFE_ID.match(session_id):
        return _error(400, "INVALID_SESSION_ID", "session id 無效")
    service = _get_hot_session(session_id)
    if service is None:
        return _error(404, "HOT_RELOAD_NOT_FOUND", "找不到熱重載工作階段")
    try:
        body = _require_record(await request.json())
        if "input" not in body:
            raise DeploymentError("INVALID_INPUT", "需要 input")
        output = service.predict(body["input"])
        return {"ok": True, "output": _jsonable(output)}
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")


@router.post("/deployment/calibration/ea")
async def apply_deployment_ea(request: Request, _: None = Depends(_token_dependency)) -> Any:
    try:
        body = _require_record(await request.json())
        if "data" not in body or "matrix" not in body:
            raise DeploymentError("INVALID_DATA", "需要 data 與 matrix")
        result = apply_ea_calibration_matrix(body["data"], body["matrix"])
        return {"ok": True, "result": _jsonable(result)}
    except DeploymentError as exc:
        return _deployment_error(exc)
    except Exception:
        return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")
