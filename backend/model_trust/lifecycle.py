"""Immutable model version lifecycle: candidate -> reviewed -> promoted -> retired.

Every transition writes a new immutable snapshot below
``<data_root>/model-lifecycle/versions/<PTMVER-id>/rev-NNNN.json`` and keeps
earlier revisions untouched. Promotion requires an immutable A1 Gate report
whose overall status is ``passed``; lifecycle actions never modify historical
evaluation reports or training jobs.
"""

from __future__ import annotations

import copy
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

from backend.preprocessing_contract import (
    canonical_dumps,
    parse_json_strict,
    sha256_canonical,
)

from .errors import ModelTrustError
from .governance import DISCLAIMER, ModelCardStore, build_evaluation_lineage, build_model_card

LIFECYCLE_VERSION = "model-lifecycle-1"
STATUSES = ("candidate", "reviewed", "promoted", "retired")
ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "candidate": {"reviewed"},
    "reviewed": {"promoted"},
    "promoted": {"retired"},
    "retired": set(),
}
MODEL_VERSION_ID_RE = re.compile(r"^PTMVER-[0-9]{4,}$")
_REVISION_FILE_RE = re.compile(r"^rev-([0-9]{4,})\.json$")
_REVIEW_STATUS = {
    "candidate": "pending",
    "reviewed": "reviewed",
    "promoted": "approved",
    "retired": "archived",
}


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class ModelLifecycleStore:
    """Write-once lifecycle snapshots with hash integrity checks."""

    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.versions_dir = self.data_root / "model-lifecycle" / "versions"
        self._lock = threading.RLock()

    def _version_dir(self, model_version_id: str) -> Path:
        if not isinstance(model_version_id, str) or not MODEL_VERSION_ID_RE.match(model_version_id):
            raise ModelTrustError("INVALID_MODEL_VERSION_ID", "無效的模型版本 id", status_code=400)
        return self.versions_dir / model_version_id

    def _next_version_id_locked(self) -> str:
        highest = 0
        if self.versions_dir.is_dir():
            for path in self.versions_dir.iterdir():
                if not path.is_dir() or not MODEL_VERSION_ID_RE.match(path.name):
                    continue
                highest = max(highest, int(path.name.split("-")[1]))
        return f"PTMVER-{highest + 1:04d}"

    def _write_snapshot(self, snapshot: Mapping[str, Any]) -> dict[str, Any]:
        payload = copy.deepcopy(dict(snapshot))
        payload.pop("snapshot_sha256", None)
        payload["snapshot_sha256"] = sha256_canonical(payload)
        version_dir = self._version_dir(str(payload.get("model_version_id") or ""))
        version_dir.mkdir(parents=True, exist_ok=True)
        path = version_dir / f"rev-{int(payload['revision']):04d}.json"
        serialized = canonical_dumps(payload)
        try:
            with path.open("x", encoding="utf-8") as handle:
                handle.write(serialized)
            try:
                path.chmod(0o444)
            except OSError:
                pass
        except FileExistsError as exc:
            raise ModelTrustError(
                "MODEL_VERSION_IMMUTABLE",
                "模型版本快照已存在，禁止覆寫",
                status_code=409,
            ) from exc
        return copy.deepcopy(payload)

    def _read_snapshot(self, path: Path) -> dict[str, Any]:
        try:
            payload = parse_json_strict(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ModelTrustError(
                "MODEL_VERSION_INTEGRITY_FAILED",
                f"模型版本快照無法讀取：{path.name}",
                status_code=409,
            ) from exc
        if not isinstance(payload, dict):
            raise ModelTrustError(
                "MODEL_VERSION_INTEGRITY_FAILED",
                "模型版本快照格式無效",
                status_code=409,
            )
        stored = payload.get("snapshot_sha256")
        without = {key: value for key, value in payload.items() if key != "snapshot_sha256"}
        if not isinstance(stored, str) or stored != sha256_canonical(without):
            raise ModelTrustError(
                "MODEL_VERSION_INTEGRITY_FAILED",
                "模型版本快照 hash 不符（不可變性驗證失敗）",
                status_code=409,
            )
        return copy.deepcopy(payload)

    def _current(self, model_version_id: str) -> dict[str, Any]:
        version_dir = self._version_dir(model_version_id)
        if not version_dir.is_dir():
            raise ModelTrustError(
                "MODEL_VERSION_NOT_FOUND",
                f"找不到模型版本：{model_version_id}",
                status_code=404,
            )
        revisions: list[tuple[int, Path]] = []
        for path in version_dir.iterdir():
            match = _REVISION_FILE_RE.match(path.name)
            if match and path.is_file() and not path.is_symlink():
                revisions.append((int(match.group(1)), path))
        if not revisions:
            raise ModelTrustError(
                "MODEL_VERSION_NOT_FOUND",
                f"找不到模型版本：{model_version_id}",
                status_code=404,
            )
        revisions.sort(key=lambda item: item[0])
        snapshot = self._read_snapshot(revisions[-1][1])
        if snapshot.get("model_version_id") != model_version_id:
            raise ModelTrustError(
                "MODEL_VERSION_INTEGRITY_FAILED",
                "模型版本快照 id 與目錄不符",
                status_code=409,
            )
        return snapshot

    def get_version(self, model_version_id: str) -> dict[str, Any]:
        with self._lock:
            return self._current(model_version_id)

    def list_versions(self) -> list[dict[str, Any]]:
        with self._lock:
            if not self.versions_dir.is_dir():
                return []
            results: list[dict[str, Any]] = []
            for path in sorted(self.versions_dir.iterdir()):
                if not path.is_dir() or not MODEL_VERSION_ID_RE.match(path.name):
                    continue
                try:
                    results.append(self._current(path.name))
                except ModelTrustError:
                    continue
            results.sort(key=lambda item: (str(item.get("created_at") or ""), str(item.get("model_version_id") or "")))
            return results

    def create_candidate(
        self,
        *,
        job: Mapping[str, Any],
        evaluation: Mapping[str, Any],
        intended_use: str,
        gate_report: Mapping[str, Any] | None = None,
        limitations: Sequence[str] | None = None,
        authors: Sequence[str] | None = None,
        actor: str = "governance",
        reason: str | None = None,
        created_at: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(job, Mapping) or not isinstance(evaluation, Mapping):
            raise ModelTrustError("MODEL_VERSION_INVALID", "job 與 evaluation 必須是物件", status_code=400)
        if job.get("status") != "completed":
            raise ModelTrustError(
                "TRAINING_JOB_NOT_COMPLETED",
                "只能以已完成的訓練工作建立候選模型版本",
                status_code=409,
            )
        if evaluation.get("status") != "completed":
            raise ModelTrustError(
                "EVALUATION_NOT_COMPLETED",
                "只能以已完成的模型驗收建立候選模型版本",
                status_code=409,
            )
        if evaluation.get("jobId") != job.get("id"):
            raise ModelTrustError(
                "MODEL_VERSION_MISMATCH",
                "驗收報告不屬於指定的訓練工作",
                status_code=409,
            )
        for field in ("sourceSha256", "checkpointSha256"):
            if not job.get(field) or evaluation.get(field) != job.get(field):
                raise ModelTrustError(
                    "MODEL_VERSION_MISMATCH",
                    f"訓練工作與驗收報告的 {field} 不一致",
                    status_code=409,
                )
        contract_sha = job.get("contractSha256") or job.get("contract_sha256")
        stats_sha = job.get("statsSha256") or job.get("stats_sha256")
        eval_contract = evaluation.get("contractSha256") or evaluation.get("contract_sha256")
        if (
            job.get("contractStatus") != "contract_bound"
            or not isinstance(contract_sha, str)
            or len(contract_sha) != 64
            or not isinstance(stats_sha, str)
            or len(stats_sha) != 64
            or eval_contract != contract_sha
            or evaluation.get("a1Eligible") is False
        ):
            raise ModelTrustError(
                "MODEL_VERSION_NOT_ELIGIBLE",
                "未綁定 PreprocessingContract 的 legacy 或不合格模型不得建立生命週期版本",
                status_code=409,
            )
        if not isinstance(intended_use, str) or not intended_use.strip():
            raise ModelTrustError(
                "INVALID_MODEL_VERSION",
                "intended_use 必須是非空字串",
                status_code=400,
            )
        if not isinstance(actor, str) or not actor.strip():
            raise ModelTrustError("ACTOR_REQUIRED", "需要操作者 actor", status_code=400)
        gate_payload: dict[str, Any] | None = None
        gate_status = "not_executed"
        gate_report_id: str | None = None
        gate_report_sha: str | None = None
        if gate_report is not None:
            if not isinstance(gate_report, Mapping):
                raise ModelTrustError("INVALID_GATE_REPORT", "gate_report 必須是物件", status_code=400)
            if gate_report.get("contract_sha256") not in (None, contract_sha):
                raise ModelTrustError(
                    "MODEL_VERSION_MISMATCH",
                    "Gate 報告的 contract_sha256 與訓練工作不一致",
                    status_code=409,
                )
            if gate_report.get("checkpoint_sha256") not in (None, job.get("checkpointSha256")):
                raise ModelTrustError(
                    "MODEL_VERSION_MISMATCH",
                    "Gate 報告的 checkpoint_sha256 與訓練工作不一致",
                    status_code=409,
                )
            overall = gate_report.get("overall") if isinstance(gate_report.get("overall"), Mapping) else {}
            gate_status = str(overall.get("status") or "not_executed")
            gate_report_id = str(gate_report.get("report_id") or "") or None
            gate_report_sha = str(gate_report.get("report_sha256") or "") or None
            gate_payload = copy.deepcopy(dict(gate_report))
        dataset = {
            "dataset_id": evaluation.get("datasetId"),
            "version": evaluation.get("datasetVersion"),
        }
        split = {
            "evaluation_split": evaluation.get("split"),
            "job_split": copy.deepcopy(job.get("split")),
        }
        now = created_at or _now()
        with self._lock:
            existing = self.list_versions()
            duplicate = next(
                (
                    item
                    for item in existing
                    if item.get("training_job_id") == job.get("id")
                    and item.get("evaluation_id") == evaluation.get("id")
                ),
                None,
            )
            if duplicate is not None:
                raise ModelTrustError(
                    "MODEL_VERSION_EXISTS",
                    f"此訓練工作與驗收報告已建立模型版本：{duplicate.get('model_version_id')}",
                    status_code=409,
                )
            model_version_id = self._next_version_id_locked()
            card = build_model_card(
                model_id=str(job.get("modelId") or ""),
                version=str(job.get("version") or ""),
                intended_use=intended_use.strip(),
                training_dataset=dataset,
                split=split,
                contract_sha256=contract_sha,
                stats_sha256=stats_sha,
                source_sha256=str(job.get("sourceSha256") or ""),
                checkpoint_sha256=str(job.get("checkpointSha256") or ""),
                gate_report=gate_payload,
                limitations=list(limitations or []),
                authors=list(authors or []),
                environment=evaluation.get("environment") if isinstance(evaluation.get("environment"), Mapping) else None,
                created_at=now,
                extra={
                    "training_job_id": job.get("id"),
                    "evaluation_id": evaluation.get("id"),
                },
            )
            ModelCardStore(self.data_root).write(card)
            lineage: dict[str, Any] | None = None
            if gate_payload is not None:
                lineage = build_evaluation_lineage(gate_report=gate_payload, model_card=card)
            history_reason = (reason or "").strip() or "建立候選模型版本"
            snapshot: dict[str, Any] = {
                "schema_version": 1,
                "lifecycle_version": LIFECYCLE_VERSION,
                "model_version_id": model_version_id,
                "revision": 1,
                "status": "candidate",
                "human_review_status": _REVIEW_STATUS["candidate"],
                "model_id": job.get("modelId"),
                "version": job.get("version"),
                "training_job_id": job.get("id"),
                "evaluation_id": evaluation.get("id"),
                "source_sha256": job.get("sourceSha256"),
                "checkpoint_sha256": job.get("checkpointSha256"),
                "contract_sha256": contract_sha,
                "stats_sha256": stats_sha,
                "dataset": dataset,
                "split": split,
                "metrics": {
                    "balancedAccuracy": evaluation.get("balancedAccuracy"),
                    "accuracy": evaluation.get("accuracy"),
                    "macroF1": evaluation.get("macroF1"),
                    "cohenKappa": evaluation.get("cohenKappa"),
                },
                "gate_report_id": gate_report_id,
                "gate_report_sha256": gate_report_sha,
                "gate_status": gate_status,
                "model_card_sha256": card.get("model_card_sha256"),
                "lineage": lineage,
                "created_at": now,
                "updated_at": now,
                "history": [
                    {
                        "revision": 1,
                        "from_status": None,
                        "status": "candidate",
                        "actor": actor.strip(),
                        "reason": history_reason,
                        "timestamp": now,
                        "gate_status": gate_status,
                    }
                ],
                "non_clinical_disclaimer": DISCLAIMER,
                "research_only": True,
            }
            return self._write_snapshot(snapshot)

    def transition(
        self,
        model_version_id: str,
        *,
        to_status: Any,
        actor: Any,
        reason: Any,
        timestamp: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(to_status, str) or to_status not in STATUSES:
            raise ModelTrustError(
                "INVALID_LIFECYCLE_STATUS",
                "toStatus 必須是 candidate、reviewed、promoted 或 retired",
                status_code=400,
            )
        if not isinstance(actor, str) or not actor.strip():
            raise ModelTrustError("ACTOR_REQUIRED", "需要操作者 actor", status_code=400)
        if not isinstance(reason, str) or not reason.strip():
            raise ModelTrustError("REASON_REQUIRED", "狀態轉換需要填寫 reason", status_code=400)
        if len(actor.strip()) > 256 or len(reason.strip()) > 2000:
            raise ModelTrustError("LIFECYCLE_INPUT_TOO_LONG", "actor 或 reason 過長", status_code=400)
        with self._lock:
            current = self._current(model_version_id)
            from_status = str(current.get("status") or "")
            allowed = ALLOWED_TRANSITIONS.get(from_status, set())
            if to_status not in allowed:
                raise ModelTrustError(
                    "INVALID_LIFECYCLE_TRANSITION",
                    f"不允許的生命週期轉換：{from_status} → {to_status}",
                    status_code=409,
                )
            if to_status == "promoted" and current.get("gate_status") != "passed":
                raise ModelTrustError(
                    "GATE_NOT_PASSED",
                    "A1 Gate 尚未 passed；不得 promoted，請先完成人工門檻凍結與正式 Gate 報告",
                    status_code=409,
                )
            now = timestamp or _now()
            if not isinstance(now, str) or not now.strip() or len(now) > 64:
                raise ModelTrustError("INVALID_TIMESTAMP", "timestamp 無效", status_code=400)
            next_revision = int(current.get("revision") or 1) + 1
            updated = copy.deepcopy(current)
            updated.pop("snapshot_sha256", None)
            updated["revision"] = next_revision
            updated["status"] = to_status
            updated["human_review_status"] = _REVIEW_STATUS[to_status]
            updated["updated_at"] = now
            history = list(updated.get("history") or [])
            history.append(
                {
                    "revision": next_revision,
                    "from_status": from_status,
                    "status": to_status,
                    "actor": actor.strip(),
                    "reason": reason.strip(),
                    "timestamp": now,
                    "gate_status": updated.get("gate_status"),
                }
            )
            updated["history"] = history
            return self._write_snapshot(updated)


__all__ = [
    "ALLOWED_TRANSITIONS",
    "LIFECYCLE_VERSION",
    "ModelLifecycleStore",
    "STATUSES",
]
