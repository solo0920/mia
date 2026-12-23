"""Non-blocking job manager for the standalone EEG Research Demo."""

from __future__ import annotations

import copy
import json
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .errors import PipelineError
from .models import ModelBundle, load_model_bundle
from .pipeline import analyze_edf, get_default_bundle
from .preprocessing import ICA_MODE_NONE, VALID_ICA_MODES

SAMPLE_PATH = Path(__file__).resolve().parent / "samples" / "S030R04.edf"
DEFAULT_MAX_ACTIVE_JOBS = 4
DEFAULT_MAX_JOBS = 32
DEFAULT_MAX_REPORTS = 100


def _env_positive_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def default_data_root() -> Path:
    configured = os.environ.get("MIA_EEG_DEMO_DATA_ROOT", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    return (Path(__file__).resolve().parents[1] / "var" / "eeg-demo").resolve()


class JobManager:
    def __init__(
        self,
        *,
        data_root: str | Path | None = None,
        artifacts_dir: str | Path | None = None,
        max_workers: int = 1,
        sample_path: str | Path | None = None,
        max_jobs: int | None = None,
        max_active_jobs: int | None = None,
        max_reports: int | None = None,
    ) -> None:
        self.data_root = Path(data_root).resolve() if data_root else default_data_root()
        self.artifacts_dir = Path(artifacts_dir).resolve() if artifacts_dir else None
        self.sample_path = Path(sample_path).resolve() if sample_path else SAMPLE_PATH.resolve()
        self.max_jobs = int(max_jobs or _env_positive_int("MIA_EEG_DEMO_MAX_JOBS", DEFAULT_MAX_JOBS))
        self.max_active_jobs = int(
            max_active_jobs
            or _env_positive_int("MIA_EEG_DEMO_MAX_ACTIVE_JOBS", DEFAULT_MAX_ACTIVE_JOBS)
        )
        self.max_reports = int(
            max_reports or _env_positive_int("MIA_EEG_DEMO_MAX_REPORTS", DEFAULT_MAX_REPORTS)
        )
        self.reports_dir = self.data_root / "reports"
        self.uploads_dir = self.data_root / "uploads"
        self.reports_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="eeg-demo-job")
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._inputs: dict[str, Path] = {}
        self._bundle: ModelBundle | None = None

    def _now(self) -> str:
        return _utc_now()

    def _new_id(self) -> str:
        return "job-" + uuid.uuid4().hex[:12]

    def _get_bundle(self) -> ModelBundle:
        if self._bundle is None:
            if self.artifacts_dir is not None:
                self._bundle = load_model_bundle(self.artifacts_dir)
            else:
                self._bundle = get_default_bundle()
        return self._bundle

    def bundle_info(self) -> dict[str, Any]:
        return self._get_bundle().info()

    def limits(self) -> dict[str, int]:
        return {
            "max_active_jobs": self.max_active_jobs,
            "max_jobs": self.max_jobs,
            "max_reports": self.max_reports,
        }

    def new_upload_path(self, suffix: str = ".edf") -> Path:
        target = self.uploads_dir / f"{uuid.uuid4().hex}{suffix}"
        return target

    def _create_job(
        self,
        *,
        filename: str,
        source: str,
        ica_mode: str,
        input_path: Path,
        delete_after: bool,
    ) -> dict[str, Any]:
        if ica_mode not in VALID_ICA_MODES:
            raise PipelineError("INVALID_ICA_MODE", "ica_mode 必須是 flagged 或 none")
        job_id = self._new_id()
        job = {
            "job_id": job_id,
            "status": "queued",
            "stage": "queued",
            "progress": 0,
            "detail": "等待執行",
            "created_at": self._now(),
            "started_at": None,
            "finished_at": None,
            "filename": filename,
            "source": source,
            "ica_mode": ica_mode,
            "error": None,
            "result": None,
        }
        with self._lock:
            active = sum(
                1
                for item in self._jobs.values()
                if item.get("status") in ("queued", "running")
            )
            if active >= self.max_active_jobs:
                raise PipelineError(
                    "JOB_QUEUE_FULL",
                    "分析佇列已滿，請稍後再試",
                    status_code=429,
                    details={"max_active_jobs": self.max_active_jobs},
                )
            if len(self._jobs) >= self.max_jobs:
                terminal = sorted(
                    (
                        (str(item.get("created_at") or ""), old_id)
                        for old_id, item in self._jobs.items()
                        if item.get("status") in ("completed", "failed")
                    )
                )
                while len(self._jobs) >= self.max_jobs and terminal:
                    _, old_id = terminal.pop(0)
                    self._jobs.pop(old_id, None)
                    self._inputs.pop(old_id, None)
                if len(self._jobs) >= self.max_jobs:
                    raise PipelineError(
                        "JOB_STORE_FULL",
                        "分析工作紀錄已達上限，請稍後再試",
                        status_code=429,
                        details={"max_jobs": self.max_jobs},
                    )
            self._jobs[job_id] = job
            self._inputs[job_id] = input_path
        try:
            self._executor.submit(self._run_job, job_id, input_path, ica_mode, delete_after)
        except Exception:
            with self._lock:
                self._jobs.pop(job_id, None)
                self._inputs.pop(job_id, None)
            raise
        return self._public_job(job_id)

    def submit_upload(
        self,
        file_path: str | Path,
        filename: str,
        ica_mode: str = "flagged",
        *,
        delete_after: bool = True,
    ) -> dict[str, Any]:
        path = Path(file_path)
        if path.suffix.lower() != ".edf":
            raise PipelineError(
                "UNSUPPORTED_FORMAT",
                "本 Demo 第一版僅支援 EEGMMIDB 的 .edf 檔案",
                details={"received_extension": path.suffix or "(none)"},
            )
        return self._create_job(
            filename=Path(filename).name or "upload.edf",
            source="upload",
            ica_mode=ica_mode,
            input_path=path,
            delete_after=delete_after,
        )

    def submit_sample(self, ica_mode: str = "flagged") -> dict[str, Any]:
        if not self.sample_path.is_file():
            raise PipelineError(
                "SAMPLE_MISSING",
                "找不到內建 held-out 範例檔 S030R04.edf",
                status_code=500,
            )
        return self._create_job(
            filename=self.sample_path.name,
            source="sample",
            ica_mode=ica_mode,
            input_path=self.sample_path,
            delete_after=False,
        )

    def _update_job(self, job_id: str, **fields: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            job.update(fields)

    def _progress_callback(self, job_id: str):
        def callback(stage: str, percent: int, detail: str = "") -> None:
            self._update_job(job_id, stage=stage, progress=max(0, min(100, int(percent))), detail=detail or stage)

        return callback

    def _run_job(self, job_id: str, input_path: Path, ica_mode: str, delete_after: bool) -> None:
        self._update_job(
            job_id,
            status="running",
            stage="validating",
            progress=2,
            detail="開始分析",
            started_at=self._now(),
        )
        try:
            bundle = None if ica_mode == ICA_MODE_NONE else self._get_bundle()
            with self._lock:
                job_snapshot = copy.deepcopy(self._jobs.get(job_id) or {})
            result = analyze_edf(
                input_path,
                ica_mode=ica_mode,
                job_id=job_id,
                progress=self._progress_callback(job_id),
                bundle=bundle,
                display_filename=job_snapshot.get("filename"),
            )
        except PipelineError as exc:
            self._update_job(
                job_id,
                status="failed",
                stage="failed",
                detail=exc.message,
                error=exc.to_dict(),
                finished_at=self._now(),
            )
        except Exception as exc:  # pragma: no cover - defensive boundary
            self._update_job(
                job_id,
                status="failed",
                stage="failed",
                detail="分析失敗",
                error={"code": "ANALYSIS_FAILED", "message": f"分析過程發生未預期錯誤：{exc}"},
                finished_at=self._now(),
            )
        else:
            report = result.get("report") or {}
            try:
                self._persist_report(job_id, report)
            except Exception as exc:  # pragma: no cover - defensive boundary
                self._update_job(
                    job_id,
                    status="failed",
                    stage="failed",
                    detail="報告寫入失敗",
                    error={"code": "REPORT_WRITE_FAILED", "message": f"報告寫入失敗：{exc}"},
                    finished_at=self._now(),
                )
            else:
                self._update_job(
                    job_id,
                    status="completed",
                    stage="completed",
                    progress=100,
                    detail="分析完成",
                    result=result,
                    finished_at=self._now(),
                )
        finally:
            if delete_after:
                try:
                    input_path.unlink(missing_ok=True)
                except OSError:
                    pass
            with self._lock:
                self._inputs.pop(job_id, None)

    def _persist_report(self, job_id: str, report: dict[str, Any]) -> None:
        target = self.reports_dir / f"{job_id}.json"
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        tmp.replace(target)
        with self._lock:
            existing = sorted(
                self.reports_dir.glob("job-*.json"),
                key=lambda path: path.stat().st_mtime,
                reverse=True,
            )
            for stale in existing[self.max_reports :]:
                try:
                    stale.unlink(missing_ok=True)
                except OSError:
                    pass

    def _public_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            return copy.deepcopy(job)

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        return self._public_job(job_id)

    def get_report(self, job_id: str) -> dict[str, Any]:
        job = self._public_job(job_id)
        if job is None:
            raise PipelineError("JOB_NOT_FOUND", "找不到指定的分析工作", status_code=404)
        if job["status"] != "completed" or not job.get("result"):
            raise PipelineError("JOB_NOT_COMPLETE", "分析工作尚未完成，無法取得報告", status_code=409)
        return job["result"]["report"]

    def close(self, wait: bool = False) -> None:
        self._executor.shutdown(wait=wait, cancel_futures=not wait)
