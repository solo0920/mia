"""E governance-boundary helpers: lineage, audit allowlist and immutable model card."""

from __future__ import annotations

import copy
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

from backend.preprocessing_contract import parse_json_strict, sha256_canonical

from .errors import ModelTrustError

AUDIT_ALLOWLIST = {
    "report_id",
    "report_sha256",
    "model_id",
    "model_version_id",
    "training_job_id",
    "evaluation_id",
    "from_status",
    "to_status",
    "version",
    "contract_sha256",
    "stats_sha256",
    "source_sha256",
    "checkpoint_sha256",
    "dataset_id",
    "dataset_version",
    "split_hash",
    "status",
    "reason",
    "gate_status",
    "threshold_policy_version",
    "threshold_policy_sha256",
    "threshold_status",
    "operator",
    "actor",
    "timestamp",
    "event",
    "duration_ms",
    "artifact_format",
    "artifact_sha256",
    "artifact_size_bytes",
    "artifact_id",
    "artifact_type",
    "registered_by",
    "adaptation_id",
    "adaptation_method",
    "service_role",
    "model_version_id",
}
_SENSITIVE_KEYS = {"raw", "samples", "signal", "waveform", "patient", "phi", "secret", "token", "password", "content"}
DISCLAIMER = "研究用途，非臨床診斷"


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sanitize_audit_payload(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Keep only allowlisted metadata; drop raw samples, PHI, secrets and paths."""
    cleaned: dict[str, Any] = {}
    for key, value in payload.items():
        if key not in AUDIT_ALLOWLIST or key in _SENSITIVE_KEYS:
            continue
        if isinstance(value, (str, int, float, bool)) or value is None:
            cleaned[key] = value
        else:
            cleaned[key] = json.loads(json.dumps(value, ensure_ascii=False, sort_keys=True, default=str))
    return cleaned


class ModelTrustAudit:
    """Append-only JSONL audit for A1/A2/report events with strict field allowlist."""

    def __init__(self, audit_dir: Path | str) -> None:
        self.audit_dir = Path(audit_dir).expanduser().resolve()

    def log_path(self, when: datetime) -> Path:
        return self.audit_dir / f"audit-{when.strftime('%Y-%m')}.jsonl"

    def record(self, event: str, **fields: Any) -> dict[str, Any]:
        when = datetime.now(timezone.utc)
        payload = sanitize_audit_payload({"event": event, "timestamp": when.isoformat(), **fields})
        self.audit_dir.mkdir(parents=True, exist_ok=True)
        line = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        with self.log_path(when).open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        return payload

    def recent(self, limit: int = 50) -> list[dict[str, Any]]:
        if not self.audit_dir.is_dir():
            return []
        entries: list[dict[str, Any]] = []
        for path in sorted(self.audit_dir.glob("audit-*.jsonl")):
            try:
                for line in path.read_text(encoding="utf-8").splitlines():
                    if line.strip():
                        entries.append(json.loads(line))
            except (OSError, json.JSONDecodeError):
                continue
        return entries[-max(1, int(limit)) :]


def build_model_card(
    *,
    model_id: str,
    version: str,
    intended_use: str,
    training_dataset: Mapping[str, Any],
    split: Mapping[str, Any],
    contract_sha256: str | None,
    stats_sha256: str | None,
    source_sha256: str | None,
    checkpoint_sha256: str | None,
    gate_report: Mapping[str, Any] | None = None,
    limitations: list[str] | None = None,
    authors: list[str] | None = None,
    environment: Mapping[str, Any] | None = None,
    created_at: str | None = None,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    if not isinstance(model_id, str) or not model_id.strip():
        raise ModelTrustError("INVALID_MODEL_CARD", "model_id 必須是非空字串")
    if not isinstance(version, str) or not version.strip():
        raise ModelTrustError("INVALID_MODEL_CARD", "version 必須是非空字串")
    if not isinstance(intended_use, str) or not intended_use.strip():
        raise ModelTrustError("INVALID_MODEL_CARD", "intended_use 必須是非空字串")
    if not isinstance(training_dataset, Mapping) or not isinstance(split, Mapping):
        raise ModelTrustError("INVALID_MODEL_CARD", "training_dataset/split 必須是物件")
    gate_status = None
    gate_reason = None
    gate_payload: dict[str, Any] | None = None
    if gate_report is not None:
        if not isinstance(gate_report, Mapping):
            raise ModelTrustError("INVALID_MODEL_CARD", "gate_report 必須是物件")
        overall = gate_report.get("overall") if isinstance(gate_report.get("overall"), Mapping) else {}
        gate_status = overall.get("status")
        gate_reason = overall.get("reason")
        gate_payload = {
            "report_id": gate_report.get("report_id"),
            "report_sha256": gate_report.get("report_sha256"),
            "overall": dict(overall),
            "threshold_status": gate_report.get("threshold_status"),
            "threshold_policy_version": gate_report.get("threshold_policy_version"),
            "threshold_policy_sha256": gate_report.get("threshold_policy_sha256"),
            "report_scope": gate_report.get("report_scope"),
        }
    elif contract_sha256 is None:
        gate_status = "not_executed"
        gate_reason = "legacy_unversioned"
    card: dict[str, Any] = {
        "schema_version": 1,
        "card_version": "model-card-1",
        "created_at": created_at or _now(),
        "model_id": model_id,
        "version": version,
        "intended_use": intended_use,
        "non_clinical_disclaimer": DISCLAIMER,
        "not_for_clinical_diagnosis": True,
        "training_dataset": copy.deepcopy(dict(training_dataset)),
        "split": copy.deepcopy(dict(split)),
        "lineage": {
            "contract_sha256": contract_sha256,
            "stats_sha256": stats_sha256,
            "source_sha256": source_sha256,
            "checkpoint_sha256": checkpoint_sha256,
        },
        "preprocessing_contract_version": (
            (gate_report or {}).get("contract_sha256") if isinstance(gate_report, Mapping) else None
        ),
        "a1_gate": {
            "status": gate_status,
            "reason": gate_reason,
            "report": gate_payload,
        },
        "known_limitations": list(limitations or []),
        "research_only": True,
        "authors": list(authors or []),
        "environment": copy.deepcopy(dict(environment)) if environment is not None else {},
        "privacy_classification": copy.deepcopy(dict(training_dataset.get("classification", {})))
        if isinstance(training_dataset.get("classification"), Mapping)
        else {},
    }
    if extra:
        for key, value in extra.items():
            if key not in card:
                card[key] = copy.deepcopy(value)
    if gate_status == "passed" and contract_sha256 is None:
        raise ModelTrustError("LEGACY_CANNOT_PASS", "legacy 模型不得宣告 A1 passed")
    card.pop("model_card_sha256", None)
    card["model_card_sha256"] = sha256_canonical(card)
    return card


class ModelCardStore:
    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.dir = self.data_root / "model-trust" / "model-cards"

    def write(self, card: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(card, Mapping):
            raise ModelTrustError("INVALID_MODEL_CARD", "model card 必須是物件")
        payload = copy.deepcopy(dict(card))
        without = {key: value for key, value in payload.items() if key != "model_card_sha256"}
        expected = sha256_canonical(without)
        if payload.get("model_card_sha256") != expected:
            raise ModelTrustError("MODEL_CARD_HASH_MISMATCH", "model_card_sha256 與內容不符")
        name = f"{payload['model_id']}-{payload['version']}-{payload['model_card_sha256'][:12]}.json"
        safe_name = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in name)
        path = self.dir / safe_name
        self.dir.mkdir(parents=True, exist_ok=True)
        try:
            with path.open("x", encoding="utf-8") as handle:
                handle.write(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
            try:
                path.chmod(0o444)
            except OSError:
                pass
        except FileExistsError:
            existing = parse_json_strict(path.read_text(encoding="utf-8"))
            if existing.get("model_card_sha256") != expected:
                raise ModelTrustError("MODEL_CARD_HASH_MISMATCH", "既有 model card 內容不符")
        return {"path": path.name, "model_card_sha256": expected}

    def list_cards(self) -> list[dict[str, Any]]:
        if not self.dir.is_dir():
            return []
        cards = []
        for path in sorted(self.dir.glob("*.json")):
            try:
                payload = parse_json_strict(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            without = {key: value for key, value in payload.items() if key != "model_card_sha256"}
            if payload.get("model_card_sha256") == sha256_canonical(without):
                cards.append(payload)
        return cards


def build_evaluation_lineage(
    *,
    gate_report: Mapping[str, Any],
    model_card: Mapping[str, Any],
) -> dict[str, Any]:
    if not isinstance(gate_report, Mapping) or not isinstance(model_card, Mapping):
        raise ModelTrustError("INVALID_LINEAGE", "gate_report 與 model_card 必須是物件")
    if gate_report.get("contract_sha256") != model_card.get("lineage", {}).get("contract_sha256"):
        raise ModelTrustError("LINEAGE_MISMATCH", "gate report 與 model card 的 contract_sha256 不一致")
    if gate_report.get("checkpoint_sha256") != model_card.get("lineage", {}).get("checkpoint_sha256"):
        raise ModelTrustError("LINEAGE_MISMATCH", "gate report 與 model card 的 checkpoint_sha256 不一致")
    payload: dict[str, Any] = {
        "schema_version": 1,
        "lineage_version": "evaluation-lineage-1",
        "model": {
            "model_id": model_card.get("model_id"),
            "version": model_card.get("version"),
            "card_sha256": model_card.get("model_card_sha256"),
        },
        "dataset": copy.deepcopy(gate_report.get("dataset")),
        "split": copy.deepcopy(gate_report.get("split")),
        "hashes": {
            "contract_sha256": gate_report.get("contract_sha256"),
            "stats_sha256": gate_report.get("stats_sha256"),
            "source_sha256": gate_report.get("source_sha256"),
            "checkpoint_sha256": gate_report.get("checkpoint_sha256"),
            "threshold_policy_sha256": gate_report.get("threshold_policy_sha256"),
            "report_sha256": gate_report.get("report_sha256"),
        },
        "gate": {
            "status": (gate_report.get("overall") or {}).get("status") if isinstance(gate_report.get("overall"), Mapping) else None,
            "reason": (gate_report.get("overall") or {}).get("reason") if isinstance(gate_report.get("overall"), Mapping) else None,
            "threshold_status": gate_report.get("threshold_status"),
        },
        "environment": copy.deepcopy(gate_report.get("environment") or {}),
        "ea_metadata": copy.deepcopy(gate_report.get("ea_metadata")),
        "non_clinical_disclaimer": DISCLAIMER,
        "formal_evaluation_center_claim": False,
    }
    payload["lineage_sha256"] = sha256_canonical(payload)
    return payload
