"""FastAPI application for the MIA remote GPU backend.

Environment variables (read per request so tests can override):
  MIA_BACKEND_API_TOKEN         optional Bearer token required for /api/v1/*
  MIA_BACKEND_MAX_UPLOAD_MB     upload size limit in MB (default 200)
  MIA_BACKEND_DEVICE            auto | cpu | cuda (default auto)
  MIA_BACKEND_MAX_ANALYZE_SECONDS  analyzed duration cap (default 600)
  MIA_BACKEND_MAX_CHANNELS      analyzed channel cap (default 64)
"""

from __future__ import annotations

import hmac
import logging
import math
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from backend.governance import GovernanceError, GovernanceService

from . import SERVICE_NAME, __version__
from .analysis import AnalysisError, analyze_eeg_file, get_system_info

logger = logging.getLogger("mia.backend")

APP_VERSION = __version__
DEFAULT_MAX_UPLOAD_MB = 200.0
DEFAULT_UPDATES_DIR = "/data/updates"
_UPDATE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$")

app = FastAPI(
    title="MIA Remote GPU Backend",
    description="FastAPI + MNE + PyTorch (CUDA when available) EEG spectral analysis backend.",
    version=APP_VERSION,
)


def _max_upload_bytes() -> int:
    raw = os.environ.get("MIA_BACKEND_MAX_UPLOAD_MB", "").strip()
    try:
        mb = float(raw) if raw else DEFAULT_MAX_UPLOAD_MB
    except ValueError:
        mb = DEFAULT_MAX_UPLOAD_MB
    if not math.isfinite(mb) or mb <= 0:
        mb = DEFAULT_MAX_UPLOAD_MB
    return max(1, int(mb * 1024 * 1024))


def _format_mb(limit_bytes: int) -> str:
    mb = limit_bytes / (1024 * 1024)
    text = f"{mb:.3f}".rstrip("0").rstrip(".")
    return f"{text} MB"


