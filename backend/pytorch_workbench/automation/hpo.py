"""Local multi-stage HPO over the existing PyTorch training workbench.

No Optuna dependency is required: candidate grids are validated against a
small parameter whitelist, submitted through ``WorkbenchManager.submit_training``
(so golden holdout subjects are never used for tuning), pruned per stage by
validation balanced accuracy median, and recorded in the local experiment
ledger. All outputs are research-only.
"""

from __future__ import annotations

import itertools
import json
import math
import os
import random
import re
import threading
import time
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..errors import WorkbenchError
from .ledger import ExperimentsLedger
from .provenance import canonical_json, now_iso, sha256_json

_ALLOWED_PARAMS: dict[str, dict[str, Any]] = {
    "learningRate": {"kind": "float", "min": 1e-6, "max": 1.0},
    "dropout": {"kind": "float", "min": 0.0, "max": 0.95},
    "weightDecay": {"kind": "float", "min": 0.0, "max": 0.1},
    "labelSmoothing": {"kind": "float", "min": 0.0, "max": 0.5},
    "batchSize": {"kind": "int", "min": 1, "max": 512},
    "augmentGaussianNoiseStd": {"kind": "float", "min": 0.0, "max": 1.0},
    "eegnetMaxNorm": {"kind": "float", "min": 0.0, "max": 10.0},
}

MAX_TRIALS = 30
MAX_STAGES = 3
MIN_VALUES = 2
MAX_VALUES = 8
MAX_EPOCHS = 50
_STUDY_ID_RE = re.compile(r"^PTHPO-(\d{4,})$")
_STUDY_LOCK = threading.RLock()


def _hpo_invalid(message: str) -> WorkbenchError:
    return WorkbenchError("HPO_CONFIG_INVALID", message, 400)


def _normalize_param_value(name: str, value: Any) -> int | float:
    spec = _ALLOWED_PARAMS[name]
    if spec["kind"] == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise _hpo_invalid(f"{name} 的參數值必須是整數")
        if not (spec["min"] <= value <= spec["max"]):
            raise _hpo_invalid(f"{name} 的參數值必須介於 {spec['min']}–{spec['max']}")
        return int(value)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _hpo_invalid(f"{name} 的參數值必須是數字")
    numeric = float(value)
    if not math.isfinite(numeric) or not (spec["min"] <= numeric <= spec["max"]):
        raise _hpo_invalid(f"{name} 的參數值必須介於 {spec['min']}–{spec['max']}")
    return numeric


def _normalize_space(raw: Any) -> dict[str, list[int | float]]:
    if not isinstance(raw, Mapping) or not raw:
        raise _hpo_invalid("parameterSpace 必須是非空物件")
    space: dict[str, list[int | float]] = {}
    for name in raw:
        if name not in _ALLOWED_PARAMS:
            raise _hpo_invalid(f"不支援的 HPO 參數：{name}")
    for name, values in raw.items():
        if not isinstance(values, (list, tuple)) or not (MIN_VALUES <= len(values) <= MAX_VALUES):
            raise _hpo_invalid(f"{name} 需要 {MIN_VALUES}–{MAX_VALUES} 個候選值")
        normalized = [_normalize_param_value(name, value) for value in values]
        deduped: list[int | float] = []
        for value in normalized:
            if value not in deduped:
                deduped.append(value)
        if len(deduped) < MIN_VALUES:
            raise _hpo_invalid(f"{name} 去重後至少需要 {MIN_VALUES} 個不同合法值")
        space[name] = deduped
    return space


