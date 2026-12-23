"""Automation orchestration service for the PyTorch EEG workbench.

This module ties together provenance/holdout governance, data quality checks,
multi-stage HPO, automated golden-holdout evaluation and gate checks,
Champion/Challenger promotion, contract-guarded hot reload/rollback and
retraining triggers. All outputs are research-only and never replace the formal
A1 model-trust gate.
"""

from __future__ import annotations

import copy
import json
import math
import re
import threading
import time
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from ..errors import WorkbenchError
from . import hpo as hpo_module
from .ledger import ExperimentsLedger
from .provenance import (
    DatasetProvenanceStore,
    HoldoutLockStore,
    canonical_json,
    ensure_no_holdout_usage,
    now_iso,
    sha256_bytes,
    sha256_file,
    sha256_json,
)

RESEARCH_ONLY = True
FORMAL_A1_GATE = "not_executed"
THRESHOLD_POLICY = "provisional"
EXTERNAL_VALIDATION = "blocked"
NON_CLINICAL_DISCLAIMER = (
    "研究用途，非臨床診斷或醫療器材聲明；自動化流程不構成正式 A1 Gate 核准，"
    "外部驗證維持 blocked，不代表臨床或外部準確度。"
)

DEFAULT_GATE_POLICY: dict[str, Any] = {
    "minBalancedAccuracy": 0.5,
    "requireBaselineWin": True,
    "minMaskedBalancedAccuracy": 0.4,
    "maxNoiseBalancedAccuracy": 0.7,
    "atol": 1e-4,
    "maxP99LatencyMs": 250.0,
}

_GENESIS_HASH = "0" * 64
_EVAL_ID_RE = re.compile(r"^PTEVAL-[0-9]{4,}$")
_PROMO_ID_RE = re.compile(r"^PTPROM-(\d{4,})$")
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

