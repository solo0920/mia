"""FastAPI server for the standalone MIA EEG Research Demo."""

from __future__ import annotations

import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .errors import PipelineError
from .jobs import JobManager, SAMPLE_PATH
from .models import load_model_bundle
from .pipeline import RESEARCH_NOTICE
from .preprocessing import (
    CANONICAL_CHANNELS,
    DISPLAY_CHANNELS,
    EPOCH_SAMPLES,
    HIGH_HZ,
    ICA_CONFIG,
    LOW_HZ,
    SFREQ_HZ,
    TASK_CLASSES,
    TMAX_SEC,
    TMIN_SEC,
    VALID_ICA_MODES,
)
from .preprocessing import file_sha256

STATIC_DIR = Path(__file__).resolve().parent / "static"
DEFAULT_MAX_UPLOAD_MB = 50.0


def _max_upload_mb() -> float:
    raw = os.environ.get("MIA_EEG_DEMO_MAX_UPLOAD_MB", "").strip()
    try:
        value = float(raw) if raw else DEFAULT_MAX_UPLOAD_MB
    except ValueError:
        value = DEFAULT_MAX_UPLOAD_MB
    if not (value > 0) or value != value or value == float("inf"):
        value = DEFAULT_MAX_UPLOAD_MB
    return value


def _error_payload(code: str, message: str, **extra: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {"code": code, "message": message}
    if extra:
        payload["details"] = extra
    return {"detail": payload}


def _pipeline_http_error(exc: PipelineError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.to_dict()})