def default_parameter_space(base_config: Mapping[str, Any]) -> dict[str, list[int | float]]:
    """Deterministic, valid two-value defaults derived from the base job config."""
    base_lr = float(base_config.get("learningRate", 0.001))
    lr_alt = base_lr * 0.5
    if lr_alt < 1e-6:
        lr_alt = min(1.0, base_lr * 2.0)
    if abs(lr_alt - base_lr) < 1e-12:
        lr_alt = min(1.0, base_lr + 1e-4)
    lr_values = sorted({round(max(1e-6, min(1.0, lr_alt)), 12), round(max(1e-6, min(1.0, base_lr)), 12)})
    if len(lr_values) < 2:
        lr_values = [round(max(1e-6, lr_values[0]), 12), round(min(1.0, lr_values[0] * 2.0), 12)]

    base_dropout = float(base_config.get("dropout", 0.25))
    dropout_alt = round(max(0.0, min(0.95, base_dropout * 0.5)), 6)
    if abs(dropout_alt - base_dropout) < 1e-12:
        dropout_alt = round(min(0.95, base_dropout + 0.1), 6)
    dropout_values = sorted({round(max(0.0, min(0.95, base_dropout)), 6), dropout_alt})
    if len(dropout_values) < 2:
        dropout_values = [dropout_values[0], round(min(0.95, dropout_values[0] + 0.1), 6)]
    return {"learningRate": lr_values, "dropout": dropout_values}


def _stage_budgets(payload: Mapping[str, Any], base_config: Mapping[str, Any], stages: int) -> list[int]:
    raw = payload.get("epochsPerStage")
    if raw is not None:
        if not isinstance(raw, (list, tuple)) or len(raw) != stages:
            raise _hpo_invalid(f"epochsPerStage 必須是長度 {stages} 的陣列")
        budgets: list[int] = []
        for item in raw:
            if isinstance(item, bool) or not isinstance(item, int) or not (1 <= item <= MAX_EPOCHS):
                raise _hpo_invalid(f"epochsPerStage 值必須是 1–{MAX_EPOCHS} 整數")
            budgets.append(int(item))
        return budgets
    raw_epochs = payload.get("epochs")
    if raw_epochs is None:
        raw_epochs = base_config.get("epochs", 1)
    if isinstance(raw_epochs, bool) or not isinstance(raw_epochs, int) or not (1 <= raw_epochs <= MAX_EPOCHS):
        raise _hpo_invalid(f"epochs 必須是 1–{MAX_EPOCHS} 整數")
    if stages == 1:
        return [int(raw_epochs)]
    budgets = [max(1, int(round(raw_epochs * (index + 1) / stages))) for index in range(stages)]
    for index in range(1, stages):
        if budgets[index] <= budgets[index - 1]:
            budgets[index] = budgets[index - 1] + 1
        if budgets[index] > MAX_EPOCHS:
            budgets[index] = MAX_EPOCHS
    return budgets


def _candidate_params(
    space: Mapping[str, Sequence[int | float]],
    max_trials: int,
    seed: int,
) -> list[dict[str, int | float]]:
    names = list(space.keys())
    sizes = [len(space[name]) for name in names]
    total = 1
    for size in sizes:
        total *= int(size)
    if total <= max_trials:
        selected = list(range(total))
    else:
        rng = random.Random(seed)
        selected = rng.sample(range(total), max_trials)

    def combo_at(index: int) -> dict[str, int | float]:
        values: dict[str, int | float] = {}
        remainder = index
        for name, size in reversed(list(zip(names, sizes))):
            size_int = max(1, int(size))
            remainder, slot = divmod(remainder, size_int)
            values[name] = space[name][slot]
        return {name: values[name] for name in names}

    return [combo_at(index) for index in selected[:max_trials]]


def _read_source(manager: Any, job_id: str) -> str:
    job_dir = Path(manager.jobs_dir) / job_id
    for candidate in (job_dir / "source.py", job_dir / "source_snapshot.py"):
        if candidate.is_file():
            return candidate.read_text(encoding="utf-8")
    raise WorkbenchError("SOURCE_SNAPSHOT_MISSING", "找不到訓練工作的模型原始碼快照", 404)


def _validation_balanced_accuracy(job: Mapping[str, Any]) -> float | None:
    for metric in job.get("metrics") or []:
        if isinstance(metric, Mapping) and metric.get("name") == "validation_balanced_accuracy":
            value = metric.get("value")
            if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)):
                return float(value)
            return None
    return None


def _wait_for_job(manager: Any, job_id: str, timeout_seconds: float) -> dict[str, Any]:
    deadline = time.monotonic() + max(5.0, float(timeout_seconds))
    while True:
        job = manager.get_job(job_id)
        if job.get("status") in {"completed", "failed"}:
            return job
        if time.monotonic() >= deadline:
            return job
        time.sleep(0.05)