def require_token(authorization: str | None = Header(default=None)) -> None:
    """Validate the optional Bearer token for /api/v1/* endpoints.

    Global and per-service tokens are accepted here; the service role
    middleware narrows which token may access a given path.
    """
    from .service_roles import all_configured_tokens

    tokens = all_configured_tokens()
    expected = os.environ.get("MIA_BACKEND_API_TOKEN", "").strip()
    if not expected and not tokens:
        return
    if not authorization:
        raise HTTPException(
            status_code=401,
            detail="未授權：需要 Bearer API Token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    scheme, _, provided = authorization.partition(" ")
    provided = provided.strip()
    if scheme.lower() != "bearer" or provided == "":
        raise HTTPException(
            status_code=401,
            detail="未授權：需要 Bearer API Token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not any(hmac.compare_digest(provided.encode("utf-8"), token.encode("utf-8")) for token in tokens):
        raise HTTPException(
            status_code=401,
            detail="未授權：API Token 無效",
            headers={"WWW-Authenticate": "Bearer"},
        )


@app.middleware("http")
async def service_isolation_middleware(request, call_next):
    from fastapi.responses import JSONResponse
    from .service_roles import check_service_access

    path = request.url.path
    if not path.startswith("/api/"):
        return await call_next(request)
    denied = check_service_access(path, request.headers.get("authorization"))
    if denied is not None:
        status, code, message = denied
        return JSONResponse(
            status_code=status,
            content={"ok": False, "code": code, "message": message},
            headers={"WWW-Authenticate": "Bearer"} if status == 401 else None,
        )
    return await call_next(request)


@app.get("/api/v1/service/status")
def service_status(_: None = Depends(require_token)) -> dict[str, Any]:
    from .service_roles import service_status as _service_status

    return {"ok": True, "service": _service_status()}


@app.get("/updates/{filename}")
def serve_update_file(filename: str) -> FileResponse:
    """Serve self-hosted electron-builder ``latest*.yml`` files and installers.

    Public (no API token) because the update downloader does not send backend
    credentials; only static update artifacts belong in this directory.
    """
    if not _UPDATE_FILENAME_RE.match(filename) or ".." in filename:
        raise HTTPException(status_code=404, detail="找不到更新檔案")
    updates_dir = Path(os.environ.get("MIA_BACKEND_UPDATES_DIR", DEFAULT_UPDATES_DIR))
    try:
        root = updates_dir.resolve()
        target = (root / filename).resolve()
        target.relative_to(root)
    except (OSError, ValueError):
        raise HTTPException(status_code=404, detail="找不到更新檔案")
    if target == root or not target.is_file():
        raise HTTPException(status_code=404, detail="找不到更新檔案")
    media_type = "text/yaml; charset=utf-8" if filename.lower().endswith((".yml", ".yaml")) else "application/octet-stream"
    return FileResponse(
        target,
        media_type=media_type,
        filename=filename,
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/health")
def health() -> dict[str, Any]:
    info = get_system_info()
    return {
        "status": "ok",
        "service": SERVICE_NAME,
        "version": APP_VERSION,
        "time": datetime.now(timezone.utc).isoformat(),
        **info,
    }


def _safe_filename(raw: str | None, fallback: str) -> str:
    name = (raw or "").replace("\\", "/").split("/")[-1].strip()
    if name in ("", ".", ".."):
        return fallback
    # Keep common filename characters used by MNE companions; drop control chars.
    cleaned = "".join(ch for ch in name if ch.isprintable() and ch not in '<>:"|?*')
    return cleaned or fallback


async def _store_upload(
    upload: UploadFile,
    dest_dir: Path,
    index: int,
    remaining: int,
    limit_bytes: int,
    used_names: set[str],
) -> tuple[Path, int]:
    raw_name = _safe_filename(upload.filename, f"upload-{index}")
    name = raw_name
    if name in used_names:
        stem, dot, suffix = raw_name.rpartition(".")
        name = f"{stem or raw_name}-{index}{dot}{suffix}"
    used_names.add(name)
    dest = dest_dir / name
    total = 0
    try:
        with open(dest, "wb") as handle:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > remaining:
                    raise HTTPException(
                        status_code=413,
                        detail=f"檔案超過大小上限（{_format_mb(limit_bytes)}）",
                    )
                handle.write(chunk)
    except HTTPException:
        try:
            dest.unlink(missing_ok=True)
        except Exception:
            pass
        raise
    if total == 0:
        raise HTTPException(status_code=422, detail=f"上傳檔案為空：{name}")
    return dest, total


class DatasetActionBody(BaseModel):
    action: str
    commercial: bool = False
    ci: bool = False
    destination: Optional[str] = None


def _governance_service() -> GovernanceService:
    configured = os.environ.get("MIA_GOVERNANCE_ROOT", "").strip()
    root = Path(configured) if configured else Path(__file__).resolve().parents[2]
    data_root = os.environ.get("MIA_DATA_ROOT", "").strip() or None
    return GovernanceService(root, data_root)


def _governance_http_error(exc: GovernanceError) -> HTTPException:
    status = 400
    if exc.code == "GATE_DENIED":
        status = 403
    elif exc.code in (
        "CHECKSUM_MISMATCH",
        "MANIFEST_HASH_MISMATCH",
        "LICENSE_SNAPSHOT_MISMATCH",
        "NOT_MATERIALIZED",
        "LOCKFILE_MISMATCH",
        "ALREADY_MATERIALIZED",
    ):
        status = 409
    elif exc.code in ("MANIFEST_MISSING", "APPROVAL_MISSING"):
        status = 404
    return HTTPException(status_code=status, detail=exc.message)


@app.get("/api/v1/datasets")
def list_datasets(_: None = Depends(require_token)) -> dict[str, Any]:
    return {"datasets": _governance_service().catalog()}


@app.get("/api/v1/datasets/{dataset_id}/{version}")
def get_dataset(dataset_id: str, version: str, _: None = Depends(require_token)) -> dict[str, Any]:
    try:
        return _governance_service().dataset_detail(dataset_id, version)
    except GovernanceError as exc:
        raise _governance_http_error(exc) from exc


@app.post("/api/v1/datasets/{dataset_id}/{version}/verify")
def verify_dataset(
    dataset_id: str,
    version: str,
    body: DatasetActionBody,
    _: None = Depends(require_token),
) -> dict[str, Any]:
    service = _governance_service()
    context: dict[str, Any] = {"commercial": body.commercial, "ci": body.ci}
    if body.destination is not None:
        context["destination"] = body.destination
    decision = service.verify_and_gate(dataset_id, version, body.action, context=context)
    return decision.to_dict()


@app.post("/api/v1/datasets/{dataset_id}/{version}/materialize")
def materialize_dataset(
    dataset_id: str,
    version: str,
    _: None = Depends(require_token),
) -> dict[str, Any]:
    try:
        return _governance_service().materialize(dataset_id, version)
    except GovernanceError as exc:
        raise _governance_http_error(exc) from exc


@app.post("/api/v1/datasets/{dataset_id}/{version}/read")
def read_dataset(
    dataset_id: str,
    version: str,
    body: DatasetActionBody,
    _: None = Depends(require_token),
) -> dict[str, Any]:
    service = _governance_service()
    context: dict[str, Any] = {"commercial": body.commercial, "ci": body.ci}
    try:
        return service.read_for_use(dataset_id, version, action=body.action, context=context)
    except GovernanceError as exc:
        raise _governance_http_error(exc) from exc


def _enforce_remote_transfer_gate(
    *,
    dataset_id: str | None,
    dataset_version: str | None,
    request_id: str | None,
    destination: str | None,
) -> None:
    require_gate = os.environ.get("MIA_REQUIRE_REMOTE_TRANSFER_GATE", "").strip().lower() in {"1", "true", "yes"}
    has_any = any(value not in (None, "") for value in (dataset_id, dataset_version, request_id))
    if not require_gate and not has_any:
        return
    if not dataset_id or not dataset_version or not request_id:
        raise HTTPException(
            status_code=403,
            detail="拒絕：需要 X-MIA-Dataset-Id、X-MIA-Dataset-Version、X-MIA-Request-Id 才能執行遠端分析",
        )
    resolved_destination = (
        (destination or "").strip()
        or os.environ.get("MIA_REMOTE_TRANSFER_DESTINATION", "").strip()
        or "x570"
    )
    decision = _governance_service().verify_and_gate(
        dataset_id,
        dataset_version,
        "remote_transfer",
        context={"destination": resolved_destination},
    )
    if not decision.allowed:
        raise HTTPException(
            status_code=403,
            detail="拒絕：遠端傳輸 gate 未核准（" + "；".join(decision.reason_codes) + "）",
        )
    logger.info(
        "remote transfer analyze request_id=%s dataset=%s@%s destination=%s",
        request_id,
        dataset_id,
        dataset_version,
        resolved_destination,
    )


@app.post("/api/v1/eeg/analyze")
async def analyze_eeg(
    file: UploadFile = File(...),
    companions: list[UploadFile] = File(default=[]),
    x_mia_dataset_id: str | None = Header(default=None, alias="X-MIA-Dataset-Id"),
    x_mia_dataset_version: str | None = Header(default=None, alias="X-MIA-Dataset-Version"),
    x_mia_request_id: str | None = Header(default=None, alias="X-MIA-Request-Id"),
    x_mia_destination: str | None = Header(default=None, alias="X-MIA-Destination"),
    _: None = Depends(require_token),
) -> dict[str, Any]:
    _enforce_remote_transfer_gate(
        dataset_id=x_mia_dataset_id,
        dataset_version=x_mia_dataset_version,
        request_id=x_mia_request_id,
        destination=x_mia_destination,
    )
    limit_bytes = _max_upload_bytes()
    with tempfile.TemporaryDirectory(prefix="mia-eeg-") as tmp:
        tmpdir = Path(tmp)
        used_names: set[str] = set()
        used = 0
        uploads = [file, *companions]
        try:
            main_path, size = await _store_upload(
                file, tmpdir, 0, limit_bytes - used, limit_bytes, used_names
            )
            used += size
            for idx, companion in enumerate(companions, start=1):
                _, size = await _store_upload(
                    companion, tmpdir, idx, limit_bytes - used, limit_bytes, used_names
                )
                used += size
            try:
                return await run_in_threadpool(analyze_eeg_file, str(main_path))
            except AnalysisError as exc:
                raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
            except HTTPException:
                raise
            except Exception:
                logger.exception("Unhandled EEG analysis error")
                raise HTTPException(status_code=500, detail="分析失敗：後端發生未預期的錯誤")
        finally:
            for upload in uploads:
                try:
                    await upload.close()
                except Exception:
                    pass


from .ai_platform import router as ai_platform_router  # noqa: E402

app.include_router(ai_platform_router, prefix="/api/v1/ai")

from .pytorch_models import router as pytorch_models_router  # noqa: E402

app.include_router(pytorch_models_router, prefix="/api/v1/pytorch")

from .model_trust import router as model_trust_router  # noqa: E402

app.include_router(model_trust_router, prefix="/api/v1/model-trust")

from .advanced import router as advanced_router  # noqa: E402

app.include_router(advanced_router, prefix="/api/v1")

from .deployment_runtime import router as deployment_runtime_router  # noqa: E402

app.include_router(deployment_runtime_router, prefix="/api/v1")