_PROMOTION_LOCK = threading.RLock()
_DEPLOY_LOCK = threading.RLock()
_TRIGGER_LOCK = threading.RLock()


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{time.time_ns()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _write_immutable(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with path.open("x", encoding="utf-8") as handle:
            handle.write(text)
        try:
            path.chmod(0o444)
        except OSError:
            pass
    except FileExistsError as exc:
        raise WorkbenchError("AUTOMATION_RECORD_CONFLICT", f"不可變紀錄已存在：{path.name}", 409) from exc


def _json_text(payload: Mapping[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def _require_str(value: Any, field: str, *, max_length: int = 256) -> str:
    if not isinstance(value, str):
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須是字串", 400)
    trimmed = value.strip()
    if not trimmed:
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 不可為空", 400)
    if len(trimmed) > max_length:
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 過長", 400)
    return trimmed


def _optional_str(value: Any, field: str, *, max_length: int = 256) -> str | None:
    if value is None:
        return None
    return _require_str(value, field, max_length=max_length)


def _as_bool(value: Any, field: str, *, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須是布林值", 400)


def _as_int(value: Any, field: str, *, minimum: int, maximum: int, default: int | None = None) -> int:
    if value is None:
        if default is not None:
            return int(default)
        raise WorkbenchError("VALIDATION_ERROR", f"缺少 {field}", 400)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須是整數", 400)
    number = int(value)
    if float(value) != float(number) or number < minimum or number > maximum:
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須介於 {minimum}–{maximum}", 400)
    return number


def _as_float(value: Any, field: str, *, minimum: float, maximum: float, default: float | None = None) -> float:
    if value is None:
        if default is not None:
            return float(default)
        raise WorkbenchError("VALIDATION_ERROR", f"缺少 {field}", 400)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須是數值", 400)
    number = float(value)
    if not math.isfinite(number) or number < minimum or number > maximum:
        raise WorkbenchError("VALIDATION_ERROR", f"{field} 必須介於 {minimum}–{maximum}", 400)
    return number


def _normalize_gate_policy(raw: Any, *, payload_atol: Any = None) -> dict[str, Any]:
    if raw is not None and not isinstance(raw, Mapping):
        raise WorkbenchError("GATE_POLICY_INVALID", "gatePolicy 必須是物件", 400)
    raw_map: Mapping[str, Any] = raw or {}
    base_atol = DEFAULT_GATE_POLICY["atol"]
    if payload_atol is not None:
        if isinstance(payload_atol, bool) or not isinstance(payload_atol, (int, float)):
            raise WorkbenchError("GATE_POLICY_INVALID", "atol 必須是數值", 400)
        candidate = float(payload_atol)
        if not (0.0 < candidate <= 1.0):
            raise WorkbenchError("GATE_POLICY_INVALID", "atol 必須介於 0 與 1 之間", 400)
        base_atol = candidate

    def number(name: str, minimum: float, maximum: float, default: float) -> float:
        value = raw_map.get(name)
        if value is None:
            return float(default)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise WorkbenchError("GATE_POLICY_INVALID", f"{name} 必須是數值", 400)
        number_value = float(value)
        if not math.isfinite(number_value) or number_value < minimum or number_value > maximum:
            raise WorkbenchError(
                "GATE_POLICY_INVALID", f"{name} 必須介於 {minimum}–{maximum}", 400
            )
        return number_value

    require_baseline = raw_map.get("requireBaselineWin", DEFAULT_GATE_POLICY["requireBaselineWin"])
    if not isinstance(require_baseline, bool):
        if isinstance(require_baseline, (int, float)) and require_baseline in (0, 1):
            require_baseline = bool(require_baseline)
        else:
            raise WorkbenchError("GATE_POLICY_INVALID", "requireBaselineWin 必須是布林值", 400)
    atol = raw_map.get("atol")
    if atol is None:
        atol_value = base_atol
    else:
        if isinstance(atol, bool) or not isinstance(atol, (int, float)):
            raise WorkbenchError("GATE_POLICY_INVALID", "atol 必須是數值", 400)
        atol_value = float(atol)
        if not math.isfinite(atol_value) or not (0.0 < atol_value <= 1.0):
            raise WorkbenchError("GATE_POLICY_INVALID", "atol 必須介於 0 與 1 之間", 400)
    return {
        "minBalancedAccuracy": number(
            "minBalancedAccuracy", 0.0, 1.0, DEFAULT_GATE_POLICY["minBalancedAccuracy"]
        ),
        "requireBaselineWin": bool(require_baseline),
        "minMaskedBalancedAccuracy": number(
            "minMaskedBalancedAccuracy", 0.0, 1.0, DEFAULT_GATE_POLICY["minMaskedBalancedAccuracy"]
        ),
        "maxNoiseBalancedAccuracy": number(
            "maxNoiseBalancedAccuracy", 0.0, 1.0, DEFAULT_GATE_POLICY["maxNoiseBalancedAccuracy"]
        ),
        "atol": float(atol_value),
        "maxP99LatencyMs": number(
            "maxP99LatencyMs", 0.0001, 600000.0, DEFAULT_GATE_POLICY["maxP99LatencyMs"]
        ),
    }


class _OnnxSessionModel:
    """Callable wrapper so ``HotReloadService`` can warm up ONNX models."""

    def __init__(self, session: Any, input_name: str) -> None:
        self._session = session
        self._input_name = input_name

    def __call__(self, array: Any) -> np.ndarray:
        value = np.asarray(array, dtype=np.float32)
        output = self._session.run(None, {self._input_name: value})[0]
        result = np.asarray(output)
        if not np.all(np.isfinite(result)):
            raise ValueError("ONNX 輸出含非有限數值")
        return result


class AutomationService:
    """Local automation state and workflow façade (research-only)."""

    def __init__(self, manager: Any) -> None:
        if not hasattr(manager, "data_root"):
            raise WorkbenchError("VALIDATION_ERROR", "AutomationService 需要 WorkbenchManager", 400)
        self.manager = manager
        self.data_root = Path(manager.data_root).expanduser().resolve()
        self.root = self.data_root / "pytorch-workbench" / "automation"
        self.evaluations_dir = self.root / "evaluations"
        self.promotions_dir = self.root / "promotions"
        self.deployment_dir = self.root / "deployment"
        self.deployment_state_path = self.deployment_dir / "state.json"
        self.quality_path = self.root / "quality" / "latest.json"
        self.triggers_path = self.root / "triggers" / "latest.json"
        self.provenance = DatasetProvenanceStore(self.data_root)
        self.holdouts = HoldoutLockStore(self.data_root)
        self.ledger = ExperimentsLedger(self.data_root)
        self._lock = threading.RLock()

    # ------------------------------------------------------------------
    # persistence helpers
    # ------------------------------------------------------------------
    def _deployment_state_default(self) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "champion": None,
            "active": None,
            "previous": None,
            "pendingReload": False,
            "reloadHistory": [],
            "updatedAt": None,
        }

    def _load_deployment_state(self) -> dict[str, Any]:
        path = self.deployment_state_path
        if not path.is_file():
            return self._deployment_state_default()
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise WorkbenchError("DEPLOYMENT_STATE_INVALID", "部署狀態檔案無法讀取", 409) from exc
        if not isinstance(payload, dict):
            raise WorkbenchError("DEPLOYMENT_STATE_INVALID", "部署狀態檔案格式無效", 409)
        state = self._deployment_state_default()
        state.update({key: value for key, value in payload.items() if key in state})
        if not isinstance(state.get("reloadHistory"), list):
            state["reloadHistory"] = []
        return state

    def _save_deployment_state(self, state: dict[str, Any]) -> None:
        with self._lock:
            state["updatedAt"] = now_iso()
            _atomic_write(self.deployment_state_path, _json_text(state))

    def _append_reload_history(self, state: dict[str, Any], event: dict[str, Any]) -> None:
        history = list(state.get("reloadHistory") or [])
        history.append(event)
        state["reloadHistory"] = history[-100:]

    def _latest_eval_report_hash(self) -> str:
        if not self.evaluations_dir.is_dir():
            return _GENESIS_HASH
        latest_hash = _GENESIS_HASH
        latest_key: tuple[str, str] = ("", "")
        for path in sorted(self.evaluations_dir.glob("*.json")):
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(payload, dict):
                continue
            report_hash = payload.get("reportSha256")
            if not isinstance(report_hash, str) or len(report_hash) != 64:
                continue
            key = (str(payload.get("createdAt") or ""), str(payload.get("id") or path.stem))
            if key >= latest_key:
                latest_key = key
                latest_hash = report_hash
        return latest_hash

    def _verify_report(self, payload: Mapping[str, Any], path: Path) -> dict[str, Any]:
        stored = payload.get("reportSha256")
        content = {key: value for key, value in payload.items() if key != "reportSha256"}
        if not isinstance(stored, str) or stored != sha256_json(content):
            raise WorkbenchError(
                "EVALUATION_REPORT_INTEGRITY_FAILED",
                f"自動化評測報告 hash 不符：{path.name}",
                409,
            )
        return dict(payload)

    def load_evaluation_report(self, evaluation_id: str) -> dict[str, Any]:
        if not isinstance(evaluation_id, str) or not _EVAL_ID_RE.match(evaluation_id):
            raise WorkbenchError("INVALID_EVALUATION_ID", "無效的自動化評測 id", 400)
        path = self.evaluations_dir / f"{evaluation_id}.json"
        if not path.is_file():
            raise WorkbenchError("EVALUATION_NOT_FOUND", f"找不到自動化評測報告：{evaluation_id}", 404)
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise WorkbenchError("EVALUATION_REPORT_INTEGRITY_FAILED", "自動化評測報告無法讀取", 409) from exc
        if not isinstance(payload, dict):
            raise WorkbenchError("EVALUATION_REPORT_INTEGRITY_FAILED", "自動化評測報告格式無效", 409)
        return self._verify_report(payload, path)

    def list_evaluation_reports(self) -> list[dict[str, Any]]:
        if not self.evaluations_dir.is_dir():
            return []
        reports: list[dict[str, Any]] = []
        for path in sorted(self.evaluations_dir.glob("*.json")):
            if not path.is_file():
                continue
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(payload, dict):
                    continue
                reports.append(self._verify_report(payload, path))
            except (OSError, json.JSONDecodeError, WorkbenchError):
                continue
        reports.sort(key=lambda item: (str(item.get("createdAt") or ""), str(item.get("id") or "")), reverse=True)
        return reports

    def _next_promotion_id(self) -> str:
        highest = 0
        if self.promotions_dir.is_dir():
            for path in self.promotions_dir.glob("PTPROM-*.json"):
                match = _PROMO_ID_RE.match(path.stem)
                if match:
                    highest = max(highest, int(match.group(1)))
        return f"PTPROM-{highest + 1:04d}"

    def _verify_promotion(self, payload: Mapping[str, Any], path: Path) -> dict[str, Any]:
        stored = payload.get("promotionSha256")
        content = {key: value for key, value in payload.items() if key != "promotionSha256"}
        if not isinstance(stored, str) or stored != sha256_json(content):
            raise WorkbenchError(
                "PROMOTION_RECORD_INTEGRITY_FAILED",
                f"晉升紀錄 hash 不符：{path.name}",
                409,
            )
        return dict(payload)

    def list_promotions(self) -> list[dict[str, Any]]:
        if not self.promotions_dir.is_dir():
            return []
        records: list[dict[str, Any]] = []
        for path in sorted(self.promotions_dir.glob("PTPROM-*.json")):
            if not path.is_file():
                continue
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(payload, dict):
                    records.append(self._verify_promotion(payload, path))
            except (OSError, json.JSONDecodeError, WorkbenchError):
                continue
        records.sort(key=lambda item: (str(item.get("createdAt") or ""), str(item.get("promotionId") or "")), reverse=True)
        return records

    def _deployment_summary(self, state: Mapping[str, Any]) -> dict[str, Any]:
        active = state.get("active")
        champion = state.get("champion")

        def summary(record: Any) -> dict[str, Any] | None:
            if not isinstance(record, Mapping):
                return None
            fields = (
                "jobId",
                "evaluationId",
                "modelId",
                "modelName",
                "version",
                "onnxSha256",
                "contractSha256",
                "checkpointSha256",
                "inputShape",
                "balancedAccuracy",
                "macroF1",
                "logLoss",
                "subjectSummary",
                "promotedAt",
            )
            return {key: copy.deepcopy(record.get(key)) for key in fields if key in record}

        return {
            "champion": summary(champion),
            "active": summary(active),
            "previous": summary(state.get("previous")),
            "pendingReload": bool(state.get("pendingReload")),
            "reloadHistory": copy.deepcopy(list(state.get("reloadHistory") or [])),
            "updatedAt": state.get("updatedAt"),
        }

    @staticmethod
    def _record_input_shape(record: Mapping[str, Any]) -> list[int]:
        raw = record.get("inputShape")
        if isinstance(raw, (list, tuple)) and len(raw) >= 1:
            try:
                shape = [int(item) for item in raw]
            except (TypeError, ValueError) as exc:
                raise WorkbenchError("ONNX_ARTIFACT_INTEGRITY_FAILED", "ONNX 輸入形狀無效", 409) from exc
            if all(item > 0 for item in shape):
                return shape
        raise WorkbenchError("ONNX_ARTIFACT_INTEGRITY_FAILED", "ONNX 缺少有效 inputShape", 409)

    def _bundle_from_record(self, record: Mapping[str, Any]) -> Any:
        from backend.deployment import DeploymentError, ModelBundle
        from ..errors import WorkbenchError as _WBError  # noqa: F401

        onnx_path = Path(str(record.get("onnxPath") or ""))
        if not onnx_path.is_file():
            raise WorkbenchError("ONNX_ARTIFACT_MISSING", f"找不到 ONNX 模型：{onnx_path}", 409)
        expected_sha = record.get("onnxSha256")
        if isinstance(expected_sha, str) and expected_sha and sha256_file(onnx_path) != expected_sha:
            raise WorkbenchError("ONNX_ARTIFACT_INTEGRITY_FAILED", "ONNX 模型 SHA-256 不符", 409)
        try:
            import onnxruntime as ort
        except Exception as exc:
            raise WorkbenchError("ONNX_UNAVAILABLE", f"本機無法載入 onnxruntime：{exc}", 409) from exc
        try:
            session = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
            input_name = session.get_inputs()[0].name
        except Exception as exc:
            raise WorkbenchError("RELOAD_FAILED", f"ONNX session 建立失敗：{exc}", 409) from exc
        shape = self._record_input_shape(record)
        model = _OnnxSessionModel(session, input_name)
        try:
            return ModelBundle(
                model_id=str(record.get("modelId") or "unknown"),
                version=str(record.get("version") or "unknown"),
                model=model,
                contract_sha256=record.get("contractSha256"),
                checkpoint_sha256=record.get("checkpointSha256"),
                input_shape=tuple(shape),
                metadata={"evaluationId": record.get("evaluationId"), "jobId": record.get("jobId")},
            )
        except Exception as exc:  # DeploymentError or similar
            raise WorkbenchError("RELOAD_FAILED", f"ModelBundle 建立失敗：{exc}", 409) from exc

    def _hot_service_with_active(self, state: Mapping[str, Any]) -> Any:
        from backend.deployment import HotReloadService

        initial = None
        active = state.get("active")
        if isinstance(active, Mapping):
            try:
                initial = self._bundle_from_record(active)
            except WorkbenchError as exc:
                raise WorkbenchError(
                    "RELOAD_FAILED", f"目前 active 模型無法載入（{exc.code}）：{exc.message}", 409
                ) from exc
        return HotReloadService(initial)

    @staticmethod
    def _dummy_input(shape: Sequence[int]) -> np.ndarray:
        return np.zeros(tuple(int(item) for item in shape), dtype=np.float32)

    # ------------------------------------------------------------------
    # provenance / holdout
    # ------------------------------------------------------------------
    def record_provenance(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        dataset_id = _require_str(payload.get("datasetId") or payload.get("dataset_id"), "datasetId", max_length=128)
        version = _require_str(payload.get("version"), "version", max_length=128)
        previous = self.provenance.get_latest(dataset_id, version)
        from ..datasets import resolve_dataset_files

        _, entries = resolve_dataset_files(self.data_root, dataset_id, version)
        snapshot = self.provenance.record(dataset_id, version, entries)
        holdout = self.holdouts.get(dataset_id, version)
        requested_subjects = (
            payload.get("holdoutSubjects")
            if payload.get("holdoutSubjects") is not None
            else payload.get("holdout_subjects")
            if payload.get("holdout_subjects") is not None
            else payload.get("goldenHoldoutSubjects")
        )
        if requested_subjects is not None:
            holdout = self.lock_holdout(
                {
                    "datasetId": dataset_id,
                    "version": version,
                    "subjects": requested_subjects,
                }
            )["holdout"]
        if previous is None or previous.get("manifestSha256") != snapshot.get("manifestSha256"):
            self.ledger.append(
                f"provenance:{dataset_id}@{version}",
                "provenance_recorded",
                {
                    "datasetId": dataset_id,
                    "version": version,
                    "manifestSha256": snapshot["manifestSha256"],
                    "fileCount": snapshot.get("fileCount"),
                    "subjectCount": snapshot.get("subjectCount"),
                },
            )
        result: dict[str, Any] = {
            "provenance": snapshot,
            "provenanceSha256": snapshot["manifestSha256"],
            "manifestSha256": snapshot["manifestSha256"],
            "holdout": holdout,
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }
        return result

    def verify_provenance(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        dataset_id = _require_str(payload.get("datasetId") or payload.get("dataset_id"), "datasetId", max_length=128)
        version = _require_str(payload.get("version"), "version", max_length=128)
        from ..datasets import resolve_dataset_files

        _, entries = resolve_dataset_files(self.data_root, dataset_id, version)
        latest = self.provenance.get_latest(dataset_id, version)
        if latest is None:
            raise WorkbenchError("PROVENANCE_MISSING", "尚未記錄資料 provenance", 404)
        requested_sha = payload.get("manifestSha256") or payload.get("provenanceSha256")
        if requested_sha is not None:
            requested_sha = _require_str(requested_sha, "manifestSha256", max_length=64)
            snapshot = self.provenance.get_snapshot(dataset_id, version, requested_sha)
            if snapshot is None:
                raise WorkbenchError("PROVENANCE_MISSING", "找不到指定的 provenance snapshot", 404)
            verification = self.provenance.verify(dataset_id, version, entries)
            verification["requestedManifestSha256"] = requested_sha
            verification["requestedSnapshotMatchesLatest"] = requested_sha == latest.get("manifestSha256")
        else:
            verification = self.provenance.verify(dataset_id, version, entries)
        return {
            "verification": verification,
            "verified": bool(verification.get("verified")),
            "provenance": verification,
            "provenanceSha256": verification.get("manifestSha256"),
        }

    def lock_holdout(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        dataset_id = _require_str(payload.get("datasetId") or payload.get("dataset_id"), "datasetId", max_length=128)
        version = _require_str(payload.get("version"), "version", max_length=128)
        subjects_raw = (
            payload.get("subjects")
            if payload.get("subjects") is not None
            else payload.get("holdoutSubjects")
            if payload.get("holdoutSubjects") is not None
            else payload.get("subjectIds")
        )
        if not isinstance(subjects_raw, (list, tuple)) or not subjects_raw:
            raise WorkbenchError("HOLDOUT_LOCK_INVALID", "golden holdout 受試者清單不可為空", 400)
        subjects = sorted(dict.fromkeys(_require_str(item, "subjects", max_length=128) for item in subjects_raw))
        dataset = self.manager._dataset_entry(dataset_id, version)
        unknown = sorted(set(subjects) - {str(item) for item in dataset.get("subjects", [])})
        if unknown:
            raise WorkbenchError(
                "HOLDOUT_LOCK_INVALID",
                f"golden holdout 含不存在的受試者：{', '.join(unknown)}",
                400,
            )
        latest = self.provenance.get_latest(dataset_id, version)
        if latest is None:
            raise WorkbenchError("PROVENANCE_MISSING", "鎖定 golden holdout 前必須先記錄資料 provenance", 404)
        existing = self.holdouts.get(dataset_id, version)
        before_sha = existing.get("lockSha256") if isinstance(existing, dict) else None
        holdout = self.holdouts.lock(
            dataset_id,
            version,
            subjects,
            provenance_sha256=latest["manifestSha256"],
        )
        if before_sha != holdout.get("lockSha256"):
            self.ledger.append(
                f"holdout:{dataset_id}@{version}",
                "holdout_locked",
                {
                    "datasetId": dataset_id,
                    "version": version,
                    "lockSha256": holdout["lockSha256"],
                    "subjectIds": holdout.get("subjectIds"),
                    "provenanceSha256": holdout.get("provenanceSha256"),
                },
            )
        return {
            "holdout": holdout,
            "lock": holdout,
            "lockSha256": holdout["lockSha256"],
            "provenanceSha256": holdout.get("provenanceSha256"),
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }

    # ------------------------------------------------------------------
    # quality
    # ------------------------------------------------------------------
    def check_quality(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if payload is None:
            payload = {}
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        from ..datasets import extract_epochs, resolve_dataset_files, select_subject_files

        job: dict[str, Any] | None = None
        job_id = payload.get("jobId")
        if job_id is not None:
            job = self.manager.get_job(_require_str(job_id, "jobId", max_length=64))
        dataset_id = payload.get("datasetId") or (job or {}).get("config", {}).get("datasetId")
        version = payload.get("version") or (job or {}).get("config", {}).get("version")
        if dataset_id is None or version is None:
            raise WorkbenchError("VALIDATION_ERROR", "需要 datasetId 與 version（或提供 jobId）", 400)
        dataset_id = _require_str(dataset_id, "datasetId", max_length=128)
        version = _require_str(version, "version", max_length=128)
        entries = resolve_dataset_files(self.data_root, dataset_id, version)[1]
        dataset = self.manager._dataset_entry(dataset_id, version)

        contract: dict[str, Any] | None = None
        meta: dict[str, Any] | None = None
        if job is not None:
            job_dir = self.manager.jobs_dir / job["id"]
            meta_path = job_dir / "model_meta.json"
            if meta_path.is_file():
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    meta = None
            if isinstance(meta, dict) and "preprocessing_contract" in meta:
                from backend.preprocessing_contract import PreprocessingContractError, validate_contract

                try:
                    contract = validate_contract(meta.get("preprocessing_contract"))
                except PreprocessingContractError as exc:
                    raise WorkbenchError(exc.code, exc.message, 409) from exc

        subjects_raw = payload.get("subjects")
        if subjects_raw is None and job is not None and payload.get("split") in (None, "train"):
            subjects = list((job.get("split") or {}).get("trainSubjects") or dataset.get("subjects") or [])
        elif subjects_raw is not None:
            if not isinstance(subjects_raw, (list, tuple)):
                raise WorkbenchError("VALIDATION_ERROR", "subjects 必須是陣列", 400)
            subjects = sorted(dict.fromkeys(_require_str(item, "subjects", max_length=128) for item in subjects_raw))
        else:
            subjects = list(dataset.get("subjects") or [])
        config = dict((job or {}).get("config") or {})
        max_files = _as_int(
            payload.get("maxFilesPerSubject"),
            "maxFilesPerSubject",
            minimum=1,
            maximum=64,
            default=int(config.get("maxFilesPerSubject", 6) or 6),
        )
        max_epochs = _as_int(
            payload.get("maxEpochsPerRecording"),
            "maxEpochsPerRecording",
            minimum=1,
            maximum=512,
            default=int(config.get("maxEpochsPerRecording", 8) or 8),
        )
        flatline = _as_float(
            payload.get("flatlineStdUv"),
            "flatlineStdUv",
            minimum=0.0,
            maximum=100.0,
            default=0.05,
        )
        iqr_k = _as_float(payload.get("iqrK"), "iqrK", minimum=0.1, maximum=20.0, default=3.0)
        files = select_subject_files(entries, subjects, max_files_per_subject=max_files)
        if not files:
            raise WorkbenchError("DATASET_SPLIT_INVALID", "指定受試者沒有可用 EEG 檔案", 409)
        try:
            data = extract_epochs(files, max_epochs_per_recording=max_epochs, contract=contract)
        except WorkbenchError:
            raise
        epochs = np.asarray(data["epochs"])
        labels = np.asarray(data["labels"])
        metadata_list = list(data.get("metadata") or [])
        if contract is not None and contract.get("spatial_alignment", {}).get("enabled"):
            if not isinstance(meta, dict):
                raise WorkbenchError("EA_CALIBRATION_MISSING", "EA 模型缺少 model metadata", 409)
            from ..worker import _apply_frozen_ea_from_meta

            epochs = _apply_frozen_ea_from_meta(epochs, contract, meta)
        from .quality import check_channel_quality, reject_iqr_epochs

        channel_quality = check_channel_quality(
            epochs, list(data["channel_names"]), flatline_std_uv=flatline
        )
        iqr_result = reject_iqr_epochs(epochs, labels, metadata_list, k=iqr_k)
        iqr_summary = {
            key: value
            for key, value in iqr_result.items()
            if key not in {"keptEpochs", "keptLabels", "keptMetadata", "mask"}
        }
        iqr_summary["removedIndices"] = list(iqr_summary.get("removedIndices") or [])[:100]
        report_core: dict[str, Any] = {
            "datasetId": dataset_id,
            "version": version,
            "subjects": sorted(set(str(item.get("subject")) for item in metadata_list if item.get("subject"))) or subjects,
            "requestedSubjects": subjects,
            "split": "train" if job is not None and payload.get("subjects") is None else "selected",
            "sourceJobId": job["id"] if job is not None else None,
            "fileCount": len(files),
            "epochCount": int(len(epochs)),
            "labels": [int(item) for item in labels.tolist()],
            "channelNames": list(data["channel_names"]),
            "channelQuality": channel_quality,
            "flatlineChannels": list(channel_quality.get("flatlineChannels") or []),
            "iqr": iqr_summary,
            "iqrRemovedCount": int(iqr_summary.get("removedCount", 0)),
            "thresholds": {"flatlineStdUv": flatline, "iqrK": iqr_k},
            "checkedAt": now_iso(),
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }
        report = {**report_core, "reportSha256": sha256_json(report_core)}
        _atomic_write(self.quality_path, _json_text(report))
        return {
            "quality": report,
            "report": report,
            "channelQuality": channel_quality,
            "iqr": iqr_summary,
        }

    def _read_latest_quality(self) -> dict[str, Any] | None:
        if not self.quality_path.is_file():
            return None
        try:
            payload = json.loads(self.quality_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(payload, dict):
            return None
        stored = payload.get("reportSha256")
        content = {key: value for key, value in payload.items() if key != "reportSha256"}
        if not isinstance(stored, str) or stored != sha256_json(content):
            return None
        return payload

    # ------------------------------------------------------------------
    # HPO
    # ------------------------------------------------------------------
    def run_hpo(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if payload is None:
            payload = {}
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        request = {key: value for key, value in payload.items() if value is not None}
        if request.get("jobId") is None and request.get("baseJobId") is not None:
            request["jobId"] = request.get("baseJobId")
        job_id = request.get("jobId")
        if not isinstance(job_id, str) or not job_id.strip():
            raise WorkbenchError("HPO_CONFIG_INVALID", "HPO 需要已完成的基準 jobId", 400)
        request["jobId"] = job_id.strip()
        return hpo_module.run_study(self.manager, request["jobId"], request)

    def submit_hpo(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        return self.run_hpo(payload)

    # ------------------------------------------------------------------
    # automated evaluation & gate
    # ------------------------------------------------------------------
    def _build_gate_checks(
        self,
        *,
        job: Mapping[str, Any],
        latest_provenance: Mapping[str, Any],
        holdout: Mapping[str, Any],
        result: Mapping[str, Any],
        policy: Mapping[str, Any],
    ) -> dict[str, Any]:
        checks: list[dict[str, Any]] = []
        bound_provenance = job.get("provenanceSha256")
        latest_sha = latest_provenance.get("manifestSha256")
        prov_ok = bool(bound_provenance and latest_sha and bound_provenance == latest_sha)
        if not bound_provenance:
            prov_reason = "job 缺少 provenance 綁定；請先記錄 provenance 後重新訓練"
        elif bound_provenance != latest_sha:
            prov_reason = "job 綁定的 provenance 與最新資料 manifest 不同；資料可能已變更"
        else:
            prov_reason = None
        checks.append(
            {
                "check_id": "provenance_binding",
                "id": "provenance_binding",
                "status": "passed" if prov_ok else "failed",
                "reason": prov_reason,
                "observed": {
                    "jobProvenanceSha256": bound_provenance,
                    "latestProvenanceSha256": latest_sha,
                    "latestFileCount": latest_provenance.get("fileCount"),
                },
            }
        )

        split = dict(job.get("split") or {})
        holdout_subjects = sorted(str(item) for item in holdout.get("subjectIds") or [])
        job_test = sorted(str(item) for item in split.get("testSubjects") or [])
        lock_bound = bool(
            holdout.get("provenanceSha256")
            and latest_sha
            and holdout.get("provenanceSha256") == latest_sha
        )
        job_lock_bound = bool(
            job.get("holdoutLockSha256")
            and holdout.get("lockSha256")
            and job.get("holdoutLockSha256") == holdout.get("lockSha256")
        )
        split_matches = bool(job_test and holdout_subjects and job_test == holdout_subjects)
        train_val = [str(item) for item in (split.get("trainSubjects") or []) + (split.get("validationSubjects") or [])]
        overlap = sorted(set(train_val) & set(holdout_subjects))
        holdout_ok = bool(lock_bound and job_lock_bound and split_matches and not overlap)
        holdout_reasons: list[str] = []
        if not lock_bound:
            holdout_reasons.append("holdout 鎖未綁定最新 provenance")
        if not job_lock_bound:
            holdout_reasons.append("job 未綁定目前 holdout 鎖")
        if not split_matches:
            holdout_reasons.append("job test split 與 golden holdout 不一致")
        if overlap:
            holdout_reasons.append("train／validation 與 golden holdout 重疊")
        checks.append(
            {
                "check_id": "holdout_lock",
                "id": "holdout_lock",
                "status": "passed" if holdout_ok else "failed",
                "reason": "；".join(holdout_reasons) if holdout_reasons else None,
                "observed": {
                    "holdoutSubjects": holdout_subjects,
                    "jobTestSubjects": job_test,
                    "lockSha256": holdout.get("lockSha256"),
                    "jobHoldoutLockSha256": job.get("holdoutLockSha256"),
                    "provenanceSha256": holdout.get("provenanceSha256"),
                    "lockBoundToLatest": lock_bound,
                },
            }
        )

        balanced = result.get("balancedAccuracy")
        log_loss = result.get("logLoss")
        finite_balanced = isinstance(balanced, (int, float)) and not isinstance(balanced, bool) and math.isfinite(float(balanced))
        finite_log_loss = isinstance(log_loss, (int, float)) and not isinstance(log_loss, bool) and math.isfinite(float(log_loss))
        primary_passed = bool(
            finite_balanced
            and float(balanced) >= float(policy["minBalancedAccuracy"])
            and finite_log_loss
            and float(log_loss) >= 0.0
        )
        primary_reasons: list[str] = []
        if not finite_balanced:
            primary_reasons.append("balancedAccuracy 無效")
        elif float(balanced) < float(policy["minBalancedAccuracy"]):
            primary_reasons.append("balancedAccuracy 低於門檻")
        if not finite_log_loss:
            primary_reasons.append("logLoss 缺失或非有限值")
        checks.append(
            {
                "check_id": "primary_metrics",
                "id": "primary_metrics",
                "status": "passed" if primary_passed else "failed",
                "reason": "；".join(primary_reasons) if primary_reasons else None,
                "observed": {
                    "balancedAccuracy": balanced if finite_balanced else None,
                    "minBalancedAccuracy": policy["minBalancedAccuracy"],
                    "logLoss": log_loss if finite_log_loss else None,
                    "macroF1": result.get("macroF1"),
                    "cohenKappa": result.get("cohenKappa"),
                },
            }
        )

        ladder = result.get("baselineLadder") if isinstance(result.get("baselineLadder"), Mapping) else {}
        comparisons = ladder.get("comparisons") if isinstance(ladder.get("comparisons"), Mapping) else {}
        if policy["requireBaselineWin"]:
            baseline_passed = bool(
                ladder.get("entries")
                and comparisons.get("traditionalAvailable") is True
                and comparisons.get("championBeatsDummy") is True
                and comparisons.get("championBeatsTraditional") is True
            )
            baseline_reason = None if baseline_passed else "Champion 未勝過 Dummy 或最佳傳統 baseline（或傳統 baseline 不可用）"
        else:
            baseline_passed = True
            baseline_reason = None
        checks.append(
            {
                "check_id": "baseline_ladder",
                "id": "baseline_ladder",
                "status": "passed" if baseline_passed else "failed",
                "reason": baseline_reason,
                "observed": {
                    "requireBaselineWin": policy["requireBaselineWin"],
                    "comparisons": copy.deepcopy(comparisons),
                    "fitSplit": ladder.get("fitSplit"),
                },
            }
        )

        pressure = result.get("pressureTests") if isinstance(result.get("pressureTests"), Mapping) else {}
        mask = pressure.get("channelMasking") if isinstance(pressure.get("channelMasking"), Mapping) else {}
        if mask.get("executed") is True:
            masked_bal = mask.get("balancedAccuracy")
            mask_finite = isinstance(masked_bal, (int, float)) and not isinstance(masked_bal, bool) and math.isfinite(float(masked_bal))
            mask_passed = bool(mask_finite and float(masked_bal) >= float(policy["minMaskedBalancedAccuracy"]))
            mask_status = "passed" if mask_passed else "failed"
            mask_reason = (
                None
                if mask_passed
                else ("Fp1/Fp2 遮蔽後 balancedAccuracy 低於門檻" if mask_finite else "Fp1/Fp2 遮蔽指標無效")
            )
        else:
            mask_status = "not_executed"
            mask_reason = str(mask.get("reason") or "channel_masking_not_executed")
        checks.append(
            {
                "check_id": "channel_masking_stress",
                "id": "channel_masking_stress",
                "status": mask_status,
                "reason": mask_reason,
                "observed": {
                    "executed": mask.get("executed") is True,
                    "maskedChannels": copy.deepcopy(mask.get("maskedChannels")),
                    "balancedAccuracy": mask.get("balancedAccuracy"),
                    "minMaskedBalancedAccuracy": policy["minMaskedBalancedAccuracy"],
                    "epochCount": mask.get("epochCount"),
                },
            }
        )

        noise = pressure.get("frequencyNoise") if isinstance(pressure.get("frequencyNoise"), Mapping) else {}
        if noise.get("executed") is True:
            noise_bal = noise.get("balancedAccuracy")
            noise_finite = isinstance(noise_bal, (int, float)) and not isinstance(noise_bal, bool) and math.isfinite(float(noise_bal))
            noise_passed = bool(noise_finite and float(noise_bal) <= float(policy["maxNoiseBalancedAccuracy"]))
            noise_status = "passed" if noise_passed else "failed"
            noise_reason = (
                None
                if noise_passed
                else ("純雜訊 balancedAccuracy 高於門檻（可能過度敏感）" if noise_finite else "純雜訊壓力指標無效")
            )
        else:
            noise_status = "not_executed"
            noise_reason = str(noise.get("reason") or "frequency_noise_not_executed")
        checks.append(
            {
                "check_id": "frequency_stress",
                "id": "frequency_stress",
                "status": noise_status,
                "reason": noise_reason,
                "observed": {
                    "executed": noise.get("executed") is True,
                    "balancedAccuracy": noise.get("balancedAccuracy"),
                    "maxNoiseBalancedAccuracy": policy["maxNoiseBalancedAccuracy"],
                    "frequenciesHz": copy.deepcopy(noise.get("frequenciesHz")),
                    "epochCount": noise.get("epochCount"),
                },
            }
        )

        onnx_report = result.get("onnx") if isinstance(result.get("onnx"), Mapping) else {}
        max_diff = onnx_report.get("maxAbsDiff")
        diff_finite = isinstance(max_diff, (int, float)) and not isinstance(max_diff, bool) and math.isfinite(float(max_diff))
        parity_passed = bool(
            onnx_report.get("parityPassed") is True
            and diff_finite
            and float(max_diff) <= float(policy["atol"])
        )
        checks.append(
            {
                "check_id": "onnx_parity",
                "id": "onnx_parity",
                "status": "passed" if parity_passed else "failed",
                "reason": None if parity_passed else "ONNX 數值 parity 超出容差或未通過",
                "observed": {
                    "parityPassed": onnx_report.get("parityPassed") is True,
                    "maxAbsDiff": max_diff if diff_finite else None,
                    "atol": policy["atol"],
                    "opsetVersion": onnx_report.get("opsetVersion"),
                },
            }
        )

        latency = onnx_report.get("latency") if isinstance(onnx_report.get("latency"), Mapping) else {}
        p99 = onnx_report.get("p99LatencyMs")
        if p99 is None:
            p99 = latency.get("p99Ms")
        p99_finite = isinstance(p99, (int, float)) and not isinstance(p99, bool) and math.isfinite(float(p99))
        latency_passed = bool(p99_finite and float(p99) <= float(policy["maxP99LatencyMs"]))
        checks.append(
            {
                "check_id": "p99_latency",
                "id": "p99_latency",
                "status": "passed" if latency_passed else "failed",
                "reason": None if latency_passed else "ONNX CPU P99 latency 高於門檻或無效",
                "observed": {
                    "p99LatencyMs": float(p99) if p99_finite else None,
                    "maxP99LatencyMs": policy["maxP99LatencyMs"],
                    "samples": latency.get("samples"),
                },
            }
        )

        passed_count = sum(1 for item in checks if item["status"] == "passed")
        failed_count = sum(1 for item in checks if item["status"] == "failed")
        not_executed_count = sum(1 for item in checks if item["status"] == "not_executed")
        if failed_count:
            overall_status = "failed"
        elif not_executed_count:
            overall_status = "not_executed"
        else:
            overall_status = "passed"
        return {
            "policy": dict(policy),
            "checks": checks,
            "overall": {
                "status": overall_status,
                "passed": overall_status == "passed",
                "checkCount": len(checks),
                "passedCount": passed_count,
                "failedCount": failed_count,
                "notExecutedCount": not_executed_count,
            },
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }

    def evaluate_automation(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        job_id = _require_str(payload.get("jobId"), "jobId", max_length=64)
        job = self.manager.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能對已完成的訓練工作執行自動化評測", 409)
        job_dir = self.manager.jobs_dir / job_id
        if not (job_dir / "model_meta.json").is_file() or not (job_dir / "checkpoint.pt").is_file():
            raise WorkbenchError("CHECKPOINT_NOT_FOUND", "找不到訓練工作的模型快照或 checkpoint", 404)
        config = dict(job.get("config") or {})
        dataset_id = _require_str(
            payload.get("datasetId") or config.get("datasetId"), "datasetId", max_length=128
        )
        version = _require_str(
            payload.get("version") or payload.get("datasetVersion") or config.get("version"),
            "version",
            max_length=128,
        )
        latest_provenance = self.provenance.get_latest(dataset_id, version)
        if latest_provenance is None:
            raise WorkbenchError("PROVENANCE_MISSING", "自動化評測前必須先記錄資料 provenance", 404)
        holdout = self.holdouts.get(dataset_id, version)
        if holdout is None:
            raise WorkbenchError("HOLDOUT_LOCK_MISSING", "自動化評測前必須先鎖定 golden holdout", 404)
        holdout_subjects = sorted(str(item) for item in holdout.get("subjectIds") or [])
        if not holdout_subjects:
            raise WorkbenchError("HOLDOUT_LOCK_MISSING", "golden holdout 清單不可為空", 404)
        split = dict(job.get("split") or {})
        train_subjects = [str(item) for item in split.get("trainSubjects") or []]
        validation_subjects = [str(item) for item in split.get("validationSubjects") or []]
        ensure_no_holdout_usage(holdout, train_subjects + validation_subjects, purpose="training")

        # Ensure lock subjects still exist in the dataset; worker validates files.
        policy_raw = payload.get("gatePolicy") if payload.get("gatePolicy") is not None else payload.get("policy")
        policy = _normalize_gate_policy(policy_raw, payload_atol=payload.get("atol"))
        policy_overridden = bool(policy_raw is not None or payload.get("atol") is not None)
        latency_warmup = _as_int(
            payload.get("latencyWarmup"), "latencyWarmup", minimum=0, maximum=50, default=3
        )
        latency_iterations = _as_int(
            payload.get("latencyIterations"), "latencyIterations", minimum=1, maximum=200, default=25
        )
        max_epochs_raw = payload.get("maxEpochsPerRecording")
        max_epochs = (
            _as_int(max_epochs_raw, "maxEpochsPerRecording", minimum=1, maximum=512)
            if max_epochs_raw is not None
            else int(config.get("maxEpochsPerRecording", 8) or 8)
        )
        operator = _optional_str(payload.get("operator") or payload.get("registeredBy"), "operator", max_length=128)
        evaluated_by = operator or "automation-evaluation"
        notes = _optional_str(payload.get("notes"), "notes", max_length=2000)

        eval_id = self.manager.allocate_evaluation_id()
        onnx_dir = job_dir / "automation-onnx"
        spec: dict[str, Any] = {
            "mode": "automated_evaluate",
            "work_dir": str(job_dir),
            "result_path": str(job_dir / f"automation-eval-{eval_id}.json"),
            "job_dir": str(job_dir),
            "data_root": str(self.data_root),
            "dataset_id": dataset_id,
            "dataset_version": version,
            "holdout_subjects": holdout_subjects,
            "train_subjects": train_subjects,
            "max_files_per_subject": int(config.get("maxFilesPerSubject", 6) or 6),
            "max_epochs_per_recording": int(max_epochs),
            "train_max_files_per_subject": int(config.get("maxFilesPerSubject", 6) or 6),
            "train_max_epochs_per_recording": int(config.get("maxEpochsPerRecording", 8) or 8),
            "onnx_dir": str(onnx_dir),
            "evaluation_id": eval_id,
            "atol": policy["atol"],
            "latency_warmup": latency_warmup,
            "latency_iterations": latency_iterations,
            "expected_contract_sha256": job.get("contractSha256") or job.get("contract_sha256"),
        }
        if isinstance(payload.get("challengerMetrics"), Mapping):
            spec["challenger_metrics"] = dict(payload["challengerMetrics"])
        timeout = max(60, int(getattr(self.manager, "_eval_timeout_seconds", 180) or 180))
        started_at = now_iso()
        started_monotonic = time.monotonic()
        result, failure = self.manager._run_worker(
            spec, job_dir / f"automation-eval-{eval_id}-spec.json", timeout
        )
        if failure or not result or result.get("status") != "completed":
            code = str((result or {}).get("code") or "AUTOMATED_EVALUATION_FAILED")
            message = str((result or {}).get("error") or failure or "自動化評測未完成")
            if code in {
                "CONTRACT_MISMATCH",
                "STATS_HASH_MISMATCH",
                "MODEL_INPUT_MISMATCH",
                "CONTRACT_BINDING_INVALID",
                "LEGACY_METADATA_MIXED",
                "CONTRACT_MISSING",
                "CHECKPOINT_HASH_MISMATCH",
                "MODEL_SNAPSHOT_MODIFIED",
                "EA_CALIBRATION_MISSING",
                "EA_CALIBRATION_HASH_MISMATCH",
                "EA_CONTRACT_MISMATCH",
                "PARITY_TOLERANCE_EXCEEDED",
                "ONNX_UNAVAILABLE",
                "ONNX_LATENCY_FAILED",
                "DATASET_SPLIT_INVALID",
            }:
                raise WorkbenchError(code, message, 409)
            if code.startswith("INVALID_"):
                raise WorkbenchError(code, message, 400)
            raise WorkbenchError(code, message, 409)

        gate = self._build_gate_checks(
            job=job,
            latest_provenance=latest_provenance,
            holdout=holdout,
            result=result,
            policy=policy,
        )
        gate["policyOverridden"] = policy_overridden
        gate["requestedPolicy"] = copy.deepcopy(policy_raw) if isinstance(policy_raw, Mapping) else None
        gate["gateReportSha256"] = sha256_json(
            {key: value for key, value in gate.items() if key != "gateReportSha256"}
        )

        onnx_report = dict(result.get("onnx") or {})
        onnx_path = Path(str(onnx_report.get("path") or ""))
        if not onnx_path.is_file():
            candidate = onnx_dir / str(onnx_report.get("filename") or f"{eval_id}.onnx")
            if candidate.is_file():
                onnx_path = candidate
            else:
                raise WorkbenchError("ONNX_ARTIFACT_MISSING", "自動化評測未產生 ONNX 模型", 409)
        if not onnx_report.get("sha256"):
            onnx_report["sha256"] = sha256_file(onnx_path)
        onnx_report["path"] = str(onnx_path)
        result["onnx"] = onnx_report

        try:
            from backend.model_trust.registry import ArtifactRegistry
            from backend.model_trust.errors import ModelTrustError

            artifact = ArtifactRegistry(self.data_root).register(
                {
                    "sha256": onnx_report["sha256"],
                    "format": "onnx",
                    "sizeBytes": int(onnx_report.get("sizeBytes") or onnx_path.stat().st_size),
                    "artifactType": "model_artifact",
                    "jobId": job_id,
                    "modelId": job.get("modelId"),
                    "version": job.get("version"),
                    "contractSha256": result.get("contract_sha256") or result.get("contractSha256"),
                    "checkpointSha256": result.get("checkpointSha256") or job.get("checkpointSha256"),
                    "registeredBy": evaluated_by,
                    "note": f"研究自動化評測 ONNX 匯出（{eval_id}）；非臨床用途，正式 A1 Gate 未執行。",
                },
                registered_by=evaluated_by,
            )
            artifact_summary = {
                "artifactId": artifact.get("artifact_id"),
                "sha256": artifact.get("sha256"),
                "format": artifact.get("format"),
                "recordSha256": artifact.get("record_sha256"),
            }
        except ModelTrustError as exc:
            raise WorkbenchError("ARTIFACT_REGISTRATION_FAILED", exc.message, exc.status_code) from exc

        previous_report_sha = self._latest_eval_report_hash()
        duration_ms = round((time.monotonic() - started_monotonic) * 1000.0, 1)
        report_core: dict[str, Any] = {
            "id": eval_id,
            "evaluationId": eval_id,
            "type": "automation_gate_evaluation",
            "jobId": job_id,
            "modelId": job.get("modelId"),
            "modelName": job.get("modelName"),
            "version": job.get("version"),
            "datasetId": dataset_id,
            "datasetVersion": version,
            "split": "golden_holdout",
            "evaluationSplit": "golden_holdout",
            "subjects": list(result.get("subjects") or holdout_subjects),
            "fileCount": int(result.get("fileCount") or 0),
            "epochCount": int(result.get("epochCount") or 0),
            "status": "completed",
            "metrics": list(result.get("metrics") or []),
            "accuracy": result.get("accuracy"),
            "balancedAccuracy": result.get("balancedAccuracy"),
            "macroF1": result.get("macroF1"),
            "cohenKappa": result.get("cohenKappa"),
            "logLoss": result.get("logLoss"),
            "aurocMacro": result.get("aurocMacro"),
            "auprcMacro": result.get("auprcMacro"),
            "ece": result.get("ece"),
            "brierScore": result.get("brierScore"),
            "confusionMatrix": result.get("confusionMatrix"),
            "confusionMatrixNormalized": result.get("confusionMatrixNormalized"),
            "perClass": result.get("perClass"),
            "calibration": result.get("calibration"),
            "roc": result.get("roc"),
            "perSubject": result.get("perSubject"),
            "subjectSummary": result.get("subjectSummary"),
            "baselineLadder": result.get("baselineLadder"),
            "pressureTests": result.get("pressureTests"),
            "onnx": onnx_report,
            "dataQuality": result.get("dataQuality"),
            "environment": result.get("environment"),
            "config": config,
            "contractStatus": result.get("contractStatus"),
            "contractSha256": result.get("contract_sha256") or result.get("contractSha256"),
            "contract_sha256": result.get("contract_sha256"),
            "statsSha256": result.get("stats_sha256") or result.get("statsSha256"),
            "stats_sha256": result.get("stats_sha256"),
            "checkpointSha256": result.get("checkpointSha256") or job.get("checkpointSha256"),
            "warnings": list(result.get("warnings") or []),
            "gate": gate,
            "gateStatus": gate["overall"]["status"],
            "gateDecision": gate,
            "gatePolicy": policy,
            "gatePolicyOverridden": policy_overridden,
            "gateReportSha256": gate["gateReportSha256"],
            "provenance": {
                "manifestSha256": latest_provenance.get("manifestSha256"),
                "jobProvenanceSha256": job.get("provenanceSha256"),
                "fileCount": latest_provenance.get("fileCount"),
                "subjectCount": latest_provenance.get("subjectCount"),
            },
            "holdout": {
                "lockSha256": holdout.get("lockSha256"),
                "subjectIds": holdout_subjects,
                "provenanceSha256": holdout.get("provenanceSha256"),
            },
            "artifact": artifact_summary,
            "previousReportSha256": previous_report_sha,
            "createdAt": started_at,
            "finishedAt": result.get("finishedAt") or now_iso(),
            "durationMs": duration_ms,
            "notes": notes,
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "a1Eligible": False,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }
        report_sha = sha256_json(report_core)
        report = {**report_core, "reportSha256": report_sha}
        self.evaluations_dir.mkdir(parents=True, exist_ok=True)
        report_path = self.evaluations_dir / f"{eval_id}.json"
        _write_immutable(report_path, _json_text(report))
        try:
            self.manager.append_automation_evaluation(report)
        except WorkbenchError:
            raise
        ledger_event = self.ledger.append(
            eval_id,
            "automation_evaluation",
            {
                "evaluationId": eval_id,
                "jobId": job_id,
                "reportSha256": report_sha,
                "gateStatus": gate["overall"]["status"],
                "balancedAccuracy": report.get("balancedAccuracy"),
                "macroF1": report.get("macroF1"),
                "logLoss": report.get("logLoss"),
                "onnxSha256": onnx_report.get("sha256"),
                "artifactId": artifact_summary.get("artifactId"),
                "reportPath": str(report_path),
            },
        )
        gate_event = self.ledger.append(
            eval_id,
            "gate_decision",
            {
                "evaluationId": eval_id,
                "reportSha256": report_sha,
                "gateStatus": gate["overall"]["status"],
                "gateReportSha256": gate["gateReportSha256"],
                "policy": policy,
                "checks": [
                    {
                        "check_id": item["check_id"],
                        "status": item["status"],
                        "reason": item.get("reason"),
                    }
                    for item in gate["checks"]
                ],
            },
        )
        report["ledgerEvents"] = {
            "evaluationSeq": ledger_event.get("seq"),
            "gateSeq": gate_event.get("seq"),
        }
        return report

    # ------------------------------------------------------------------
    # promotion / deployment / rollback
    # ------------------------------------------------------------------
    def _candidate_record_from_report(self, report: Mapping[str, Any]) -> dict[str, Any]:
        job_id = report.get("jobId")
        if not isinstance(job_id, str) or not job_id:
            raise WorkbenchError("INVALID_EVALUATION_REPORT", "評測報告缺少 jobId", 409)
        job = self.manager.get_job(job_id)
        onnx_report = report.get("onnx") if isinstance(report.get("onnx"), Mapping) else {}
        onnx_path = Path(str(onnx_report.get("path") or ""))
        if not onnx_path.is_file():
            filename = str(onnx_report.get("filename") or f"{report.get('id')}.onnx")
            candidate = self.manager.jobs_dir / job_id / "automation-onnx" / filename
            if candidate.is_file():
                onnx_path = candidate
        if not onnx_path.is_file():
            raise WorkbenchError("ONNX_ARTIFACT_MISSING", "晉升模型缺少 ONNX 檔案", 409)
        actual_sha = sha256_file(onnx_path)
        expected_sha = onnx_report.get("sha256")
        if isinstance(expected_sha, str) and expected_sha and expected_sha != actual_sha:
            raise WorkbenchError("ONNX_ARTIFACT_INTEGRITY_FAILED", "ONNX 檔案 SHA-256 與評測報告不符", 409)
        input_shape = onnx_report.get("inputShape")
        if not isinstance(input_shape, (list, tuple)) or not input_shape:
            shape = [1, 1, int(job.get("config", {}).get("fChannels", 0) or 0), 0]
            # Fallback from job meta when report did not carry inputShape.
            meta_path = self.manager.jobs_dir / job_id / "model_meta.json"
            if meta_path.is_file():
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                    input_shape = [1, 1, int(meta.get("channels")), int(meta.get("samples"))]
                except (OSError, json.JSONDecodeError, TypeError, ValueError):
                    input_shape = shape
        if not isinstance(input_shape, (list, tuple)):
            raise WorkbenchError("ONNX_ARTIFACT_INTEGRITY_FAILED", "ONNX 輸入形狀無效", 409)
        shape_ints = [int(item) for item in input_shape]
        if not shape_ints or any(item <= 0 for item in shape_ints):
            raise WorkbenchError("ONNX_ARTIFACT_INTEGRITY_FAILED", "ONNX 輸入形狀無效", 409)
        contract_sha = (
            report.get("contract_sha256")
            or report.get("contractSha256")
            or (report.get("gate") or {}).get("contractSha256")
        )
        return {
            "jobId": job_id,
            "evaluationId": report.get("id") or report.get("evaluationId"),
            "evaluationReportSha256": report.get("reportSha256"),
            "modelId": job.get("modelId") or report.get("modelId"),
            "modelName": job.get("modelName") or report.get("modelName"),
            "version": job.get("version") or report.get("version"),
            "onnxPath": str(onnx_path.resolve()),
            "onnxFilename": onnx_path.name,
            "onnxSha256": actual_sha,
            "onnxSizeBytes": int(onnx_report.get("sizeBytes") or onnx_path.stat().st_size),
            "contractSha256": contract_sha,
            "checkpointSha256": report.get("checkpointSha256") or job.get("checkpointSha256"),
            "inputShape": shape_ints,
            "balancedAccuracy": report.get("balancedAccuracy"),
            "macroF1": report.get("macroF1"),
            "cohenKappa": report.get("cohenKappa"),
            "logLoss": report.get("logLoss"),
            "subjectSummary": report.get("subjectSummary"),
            "gateStatus": ((report.get("gate") or {}).get("overall") or {}).get("status"),
            "gateReportSha256": report.get("gateReportSha256"),
            "promotedAt": now_iso(),
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }

    def _register_promotion_artifact(
        self, promotion_id: str, record: Mapping[str, Any], operator: str
    ) -> dict[str, Any]:
        from backend.model_trust.registry import ArtifactRegistry
        from backend.model_trust.errors import ModelTrustError

        sha = sha256_json(record)
        try:
            artifact = ArtifactRegistry(self.data_root).register(
                {
                    "sha256": sha,
                    "format": "other",
                    "sizeBytes": len(canonical_json(record).encode("utf-8")),
                    "artifactType": "report",
                    "jobId": record.get("jobId"),
                    "modelId": record.get("modelId"),
                    "version": record.get("version"),
                    "contractSha256": record.get("contractSha256"),
                    "checkpointSha256": record.get("checkpointSha256"),
                    "registeredBy": operator,
                    "note": f"研究晉升紀錄 {promotion_id}（evaluation {record.get('evaluationId')}）；非正式 A1 核准。",
                },
                registered_by=operator,
            )
        except ModelTrustError as exc:
            raise WorkbenchError("ARTIFACT_REGISTRATION_FAILED", exc.message, exc.status_code) from exc
        return artifact

    def decide_promotion(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if payload is None:
            payload = {}
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        evaluation_id = _require_str(
            payload.get("evaluationId") or payload.get("id"), "evaluationId", max_length=64
        )
        min_improvement = _as_float(
            payload.get("minImprovement"), "minImprovement", minimum=0.0, maximum=1.0, default=0.0
        )
        auto_reload = _as_bool(payload.get("autoReload"), "autoReload", default=True)
        operator = _optional_str(payload.get("operator"), "operator", max_length=128) or "automation-promotion"
        notes = _optional_str(payload.get("notes"), "notes", max_length=2000)
        with _PROMOTION_LOCK:
            report = self.load_evaluation_report(evaluation_id)
            gate = report.get("gate") if isinstance(report.get("gate"), Mapping) else {}
            overall = gate.get("overall") if isinstance(gate.get("overall"), Mapping) else {}
            if overall.get("status") != "passed":
                raise WorkbenchError(
                    "GATE_NOT_PASSED",
                    f"自動化閘門未通過（status={overall.get('status') or 'missing'}），不得晉升",
                    409,
                )
            candidate = self._candidate_record_from_report(report)
            candidate["evaluationReportSha256"] = report.get("reportSha256")
            state = self._load_deployment_state()
            current_champion = state.get("champion") if isinstance(state.get("champion"), Mapping) else None
            challenger_score = candidate.get("balancedAccuracy")
            if not isinstance(challenger_score, (int, float)) or not math.isfinite(float(challenger_score)):
                raise WorkbenchError("INVALID_EVALUATION_REPORT", "Challenger 缺少有效 balancedAccuracy", 409)
            if current_champion is not None:
                champion_score_raw = current_champion.get("balancedAccuracy")
                if not isinstance(champion_score_raw, (int, float)) or not math.isfinite(float(champion_score_raw)):
                    raise WorkbenchError("DEPLOYMENT_STATE_INVALID", "現任 Champion 缺少有效 balancedAccuracy", 409)
                if float(challenger_score) <= float(champion_score_raw) + float(min_improvement):
                    raise WorkbenchError(
                        "CHALLENGER_NOT_BETTER",
                        "Challenger balancedAccuracy 未超過現任 Champion 與 minImprovement",
                        409,
                    )
            promotion_id = self._next_promotion_id()
            reload_event: dict[str, Any] | None = None
            if auto_reload:
                hot = self._hot_service_with_active(state)
                try:
                    candidate_bundle = self._bundle_from_record(candidate)
                    reload_result = hot.reload(
                        candidate_bundle,
                        dummy_input=self._dummy_input(candidate["inputShape"]),
                        operator=operator,
                        allow_contract_change=False,
                    )
                except Exception as exc:  # DeploymentError or WorkbenchError
                    reason = str(getattr(exc, "code", None) or "RELOAD_FAILED")
                    message = str(getattr(exc, "message", None) or str(exc))
                    failed_event = {
                        "event": "reload_failed",
                        "kind": "promotion",
                        "status": "failed",
                        "reason": reason,
                        "message": message,
                        "promotionId": promotion_id,
                        "candidateEvaluationId": candidate.get("evaluationId"),
                        "oldVersion": current_champion.get("version") if isinstance(current_champion, Mapping) else None,
                        "newVersion": candidate.get("version"),
                        "operator": operator,
                        "timestamp": now_iso(),
                        "stage": "promotion",
                    }
                    self._append_reload_history(state, failed_event)
                    self._save_deployment_state(state)
                    error_code = "CONTRACT_MISMATCH" if reason == "CONTRACT_MISMATCH" else "RELOAD_FAILED"
                    raise WorkbenchError(
                        error_code, f"Champion 熱重載失敗（{reason}）：{message}", 409
                    ) from exc
                reload_event = {
                    **reload_result,
                    "event": "promotion_reload",
                    "kind": "promotion",
                    "status": "completed",
                    "promotionId": promotion_id,
                    "candidateEvaluationId": candidate.get("evaluationId"),
                    "timestamp": now_iso(),
                }
            else:
                reload_event = {
                    "event": "promotion_pending_reload",
                    "kind": "promotion",
                    "status": "pending",
                    "promotionId": promotion_id,
                    "candidateEvaluationId": candidate.get("evaluationId"),
                    "oldVersion": current_champion.get("version") if isinstance(current_champion, Mapping) else None,
                    "newVersion": candidate.get("version"),
                    "operator": operator,
                    "timestamp": now_iso(),
                    "stage": "promotion",
                }

            previous_summary = None
            if isinstance(current_champion, Mapping):
                previous_summary = {
                    key: copy.deepcopy(current_champion.get(key))
                    for key in (
                        "jobId",
                        "evaluationId",
                        "modelId",
                        "version",
                        "onnxSha256",
                        "contractSha256",
                        "balancedAccuracy",
                    )
                }
            promotion_core: dict[str, Any] = {
                "schemaVersion": 1,
                "promotionId": promotion_id,
                "evaluationId": candidate.get("evaluationId"),
                "evaluationReportSha256": report.get("reportSha256"),
                "gateStatus": "passed",
                "gateReportSha256": report.get("gateReportSha256"),
                "gatePolicy": copy.deepcopy(report.get("gatePolicy")),
                "jobId": candidate.get("jobId"),
                "modelId": candidate.get("modelId"),
                "modelName": candidate.get("modelName"),
                "version": candidate.get("version"),
                "onnxSha256": candidate.get("onnxSha256"),
                "contractSha256": candidate.get("contractSha256"),
                "checkpointSha256": candidate.get("checkpointSha256"),
                "balancedAccuracy": candidate.get("balancedAccuracy"),
                "macroF1": candidate.get("macroF1"),
                "cohenKappa": candidate.get("cohenKappa"),
                "logLoss": candidate.get("logLoss"),
                "subjectSummary": copy.deepcopy(candidate.get("subjectSummary")),
                "previousChampion": previous_summary,
                "championBefore": previous_summary,
                "minImprovement": float(min_improvement),
                "challengerBetter": True,
                "autoReload": bool(auto_reload),
                "reloadStatus": "completed" if auto_reload else "pending",
                "reloadEvent": copy.deepcopy(reload_event),
                "operator": operator,
                "notes": notes,
                "createdAt": now_iso(),
                "researchOnly": RESEARCH_ONLY,
                "formalA1Gate": FORMAL_A1_GATE,
                "thresholdPolicy": THRESHOLD_POLICY,
                "externalValidation": EXTERNAL_VALIDATION,
                "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
            }
            promotion_sha = sha256_json(promotion_core)
            promotion_record = {**promotion_core, "promotionSha256": promotion_sha}
            artifact = self._register_promotion_artifact(promotion_id, promotion_record, operator)
            promotion_record["artifact"] = {
                "artifactId": artifact.get("artifact_id"),
                "sha256": artifact.get("sha256"),
                "recordSha256": artifact.get("record_sha256"),
            }
            # Recompute after attaching artifact metadata so file verification holds.
            unsigned = {key: value for key, value in promotion_record.items() if key != "promotionSha256"}
            promotion_sha = sha256_json(unsigned)
            promotion_record["promotionSha256"] = promotion_sha
            _write_immutable(self.promotions_dir / f"{promotion_id}.json", _json_text(promotion_record))

            if auto_reload:
                state["previous"] = copy.deepcopy(current_champion) if isinstance(current_champion, Mapping) else None
                state["champion"] = copy.deepcopy(candidate)
                state["active"] = copy.deepcopy(candidate)
                state["pendingReload"] = False
            else:
                state["previous"] = copy.deepcopy(current_champion) if isinstance(current_champion, Mapping) else None
                state["champion"] = copy.deepcopy(candidate)
                state["pendingReload"] = True
            reload_event["promotionSha256"] = promotion_sha
            self._append_reload_history(state, copy.deepcopy(reload_event))
            self._save_deployment_state(state)
            promotion_event = self.ledger.append(
                promotion_id,
                "promotion",
                {
                    "promotionId": promotion_id,
                    "evaluationId": candidate.get("evaluationId"),
                    "evaluationReportSha256": report.get("reportSha256"),
                    "gateReportSha256": report.get("gateReportSha256"),
                    "jobId": candidate.get("jobId"),
                    "modelId": candidate.get("modelId"),
                    "version": candidate.get("version"),
                    "previousChampionEvaluationId": previous_summary.get("evaluationId") if previous_summary else None,
                    "balancedAccuracy": candidate.get("balancedAccuracy"),
                    "autoReload": bool(auto_reload),
                    "reloadStatus": "completed" if auto_reload else "pending",
                    "promotionSha256": promotion_sha,
                    "artifactId": artifact.get("artifact_id"),
                },
            )
            reload_ledger_event = self.ledger.append(
                promotion_id,
                "promotion_reload" if auto_reload else "reload_pending",
                {
                    "promotionId": promotion_id,
                    "evaluationId": candidate.get("evaluationId"),
                    "status": "completed" if auto_reload else "pending",
                    "reloadEvent": copy.deepcopy(reload_event),
                },
            )
            return {
                "promotion": promotion_record,
                "promotionId": promotion_id,
                "promotionSha256": promotion_sha,
                "champion": copy.deepcopy(state.get("champion")),
                "active": copy.deepcopy(state.get("active")),
                "previous": copy.deepcopy(state.get("previous")),
                "deployment": self._deployment_summary(state),
                "reload": copy.deepcopy(reload_event),
                "artifact": promotion_record["artifact"],
                "ledgerEvents": {
                    "promotionSeq": promotion_event.get("seq"),
                    "reloadSeq": reload_ledger_event.get("seq"),
                },
            }

    def deploy_reload(self, payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
        if payload is None:
            payload = {}
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        operator = _optional_str(payload.get("operator"), "operator", max_length=128) or "automation-deploy"
        evaluation_override = payload.get("evaluationId") or payload.get("id")
        with _DEPLOY_LOCK:
            state = self._load_deployment_state()
            champion = state.get("champion") if isinstance(state.get("champion"), Mapping) else None
            if evaluation_override is not None:
                report = self.load_evaluation_report(
                    _require_str(evaluation_override, "evaluationId", max_length=64)
                )
                candidate = self._candidate_record_from_report(report)
            else:
                if champion is None:
                    raise WorkbenchError("NO_CHAMPION", "尚未有 Champion 可 reload", 409)
                candidate = copy.deepcopy(champion)
            hot = self._hot_service_with_active(state)
            try:
                candidate_bundle = self._bundle_from_record(candidate)
                event = hot.reload(
                    candidate_bundle,
                    dummy_input=self._dummy_input(candidate["inputShape"]),
                    operator=operator,
                    allow_contract_change=False,
                )
            except Exception as exc:  # DeploymentError or WorkbenchError
                reason = str(getattr(exc, "code", None) or "RELOAD_FAILED")
                message = str(getattr(exc, "message", None) or str(exc))
                status_code = 409
                failed_event = {
                    "event": "reload_failed",
                    "kind": "reload",
                    "status": "failed",
                    "reason": reason,
                    "message": message,
                    "candidateEvaluationId": candidate.get("evaluationId"),
                    "operator": operator,
                    "timestamp": now_iso(),
                }
                self._append_reload_history(state, failed_event)
                self._save_deployment_state(state)
                raise WorkbenchError(reason, message, status_code) from exc
            reload_event = {
                **event,
                "event": "reload",
                "kind": "reload",
                "candidateEvaluationId": candidate.get("evaluationId"),
                "timestamp": now_iso(),
            }
            state["active"] = copy.deepcopy(candidate)
            is_current_champion = bool(
                champion
                and champion.get("evaluationId") == candidate.get("evaluationId")
                and champion.get("onnxSha256") == candidate.get("onnxSha256")
            )
            if is_current_champion:
                state["pendingReload"] = False
            self._append_reload_history(state, reload_event)
            self._save_deployment_state(state)
            ledger_event = self.ledger.append(
                candidate.get("evaluationId") or "deployment",
                "reload",
                {
                    "evaluationId": candidate.get("evaluationId"),
                    "jobId": candidate.get("jobId"),
                    "status": "completed",
                    "contractSha256": candidate.get("contractSha256"),
                    "onnxSha256": candidate.get("onnxSha256"),
                    "operator": operator,
                },
            )
            return {
                "reload": reload_event,
                "deployment": self._deployment_summary(state),
                "active": copy.deepcopy(state.get("active")),
                "champion": copy.deepcopy(state.get("champion")),
                "previous": copy.deepcopy(state.get("previous")),
                "ledgerEvent": {"seq": ledger_event.get("seq"), "kind": ledger_event.get("kind")},
                "researchOnly": RESEARCH_ONLY,
                "formalA1Gate": FORMAL_A1_GATE,
                "thresholdPolicy": THRESHOLD_POLICY,
                "externalValidation": EXTERNAL_VALIDATION,
                "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
            }

    def rollback(self, payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
        if payload is None:
            payload = {}
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        operator = _optional_str(payload.get("operator"), "operator", max_length=128) or "automation-rollback"
        with _DEPLOY_LOCK:
            state = self._load_deployment_state()
            previous = state.get("previous") if isinstance(state.get("previous"), Mapping) else None
            if previous is None:
                raise WorkbenchError("NO_PREVIOUS_CHAMPION", "沒有上一個 Champion 可 rollback", 409)
            current_active = state.get("active") if isinstance(state.get("active"), Mapping) else None
            current_champion = state.get("champion") if isinstance(state.get("champion"), Mapping) else None
            hot = self._hot_service_with_active(state)
            try:
                target_bundle = self._bundle_from_record(previous)
                event = hot.reload(
                    target_bundle,
                    dummy_input=self._dummy_input(previous["inputShape"]),
                    operator=operator,
                    allow_contract_change=False,
                )
            except Exception as exc:  # DeploymentError or WorkbenchError
                reason = str(getattr(exc, "code", None) or "ROLLBACK_FAILED")
                message = str(getattr(exc, "message", None) or str(exc))
                failed_event = {
                    "event": "rollback_failed",
                    "kind": "rollback",
                    "status": "failed",
                    "reason": reason,
                    "message": message,
                    "targetEvaluationId": previous.get("evaluationId"),
                    "operator": operator,
                    "timestamp": now_iso(),
                }
                self._append_reload_history(state, failed_event)
                self._save_deployment_state(state)
                raise WorkbenchError(
                    "DEPLOY_ROLLBACK_FAILED",
                    f"Rollback 失敗（{reason}）：{message}",
                    409,
                ) from exc
            reload_event = {
                **event,
                "event": "rollback",
                "kind": "rollback",
                "status": "completed",
                "targetEvaluationId": previous.get("evaluationId"),
                "restoredFromEvaluationId": (
                    current_champion.get("evaluationId") if isinstance(current_champion, Mapping) else None
                ),
                "timestamp": now_iso(),
            }
            state["champion"] = copy.deepcopy(previous)
            state["active"] = copy.deepcopy(previous)
            state["previous"] = None
            state["pendingReload"] = False
            self._append_reload_history(state, reload_event)
            self._save_deployment_state(state)
            ledger_event = self.ledger.append(
                previous.get("evaluationId") or "deployment",
                "rollback",
                {
                    "evaluationId": previous.get("evaluationId"),
                    "jobId": previous.get("jobId"),
                    "restoredFromEvaluationId": reload_event.get("restoredFromEvaluationId"),
                    "status": "completed",
                    "contractSha256": previous.get("contractSha256"),
                    "onnxSha256": previous.get("onnxSha256"),
                    "operator": operator,
                },
            )
            return {
                "reload": reload_event,
                "rollback": reload_event,
                "deployment": self._deployment_summary(state),
                "active": copy.deepcopy(state.get("active")),
                "champion": copy.deepcopy(state.get("champion")),
                "previous": None,
                "ledgerEvent": {"seq": ledger_event.get("seq"), "kind": ledger_event.get("kind")},
                "researchOnly": RESEARCH_ONLY,
                "formalA1Gate": FORMAL_A1_GATE,
                "thresholdPolicy": THRESHOLD_POLICY,
                "externalValidation": EXTERNAL_VALIDATION,
                "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
            }

    # ------------------------------------------------------------------
    # retrain triggers
    # ------------------------------------------------------------------
    def _read_latest_trigger_report(self) -> dict[str, Any] | None:
        if not self.triggers_path.is_file():
            return None
        try:
            payload = json.loads(self.triggers_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(payload, dict):
            return None
        stored = payload.get("reportSha256")
        content = {key: value for key, value in payload.items() if key != "reportSha256"}
        if not isinstance(stored, str) or stored != sha256_json(content):
            return None
        return payload

    def _compute_data_drift(
        self,
        *,
        job: Mapping[str, Any],
        dataset_id: str,
        version: str,
        drift_threshold: float,
        drift_channel_fraction: float,
    ) -> dict[str, Any]:
        from ..datasets import extract_epochs, resolve_dataset_files, select_subject_files

        job_dir = self.manager.jobs_dir / str(job["id"])
        meta_path = job_dir / "model_meta.json"
        if not meta_path.is_file():
            return {"executed": False, "triggered": False, "reason": "model_meta_missing"}
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {"executed": False, "triggered": False, "reason": "model_meta_unreadable"}
        stats_artifact = meta.get("stats_artifact") if isinstance(meta, dict) else None
        if not isinstance(stats_artifact, dict):
            return {"executed": False, "triggered": False, "reason": "stats_artifact_missing"}
        frozen_means = np.asarray(stats_artifact.get("channel_means") or [], dtype=np.float64)
        frozen_stds = np.asarray(stats_artifact.get("channel_stds") or [], dtype=np.float64)
        if frozen_means.ndim != 1 or frozen_stds.ndim != 1 or len(frozen_means) == 0 or len(frozen_means) != len(frozen_stds):
            return {"executed": False, "triggered": False, "reason": "stats_artifact_invalid"}
        contract: dict[str, Any] | None = None
        if isinstance(meta, dict) and "preprocessing_contract" in meta:
            from backend.preprocessing_contract import PreprocessingContractError, validate_contract

            try:
                contract = validate_contract(meta.get("preprocessing_contract"))
            except PreprocessingContractError:
                contract = None
        config = dict(job.get("config") or {})
        try:
            entries = resolve_dataset_files(self.data_root, dataset_id, version)[1]
            dataset = self.manager._dataset_entry(dataset_id, version)
            files = select_subject_files(
                entries,
                list(dataset.get("subjects") or []),
                max_files_per_subject=int(config.get("maxFilesPerSubject", 6) or 6),
            )
            if not files:
                return {"executed": False, "triggered": False, "reason": "no_files"}
            data = extract_epochs(
                files,
                max_epochs_per_recording=int(config.get("maxEpochsPerRecording", 8) or 8),
                contract=contract,
            )
            epochs = np.asarray(data["epochs"], dtype=np.float64)
            if contract is not None and contract.get("spatial_alignment", {}).get("enabled"):
                from ..worker import _apply_frozen_ea_from_meta

                epochs = np.asarray(_apply_frozen_ea_from_meta(epochs, contract, meta), dtype=np.float64)
            if epochs.ndim != 3 or epochs.shape[1] != len(frozen_means) or epochs.size == 0:
                return {
                    "executed": True,
                    "triggered": True,
                    "reason": "channel_shape_mismatch",
                    "channelCount": int(epochs.shape[1]) if epochs.ndim == 3 else None,
                    "expectedChannelCount": int(len(frozen_means)),
                }
            current_means = epochs.mean(axis=(0, 2))
            current_stds = epochs.std(axis=(0, 2))
        except WorkbenchError as exc:
            return {
                "executed": False,
                "triggered": False,
                "reason": f"{exc.code}: {exc.message}",
            }
        except Exception as exc:  # noqa: BLE001 - report drift sampling failure
            return {"executed": False, "triggered": False, "reason": f"{type(exc).__name__}: {exc}"}
        if not (np.all(np.isfinite(current_means)) and np.all(np.isfinite(current_stds))):
            return {"executed": False, "triggered": False, "reason": "non_finite_sampled_stats"}
        valid_frozen_std = np.where(frozen_stds > 1e-12, frozen_stds, np.nan)
        mean_shift = np.abs(current_means - frozen_means)
        std_ratio = current_stds / valid_frozen_std
        mean_flagged = mean_shift > float(drift_threshold)
        std_flagged = np.isfinite(std_ratio) & ((std_ratio < 0.5) | (std_ratio > 2.0))
        flagged = mean_flagged | std_flagged
        channel_count = int(len(frozen_means))
        flagged_count = int(np.sum(flagged))
        flagged_fraction = float(flagged_count) / float(channel_count)
        triggered = bool(flagged_count > 0 and flagged_fraction > float(drift_channel_fraction))
        return {
            "executed": True,
            "triggered": triggered,
            "reason": "channel_distribution_drift" if triggered else None,
            "channelCount": channel_count,
            "flaggedChannelCount": flagged_count,
            "flaggedChannelFraction": round(flagged_fraction, 6),
            "driftThreshold": float(drift_threshold),
            "driftChannelFraction": float(drift_channel_fraction),
            "flaggedChannels": [index for index, value in enumerate(flagged.tolist()) if value],
            "maxMeanShift": round(float(np.max(mean_shift)), 6),
            "meanShift": [round(float(value), 6) for value in mean_shift.tolist()],
            "stdRatio": [
                None if not math.isfinite(float(value)) else round(float(value), 6)
                for value in std_ratio.tolist()
            ],
            "sampleEpochCount": int(epochs.shape[0]),
        }

    def check_retrain_triggers(self, payload: Mapping[str, Any] | None) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise WorkbenchError("VALIDATION_ERROR", "請求內容必須是物件", 400)
        job_id = _require_str(payload.get("jobId"), "jobId", max_length=64)
        job = self.manager.get_job(job_id)
        if job.get("status") != "completed":
            raise WorkbenchError("JOB_NOT_COMPLETED", "只能以已完成的訓練工作檢查重訓觸發", 409)
        config = dict(job.get("config") or {})
        dataset_id = _require_str(config.get("datasetId"), "datasetId", max_length=128)
        version = _require_str(config.get("version"), "version", max_length=128)
        drift_threshold = _as_float(
            payload.get("driftThreshold"), "driftThreshold", minimum=0.0, maximum=1e6, default=1.0
        )
        drift_fraction = _as_float(
            payload.get("driftChannelFraction"),
            "driftChannelFraction",
            minimum=0.0,
            maximum=1.0,
            default=0.25,
        )
        auto_submit = _as_bool(payload.get("autoSubmit"), "autoSubmit", default=False)
        latest = self.provenance.get_latest(dataset_id, version)
        if latest is None:
            raise WorkbenchError("PROVENANCE_MISSING", "尚未記錄資料 provenance，無法比較新資料", 404)
        latest_sha = str(latest.get("manifestSha256") or "")
        bound_sha = job.get("provenanceSha256")
        new_data_details: dict[str, Any] = {
            "boundManifestSha256": bound_sha,
            "latestManifestSha256": latest_sha,
            "addedCount": 0,
            "changedCount": 0,
            "removedCount": 0,
            "addedPaths": [],
            "changedPaths": [],
            "removedPaths": [],
            "unboundJob": not bool(bound_sha),
        }
        new_data_triggered = False
        if not bound_sha:
            latest_files = {
                str(item.get("path")): str(item.get("sha256"))
                for item in latest.get("files") or []
                if isinstance(item, Mapping)
            }
            new_data_details["addedPaths"] = sorted(latest_files)
            new_data_details["addedCount"] = len(latest_files)
            new_data_triggered = bool(latest_files)
        elif bound_sha != latest_sha:
            bound_snapshot = None
            try:
                bound_snapshot = self.provenance.get_snapshot(dataset_id, version, str(bound_sha))
            except WorkbenchError:
                bound_snapshot = None
            if not isinstance(bound_snapshot, dict):
                new_data_triggered = True
                new_data_details["reason"] = "bound_snapshot_missing"
            else:
                old_files = {
                    str(item.get("path")): str(item.get("sha256"))
                    for item in bound_snapshot.get("files") or []
                    if isinstance(item, Mapping)
                }
                new_files = {
                    str(item.get("path")): str(item.get("sha256"))
                    for item in latest.get("files") or []
                    if isinstance(item, Mapping)
                }
                added = sorted(set(new_files) - set(old_files))
                removed = sorted(set(old_files) - set(new_files))
                changed = sorted(
                    path for path in set(old_files) & set(new_files) if old_files[path] != new_files[path]
                )
                new_data_details.update(
                    {
                        "addedPaths": added,
                        "changedPaths": changed,
                        "removedPaths": removed,
                        "addedCount": len(added),
                        "changedCount": len(changed),
                        "removedCount": len(removed),
                    }
                )
                new_data_triggered = bool(added or changed or removed)
        new_data_details["triggered"] = new_data_triggered

        drift = self._compute_data_drift(
            job=job,
            dataset_id=dataset_id,
            version=version,
            drift_threshold=drift_threshold,
            drift_channel_fraction=drift_fraction,
        )
        triggers: list[str] = []
        if new_data_triggered:
            triggers.append("new_data")
        if drift.get("triggered") is True:
            triggers.append("data_drift")
        triggered = bool(triggers)
        trigger_job_id: str | None = None
        trigger_job: dict[str, Any] | None = None
        if triggered and auto_submit:
            job_dir = self.manager.jobs_dir / job_id
            source_path = job_dir / "source.py"
            if not source_path.is_file():
                source_path = job_dir / "source_snapshot.py"
            if not source_path.is_file():
                raise WorkbenchError("SOURCE_SNAPSHOT_MISSING", "找不到基準工作的模型原始碼快照", 409)
            source = source_path.read_text(encoding="utf-8")
            submit_payload = {
                "modelId": job.get("modelId"),
                "version": job.get("version"),
                "source": source,
                "entryClass": job.get("entryClass"),
                "notes": f"自動重訓觸發（{', '.join(triggers)}），來源 job {job_id}",
                "config": copy.deepcopy(config),
            }
            submitted = self.manager.submit_training(submit_payload)
            if not isinstance(submitted, Mapping) or not submitted.get("id"):
                raise WorkbenchError("RETRAIN_SUBMIT_FAILED", "自動重訓工作未能建立", 409)
            trigger_job_id = str(submitted.get("id"))
            trigger_job = {
                "id": trigger_job_id,
                "status": submitted.get("status"),
                "modelId": submitted.get("modelId"),
                "version": submitted.get("version"),
                "split": copy.deepcopy(submitted.get("split")),
            }
        with _TRIGGER_LOCK:
            report_core: dict[str, Any] = {
                "jobId": job_id,
                "datasetId": dataset_id,
                "version": version,
                "triggered": triggered,
                "triggers": triggers,
                "newData": new_data_details,
                "dataDrift": drift,
                "thresholds": {
                    "driftThreshold": drift_threshold,
                    "driftChannelFraction": drift_fraction,
                },
                "autoSubmit": auto_submit,
                "triggerJobId": trigger_job_id,
                "triggerJob": trigger_job,
                "recommendation": (
                    f"偵測到 {'/'.join(triggers)}；建議以最新資料重新訓練並重新執行自動化閘門。"
                    if triggered
                    else "未偵測到新資料或通道分布漂移；目前無需自動重訓。"
                ),
                "checkedAt": now_iso(),
                "researchOnly": RESEARCH_ONLY,
                "formalA1Gate": FORMAL_A1_GATE,
                "thresholdPolicy": THRESHOLD_POLICY,
                "externalValidation": EXTERNAL_VALIDATION,
                "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
            }
            report_sha = sha256_json(report_core)
            report = {**report_core, "reportSha256": report_sha}
            _atomic_write(self.triggers_path, _json_text(report))
            ledger_event = self.ledger.append(
                job_id,
                "retrain_trigger",
                {
                    "jobId": job_id,
                    "datasetId": dataset_id,
                    "version": version,
                    "triggered": triggered,
                    "triggers": triggers,
                    "newData": {
                        "triggered": new_data_triggered,
                        "addedCount": new_data_details.get("addedCount"),
                        "changedCount": new_data_details.get("changedCount"),
                        "removedCount": new_data_details.get("removedCount"),
                    },
                    "dataDrift": {
                        "triggered": bool(drift.get("triggered")),
                        "executed": drift.get("executed"),
                        "reason": drift.get("reason"),
                    },
                    "autoSubmit": auto_submit,
                    "triggerJobId": trigger_job_id,
                    "reportSha256": report_sha,
                },
            )
            report["ledgerEvent"] = {"seq": ledger_event.get("seq"), "kind": ledger_event.get("kind")}
            return {"report": report, "triggers": copy.deepcopy(report), "trigger": copy.deepcopy(report)}

    # ------------------------------------------------------------------
    # context snapshot for UI / API
    # ------------------------------------------------------------------
    def context(self) -> dict[str, Any]:
        provenance_list: list[dict[str, Any]] = []
        holdout_list: list[dict[str, Any]] = []
        errors: list[str] = []
        try:
            datasets = self.manager.discover_datasets()
        except Exception as exc:  # noqa: BLE001
            datasets = []
            errors.append(f"datasets: {exc}")
        for dataset in datasets:
            dataset_id = str(dataset.get("id"))
            version = str(dataset.get("version"))
            try:
                snapshot = self.provenance.get_latest(dataset_id, version)
                if snapshot is not None:
                    provenance_list.append(
                        {
                            "datasetId": snapshot.get("datasetId"),
                            "version": snapshot.get("version"),
                            "manifestSha256": snapshot.get("manifestSha256"),
                            "fileCount": snapshot.get("fileCount"),
                            "subjectCount": snapshot.get("subjectCount"),
                            "subjects": snapshot.get("subjects"),
                            "files": snapshot.get("files"),
                            "createdAt": snapshot.get("createdAt"),
                            "researchOnly": True,
                        }
                    )
            except Exception as exc:  # noqa: BLE001
                errors.append(f"provenance {dataset_id}@{version}: {exc}")
            try:
                lock = self.holdouts.get(dataset_id, version)
                if lock is not None:
                    holdout_list.append(copy.deepcopy(lock))
            except Exception as exc:  # noqa: BLE001
                errors.append(f"holdout {dataset_id}@{version}: {exc}")
        try:
            hpo_studies = hpo_module.HpoStudyStore(self.data_root).list_studies()
        except Exception as exc:  # noqa: BLE001
            hpo_studies = []
            errors.append(f"hpo: {exc}")
        evaluation_reports = self.list_evaluation_reports()
        promotions = self.list_promotions()
        try:
            deployment_state = self._load_deployment_state()
            deployment = self._deployment_summary(deployment_state)
            deployment_error = None
        except Exception as exc:  # noqa: BLE001
            deployment = self._deployment_summary(self._deployment_state_default())
            deployment_error = str(exc)
            errors.append(f"deployment: {exc}")
        try:
            ledger_summary = {**self.ledger.summary(), **self.ledger.verify()}
            ledger_error = None
        except Exception as exc:  # noqa: BLE001
            ledger_summary = None
            ledger_error = str(exc)
            errors.append(f"ledger: {exc}")
        champion = deployment.get("champion") if isinstance(deployment, Mapping) else None
        challenger = None
        for report in evaluation_reports:
            if champion and report.get("evaluationId") == champion.get("evaluationId"):
                continue
            challenger = {
                "evaluationId": report.get("id") or report.get("evaluationId"),
                "jobId": report.get("jobId"),
                "modelId": report.get("modelId"),
                "modelName": report.get("modelName"),
                "version": report.get("version"),
                "balancedAccuracy": report.get("balancedAccuracy"),
                "macroF1": report.get("macroF1"),
                "cohenKappa": report.get("cohenKappa"),
                "logLoss": report.get("logLoss"),
                "gateStatus": ((report.get("gate") or {}).get("overall") or {}).get("status"),
                "gatePolicy": report.get("gatePolicy"),
                "subjectSummary": report.get("subjectSummary"),
                "createdAt": report.get("createdAt"),
            }
            break
        return {
            "generatedAt": now_iso(),
            "provenance": provenance_list,
            "provenanceErrors": [item for item in errors if item.startswith("provenance")],
            "holdouts": holdout_list,
            "holdoutLocks": copy.deepcopy(holdout_list),
            "quality": self._read_latest_quality(),
            "hpoStudies": hpo_studies,
            "hpo": copy.deepcopy(hpo_studies),
            "evaluations": evaluation_reports,
            "gateEvaluations": copy.deepcopy(evaluation_reports),
            "promotions": promotions,
            "champion": champion,
            "challenger": challenger,
            "deployment": deployment,
            "deploymentError": deployment_error,
            "triggers": self._read_latest_trigger_report(),
            "ledger": ledger_summary,
            "ledgerError": ledger_error,
            "gatePolicy": copy.deepcopy(DEFAULT_GATE_POLICY),
            "errors": errors,
            "researchOnly": RESEARCH_ONLY,
            "formalA1Gate": FORMAL_A1_GATE,
            "thresholdPolicy": THRESHOLD_POLICY,
            "externalValidation": EXTERNAL_VALIDATION,
            "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        }

    # Convenient aliases used by callers/tests.
    provenance_record = record_provenance
    provenance_verify = verify_provenance
    check_triggers = check_retrain_triggers
    evaluate = evaluate_automation
    promote = decide_promotion
    reload = deploy_reload


__all__ = [
    "AutomationService",
    "DEFAULT_GATE_POLICY",
    "NON_CLINICAL_DISCLAIMER",
]