class HpoStudyStore:
    """Persistent study records below ``automation/hpo``."""

    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.root = self.data_root / "pytorch-workbench" / "automation" / "hpo"
        self._lock = threading.RLock()

    def _path(self, study_id: str) -> Path:
        if not _STUDY_ID_RE.match(study_id):
            raise WorkbenchError("INVALID_STUDY_ID", "無效的 HPO study id", 400)
        return self.root / f"{study_id}.json"

    def _verify(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        stored = payload.get("studySha256")
        content = {key: value for key, value in payload.items() if key != "studySha256"}
        if not isinstance(stored, str) or stored != sha256_json(content):
            raise WorkbenchError("HPO_STUDY_INTEGRITY_FAILED", "HPO study hash 不符", 409)
        return dict(payload)

    def next_id(self) -> str:
        with self._lock:
            self.root.mkdir(parents=True, exist_ok=True)
            highest = 0
            for path in self.root.glob("PTHPO-*.json"):
                match = _STUDY_ID_RE.match(path.stem)
                if match:
                    highest = max(highest, int(match.group(1)))
            return f"PTHPO-{highest + 1:04d}"

    def save(self, study: dict[str, Any]) -> dict[str, Any]:
        study_id = study.get("studyId")
        if not isinstance(study_id, str) or not _STUDY_ID_RE.match(study_id):
            raise WorkbenchError("INVALID_STUDY_ID", "無效的 HPO study id", 400)
        path = self._path(study_id)
        with self._lock:
            path.parent.mkdir(parents=True, exist_ok=True)
            content = {key: value for key, value in study.items() if key != "studySha256"}
            content["studySha256"] = sha256_json(content)
            serialized = json.dumps(content, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
            try:
                with path.open("x", encoding="utf-8") as handle:
                    handle.write(serialized)
            except FileExistsError as exc:
                raise WorkbenchError("HPO_STUDY_CONFLICT", f"HPO study 已存在：{study_id}", 409) from exc
            return content

    def get(self, study_id: str) -> dict[str, Any]:
        path = self._path(study_id)
        if not path.is_file():
            raise WorkbenchError("HPO_STUDY_NOT_FOUND", f"找不到 HPO study：{study_id}", 404)
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise WorkbenchError("HPO_STUDY_INTEGRITY_FAILED", "HPO study 無法讀取", 409) from exc
        if not isinstance(payload, dict):
            raise WorkbenchError("HPO_STUDY_INTEGRITY_FAILED", "HPO study 格式無效", 409)
        return self._verify(payload)

    def list_studies(self) -> list[dict[str, Any]]:
        if not self.root.is_dir():
            return []
        studies: list[dict[str, Any]] = []
        for path in sorted(self.root.glob("PTHPO-*.json")):
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(payload, dict):
                    studies.append(self._verify(payload))
            except (OSError, json.JSONDecodeError, WorkbenchError):
                continue
        studies.sort(key=lambda item: str(item.get("createdAt") or ""), reverse=True)
        return studies


def run_study(
    manager: Any,
    manager_job: dict[str, Any] | str,
    payload: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Run a staged whitelist HPO study using ``submit_training`` jobs."""
    if not isinstance(payload, Mapping):
        payload = {}
    if isinstance(manager_job, str):
        base_job = manager.get_job(manager_job)
    elif isinstance(manager_job, Mapping):
        base_job = dict(manager_job)
    else:
        raise _hpo_invalid("需要基準訓練工作")
    job_id = str(payload.get("jobId") or base_job.get("id") or "")
    if not job_id:
        raise _hpo_invalid("需要 jobId")
    if not base_job.get("id"):
        base_job = manager.get_job(job_id)
    if base_job.get("status") != "completed":
        raise WorkbenchError("JOB_NOT_COMPLETED", "只能對已完成的訓練工作執行 HPO", 409)

    from ..manager import normalize_config

    try:
        base_config = normalize_config(base_job.get("config"))
    except WorkbenchError as exc:
        raise WorkbenchError("HPO_CONFIG_INVALID", f"基準工作 config 無效：{exc.message}", 400) from exc

    raw_space = payload.get("parameterSpace")
    if raw_space is None:
        space = default_parameter_space(base_config)
    else:
        space = _normalize_space(raw_space)

    max_trials_raw = payload.get("maxTrials")
    if max_trials_raw is None:
        max_trials_raw = 4
    if isinstance(max_trials_raw, bool) or not isinstance(max_trials_raw, int) or not (1 <= max_trials_raw <= MAX_TRIALS):
        raise _hpo_invalid(f"maxTrials 必須是 1–{MAX_TRIALS} 整數")
    max_trials = int(max_trials_raw)
    stages_raw = payload.get("stages")
    if stages_raw is None:
        stages_raw = 2
    if isinstance(stages_raw, bool) or not isinstance(stages_raw, int) or not (1 <= stages_raw <= MAX_STAGES):
        raise _hpo_invalid(f"stages 必須是 1–{MAX_STAGES} 整數")
    stages = int(stages_raw)
    budgets = _stage_budgets(payload, base_config, stages)

    source = _read_source(manager, job_id)
    model_id = str(base_job.get("modelId") or payload.get("modelId") or "")
    version = str(base_job.get("version") or payload.get("version") or "0.1.0")
    entry_class = base_job.get("entryClass")
    seed = int(base_config.get("seed", 42))
    candidates = _candidate_params(space, max_trials, seed)

    store = HpoStudyStore(manager.data_root)
    ledger = ExperimentsLedger(manager.data_root)
    study_id = store.next_id()
    created_at = now_iso()
    timeout_seconds = float(getattr(manager, "timeout_seconds", 300) or 300)

    trials: list[dict[str, Any]] = [
        {
            "trialIndex": index + 1,
            "params": params,
            "configDelta": dict(params),
            "status": "pending",
            "stage": 0,
            "jobId": None,
            "objective": None,
            "validationBalancedAccuracy": None,
            "stages": [],
            "error": None,
        }
        for index, params in enumerate(candidates)
    ]
    active = list(trials)

    for stage_index, budget in enumerate(budgets, start=1):
        for trial in active:
            trial_config = {**base_config, **trial["params"], "epochs": max(1, min(MAX_EPOCHS, int(budget)))}
            stage_record: dict[str, Any] = {
                "stage": stage_index,
                "epochs": trial_config["epochs"],
                "params": dict(trial["params"]),
                "jobId": None,
                "status": "failed",
                "objective": None,
                "error": None,
            }
            try:
                submitted = manager.submit_training(
                    {
                        "modelId": model_id,
                        "version": version,
                        "source": source,
                        "entryClass": entry_class,
                        "notes": f"HPO {study_id} trial {trial['trialIndex']} stage {stage_index}",
                        "config": trial_config,
                    }
                )
                trial_job_id = submitted.get("id") if isinstance(submitted, Mapping) else None
                if not isinstance(trial_job_id, str) or not trial_job_id:
                    raise WorkbenchError("HPO_TRIAL_SUBMIT_FAILED", "HPO trial 未能建立訓練工作", 409)
                completed_job = submitted
                if completed_job.get("status") not in {"completed", "failed"}:
                    completed_job = _wait_for_job(manager, trial_job_id, timeout_seconds)
                stage_record["jobId"] = trial_job_id
                if completed_job.get("status") == "completed":
                    objective = _validation_balanced_accuracy(completed_job)
                    stage_record["objective"] = objective
                    stage_record["validationBalancedAccuracy"] = objective
                    stage_record["status"] = "completed" if objective is not None else "failed"
                    if objective is None:
                        stage_record["error"] = "validation_metric_missing"
                    stage_record["metrics"] = list(completed_job.get("metrics") or [])
                else:
                    stage_record["status"] = "failed"
                    stage_record["error"] = str(completed_job.get("error") or "trial_job_failed")
                trial["jobId"] = trial_job_id
            except WorkbenchError as exc:
                stage_record["error"] = f"{exc.code}: {exc.message}"
            except Exception as exc:  # noqa: BLE001 - record readable trial failure
                stage_record["error"] = f"{type(exc).__name__}: {exc}"
            trial["stages"].append(stage_record)
            trial["stage"] = stage_index
            trial["status"] = stage_record["status"]
            trial["objective"] = stage_record["objective"]
            trial["validationBalancedAccuracy"] = stage_record["objective"]
            if stage_record["error"]:
                trial["error"] = stage_record["error"]
            ledger.append(
                study_id,
                "hpo_trial",
                {
                    "studyId": study_id,
                    "trialIndex": trial["trialIndex"],
                    "stage": stage_index,
                    "jobId": stage_record["jobId"],
                    "params": dict(trial["params"]),
                    "epochs": stage_record["epochs"],
                    "objective": stage_record["objective"],
                    "status": stage_record["status"],
                    "error": stage_record["error"],
                },
            )

        if stage_index < stages and len(active) > 1:
            ranked = sorted(
                active,
                key=lambda item: (
                    0 if item.get("objective") is not None else 1,
                    -float(item.get("objective") or 0.0),
                    int(item["trialIndex"]),
                ),
            )
            keep_count = max(1, int(math.ceil(len(ranked) / 2.0)))
            survivors = ranked[:keep_count]
            survivor_ids = {trial["trialIndex"] for trial in survivors}
            for trial in active:
                if trial["trialIndex"] not in survivor_ids:
                    trial["status"] = "pruned"
                    trial["prunedStage"] = stage_index
                    ledger.append(
                        study_id,
                        "hpo_trial",
                        {
                            "studyId": study_id,
                            "trialIndex": trial["trialIndex"],
                            "stage": stage_index,
                            "jobId": trial.get("jobId"),
                            "params": dict(trial["params"]),
                            "objective": trial.get("objective"),
                            "status": "pruned",
                        },
                    )
            active = sorted(survivors, key=lambda item: int(item["trialIndex"]))

    completed_trials = [trial for trial in trials if trial.get("objective") is not None]
    ranked_all = sorted(
        completed_trials,
        key=lambda item: (-float(item["objective"]), int(item["trialIndex"])),
    )
    for rank, trial in enumerate(ranked_all, start=1):
        trial["rank"] = rank
        ledger.append(
            study_id,
            "hpo_trial",
            {
                "studyId": study_id,
                "trialIndex": trial["trialIndex"],
                "jobId": trial.get("jobId"),
                "params": dict(trial["params"]),
                "objective": trial.get("objective"),
                "status": trial.get("status"),
                "rank": rank,
            },
        )
    best_trial: dict[str, Any] | None = None
    if ranked_all:
        best = ranked_all[0]
        best_trial = {
            "trialIndex": best["trialIndex"],
            "jobId": best.get("jobId"),
            "params": dict(best["params"]),
            "configDelta": dict(best["params"]),
            "objective": best["objective"],
            "validationBalancedAccuracy": best["objective"],
            "rank": 1,
        }
    study = {
        "studyId": study_id,
        "kind": "hpo",
        "status": "completed" if best_trial is not None else "failed",
        "jobId": job_id,
        "baseJobId": job_id,
        "modelId": model_id,
        "version": version,
        "datasetId": base_config.get("datasetId"),
        "datasetVersion": base_config.get("version"),
        "parameterSpace": space,
        "maxTrials": max_trials,
        "stages": stages,
        "stageEpochs": budgets,
        "objective": "validation_balanced_accuracy",
        "trials": trials,
        "bestTrial": best_trial,
        "bestObjective": best_trial["objective"] if best_trial else None,
        "ledgerRunId": study_id,
        "createdAt": created_at,
        "finishedAt": now_iso(),
        "researchOnly": True,
        "formalA1Gate": "not_executed",
        "thresholdPolicy": "provisional",
        "externalValidation": "blocked",
        "nonClinicalDisclaimer": "HPO 僅供研究與模型選型；非臨床診斷或醫療器材聲明，正式 A1 Gate 尚未執行。",
    }
    saved = store.save(study)
    ledger.append(
        study_id,
        "hpo_study",
        {
            "studyId": study_id,
            "jobId": job_id,
            "status": saved["status"],
            "bestTrial": best_trial,
            "trialCount": len(trials),
            "completedCount": len(completed_trials),
            "stageEpochs": budgets,
        },
    )
    saved["ledgerEventCount"] = len(ledger.list_events(run_id=study_id, limit=5000))
    return saved


__all__ = [
    "HpoStudyStore",
    "default_parameter_space",
    "run_study",
]
