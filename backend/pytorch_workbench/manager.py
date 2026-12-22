"""Persistent training/acceptance manager for the PyTorch workbench.

Jobs and evaluation reports live below ``<MIA_DATA_ROOT>/pytorch-workbench``:
state.json is written atomically with a lock, while per-job source snapshots,
checkpoints, model metadata and worker result files stay in ``jobs/<id>/``.
Subprocess workers receive a minimal environment (no API token) and a timeout.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .datasets import compute_split, discover_datasets, safe_segment
from .errors import WorkbenchError
from .metrics import compare_evaluations, evaluation_insights
from .validation import validate_model_source

JOB_ID_RE = re.compile(r"^PTJOB-[0-9]{4,}$")
EVAL_ID_RE = re.compile(r"^PTEVAL-[0-9]{4,}$")
ROOT = Path(__file__).resolve().parents[2]


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _as_int(value: Any, field: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkbenchError("CONFIG_INVALID", f"{field} 必須是整數")
    number = int(value)
    if float(value) != float(number) or number < minimum or number > maximum:
        raise WorkbenchError("CONFIG_INVALID", f"{field} 必須介於 {minimum}–{maximum}")
    return number


def _as_float(value: Any, field: str, minimum: float, maximum: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkbenchError("CONFIG_INVALID", f"{field} 必須是數值")
    number = float(value)
    if not (minimum <= number <= maximum):
        raise WorkbenchError("CONFIG_INVALID", f"{field} 必須介於 {minimum}–{maximum}")
    return number


def _clean_str(value: Any, field: str, *, required: bool = True, max_length: int = 4096) -> str | None:
    if value is None:
        if required:
            raise WorkbenchError("VALIDATION_ERROR", f"缺少 {field}")
        return None
    if not isinstance(value, str):
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須是字串")
    trimmed = value.strip()
    if required and trimmed == "":
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 不可為空")
    if len(trimmed) > max_length:
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 過長")
    return trimmed


def normalize_config(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise WorkbenchError("CONFIG_INVALID", "config 必須是物件")
    dataset_id = _clean_str(raw.get("datasetId"), "datasetId", max_length=128)
    version = _clean_str(raw.get("version"), "version", max_length=128)
    if not safe_segment(str(dataset_id)) or not safe_segment(str(version)):
        raise WorkbenchError("CONFIG_INVALID", "datasetId 或 version 格式無效")
    return {
        "datasetId": str(dataset_id),
        "version": str(version),
        "epochs": _as_int(raw.get("epochs", 2), "epochs", 1, 50),
        "batchSize": _as_int(raw.get("batchSize", 16), "batchSize", 1, 512),
        "learningRate": _as_float(raw.get("learningRate", 0.001), "learningRate", 1e-6, 1.0),
        "seed": _as_int(raw.get("seed", 42), "seed", 0, 2147483647),
        "maxFilesPerSubject": _as_int(raw.get("maxFilesPerSubject", 6), "maxFilesPerSubject", 1, 64),
        "maxEpochsPerRecording": _as_int(raw.get("maxEpochsPerRecording", 8), "maxEpochsPerRecording", 1, 512),
        "f1": _as_int(raw.get("f1", 8), "f1", 1, 128),
        "d": _as_int(raw.get("d", 2), "d", 1, 8),
        "f2": _as_int(raw.get("f2", 16), "f2", 1, 256),
        "kernelLength": _as_int(raw.get("kernelLength", 64), "kernelLength", 3, 513),
        "dropout": _as_float(raw.get("dropout", 0.25), "dropout", 0.0, 0.95),
    }


class WorkbenchManager:
    def __init__(
        self,
        *,
        data_root: Path | str,
        workspace_root: Path | str | None = None,
        models_root: Path | str | None = None,
        synchronous: bool | None = None,
    ) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.workspace_root = Path(workspace_root or os.environ.get("MIA_WORKSPACE_ROOT") or ROOT).expanduser().resolve()
        configured_models = os.environ.get("MIA_PYTORCH_MODELS_ROOT", "").strip()
        if models_root is not None:
            self.models_root = Path(models_root).expanduser().resolve()
        elif configured_models:
            self.models_root = Path(configured_models).expanduser().resolve()
        else:
            self.models_root = self.workspace_root / "models"
        self.store_dir = self.data_root / "pytorch-workbench"
        self.jobs_dir = self.store_dir / "jobs"
        self.state_path = self.store_dir / "state.json"
        self.synchronous = (
            synchronous
            if synchronous is not None
            else os.environ.get("MIA_PYTORCH_WORKBENCH_SYNC", "").strip().lower() in {"1", "true", "yes"}
        )
        try:
            self.timeout_seconds = max(5, int(os.environ.get("MIA_PYTORCH_WORKBENCH_TIMEOUT_SECONDS", "300")))
        except ValueError:
            self.timeout_seconds = 300
        self._eval_timeout_seconds = max(5, int(os.environ.get("MIA_PYTORCH_EVAL_TIMEOUT_SECONDS", "180")))
        self._lock = threading.RLock()
        self._state = self._load_state()

    # -- persistence ----------------------------------------------------
    def _load_state(self) -> dict[str, Any]:
        if self.state_path.is_file():
            try:
                payload = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(payload, dict) and isinstance(payload.get("jobs"), list) and isinstance(payload.get("evaluations"), list):
                    payload.setdefault("nextJob", len(payload["jobs"]) + 1)
                    payload.setdefault("nextEval", len(payload["evaluations"]) + 1)
                    return payload
            except (OSError, json.JSONDecodeError):
                pass
        return {"schemaVersion": 1, "nextJob": 1, "nextEval": 1, "jobs": [], "evaluations": []}

    def _persist_locked(self) -> None:
        self.store_dir.mkdir(parents=True, exist_ok=True)
        _atomic_write(self.state_path, json.dumps(self._state, ensure_ascii=False, indent=2) + "\n")

    def _reload_locked(self) -> None:
        disk = self._load_state()
        # Merge conservatively: processes sharing the same store reload before mutations.
        self._state = disk

    def _next_job_id_locked(self) -> str:
        while True:
            number = int(self._state.get("nextJob", 1))
            self._state["nextJob"] = number + 1
            candidate = f"PTJOB-{number:04d}"
            if not any(job.get("id") == candidate for job in self._state["jobs"]):
                return candidate

    def _next_eval_id_locked(self) -> str:
        while True:
            number = int(self._state.get("nextEval", 1))
            self._state["nextEval"] = number + 1
            candidate = f"PTEVAL-{number:04d}"
            if not any(item.get("id") == candidate for item in self._state["evaluations"]):
                return candidate

    def _find_job_locked(self, job_id: str) -> dict[str, Any] | None:
        return next((job for job in self._state["jobs"] if job.get("id") == job_id), None)

    # -- queries --------------------------------------------------------
    def discover_datasets(self) -> list[dict[str, Any]]:
        return discover_datasets(self.data_root)

    def _dataset_entry(self, dataset_id: str, version: str) -> dict[str, Any]:
        for item in self.discover_datasets():
            if item["id"] == dataset_id and item["version"] == version:
                return item
        raise WorkbenchError("DATASET_NOT_FOUND", f"找不到後端 EEG 資料集：{dataset_id}@{version}", 404)

    def list_jobs(self) -> list[dict[str, Any]]:
        with self._lock:
            self._reload_locked()
            return sorted((dict(job) for job in self._state["jobs"]), key=lambda job: job.get("createdAt") or "", reverse=True)

    def get_job(self, job_id: str) -> dict[str, Any]:
        if not JOB_ID_RE.match(job_id):
            raise WorkbenchError("INVALID_JOB_ID", "無效的訓練工作 id", 400)
        with self._lock:
            self._reload_locked()
            job = self._find_job_locked(job_id)
            if job is None:
                raise WorkbenchError("JOB_NOT_FOUND", f"找不到訓練工作：{job_id}", 404)
            return dict(job)

    def list_evaluations(self) -> list[dict[str, Any]]:
        with self._lock:
            self._reload_locked()
            return sorted((dict(item) for item in self._state["evaluations"]), key=lambda item: item.get("createdAt") or "", reverse=True)

    def comparison_report(self) -> dict[str, Any]:
        with self._lock:
            self._reload_locked()
            reports = [dict(item) for item in self._state["evaluations"]]
        report = compare_evaluations(reports)
        report["generatedAt"] = _now()
        return report

    def context(self) -> dict[str, Any]:
        return {
            "generatedAt": _now(),
            "datasets": self.discover_datasets(),
            "jobs": self.list_jobs(),
            "evaluations": self.list_evaluations(),
            "comparison": self.comparison_report(),
        }

    # -- training -------------------------------------------------------
    def _model_metadata(self, model_id: str) -> tuple[str, str | None]:
        try:
            from backend.pytorch_models.registry import get_model

            model = get_model(model_id, self.workspace_root, self.models_root)
            if model:
                return str(model["name"]), model.get("entryClass")
        except Exception:
            pass
        return model_id, None

    def submit_training(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件")
        model_id = _clean_str(payload.get("modelId"), "modelId", max_length=128)
        assert model_id is not None
        if not safe_segment(model_id):
            raise WorkbenchError("INVALID_MODEL_ID", "不合法的模型 id")
        version = _clean_str(payload.get("version", "0.1.0"), "version", max_length=64)
        assert version is not None
        source = payload.get("source")
        if not isinstance(source, str) or source.strip() == "":
            raise WorkbenchError("SOURCE_REQUIRED", "需要模型原始碼才能交付後端訓練")
        entry_class = payload.get("entryClass")
        if entry_class is not None and not isinstance(entry_class, str):
            raise WorkbenchError("VALIDATION_ERROR", "entryClass 必須是字串")
        notes = _clean_str(payload.get("notes"), "notes", required=False, max_length=2000)
        config = normalize_config(payload.get("config"))
        dataset = self._dataset_entry(config["datasetId"], config["version"])
        split = compute_split(list(dataset["subjects"]))
        if len(split["train"]) == 0 or len(split["validation"]) == 0 or set(split["train"]) & set(split["validation"]):
            raise WorkbenchError("DATASET_SPLIT_INVALID", "訓練需要至少 3 位受試者，才能切出互不重疊的 train／validation／test 受試者")
        if not split["test"]:
            raise WorkbenchError("DATASET_SPLIT_INVALID", "資料集需要保留 test 受試者供後續驗收")
        info = validate_model_source(source, entry_class=entry_class or None)
        model_name, manifest_entry = self._model_metadata(model_id)
        resolved_entry = info.entry_class or manifest_entry
        created_at = _now()
        with self._lock:
            self._reload_locked()
            job_id = self._next_job_id_locked()
            job_dir = self.jobs_dir / job_id
            job_dir.mkdir(parents=True, exist_ok=True)
            _atomic_write(job_dir / "source.py", source)
            job: dict[str, Any] = {
                "id": job_id,
                "modelId": model_id,
                "modelName": model_name,
                "version": version,
                "status": "queued",
                "sourceSha256": info.sha256,
                "entryClass": resolved_entry,
                "config": config,
                "notes": notes,
                "createdAt": created_at,
                "startedAt": None,
                "finishedAt": None,
                "metrics": [],
                "error": None,
                "checkpointSha256": None,
                "split": {
                    "trainSubjects": split["train"],
                    "validationSubjects": split["validation"],
                    "testSubjects": split["test"],
                },
                "environment": {},
            }
            self._state["jobs"].append(job)
            self._persist_locked()
            snapshot = dict(job)
        if self.synchronous:
            self._execute_job(job_id)
            return self.get_job(job_id)
        thread = threading.Thread(target=self._run_job_thread, args=(job_id,), daemon=True, name=f"pytorch-{job_id}")
        thread.start()
        return snapshot

    def _run_job_thread(self, job_id: str) -> None:
        try:
            self._execute_job(job_id)
        except Exception:
            # _execute_job already records failures; this is a final safety net.
            self._finish_job(job_id, failure="背景訓練工作發生未預期錯誤")

    def _minimal_env(self) -> dict[str, str]:
        env: dict[str, str] = {}
        for key in ("PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SYSTEMROOT"):
            value = os.environ.get(key)
            if value:
                env[key] = value
        env["PYTHONPATH"] = str(self.workspace_root)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env["OMP_NUM_THREADS"] = os.environ.get("OMP_NUM_THREADS", "2")
        env["MKL_NUM_THREADS"] = os.environ.get("MKL_NUM_THREADS", "2")
        device = os.environ.get("MIA_PYTORCH_WORKBENCH_DEVICE", "cpu").strip().lower()
        if device in {"cpu", "cuda"}:
            env["MIA_PYTORCH_WORKBENCH_DEVICE"] = device
        return env

    def _run_worker(self, spec: dict[str, Any], spec_path: Path, timeout: int) -> tuple[dict[str, Any] | None, str | None]:
        _atomic_write(spec_path, json.dumps(spec, ensure_ascii=False, indent=2) + "\n")
        cmd = [sys.executable, "-m", "backend.pytorch_workbench.worker", "--spec", str(spec_path)]
        try:
            completed = subprocess.run(
                cmd,
                cwd=str(self.workspace_root),
                env=self._minimal_env(),
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return None, f"工作者執行逾時（超過 {timeout} 秒）"
        except OSError as exc:
            return None, f"無法啟動訓練工作者：{exc}"
        result_path = Path(spec["result_path"])
        if result_path.is_file():
            try:
                payload = json.loads(result_path.read_text(encoding="utf-8"))
                if isinstance(payload, dict):
                    if not payload.get("ok") and payload.get("error"):
                        return payload, str(payload["error"])
                    return payload, None
            except (OSError, json.JSONDecodeError):
                pass
        stderr = (completed.stderr or "").strip().splitlines()
        tail = stderr[-1] if stderr else f"worker exit code {completed.returncode}"
        return None, f"工作者未產生有效結果：{tail[:300]}"

    def _finish_job(self, job_id: str, *, failure: str | None = None, result: dict[str, Any] | None = None) -> None:
        with self._lock:
            self._reload_locked()
            job = self._find_job_locked(job_id)
            if job is None:
                return
            job["finishedAt"] = _now()
            if failure or not result or result.get("status") != "completed":
                job["status"] = "failed"
                job["error"] = failure or (result or {}).get("error") or "後端訓練失敗"
            else:
                job["status"] = "completed"
                job["error"] = None
                job["metrics"] = result.get("metrics", [])
                job["checkpointSha256"] = result.get("checkpointSha256")
                job["entryClass"] = result.get("entryClass") or job.get("entryClass")
                job["environment"] = result.get("environment", {})
                if isinstance(result.get("dataset"), dict):
                    job["split"] = {
                        "trainSubjects": result["dataset"].get("trainSubjects", job["split"]["trainSubjects"]),
                        "validationSubjects": result["dataset"].get("validationSubjects", job["split"]["validationSubjects"]),
                        "testSubjects": result["dataset"].get("testSubjects", job["split"]["testSubjects"]),
                    }
            self._persist_locked()

    def _execute_job(self, job_id: str) -> None:
        with self._lock:
            self._reload_locked()
            job = self._find_job_locked(job_id)
            if job is None:
                return
            job["status"] = "running"
            job["startedAt"] = _now()
            job["error"] = None
            self._persist_locked()
            job_snapshot = dict(job)
        job_dir = self.jobs_dir / job_id
        source_path = job_dir / "source.py"
        if not source_path.is_file():
            source_path = job_dir / "source_snapshot.py"
        # source.py is always written at submission; keep fallback readable for legacy jobs.
        if not source_path.is_file():
            self._finish_job(job_id, failure="找不到已保存的模型原始碼快照")
            return
        config = dict(job_snapshot["config"])
        spec = {
            "mode": "train",
            "work_dir": str(job_dir),
            "result_path": str(job_dir / "result.json"),
            "source_path": str(source_path),
            "output_dir": str(job_dir),
            "entry_class": job_snapshot.get("entryClass"),
            "data_root": str(self.data_root),
            "config": config,
            "split": {
                "train": job_snapshot["split"]["trainSubjects"],
                "validation": job_snapshot["split"]["validationSubjects"],
                "test": job_snapshot["split"]["testSubjects"],
            },
        }
        result, failure = self._run_worker(spec, job_dir / "spec.json", self.timeout_seconds)
        if failure is None and (not result or result.get("status") != "completed"):
            failure = (result or {}).get("error") or "後端訓練未完成"
        self._finish_job(job_id, failure=failure, result=result)

    # -- acceptance evaluation -----------------------------------------
    def evaluate(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件")
        job_id = _clean_str(payload.get("jobId"), "jobId", max_length=64)
        dataset_id = _clean_str(payload.get("datasetId"), "datasetId", max_length=128)
        version = _clean_str(payload.get("version"), "version", max_length=128)
        assert job_id is not None and dataset_id is not None and version is not None
        if not safe_segment(dataset_id) or not safe_segment(version):
            raise WorkbenchError("VALIDATION_ERROR", "資料集 id 或版本格式無效")
        notes = _clean_str(payload.get("notes"), "notes", required=False, max_length=2000)
        max_epochs_raw = payload.get("maxEpochsPerRecording")
        max_epochs = _as_int(max_epochs_raw, "maxEpochsPerRecording", 1, 512) if max_epochs_raw is not None else None
        job = self.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能驗收已完成的訓練工作", 409)
        job_dir = self.jobs_dir / job_id
        if not (job_dir / "source.py").is_file() or not (job_dir / "checkpoint.pt").is_file() or not (job_dir / "model_meta.json").is_file():
            raise WorkbenchError("CHECKPOINT_NOT_FOUND", "找不到此訓練工作的模型快照、checkpoint 或 metadata", 404)
        dataset = self._dataset_entry(dataset_id, version)
        split = compute_split(list(dataset["subjects"]))
        test_subjects = list(split["test"])
        if not test_subjects:
            raise WorkbenchError("DATASET_SPLIT_INVALID", "資料集沒有保留的 test 受試者可供驗收", 422)
        if dataset_id == job["config"]["datasetId"] and version == job["config"]["version"]:
            overlap = set(test_subjects) & set(job.get("split", {}).get("trainSubjects", []))
            if overlap:
                raise WorkbenchError("DATASET_SPLIT_INVALID", "驗收 test 受試者與訓練受試者重疊", 409)
        started_at = _now()
        with self._lock:
            self._reload_locked()
            eval_id = self._next_eval_id_locked()
            # Reserve the evaluation ID durably so concurrent acceptance calls
            # cannot allocate the same number while workers are running.
            self._persist_locked()
            completed = [dict(item) for item in self._state["evaluations"] if item.get("status") == "completed"]
            previous = max(completed, key=lambda item: item.get("createdAt") or "", default=None)
            best_before = max(completed, key=lambda item: float(item.get("balancedAccuracy") or 0.0), default=None)
        spec = {
            "mode": "evaluate",
            "work_dir": str(job_dir),
            "result_path": str(job_dir / f"eval-{eval_id}.json"),
            "job_dir": str(job_dir),
            "data_root": str(self.data_root),
            "dataset_id": dataset_id,
            "dataset_version": version,
            "test_subjects": test_subjects,
            "max_files_per_subject": int(job["config"].get("maxFilesPerSubject", 6)),
            "max_epochs_per_recording": max_epochs or int(job["config"].get("maxEpochsPerRecording", 8)),
        }
        result, failure = self._run_worker(spec, job_dir / f"eval-{eval_id}-spec.json", self._eval_timeout_seconds)
        base: dict[str, Any] = {
            "id": eval_id,
            "jobId": job_id,
            "modelId": job["modelId"],
            "modelName": job["modelName"],
            "version": job["version"],
            "sourceSha256": job["sourceSha256"],
            "datasetId": dataset_id,
            "datasetVersion": version,
            "split": "test",
            "subjects": test_subjects,
            "fileCount": len(test_subjects),
            "epochCount": 0,
            "status": "failed",
            "metrics": [],
            "accuracy": 0.0,
            "balancedAccuracy": 0.0,
            "macroF1": 0.0,
            "cohenKappa": 0.0,
            "confusionMatrix": {"labels": [], "matrix": []},
            "perClass": [],
            "config": dict(job["config"]),
            "environment": {},
            "createdAt": started_at,
            "finishedAt": _now(),
            "durationMs": 0.0,
            "error": None,
            "insights": [],
            "comparedToEvaluationId": previous.get("id") if previous else None,
            "deltaBalancedAccuracy": None,
            "isBest": False,
            "checkpointSha256": job.get("checkpointSha256"),
            "notes": notes,
        }
        if failure or not result or result.get("status") != "completed":
            base["error"] = failure or (result or {}).get("error") or "模型驗收失敗"
        else:
            base.update(
                {
                    "status": "completed",
                    "subjects": result.get("subjects", test_subjects),
                    "fileCount": result.get("fileCount", 0),
                    "epochCount": result.get("epochCount", 0),
                    "metrics": result.get("metrics", []),
                    "accuracy": result.get("accuracy", 0.0),
                    "balancedAccuracy": result.get("balancedAccuracy", 0.0),
                    "macroF1": result.get("macroF1", 0.0),
                    "cohenKappa": result.get("cohenKappa", 0.0),
                    "confusionMatrix": result.get("confusionMatrix", {"labels": [], "matrix": []}),
                    "perClass": result.get("perClass", []),
                    "environment": result.get("environment", {}),
                    "finishedAt": result.get("finishedAt") or _now(),
                    "durationMs": result.get("durationMs", 0.0),
                    "error": None,
                }
            )
            base["deltaBalancedAccuracy"] = (
                round(float(base["balancedAccuracy"]) - float(previous.get("balancedAccuracy") or 0.0), 6) if previous else None
            )
            base["isBest"] = best_before is None or float(base["balancedAccuracy"]) > float(best_before.get("balancedAccuracy") or 0.0)
            base["insights"] = evaluation_insights(base, previous, best_before)
            base["warnings"] = result.get("warnings", [])
        with self._lock:
            self._reload_locked()
            self._state["evaluations"].append(base)
            self._persist_locked()
        return dict(base)
