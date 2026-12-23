"""Persistent training/acceptance manager for the PyTorch workbench.

Jobs and evaluation reports live below ``<MIA_DATA_ROOT>/pytorch-workbench``:
state.json is written atomically with a lock, while per-job source snapshots,
checkpoints, model metadata and worker result files stay in ``jobs/<id>/``.
Subprocess workers receive a minimal environment (no API token) and a timeout.
"""

from __future__ import annotations

import base64
import copy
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
from .experiments import (
    DEFAULT_SEEDS,
    MAX_TRIALS,
    build_trial,
    normalize_ablation_channels,
    normalize_experiment_kind,
    normalize_folds,
    normalize_seeds,
    normalize_sweep,
    split_subjects_kfold,
    summarize_experiment,
)
from .metrics import compare_evaluations, evaluation_insights
from .validation import validate_model_source

JOB_ID_RE = re.compile(r"^PTJOB-[0-9]{4,}$")
EVAL_ID_RE = re.compile(r"^PTEVAL-[0-9]{4,}$")
EXPERIMENT_ID_RE = re.compile(r"^PTEXP-[0-9]{4,}$")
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


def _as_bool(value: Any, field: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    raise WorkbenchError("CONFIG_INVALID", f"{field} 必須是布林值")


def _as_choice(value: Any, field: str, choices: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value.strip().lower() not in choices:
        raise WorkbenchError("CONFIG_INVALID", f"{field} 必須是 {'、'.join(choices)}")
    return value.strip().lower()


ADVANCED_TRAINING_DEFAULTS: dict[str, Any] = {
    "lrScheduler": "none",
    "lrSchedulerStepSize": 5,
    "lrSchedulerGamma": 0.5,
    "earlyStoppingPatience": 0,
    "earlyStoppingMinDelta": 0.0,
    "classWeight": "none",
    "amp": False,
    "gradientAccumulationSteps": 1,
    "gradientClipNorm": 0.0,
    "torchCompile": False,
}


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
        "epochs": _as_int(raw.get("epochs", 30), "epochs", 1, 50),
        "batchSize": _as_int(raw.get("batchSize", 32), "batchSize", 1, 512),
        "learningRate": _as_float(raw.get("learningRate", 0.001), "learningRate", 1e-6, 1.0),
        "seed": _as_int(raw.get("seed", 42), "seed", 0, 2147483647),
        "maxFilesPerSubject": _as_int(raw.get("maxFilesPerSubject", 6), "maxFilesPerSubject", 1, 64),
        "maxEpochsPerRecording": _as_int(raw.get("maxEpochsPerRecording", 8), "maxEpochsPerRecording", 1, 512),
        "f1": _as_int(raw.get("f1", 8), "f1", 1, 128),
        "d": _as_int(raw.get("d", 2), "d", 1, 8),
        "f2": _as_int(raw.get("f2", 16), "f2", 1, 256),
        "kernelLength": _as_int(raw.get("kernelLength", 64), "kernelLength", 3, 513),
        "dropout": _as_float(raw.get("dropout", 0.5), "dropout", 0.0, 0.95),
        "lrScheduler": _as_choice(raw.get("lrScheduler", "none"), "lrScheduler", ("none", "step", "cosine", "plateau")),
        "lrSchedulerStepSize": _as_int(raw.get("lrSchedulerStepSize", 5), "lrSchedulerStepSize", 1, 50),
        "lrSchedulerGamma": _as_float(raw.get("lrSchedulerGamma", 0.5), "lrSchedulerGamma", 0.01, 0.99),
        "earlyStoppingPatience": _as_int(raw.get("earlyStoppingPatience", 0), "earlyStoppingPatience", 0, 20),
        "earlyStoppingMinDelta": _as_float(raw.get("earlyStoppingMinDelta", 0.0), "earlyStoppingMinDelta", 0.0, 0.5),
        "classWeight": _as_choice(raw.get("classWeight", "none"), "classWeight", ("none", "balanced")),
        "amp": _as_bool(raw.get("amp", False), "amp"),
        "gradientAccumulationSteps": _as_int(raw.get("gradientAccumulationSteps", 1), "gradientAccumulationSteps", 1, 16),
        "gradientClipNorm": _as_float(raw.get("gradientClipNorm", 0.0), "gradientClipNorm", 0.0, 100.0),
        "torchCompile": _as_bool(raw.get("torchCompile", False), "torchCompile"),
        "filterMode": _as_choice(raw.get("filterMode", "zero_phase"), "filterMode", ("zero_phase", "causal")),
        "referenceType": _as_choice(raw.get("referenceType", "none"), "referenceType", ("none", "average_reference")),
        "eaEnabled": _as_bool(raw.get("eaEnabled", False), "eaEnabled"),
        "rejectIqrOutliers": _as_bool(raw.get("rejectIqrOutliers", False), "rejectIqrOutliers"),
        "iqrK": _as_float(raw.get("iqrK", 3.0), "iqrK", 0.1, 20.0),
        "optimizerType": _as_choice(raw.get("optimizerType", "adam"), "optimizerType", ("adam", "adamw")),
        "weightDecay": _as_float(raw.get("weightDecay", 0.01), "weightDecay", 0.0, 0.1),
        "lrWarmupEpochs": _as_int(raw.get("lrWarmupEpochs", 0), "lrWarmupEpochs", 0, 10),
        "labelSmoothing": _as_float(raw.get("labelSmoothing", 0.0), "labelSmoothing", 0.0, 0.5),
        "sampler": _as_choice(raw.get("sampler", "none"), "sampler", ("none", "weighted")),
        "eegnetMaxNorm": _as_float(raw.get("eegnetMaxNorm", 0.0), "eegnetMaxNorm", 0.0, 10.0),
        "augmentTimeMaskProb": _as_float(raw.get("augmentTimeMaskProb", 0.0), "augmentTimeMaskProb", 0.0, 1.0),
        "augmentTimeMaskWidth": _as_int(raw.get("augmentTimeMaskWidth", 32), "augmentTimeMaskWidth", 1, 256),
        "augmentChannelDropoutProb": _as_float(raw.get("augmentChannelDropoutProb", 0.0), "augmentChannelDropoutProb", 0.0, 1.0),
        "augmentGaussianNoiseStd": _as_float(raw.get("augmentGaussianNoiseStd", 0.0), "augmentGaussianNoiseStd", 0.0, 1.0),
        "swaEpochs": _as_int(raw.get("swaEpochs", 0), "swaEpochs", 0, 10),
        "overfitSanityCheck": _as_bool(raw.get("overfitSanityCheck", False), "overfitSanityCheck"),
        "overfitSanitySteps": _as_int(raw.get("overfitSanitySteps", 8), "overfitSanitySteps", 1, 32),
    }


class WorkbenchManager:
    def __init__(
        self,
        *,
        data_root: Path | str,
        workspace_root: Path | str | None = None,
        models_root: Path | str | None = None,
        synchronous: bool | None = None,
        worker_runtime: str | None = None,
        worker_image_digest: str | None = None,
        docker_bin: str | None = None,
        docker_runner: Any = None,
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
        self.experiments_dir = self.store_dir / "experiments"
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
        runtime_raw = (
            worker_runtime
            if worker_runtime is not None
            else os.environ.get("MIA_PYTORCH_WORKER_RUNTIME", "local")
        )
        runtime = str(runtime_raw).strip().lower() or "local"
        if runtime not in {"local", "docker"}:
            raise WorkbenchError("CONFIG_INVALID", "MIA_PYTORCH_WORKER_RUNTIME 必須是 local 或 docker")
        self.worker_runtime = runtime
        digest_raw = (
            worker_image_digest
            if worker_image_digest is not None
            else os.environ.get("MIA_PYTORCH_WORKER_IMAGE_DIGEST", "")
        )
        self.worker_image_digest = str(digest_raw).strip()
        self.docker_bin = (
            docker_bin
            if docker_bin is not None
            else os.environ.get("MIA_PYTORCH_DOCKER_BIN", "docker").strip() or "docker"
        )
        self._docker_runner = docker_runner
        try:
            self.worker_cpu_cores = max(0.1, float(os.environ.get("MIA_PYTORCH_WORKER_CPUS", "2")))
        except ValueError:
            self.worker_cpu_cores = 2.0
        try:
            self.worker_ram_gb = max(0.5, float(os.environ.get("MIA_PYTORCH_WORKER_RAM_GB", "4")))
        except ValueError:
            self.worker_ram_gb = 4.0
        try:
            self.worker_disk_mb = max(64, int(os.environ.get("MIA_PYTORCH_WORKER_DISK_MB", "2048")))
        except ValueError:
            self.worker_disk_mb = 2048
        self.worker_device = (
            "cuda"
            if os.environ.get("MIA_PYTORCH_WORKER_GPU", "").strip().lower() in {"1", "true", "yes"}
            or os.environ.get("MIA_PYTORCH_WORKBENCH_DEVICE", "").strip().lower() == "cuda"
            else "cpu"
        )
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
                    if not isinstance(payload.get("experiments"), list):
                        payload["experiments"] = []
                    payload.setdefault("nextExperiment", len(payload["experiments"]) + 1)
                    return payload
            except (OSError, json.JSONDecodeError):
                pass
        return {
            "schemaVersion": 1,
            "nextJob": 1,
            "nextEval": 1,
            "nextExperiment": 1,
            "jobs": [],
            "evaluations": [],
            "experiments": [],
        }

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

    def _next_experiment_id_locked(self) -> str:
        while True:
            number = int(self._state.get("nextExperiment", 1))
            self._state["nextExperiment"] = number + 1
            candidate = f"PTEXP-{number:04d}"
            if not any(item.get("id") == candidate for item in self._state["experiments"]):
                return candidate

    def _find_job_locked(self, job_id: str) -> dict[str, Any] | None:
        return next((job for job in self._state["jobs"] if job.get("id") == job_id), None)

    def _find_experiment_locked(self, experiment_id: str) -> dict[str, Any] | None:
        return next(
            (item for item in self._state["experiments"] if item.get("id") == experiment_id),
            None,
        )

    # -- queries --------------------------------------------------------
    def discover_datasets(self) -> list[dict[str, Any]]:
        return discover_datasets(self.data_root)

    def _dataset_entry(self, dataset_id: str, version: str) -> dict[str, Any]:
        for item in self.discover_datasets():
            if item["id"] == dataset_id and item["version"] == version:
                return item
        raise WorkbenchError("DATASET_NOT_FOUND", f"找不到後端 EEG 資料集：{dataset_id}@{version}", 404)

    def _holdout_lock(self, dataset_id: str, version: str) -> dict[str, Any] | None:
        try:
            from .automation.provenance import HoldoutLockStore

            return HoldoutLockStore(self.data_root).get(dataset_id, version)
        except WorkbenchError:
            raise
        except Exception:
            return None

    def _latest_provenance(self, dataset_id: str, version: str) -> dict[str, Any] | None:
        try:
            from .automation.provenance import DatasetProvenanceStore

            return DatasetProvenanceStore(self.data_root).get_latest(dataset_id, version)
        except WorkbenchError:
            raise
        except Exception:
            return None

    def allocate_evaluation_id(self) -> str:
        with self._lock:
            self._reload_locked()
            eval_id = self._next_eval_id_locked()
            self._persist_locked()
            return eval_id

    def append_automation_evaluation(self, report: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(report, dict) or not isinstance(report.get("id"), str) or not EVAL_ID_RE.match(report["id"]):
            raise WorkbenchError("INVALID_EVALUATION_ID", "自動化評測報告缺少有效 id", 400)
        with self._lock:
            self._reload_locked()
            if any(item.get("id") == report["id"] for item in self._state["evaluations"]):
                raise WorkbenchError("EVALUATION_ID_CONFLICT", "驗收報告 id 已存在", 409)
            stored = copy.deepcopy(report)
            self._state["evaluations"].append(stored)
            self._persist_locked()
            return copy.deepcopy(stored)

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

    def get_evaluation(self, evaluation_id: str) -> dict[str, Any]:
        if not isinstance(evaluation_id, str) or not EVAL_ID_RE.match(evaluation_id):
            raise WorkbenchError("INVALID_EVALUATION_ID", "無效的驗收報告 id", 400)
        with self._lock:
            self._reload_locked()
            report = next((item for item in self._state["evaluations"] if item.get("id") == evaluation_id), None)
            if report is None:
                raise WorkbenchError("EVALUATION_NOT_FOUND", f"找不到驗收報告：{evaluation_id}", 404)
            return dict(report)

    def list_experiments(self) -> list[dict[str, Any]]:
        with self._lock:
            self._reload_locked()
            return sorted(
                (dict(item) for item in self._state["experiments"]),
                key=lambda item: item.get("createdAt") or "",
                reverse=True,
            )

    def get_experiment(self, experiment_id: str) -> dict[str, Any]:
        if not isinstance(experiment_id, str) or not EXPERIMENT_ID_RE.match(experiment_id):
            raise WorkbenchError("INVALID_EXPERIMENT_ID", "無效的實驗 id", 400)
        with self._lock:
            self._reload_locked()
            experiment = next(
                (item for item in self._state["experiments"] if item.get("id") == experiment_id),
                None,
            )
            if experiment is None:
                raise WorkbenchError("EXPERIMENT_NOT_FOUND", f"找不到實驗：{experiment_id}", 404)
            return dict(experiment)

    def comparison_report(self) -> dict[str, Any]:
        with self._lock:
            self._reload_locked()
            reports = [dict(item) for item in self._state["evaluations"]]
        report = compare_evaluations(reports)
        report["generatedAt"] = _now()
        return report

    def context(self) -> dict[str, Any]:
        gate_reports: list[dict[str, Any]] = []
        gate_reports_error: str | None = None
        try:
            from backend.model_trust import ModelTrustReportStore

            gate_reports = ModelTrustReportStore(self.data_root).list_reports()
        except Exception as exc:  # keep workbench context available even if a report is corrupt
            gate_reports_error = str(exc)
        artifacts: list[dict[str, Any]] = []
        artifacts_error: str | None = None
        try:
            from backend.model_trust.registry import ArtifactRegistry

            artifacts = ArtifactRegistry(self.data_root).list_artifacts()
        except Exception as exc:
            artifacts_error = str(exc)
        try:
            from backend.server.service_roles import service_status

            deployment = service_status()
        except Exception:
            deployment = {"role": "all", "availableRoles": ["all"], "roles": {"training": True, "evaluation": True}}
        deployment["artifactCount"] = len(artifacts)
        deployment["workerRuntime"] = self.worker_runtime
        automation: dict[str, Any] | None = None
        automation_error: str | None = None
        try:
            from .automation.service import AutomationService

            automation = AutomationService(self).context()
        except Exception as exc:
            automation_error = str(exc)
        return {
            "generatedAt": _now(),
            "datasets": self.discover_datasets(),
            "jobs": self.list_jobs(),
            "evaluations": self.list_evaluations(),
            "comparison": self.comparison_report(),
            "gateReports": gate_reports,
            "gateReportsError": gate_reports_error,
            "workerRuntime": self.worker_runtime,
            "workerImageDigest": self.worker_image_digest or None,
            "experiments": self.list_experiments(),
            "artifacts": artifacts,
            "artifactsError": artifacts_error,
            "serviceDeployment": deployment,
            "automation": automation,
            "automationError": automation_error,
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
        holdout_lock = self._holdout_lock(config["datasetId"], config["version"])
        provenance_snapshot = self._latest_provenance(config["datasetId"], config["version"])
        golden = list(holdout_lock["subjectIds"]) if holdout_lock else None
        split = compute_split(list(dataset["subjects"]), golden_holdout=golden)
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
                "contractStatus": "pending",
                "contractSha256": None,
                "contract_sha256": None,
                "statsSha256": None,
                "stats_sha256": None,
                "provenanceSha256": provenance_snapshot.get("manifestSha256")
                if isinstance(provenance_snapshot, dict)
                else None,
                "holdoutLockSha256": holdout_lock.get("lockSha256") if isinstance(holdout_lock, dict) else None,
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
        if self.worker_runtime == "docker":
            return self._run_docker_worker(spec, spec_path, timeout)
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
        return self._read_worker_result(spec, completed.returncode, completed.stderr)

    def _read_worker_result(
        self, spec: dict[str, Any], returncode: int | None = None, stderr: str | None = None
    ) -> tuple[dict[str, Any] | None, str | None]:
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
        lines = (stderr or "").strip().splitlines()
        tail = lines[-1] if lines else f"worker exit code {returncode}"
        return None, f"工作者未產生有效結果：{tail[:300]}"

    def _run_docker_worker(
        self, spec: dict[str, Any], spec_path: Path, timeout: int
    ) -> tuple[dict[str, Any] | None, str | None]:
        from .container import (
            PyTorchWorkerContainerSpec,
            WorkerRuntimeError,
            build_worker_docker_command,
            default_worker_user,
            map_spec_paths,
            require_image_digest,
            verify_worker_image,
        )

        runner = self._docker_runner or subprocess.run
        try:
            digest = require_image_digest(self.worker_image_digest)
            job_dir = spec_path.parent.resolve()
            data_root = Path(spec["data_root"]).resolve()
            container_spec = map_spec_paths(spec, job_dir=job_dir, data_root=data_root)
            container_spec_filename = f"{spec_path.stem}.container.json"
            container_spec_path = job_dir / container_spec_filename
            container_spec_path.write_text(
                json.dumps(container_spec, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
            container = PyTorchWorkerContainerSpec(
                image_digest=digest,
                job_dir=job_dir,
                data_root=data_root,
                timeout_seconds=max(1, int(timeout)),
                spec_filename=container_spec_filename,
                device=self.worker_device,
                cpu_cores=self.worker_cpu_cores,
                ram_gb=self.worker_ram_gb,
                disk_limit_mb=self.worker_disk_mb,
                user=default_worker_user(),
                container_name=f"mia-pytorch-{uuid.uuid4().hex[:12]}",
            )
            verify_worker_image(digest, docker_bin=self.docker_bin, runner=runner)
            command = build_worker_docker_command(container, docker_bin=self.docker_bin)
            try:
                completed = runner(
                    command,
                    capture_output=True,
                    text=True,
                    timeout=int(timeout),
                    check=False,
                )
            except subprocess.TimeoutExpired:
                self._cleanup_container(container.container_name, runner)
                return None, f"工作者執行逾時（超過 {timeout} 秒）"
            except OSError as exc:
                return None, f"無法啟動容器工作者：{exc}"
            if completed.returncode != 0:
                self._cleanup_container(container.container_name, runner)
            return self._read_worker_result(spec, completed.returncode, completed.stderr)
        except WorkerRuntimeError as exc:
            return {
                "ok": False,
                "status": "failed",
                "code": exc.code,
                "error": exc.message,
            }, exc.message
        except (OSError, ValueError) as exc:
            return None, f"容器工作者設定失敗：{exc}"

    def _cleanup_container(self, name: str | None, runner: Any) -> None:
        if not name:
            return
        try:
            runner(
                [self.docker_bin, "rm", "-f", name],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass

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
                job["contractStatus"] = result.get("contractStatus") or "contract_bound"
                job["contractSha256"] = result.get("contractSha256")
                job["contract_sha256"] = result.get("contract_sha256")
                job["statsSha256"] = result.get("statsSha256")
                job["stats_sha256"] = result.get("stats_sha256")
                for key in (
                    "effectiveTrainingOptions",
                    "trainingOptions",
                    "resumedFrom",
                    "resumeStateSaved",
                    "trainingHistoryCount",
                    "dataQuality",
                ):
                    if key in result:
                        job[key] = result[key]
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
        if job_snapshot.get("resumedFromJobId"):
            resume_dir = self.jobs_dir / str(job_snapshot["resumedFromJobId"])
            if not (resume_dir / "resume_state.pt").is_file():
                self._finish_job(job_id, failure="找不到可續訓的 resume_state.pt")
                return
            spec["resume_from"] = str(resume_dir / "resume_state.pt")
            spec["resume_from_job_id"] = str(job_snapshot["resumedFromJobId"])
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
        holdout_lock = self._holdout_lock(dataset_id, version)
        split = compute_split(
            list(dataset["subjects"]),
            golden_holdout=list(holdout_lock["subjectIds"]) if holdout_lock else None,
        )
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
            "expected_contract_sha256": job.get("contractSha256") or job.get("contract_sha256"),
        }
        result, failure = self._run_worker(spec, job_dir / f"eval-{eval_id}-spec.json", self._eval_timeout_seconds)
        if (
            failure
            and isinstance(result, dict)
            and result.get("code")
            in {
                "CONTRACT_MISMATCH",
                "STATS_HASH_MISMATCH",
                "MODEL_INPUT_MISMATCH",
                "CONTRACT_BINDING_INVALID",
                "LEGACY_METADATA_MIXED",
                "CONTRACT_MISSING",
            }
        ):
            raise WorkbenchError(str(result["code"]), str(result.get("error") or failure), 409)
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
            "contractStatus": None,
            "contractSha256": None,
            "contract_sha256": None,
            "statsSha256": None,
            "stats_sha256": None,
            "a1Eligible": False,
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
                    "confusionMatrixNormalized": result.get("confusionMatrixNormalized"),
                    "calibration": result.get("calibration"),
                    "roc": result.get("roc"),
                    "perClass": result.get("perClass", []),
                    "environment": result.get("environment", {}),
                    "finishedAt": result.get("finishedAt") or _now(),
                    "durationMs": result.get("durationMs", 0.0),
                    "error": None,
                    "contractStatus": result.get("contractStatus"),
                    "contractSha256": result.get("contractSha256"),
                    "contract_sha256": result.get("contract_sha256"),
                    "statsSha256": result.get("statsSha256"),
                    "stats_sha256": result.get("stats_sha256"),
                    "a1Eligible": bool(result.get("a1Eligible")),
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

    # -- advanced training / runtime operations --------------------------
    def _audit(self, event: str, **fields: Any) -> None:
        try:
            from backend.model_trust.governance import ModelTrustAudit

            ModelTrustAudit(self.data_root / "audit").record(event, **fields)
        except Exception:
            pass

    def _run_job_worker(self, job: dict[str, Any], mode: str, fields: dict[str, Any], *, timeout: int, result_filename: str) -> dict[str, Any]:
        job_id = str(job["id"])
        job_dir = self.jobs_dir / job_id
        spec: dict[str, Any] = {
            "mode": mode,
            "work_dir": str(job_dir),
            "job_dir": str(job_dir),
            "result_path": str(job_dir / result_filename),
            "data_root": str(self.data_root),
            "job_id": job_id,
            **fields,
        }
        result, failure = self._run_worker(spec, job_dir / f"spec-{mode}.json", timeout)
        if failure or not result or result.get("status") != "completed":
            code = str((result or {}).get("code") or "WORKER_FAILED")
            message = failure or str((result or {}).get("error") or f"{mode} 執行失敗")
            raise WorkbenchError(code, message, 409 if code in {"CONTRACT_MISMATCH", "PARITY_TOLERANCE_EXCEEDED", "CONTRACT_MISSING"} else 400)
        return result

    def resume_training(self, job_id: str) -> dict[str, Any]:
        if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
            raise WorkbenchError("INVALID_JOB_ID", "無效的訓練工作 id", 400)
        original = self.get_job(job_id)
        if original.get("status") not in {"completed", "failed"}:
            raise WorkbenchError("JOB_NOT_RESUMABLE", "只有已完成或失敗的訓練工作可從 checkpoint 續訓", 409)
        original_dir = self.jobs_dir / job_id
        if not (original_dir / "resume_state.pt").is_file():
            raise WorkbenchError("RESUME_STATE_MISSING", "找不到可用於續訓的 resume_state.pt", 404)
        source_candidates = [original_dir / "source.py", original_dir / "source_snapshot.py"]
        source_file = next((path for path in source_candidates if path.is_file()), None)
        if source_file is None:
            raise WorkbenchError("SOURCE_SNAPSHOT_MISSING", "找不到訓練工作的模型原始碼快照", 404)
        source_text = source_file.read_text(encoding="utf-8")
        config = normalize_config(original.get("config"))
        if not original.get("split"):
            raise WorkbenchError("DATASET_SPLIT_INVALID", "原始訓練工作缺少可重用的受試者切分", 409)
        created_at = _now()
        with self._lock:
            self._reload_locked()
            new_id = self._next_job_id_locked()
            new_dir = self.jobs_dir / new_id
            new_dir.mkdir(parents=True, exist_ok=True)
            _atomic_write(new_dir / "source.py", source_text)
            job = {
                "id": new_id,
                "modelId": original.get("modelId"),
                "modelName": original.get("modelName"),
                "version": original.get("version"),
                "status": "queued",
                "sourceSha256": original.get("sourceSha256"),
                "entryClass": original.get("entryClass"),
                "config": config,
                "notes": original.get("notes"),
                "createdAt": created_at,
                "startedAt": None,
                "finishedAt": None,
                "metrics": [],
                "error": None,
                "checkpointSha256": None,
                "split": copy.deepcopy(original.get("split")),
                "environment": {},
                "contractStatus": "pending",
                "contractSha256": None,
                "contract_sha256": None,
                "statsSha256": None,
                "stats_sha256": None,
                "resumedFromJobId": job_id,
            }
            self._state["jobs"].append(job)
            self._persist_locked()
            snapshot = dict(job)
        self._audit(
            "pytorch_training_resumed",
            training_job_id=new_id,
            model_id=str(original.get("modelId") or ""),
            version=str(original.get("version") or ""),
            source_sha256=original.get("sourceSha256"),
            checkpoint_sha256=original.get("checkpointSha256"),
            status="queued",
            reason=f"resume from {job_id}",
        )
        if self.synchronous:
            self._execute_job(new_id)
            return self.get_job(new_id)
        thread = threading.Thread(target=self._run_job_thread, args=(new_id,), daemon=True, name=f"pytorch-{new_id}")
        thread.start()
        return snapshot

    def export_model(self, job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise WorkbenchError("VALIDATION_ERROR", "匯出參數必須是物件", 400)
        job = self.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能匯出已完成的訓練工作", 409)
        fmt = str(payload.get("format") or "").strip().lower()
        if fmt not in {"onnx", "torchscript"}:
            raise WorkbenchError("EXPORT_FORMAT_INVALID", "format 必須是 onnx 或 torchscript", 400)
        atol_raw = payload.get("atol", 1e-4)
        if isinstance(atol_raw, bool) or not isinstance(atol_raw, (int, float)):
            raise WorkbenchError("INVALID_EXPORT_PARAMS", "atol 必須是數值", 400)
        atol = float(atol_raw)
        if not (0.0 < atol <= 1.0):
            raise WorkbenchError("INVALID_EXPORT_PARAMS", "atol 必須介於 0 與 1 之間", 400)
        job_dir = self.jobs_dir / job_id
        output_dir = job_dir / "exports"
        output_dir.mkdir(parents=True, exist_ok=True)
        result = self._run_job_worker(
            job,
            "export",
            {"format": fmt, "atol": atol, "output_dir": str(output_dir)},
            timeout=min(self._eval_timeout_seconds, 180),
            result_filename=f"export-{fmt}.json",
        )
        report = {
            **result,
            "jobId": job_id,
            "modelId": job.get("modelId"),
            "modelName": job.get("modelName"),
            "version": job.get("version"),
            "exportedAt": _now(),
        }
        try:
            from backend.model_trust.registry import ArtifactRegistry

            record = ArtifactRegistry(self.data_root).register(
                {
                    "sha256": report.get("sha256"),
                    "format": fmt,
                    "sizeBytes": int(report.get("sizeBytes") or 0),
                    "artifactId": None,
                    "jobId": job_id,
                    "modelId": job.get("modelId"),
                    "version": job.get("version"),
                    "contractSha256": report.get("contractSha256"),
                    "checkpointSha256": report.get("checkpointSha256"),
                    "registeredBy": "pytorch-workbench",
                    "artifactType": "model_artifact",
                    "note": f"{fmt} export for {job_id}",
                }
            )
            report["artifactId"] = record.get("artifact_id")
            report["artifactRecordSha256"] = record.get("record_sha256")
        except Exception as exc:
            # Export succeeded; registry registration errors are surfaced but do
            # not silently claim registration success.
            report["artifactRegistryError"] = str(exc)
        with self._lock:
            self._reload_locked()
            current = self._find_job_locked(job_id)
            if current is not None:
                history = list(current.get("exports") or [])
                history.append(report)
                current["exports"] = history[-20:]
                self._persist_locked()
        self._audit(
            "pytorch_model_exported",
            training_job_id=job_id,
            model_id=str(job.get("modelId") or ""),
            version=str(job.get("version") or ""),
            checkpoint_sha256=job.get("checkpointSha256"),
            contract_sha256=job.get("contractSha256") or job.get("contract_sha256"),
            source_sha256=job.get("sourceSha256"),
            artifact_format=fmt,
            artifact_sha256=report.get("sha256"),
            artifact_size_bytes=report.get("sizeBytes"),
            status="completed",
        )
        return report

    def get_inference_bundle(self, job_id: str) -> dict[str, Any]:
        job = self.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能使用已完成訓練工作的模型匯出", 409)
        exports = [item for item in (job.get("exports") or []) if isinstance(item, dict) and item.get("format") == "onnx"]
        if not exports:
            raise WorkbenchError("EXPORT_NOT_FOUND", "尚未匯出 ONNX；請先執行 ONNX 匯出與一致性測試", 404)
        latest = exports[-1]
        job_dir = self.jobs_dir / job_id
        relative = latest.get("relativePath") or latest.get("filename") or "model.onnx"
        if not isinstance(relative, str) or relative.startswith("/") or ".." in Path(relative).parts:
            raise WorkbenchError("EXPORT_NOT_FOUND", "ONNX 匯出路徑無效", 409)
        path = job_dir / relative
        if path.is_symlink() or not path.is_file():
            raise WorkbenchError("EXPORT_NOT_FOUND", "找不到 ONNX 匯出檔", 404)
        try:
            resolved = path.resolve()
            resolved.relative_to(job_dir.resolve())
        except (OSError, ValueError) as exc:
            raise WorkbenchError("EXPORT_NOT_FOUND", "ONNX 匯出路徑超出工作目錄", 409) from exc
        data = path.read_bytes()
        import hashlib

        if hashlib.sha256(data).hexdigest() != latest.get("sha256"):
            raise WorkbenchError("EXPORT_HASH_MISMATCH", "ONNX 匯出檔 SHA-256 與紀錄不符", 409)
        meta_path = job_dir / "model_meta.json"
        if not meta_path.is_file():
            raise WorkbenchError("CHECKPOINT_NOT_FOUND", "找不到模型 metadata", 404)
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        contract = meta.get("preprocessing_contract")
        stats = meta.get("stats_artifact")
        if not isinstance(contract, dict) or not isinstance(stats, dict):
            raise WorkbenchError("CONTRACT_MISSING", "ONNX 匯出缺少 PreprocessingContract 或凍結統計", 409)
        return {
            "jobId": job_id,
            "modelId": job.get("modelId"),
            "modelName": job.get("modelName"),
            "version": job.get("version"),
            "format": "onnx",
            "filename": path.name,
            "sha256": latest["sha256"],
            "sizeBytes": len(data),
            "base64": base64.b64encode(data).decode("ascii"),
            "contract": contract,
            "normalizationStats": stats,
            "classNames": meta.get("class_names") or contract.get("model_input", {}).get("class_order") or ["T1", "T2"],
            "contractSha256": meta.get("contract_sha256"),
            "checkpointSha256": meta.get("checkpoint_sha256"),
            "inputShape": latest.get("inputShape"),
            "researchNote": "ONNX 推論模型僅供研究與流程驗證；不得作為臨床部署聲稱。",
        }

    def benchmark_job(self, job_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        if not isinstance(payload, dict):
            raise WorkbenchError("VALIDATION_ERROR", "量測參數必須是物件", 400)
        job = self.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能量測已完成的訓練工作", 409)
        iterations = payload.get("iterations", 8)
        warmup = payload.get("warmup", 2)
        if isinstance(iterations, bool) or not isinstance(iterations, int) or not (1 <= iterations <= 200):
            raise WorkbenchError("INVALID_BENCHMARK_PARAMS", "iterations 必須是 1–200 整數", 400)
        if isinstance(warmup, bool) or not isinstance(warmup, int) or not (0 <= warmup <= 50):
            raise WorkbenchError("INVALID_BENCHMARK_PARAMS", "warmup 必須是 0–50 整數", 400)
        fields: dict[str, Any] = {"iterations": iterations, "warmup": warmup}
        if "batchSize" in payload and payload["batchSize"] is not None:
            batch = payload["batchSize"]
            if isinstance(batch, bool) or not isinstance(batch, int) or not (1 <= batch <= 512):
                raise WorkbenchError("INVALID_BENCHMARK_PARAMS", "batchSize 必須是 1–512 整數", 400)
            fields["batchSize"] = batch
        result = self._run_job_worker(
            job,
            "profile",
            fields,
            timeout=min(self._eval_timeout_seconds, 180),
            result_filename="benchmark.json",
        )
        report = {
            **result,
            "jobId": job_id,
            "modelId": job.get("modelId"),
            "modelName": job.get("modelName"),
            "version": job.get("version"),
            "measuredAt": _now(),
        }
        with self._lock:
            self._reload_locked()
            current = self._find_job_locked(job_id)
            if current is not None:
                history = list(current.get("benchmarks") or [])
                history.append(report)
                current["benchmarks"] = history[-10:]
                self._persist_locked()
        return report

    def adapt_model(self, job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise WorkbenchError("VALIDATION_ERROR", "校準參數必須是物件", 400)
        job = self.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能以已完成訓練工作執行校準", 409)
        method = str(payload.get("method") or "").strip().lower()
        if method not in {"adabn", "finetune"}:
            raise WorkbenchError("ADAPT_METHOD_INVALID", "method 必須是 adabn 或 finetune", 400)
        steps_raw = payload.get("steps", 10)
        if isinstance(steps_raw, bool) or not isinstance(steps_raw, int) or not (1 <= steps_raw <= 200):
            raise WorkbenchError("INVALID_ADAPT_PARAMS", "steps 必須是 1–200 整數", 400)
        lr_raw = payload.get("learningRate", 0.001)
        if isinstance(lr_raw, bool) or not isinstance(lr_raw, (int, float)) or not (1e-6 <= float(lr_raw) <= 0.1):
            raise WorkbenchError("INVALID_ADAPT_PARAMS", "learningRate 必須介於 1e-6–0.1", 400)
        momentum_raw = payload.get("momentum", 0.1)
        if isinstance(momentum_raw, bool) or not isinstance(momentum_raw, (int, float)) or not (0.01 <= float(momentum_raw) <= 1.0):
            raise WorkbenchError("INVALID_ADAPT_PARAMS", "momentum 必須介於 0.01–1", 400)
        freeze_prefixes = payload.get("freezePrefixes") or []
        if not isinstance(freeze_prefixes, list) or len(freeze_prefixes) > 32 or any(
            not isinstance(item, str) or item.strip() == "" or len(item) > 128 for item in freeze_prefixes
        ):
            raise WorkbenchError("INVALID_ADAPT_PARAMS", "freezePrefixes 必須是最多 32 個非空字串", 400)
        dataset_id = str(payload.get("datasetId") or job["config"]["datasetId"])
        version = str(payload.get("version") or job["config"]["version"])
        if not safe_segment(dataset_id) or not safe_segment(version):
            raise WorkbenchError("VALIDATION_ERROR", "資料集 id 或版本格式無效", 400)
        dataset = self._dataset_entry(dataset_id, version)
        holdout_lock = self._holdout_lock(dataset_id, version)
        split = compute_split(
            list(dataset["subjects"]),
            golden_holdout=list(holdout_lock["subjectIds"]) if holdout_lock else None,
        )
        raw_subjects = payload.get("calibrationSubjects")
        if raw_subjects is None:
            calibration_subjects = list(job.get("split", {}).get("validationSubjects") or split["validation"])
            calibration_split = "job_validation"
        else:
            if not isinstance(raw_subjects, list) or not raw_subjects or len(raw_subjects) > 64:
                raise WorkbenchError("ADAPT_SPLIT_INVALID", "calibrationSubjects 必須是非空受試者陣列", 400)
            if any(not isinstance(item, str) or not safe_segment(item.strip()) for item in raw_subjects):
                raise WorkbenchError("ADAPT_SPLIT_INVALID", "calibrationSubjects 含無效受試者", 400)
            calibration_subjects = sorted(dict.fromkeys(item.strip() for item in raw_subjects))
            calibration_split = "custom"
        unknown = [item for item in calibration_subjects if item not in set(dataset["subjects"])]
        if unknown:
            raise WorkbenchError("ADAPT_SPLIT_INVALID", f"校準受試者不在資料集：{', '.join(unknown)}", 400)
        test_subjects = set(split["test"]) | set(job.get("split", {}).get("testSubjects") or [])
        overlap = sorted(set(calibration_subjects) & test_subjects)
        if overlap:
            raise WorkbenchError("ADAPT_SPLIT_INVALID", f"校準受試者不可包含保留 test 受試者：{', '.join(overlap)}", 409)
        job_dir = self.jobs_dir / job_id
        existing = list(job.get("adaptations") or [])
        next_index = 1
        used_ids = {str(item.get("adaptationId")) for item in existing if isinstance(item, dict)}
        while f"ADAPT-{next_index:04d}" in used_ids:
            next_index += 1
        adaptation_id = f"ADAPT-{next_index:04d}"
        output_dir = job_dir / "adaptations" / adaptation_id
        output_dir.mkdir(parents=True, exist_ok=True)
        result = self._run_job_worker(
            job,
            "adapt",
            {
                "method": method,
                "steps": steps_raw,
                "learningRate": float(lr_raw),
                "momentum": float(momentum_raw),
                "freezePrefixes": [item.strip() for item in freeze_prefixes],
                "dataset_id": dataset_id,
                "dataset_version": version,
                "calibration_subjects": calibration_subjects,
                "calibration_split": calibration_split,
                "max_files_per_subject": int(payload.get("maxFilesPerSubject") or job["config"].get("maxFilesPerSubject", 6)),
                "max_epochs_per_recording": int(payload.get("maxEpochsPerRecording") or job["config"].get("maxEpochsPerRecording", 8)),
                "output_dir": str(output_dir),
            },
            timeout=self._eval_timeout_seconds,
            result_filename=f"adapt-{adaptation_id}.json",
        )
        report = {
            **result,
            "adaptationId": adaptation_id,
            "jobId": job_id,
            "modelId": job.get("modelId"),
            "modelName": job.get("modelName"),
            "version": job.get("version"),
            "datasetId": dataset_id,
            "datasetVersion": version,
            "createdAt": _now(),
            "outputDirName": adaptation_id,
        }
        with self._lock:
            self._reload_locked()
            current = self._find_job_locked(job_id)
            if current is not None:
                history = list(current.get("adaptations") or [])
                history.append(report)
                current["adaptations"] = history[-20:]
                self._persist_locked()
        self._audit(
            "pytorch_model_adapted",
            training_job_id=job_id,
            model_id=str(job.get("modelId") or ""),
            version=str(job.get("version") or ""),
            checkpoint_sha256=report.get("adaptedCheckpointSha256"),
            source_sha256=job.get("sourceSha256"),
            contract_sha256=job.get("contractSha256") or job.get("contract_sha256"),
            adaptation_method=method,
            status="completed",
        )
        return report

    # -- research experiments -----------------------------------------
    def submit_experiment(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件")
        job_id = payload.get("jobId")
        model_name: str | None = None
        manifest_entry: str | None = None
        if job_id is not None:
            if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
                raise WorkbenchError("INVALID_JOB_ID", "無效的訓練工作 id", 400)
            with self._lock:
                self._reload_locked()
                job = self._find_job_locked(job_id)
                if job is None:
                    raise WorkbenchError("JOB_NOT_FOUND", f"找不到訓練工作：{job_id}", 404)
                job_snapshot = copy.deepcopy(job)
            if job_snapshot.get("status") != "completed":
                raise WorkbenchError("JOB_NOT_COMPLETED", "只能以已完成訓練工作建立研究實驗", 409)
            job_dir = self.jobs_dir / job_id
            source_file = job_dir / "source.py"
            if not source_file.is_file():
                source_file = job_dir / "source_snapshot.py"
            if not source_file.is_file():
                raise WorkbenchError("SOURCE_SNAPSHOT_MISSING", "找不到訓練工作的模型原始碼快照", 404)
            source = source_file.read_text(encoding="utf-8")
            model_id = str(job_snapshot.get("modelId") or "")
            if not safe_segment(model_id):
                raise WorkbenchError("INVALID_MODEL_ID", "不合法的模型 id")
            version = str(job_snapshot.get("version") or "0.1.0")
            entry_class = job_snapshot.get("entryClass")
            config = normalize_config(job_snapshot.get("config"))
            model_name = str(job_snapshot.get("modelName") or model_id)
            manifest_entry = entry_class if isinstance(entry_class, str) else None
        else:
            model_id = _clean_str(payload.get("modelId"), "modelId", max_length=128)
            assert model_id is not None
            if not safe_segment(model_id):
                raise WorkbenchError("INVALID_MODEL_ID", "不合法的模型 id")
            version = _clean_str(payload.get("version", "0.1.0"), "version", max_length=64)
            assert version is not None
            source = payload.get("source")
            if not isinstance(source, str) or source.strip() == "":
                raise WorkbenchError("SOURCE_REQUIRED", "需要模型原始碼才能建立研究實驗")
            entry_class = payload.get("entryClass")
            if entry_class is not None and not isinstance(entry_class, str):
                raise WorkbenchError("VALIDATION_ERROR", "entryClass 必須是字串")
            config = normalize_config(payload.get("config"))
        notes = _clean_str(payload.get("notes"), "notes", required=False, max_length=2000)
        dataset = self._dataset_entry(config["datasetId"], config["version"])
        subjects = list(dataset["subjects"])
        kind = normalize_experiment_kind(payload.get("kind"))
        folds: int | None = None
        ablation_channels: list[str] | None = None
        sweep: dict[str, Any] | None = None
        if kind == "k_fold":
            folds = normalize_folds(payload.get("folds"), len(subjects))
            seeds = normalize_seeds(payload.get("seeds"), default=[int(config["seed"])])
            planned_trials = len(seeds) * folds
        else:
            split = compute_split(subjects)
            if not split["train"] or not split["validation"] or not split["test"]:
                raise WorkbenchError(
                    "DATASET_SPLIT_INVALID",
                    "實驗需要 train／validation／保留 test 受試者皆非空",
                )
            default_seeds = list(DEFAULT_SEEDS) if kind in {"multi_seed", "ablation"} else [int(config["seed"])]
            seeds = normalize_seeds(payload.get("seeds"), default=default_seeds)
            if kind == "ablation":
                ablation_channels = normalize_ablation_channels(payload.get("ablationChannels"))
                planned_trials = len(seeds) * 2
            elif kind == "sweep":
                sweep = normalize_sweep(payload.get("sweepParameter"), payload.get("sweepValues"), config)
                planned_trials = len(seeds) * len(sweep["variants"])
            else:
                planned_trials = len(seeds)
        if planned_trials > MAX_TRIALS:
            raise WorkbenchError(
                "EXPERIMENT_TOO_LARGE",
                f"實驗最多 {MAX_TRIALS} 個 trials；請減少 seeds 或 folds",
            )
        info = validate_model_source(source, entry_class=entry_class or None)
        if model_name is None:
            model_name, manifest_entry = self._model_metadata(model_id)
        resolved_entry = info.entry_class or manifest_entry
        created_at = _now()
        with self._lock:
            self._reload_locked()
            experiment_id = self._next_experiment_id_locked()
            experiment_dir = self.experiments_dir / experiment_id
            experiment_dir.mkdir(parents=True, exist_ok=True)
            _atomic_write(experiment_dir / "source.py", source)
            experiment: dict[str, Any] = {
                "id": experiment_id,
                "kind": kind,
                "modelId": model_id,
                "modelName": model_name,
                "version": version,
                "sourceSha256": info.sha256,
                "entryClass": resolved_entry,
                "datasetId": config["datasetId"],
                "datasetVersion": config["version"],
                "config": config,
                "seeds": seeds,
                "folds": folds,
                "ablationChannels": ablation_channels,
                "sweep": sweep,
                "sweepParameter": sweep["parameter"] if sweep else None,
                "sweepValues": sweep["values"] if sweep else None,
                "notes": notes,
                "status": "queued",
                "trialPlanCount": planned_trials,
                "trials": [],
                "summary": None,
                "error": None,
                "experimentSha256": None,
                "createdAt": created_at,
                "startedAt": None,
                "finishedAt": None,
            }
            self._state["experiments"].append(experiment)
            self._persist_locked()
            snapshot = copy.deepcopy(experiment)
        if self.synchronous:
            self._execute_experiment(experiment_id)
            return self.get_experiment(experiment_id)
        thread = threading.Thread(
            target=self._run_experiment_thread,
            args=(experiment_id,),
            daemon=True,
            name=f"pytorch-exp-{experiment_id}",
        )
        thread.start()
        return snapshot

    def _run_experiment_thread(self, experiment_id: str) -> None:
        try:
            self._execute_experiment(experiment_id)
        except Exception as exc:  # final safety net; _execute_experiment records failures
            self._finish_experiment(
                experiment_id,
                failure=f"背景實驗發生未預期錯誤：{type(exc).__name__}: {exc}",
            )

    def _store_experiment_progress(self, experiment_id: str, trials: list[dict[str, Any]]) -> None:
        with self._lock:
            self._reload_locked()
            experiment = self._find_experiment_locked(experiment_id)
            if experiment is None:
                return
            experiment["trials"] = copy.deepcopy(trials)
            self._persist_locked()

    def _finish_experiment(
        self,
        experiment_id: str,
        *,
        failure: str | None = None,
        trials: list[dict[str, Any]] | None = None,
        summary: dict[str, Any] | None = None,
    ) -> None:
        from backend.preprocessing_contract import sha256_canonical

        with self._lock:
            self._reload_locked()
            experiment = self._find_experiment_locked(experiment_id)
            if experiment is None:
                return
            experiment["finishedAt"] = _now()
            if failure or summary is None:
                experiment["status"] = "failed"
                experiment["error"] = failure or "實驗未產生摘要"
            else:
                experiment["status"] = "completed"
                experiment["error"] = None
            if trials is not None:
                experiment["trials"] = copy.deepcopy(trials)
            if summary is not None:
                experiment["summary"] = copy.deepcopy(summary)
            without_hash = {
                key: value for key, value in experiment.items() if key != "experimentSha256"
            }
            experiment["experimentSha256"] = sha256_canonical(without_hash)
            self._persist_locked()

    def _execute_experiment(self, experiment_id: str) -> None:
        with self._lock:
            self._reload_locked()
            experiment = self._find_experiment_locked(experiment_id)
            if experiment is None:
                return
            experiment["status"] = "running"
            experiment["startedAt"] = _now()
            experiment["error"] = None
            self._persist_locked()
            snapshot = copy.deepcopy(experiment)
        experiment_dir = self.experiments_dir / experiment_id
        source_path = experiment_dir / "source.py"
        if not source_path.is_file():
            self._finish_experiment(experiment_id, failure="找不到實驗的模型原始碼快照")
            return
        source_text = source_path.read_text(encoding="utf-8")
        dataset = self._dataset_entry(str(snapshot["datasetId"]), str(snapshot["datasetVersion"]))
        subjects = list(dataset["subjects"])
        config = dict(snapshot["config"])
        kind = str(snapshot["kind"])
        seeds = [int(seed) for seed in snapshot["seeds"]]
        runs: list[dict[str, Any]] = []
        if kind == "k_fold":
            fold_splits = split_subjects_kfold(subjects, int(snapshot["folds"]))
            for seed in seeds:
                for fold_split in fold_splits:
                    runs.append(
                        {
                            "seed": seed,
                            "fold": fold_split["fold"],
                            "train": list(fold_split["train"]),
                            "validation": list(fold_split["validation"]),
                            "test": list(fold_split["test"]),
                            "variants": ["full"],
                        }
                    )
        else:
            split = compute_split(subjects)
            if not split["train"] or not split["validation"] or not split["test"]:
                self._finish_experiment(experiment_id, failure="實驗資料集缺少 train／validation／test 切分")
                return
            if kind == "sweep":
                sweep_meta = snapshot.get("sweep") or {}
                for seed in seeds:
                    for sweep_variant in sweep_meta.get("variants") or []:
                        runs.append(
                            {
                                "seed": seed,
                                "fold": None,
                                "train": list(split["train"]),
                                "validation": list(split["validation"]),
                                "test": list(split["test"]),
                                "variants": ["full"],
                                "variantLabel": str(sweep_variant["variant"]),
                                "configOverride": {
                                    str(sweep_meta["parameter"]): sweep_variant["value"]
                                },
                            }
                        )
            else:
                for seed in seeds:
                    variants = ["full", "ablated"] if kind == "ablation" else ["full"]
                    runs.append(
                        {
                            "seed": seed,
                            "fold": None,
                            "train": list(split["train"]),
                            "validation": list(split["validation"]),
                            "test": list(split["test"]),
                            "variants": variants,
                        }
                    )
        trials: list[dict[str, Any]] = []
        try:
            for run_index, run in enumerate(runs, start=1):
                fold_suffix = f"-fold-{run['fold']}" if run["fold"] is not None else ""
                run_dir = experiment_dir / f"run-{run_index:02d}-seed-{run['seed']}{fold_suffix}"
                run_dir.mkdir(parents=True, exist_ok=True)
                run_source = run_dir / "source.py"
                _atomic_write(run_source, source_text)
                seed_config = {
                    **config,
                    **dict(run.get("configOverride") or {}),
                    "seed": int(run["seed"]),
                }
                train_spec = {
                    "mode": "train",
                    "work_dir": str(run_dir),
                    "result_path": str(run_dir / "train-result.json"),
                    "source_path": str(run_source),
                    "output_dir": str(run_dir),
                    "entry_class": snapshot.get("entryClass"),
                    "data_root": str(self.data_root),
                    "config": seed_config,
                    "split": {
                        "train": run["train"],
                        "validation": run["validation"],
                        "test": run["test"],
                    },
                }
                train_result, train_failure = self._run_worker(
                    train_spec, run_dir / "spec-train.json", self.timeout_seconds
                )
                if train_failure is None and (not train_result or train_result.get("status") != "completed"):
                    train_failure = (train_result or {}).get("error") or "實驗訓練 worker 未完成"
                if train_failure:
                    raise WorkbenchError("EXPERIMENT_TRIAL_FAILED", f"實驗訓練失敗：{train_failure}")
                assert isinstance(train_result, dict)
                checkpoint_sha = train_result.get("checkpointSha256")
                contract_sha = train_result.get("contractSha256") or train_result.get("contract_sha256")
                for variant in run["variants"]:
                    eval_spec: dict[str, Any] = {
                        "mode": "evaluate",
                        "work_dir": str(run_dir),
                        "result_path": str(run_dir / f"eval-{variant}.json"),
                        "job_dir": str(run_dir),
                        "data_root": str(self.data_root),
                        "dataset_id": snapshot["datasetId"],
                        "dataset_version": snapshot["datasetVersion"],
                        "test_subjects": run["test"],
                        "max_files_per_subject": int(config.get("maxFilesPerSubject", 6)),
                        "max_epochs_per_recording": int(config.get("maxEpochsPerRecording", 8)),
                        "expected_contract_sha256": contract_sha,
                    }
                    if variant == "ablated":
                        eval_spec["ablate_channels"] = list(snapshot.get("ablationChannels") or [])
                    eval_result, eval_failure = self._run_worker(
                        eval_spec,
                        run_dir / f"spec-eval-{variant}.json",
                        self._eval_timeout_seconds,
                    )
                    if eval_failure is None and (not eval_result or eval_result.get("status") != "completed"):
                        eval_failure = (eval_result or {}).get("error") or "實驗評估 worker 未完成"
                    if eval_failure:
                        raise WorkbenchError(
                            "EXPERIMENT_TRIAL_FAILED",
                            f"實驗評估（{variant}）失敗：{eval_failure}",
                        )
                    trial = build_trial(
                        trial_id=f"T{len(trials) + 1:02d}",
                        variant=str(run.get("variantLabel") or variant),
                        seed=int(run["seed"]),
                        fold=run["fold"],
                        train_subjects=run["train"],
                        validation_subjects=run["validation"],
                        test_subjects=run["test"],
                        result=eval_result or {},
                        checkpoint_sha256=str(checkpoint_sha) if checkpoint_sha else None,
                    )
                    trials.append(trial)
                    self._store_experiment_progress(experiment_id, trials)
            summary = summarize_experiment(kind, trials, sweep_meta=snapshot.get("sweep"))
            self._finish_experiment(experiment_id, trials=trials, summary=summary)
        except Exception as exc:
            failure = (
                exc.message if isinstance(exc, WorkbenchError) else f"{type(exc).__name__}: {exc}"
            )
            self._finish_experiment(experiment_id, trials=trials, summary=None, failure=failure)