def create_app(
    *,
    data_root: str | Path | None = None,
    artifacts_dir: str | Path | None = None,
    max_upload_mb: float | None = None,
    manager: JobManager | None = None,
) -> FastAPI:
    job_manager = manager or JobManager(data_root=data_root, artifacts_dir=artifacts_dir)
    upload_limit_mb = _max_upload_mb() if max_upload_mb is None else float(max_upload_mb)
    upload_limit_bytes = int(upload_limit_mb * 1024 * 1024)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        job_manager.close(wait=False)

    app = FastAPI(
        title="MIA EEG Research Demo",
        description=(
            "Standalone research demo for EEGMMIDB motor imagery: raw EDF -> filter/ICA -> "
            "PSD+ML and EEGNet predictions. Research only, not clinical use."
        ),
        version=__version__,
        lifespan=lifespan,
    )
    app.state.manager = job_manager
    upload_body_overhead_bytes = 256 * 1024

    @app.middleware("http")
    async def upload_content_length_guard(request: Request, call_next):
        """Reject obviously oversized uploads before multipart parsing reads the body."""
        if request.method == "POST" and request.url.path == "/api/v1/demo/jobs":
            raw_length = request.headers.get("content-length")
            if raw_length:
                try:
                    declared = int(raw_length)
                except ValueError:
                    declared = None
                if declared is not None and declared > upload_limit_bytes + upload_body_overhead_bytes:
                    return JSONResponse(
                        status_code=413,
                        content={
                            "detail": {
                                "code": "FILE_TOO_LARGE",
                                "message": f"上傳請求超過上限 {upload_limit_mb:g} MB",
                                "details": {"max_mb": upload_limit_mb, "stage": "content_length"},
                            }
                        },
                    )
        return await call_next(request)

    @app.middleware("http")
    async def static_no_store(request: Request, call_next):
        """Keep local demo HTML/JS/CSS fresh after rebuilding the container."""
        response = await call_next(request)
        path = request.url.path
        if path == "/" or path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(PipelineError)
    async def _pipeline_error_handler(_request: Request, exc: PipelineError) -> JSONResponse:
        return _pipeline_http_error(exc)

    @app.exception_handler(RequestValidationError)
    async def _validation_error_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=422,
            content=_error_payload("VALIDATION_ERROR", "請求參數驗證失敗", errors=exc.errors()),
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http_error_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        if isinstance(exc.detail, dict):
            return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
        return JSONResponse(
            status_code=exc.status_code,
            content=_error_payload("HTTP_ERROR", str(exc.detail)),
        )

    @app.get("/health")
    def health() -> dict[str, Any]:
        info = job_manager.bundle_info()
        return {
            "ok": True,
            "service": "mia-eeg-research-demo",
            "version": __version__,
            "models": {
                "manifest_sha256": info["manifest_sha256"],
                "psd_ml": {
                    "version": info["artifacts"]["psd_ml"]["version"],
                    "artifact_sha256": info["artifacts"]["psd_ml"]["artifact_sha256"],
                },
                "eegnet": {
                    "version": info["artifacts"]["eegnet"]["version"],
                    "artifact_sha256": info["artifacts"]["eegnet"]["artifact_sha256"],
                },
            },
        }

    @app.get("/api/v1/demo/info")
    def demo_info() -> dict[str, Any]:
        bundle_info = job_manager.bundle_info()
        sample_sha = file_sha256(SAMPLE_PATH) if SAMPLE_PATH.is_file() else None
        return {
            "name": "MIA EEG Research Demo",
            "version": __version__,
            "task": {
                "dataset": "eegmmidb",
                "dataset_version": "1.0.0",
                "runs": [4, 8, 12],
                "classes": TASK_CLASSES,
                "format": "EDF only (EEGMMIDB run 4/8/12, T1/T2 motor imagery)",
                "required_channels": list(CANONICAL_CHANNELS),
                "display_channels": list(DISPLAY_CHANNELS),
            },
            "parameters": {
                "sfreq_hz": SFREQ_HZ,
                "filter": {"high_pass_hz": LOW_HZ, "low_pass_hz": HIGH_HZ, "fir_design": "firwin", "phase": "zero"},
                "average_reference": True,
                "ica": ICA_CONFIG,
                "epoch": {"tmin_sec": TMIN_SEC, "tmax_sec": TMAX_SEC, "samples": EPOCH_SAMPLES},
            },
            "sample": {
                "filename": SAMPLE_PATH.name,
                "sha256": sample_sha,
                "held_out_subject": "S030",
                "note": (
                    "S030 was excluded from final model training; this single EDF is a demo fixture only "
                    "and not evidence of model generalisation, external validity, or clinical performance."
                ),
            },
            "models": bundle_info,
            "limits": {
                "max_upload_mb": upload_limit_mb,
                **job_manager.limits(),
            },
            "auth": "none (local/loopback research demo only; use a reverse proxy with auth if exposed)",
            "notices": [
                RESEARCH_NOTICE,
                "EEGMMIDB attribution: Schalk et al., PhysioNet, DOI 10.13026/C28G6P, ODC-By 1.0.",
                "Uploaded temp files are deleted after analysis; only compact report JSON is persisted under the demo data root (bounded count).",
                "ica_mode=none is review-only: predictions/PSD/evaluation references are disabled.",
            ],
        }

    @app.post("/api/v1/demo/jobs")
    async def create_job(file: UploadFile = File(...), ica_mode: str = Form("flagged")) -> JSONResponse:
        if ica_mode not in VALID_ICA_MODES:
            raise PipelineError("INVALID_ICA_MODE", "ica_mode 必須是 flagged 或 none")
        filename = Path(file.filename or "upload.edf").name
        if not filename.lower().endswith(".edf"):
            raise PipelineError(
                "UNSUPPORTED_FORMAT",
                "本 Demo 第一版僅支援 EEGMMIDB 的 .edf 檔案",
                details={"filename": filename},
            )
        target = job_manager.new_upload_path(".edf")
        total = 0
        try:
            with target.open("wb") as handle:
                while True:
                    chunk = await file.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > upload_limit_bytes:
                        raise PipelineError(
                            "FILE_TOO_LARGE",
                            f"上傳檔案超過上限 {upload_limit_mb:g} MB",
                            status_code=413,
                            details={"max_mb": upload_limit_mb},
                        )
                    handle.write(chunk)
            if total == 0:
                raise PipelineError("FILE_EMPTY", "上傳檔案為空", status_code=422)
            job = job_manager.submit_upload(target, filename, ica_mode, delete_after=True)
        except Exception:
            try:
                target.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        finally:
            await file.close()
        return JSONResponse(status_code=202, content=job)

    @app.post("/api/v1/demo/jobs/sample")
    def create_sample_job(ica_mode: str = Query("flagged")) -> JSONResponse:
        if ica_mode not in VALID_ICA_MODES:
            raise PipelineError("INVALID_ICA_MODE", "ica_mode 必須是 flagged 或 none")
        job = job_manager.submit_sample(ica_mode)
        return JSONResponse(status_code=202, content=job)

    @app.get("/api/v1/demo/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        job = job_manager.get_job(job_id)
        if job is None:
            raise PipelineError("JOB_NOT_FOUND", "找不到指定的分析工作", status_code=404)
        return job

    @app.get("/api/v1/demo/jobs/{job_id}/report")
    def get_report(job_id: str) -> JSONResponse:
        report = job_manager.get_report(job_id)
        return JSONResponse(
            content=report,
            headers={
                "Content-Disposition": f'attachment; filename="{job_id}-report.json"',
            },
        )

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html", media_type="text/html; charset=utf-8")

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    return app


app = create_app()
