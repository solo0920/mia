"""A1 Model Trust Gate: four-state aggregation, immutable reports, contract binding."""

from __future__ import annotations

import copy
import json
import re
import threading
from pathlib import Path
from typing import Any, Mapping, Sequence

from backend.preprocessing_contract import (
    LEGACY_STATUS,
    PreprocessingContractError,
    canonical_dumps,
    classify_model_metadata,
    contract_sha256,
    parse_json_strict,
    sha256_canonical,
    validate_contract,
)

from .errors import ModelTrustError
from .policy import (
    FINAL_HOLDOUT_NAME,
    REPORT_VERSION,
    SCHEMA_VERSION,
    now_iso,
    validate_threshold_policy,
)
from .statistics import FAILED, INCONCLUSIVE, NOT_EXECUTED, PASSED

GATE_STATUSES = (PASSED, FAILED, INCONCLUSIVE, NOT_EXECUTED)
REQUIRED_FORMAL_CHECKS = (
    "contract_binding",
    "primary_performance",
    "channel_ablation",
    "frequency_stress",
    "final_holdout",
)
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_REPORT_ID_RE = re.compile(r"^A1REPORT-[0-9]{4,}$")


def aggregate_gate_status(
    check_results: Mapping[str, Mapping[str, Any]] | Sequence[Mapping[str, Any]],
    *,
    threshold_status: str = "confirmed",
) -> dict[str, Any]:
    if threshold_status != "confirmed":
        return {"status": NOT_EXECUTED, "reason": "thresholds_not_confirmed"}
    if isinstance(check_results, Mapping):
        items = list(check_results.values())
    else:
        items = list(check_results)
    statuses: list[str] = []
    for item in items:
        if not isinstance(item, Mapping) or item.get("status") not in GATE_STATUSES:
            raise ModelTrustError("INVALID_GATE_CHECK", "檢查結果缺少有效四態 status")
        statuses.append(str(item["status"]))
    if not statuses:
        return {"status": NOT_EXECUTED, "reason": "no_checks"}
    if FAILED in statuses:
        reason = next(
            (str(item.get("reason")) for item in items if item.get("status") == FAILED and item.get("reason")),
            "failed_check",
        )
        return {"status": FAILED, "reason": reason}
    if NOT_EXECUTED in statuses:
        reason = next(
            (str(item.get("reason")) for item in items if item.get("status") == NOT_EXECUTED and item.get("reason")),
            "not_executed",
        )
        return {"status": NOT_EXECUTED, "reason": reason}
    if INCONCLUSIVE in statuses:
        reason = next(
            (str(item.get("reason")) for item in items if item.get("status") == INCONCLUSIVE and item.get("reason")),
            "inconclusive",
        )
        return {"status": INCONCLUSIVE, "reason": reason}
    return {"status": PASSED, "reason": None}


def _check(check_id: str, status: str, reason: str | None, **fields: Any) -> dict[str, Any]:
    return {"check_id": check_id, "status": status, "reason": reason, **fields}


def evaluate_contract_binding(model_metadata: Any) -> dict[str, Any]:
    if not isinstance(model_metadata, Mapping):
        return _check("contract_binding", NOT_EXECUTED, "legacy_unversioned")
    raw_stats = model_metadata.get("stats_sha256")
    raw_contract = model_metadata.get("preprocessing_contract")
    if isinstance(raw_contract, Mapping) and "contract_sha256" in model_metadata:
        contract_stats = None
        try:
            contract_stats = validate_contract(raw_contract)["normalization"].get("stats_sha256")
        except PreprocessingContractError:
            contract_stats = None
        if contract_stats is not None or raw_stats is not None:
            if raw_stats != contract_stats:
                return _check(
                    "contract_binding",
                    FAILED,
                    "STATS_HASH_MISMATCH",
                    details={"model_stats_sha256": raw_stats, "contract_stats_sha256": contract_stats},
                )
    try:
        status = classify_model_metadata(model_metadata)
    except PreprocessingContractError as exc:
        return _check(
            "contract_binding",
            FAILED,
            exc.code,
            details={"error": exc.to_dict()},
        )
    if status["status"] == LEGACY_STATUS:
        return _check(
            "contract_binding",
            NOT_EXECUTED,
            LEGACY_STATUS,
            details={"legacy_status": LEGACY_STATUS, "read_only": True},
        )
    contract = validate_contract(model_metadata["preprocessing_contract"])
    for key in ("source_sha256", "checkpoint_sha256"):
        value = model_metadata.get(key)
        if not isinstance(value, str) or not _SHA256_RE.match(value):
            return _check(
                "contract_binding",
                FAILED,
                "MODEL_HASH_INVALID",
                details={"field": key},
            )
    channels = model_metadata.get("channels")
    if channels is not None and (
        isinstance(channels, bool) or not isinstance(channels, int) or channels != contract["channel_count"]
    ):
        return _check(
            "contract_binding",
            FAILED,
            "MODEL_INPUT_MISMATCH",
            details={"field": "channels", "expected": contract["channel_count"], "actual": channels},
        )
    samples = model_metadata.get("samples")
    if samples is not None and (
        isinstance(samples, bool) or not isinstance(samples, int) or samples != contract["epoch"]["n_times"]
    ):
        return _check(
            "contract_binding",
            FAILED,
            "MODEL_INPUT_MISMATCH",
            details={"field": "samples", "expected": contract["epoch"]["n_times"], "actual": samples},
        )
    channel_names = model_metadata.get("channel_names")
    if channel_names is not None and list(channel_names) != contract["channel_names"]:
        return _check(
            "contract_binding",
            FAILED,
            "MODEL_INPUT_MISMATCH",
            details={"field": "channel_names", "expected": contract["channel_names"], "actual": channel_names},
        )
    class_names = model_metadata.get("class_names")
    if class_names is not None and list(class_names) != contract["model_input"]["class_order"]:
        return _check(
            "contract_binding",
            FAILED,
            "MODEL_INPUT_MISMATCH",
            details={"field": "class_names", "expected": contract["model_input"]["class_order"], "actual": class_names},
        )
    return _check(
        "contract_binding",
        PASSED,
        None,
        metric="contract_binding",
        metrics={
            "contract_sha256": status.get("contract_sha256"),
            "stats_sha256": model_metadata.get("stats_sha256"),
            "source_sha256": model_metadata.get("source_sha256"),
            "checkpoint_sha256": model_metadata.get("checkpoint_sha256"),
        },
    )


def _final_holdout_check(final_holdout: Mapping[str, Any] | None) -> dict[str, Any]:
    if not isinstance(final_holdout, Mapping):
        return _check(
            "final_holdout",
            NOT_EXECUTED,
            "insufficient_final_holdout",
            metric="final_holdout",
            details={"holdout_name": FINAL_HOLDOUT_NAME},
        )
    ready = bool(final_holdout.get("ready"))
    name = final_holdout.get("holdout_name") or FINAL_HOLDOUT_NAME
    if name != FINAL_HOLDOUT_NAME:
        return _check(
            "final_holdout",
            NOT_EXECUTED,
            "invalid_holdout_naming",
            metric="final_holdout",
            details={"holdout_name": name, "expected": FINAL_HOLDOUT_NAME},
        )
    selected = final_holdout.get("selected_subjects")
    subject_count = final_holdout.get("subject_count", len(selected) if isinstance(selected, list) else None)
    if (
        not ready
        or not isinstance(subject_count, int)
        or subject_count < 10
        or (isinstance(selected, list) and len(selected) < 10)
    ):
        return _check(
            "final_holdout",
            NOT_EXECUTED,
            str(final_holdout.get("reason") or "insufficient_final_holdout"),
            metric="final_holdout",
            details={
                "holdout_name": name,
                "subject_count": subject_count,
                "split_hash": final_holdout.get("split_hash"),
            },
        )
    governance = final_holdout.get("governance")
    if isinstance(governance, Mapping) and governance.get("ready") is False:
        return _check(
            "final_holdout",
            NOT_EXECUTED,
            "holdout_governance_not_ready",
            metric="final_holdout",
            details={"holdout_name": name, "governance": dict(governance)},
        )
    return _check(
        "final_holdout",
        PASSED,
        None,
        metric="final_holdout",
        metrics={
            "holdout_name": name,
            "subject_count": subject_count,
            "split_hash": final_holdout.get("split_hash"),
            "selected_subjects": list(selected or []),
        },
        threshold={"min_count": 10},
    )


def _ordered_check_ids(raw_checks: Mapping[str, Any], scope: str) -> list[str]:
    ids: list[str] = []
    for check_id in REQUIRED_FORMAL_CHECKS if scope == "formal" else ("contract_binding",):
        ids.append(check_id)
    for check_id in raw_checks:
        if check_id not in ids:
            ids.append(check_id)
    return ids


def build_gate_report(
    *,
    model_metadata: Mapping[str, Any],
    threshold_policy: Mapping[str, Any],
    checks: Mapping[str, Mapping[str, Any]] | None = None,
    report_scope: str = "formal",
    final_holdout: Mapping[str, Any] | None = None,
    dataset: Mapping[str, Any] | None = None,
    split: Mapping[str, Any] | None = None,
    environment: Mapping[str, Any] | None = None,
    seeds: Sequence[int] | None = None,
    generated_at: str | None = None,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    if report_scope not in {"pilot", "formal"}:
        raise ModelTrustError("INVALID_REPORT_SCOPE", "report_scope 必須是 pilot 或 formal")
    policy = validate_threshold_policy(threshold_policy)
    if not isinstance(model_metadata, Mapping):
        raise ModelTrustError("INVALID_MODEL_METADATA", "model_metadata 必須是物件")
    raw_checks: dict[str, dict[str, Any]] = {}
    if checks:
        for check_id, result in checks.items():
            if not isinstance(result, Mapping):
                raise ModelTrustError("INVALID_GATE_CHECK", f"{check_id} 檢查結果必須是物件")
            raw_checks[str(check_id)] = copy.deepcopy(dict(result))
    raw_checks["contract_binding"] = evaluate_contract_binding(model_metadata)
    split_violation: dict[str, Any] | None = None
    if isinstance(split, Mapping):
        pilot = split.get("pilot_development")
        if isinstance(pilot, Mapping) and isinstance(pilot.get("subjects"), list):
            from .holdout import validate_pilot_subjects

            try:
                validate_pilot_subjects(list(pilot["subjects"]))
            except ModelTrustError as exc:
                split_violation = exc.to_dict()
                raw_checks["pilot_split"] = _check(
                    "pilot_split",
                    FAILED,
                    "PILOT_SPLIT_VIOLATION",
                    details=exc.details,
                )
    if report_scope == "formal":
        raw_checks["final_holdout"] = _final_holdout_check(final_holdout)
    for check_id in _ordered_check_ids(raw_checks, report_scope):
        if check_id not in raw_checks:
            raw_checks[check_id] = _check(check_id, NOT_EXECUTED, "missing_check")

    if policy["threshold_status"] != "confirmed":
        formal_checks = []
        for check_id in _ordered_check_ids(raw_checks, report_scope):
            original = raw_checks[check_id]
            formal_checks.append(
                {
                    **{key: value for key, value in original.items() if key not in {"status", "reason"}},
                    "check_id": check_id,
                    "status": NOT_EXECUTED,
                    "reason": "thresholds_not_confirmed",
                    "observed_status": original.get("status"),
                }
            )
        overall = {"status": NOT_EXECUTED, "reason": "thresholds_not_confirmed"}
        pilot_observations = copy.deepcopy(raw_checks)
    elif report_scope == "pilot":
        formal_checks = [
            {
                **{key: value for key, value in raw_checks[check_id].items() if key not in {"status", "reason"}},
                "check_id": check_id,
                "status": NOT_EXECUTED,
                "reason": "pilot_only",
                "observed_status": raw_checks[check_id].get("status"),
            }
            for check_id in _ordered_check_ids(raw_checks, report_scope)
        ]
        overall = {"status": NOT_EXECUTED, "reason": "pilot_only"}
        pilot_observations = copy.deepcopy(raw_checks)
    else:
        formal_checks = [raw_checks[check_id] for check_id in _ordered_check_ids(raw_checks, report_scope)]
        overall = aggregate_gate_status(formal_checks, threshold_status="confirmed")
        pilot_observations = copy.deepcopy(raw_checks)

    report: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "report_version": REPORT_VERSION,
        "generated_at": generated_at or now_iso(),
        "report_scope": report_scope,
        "disclaimer": "研究用途，非臨床診斷",
        "overall": overall,
        "checks": formal_checks,
        "pilot_observations": pilot_observations,
        "threshold_status": policy["threshold_status"],
        "threshold_policy_version": policy["threshold_policy_version"],
        "threshold_policy_sha256": policy["threshold_policy_sha256"],
        "thresholds": copy.deepcopy(policy["thresholds"]),
        "procedure_version": policy["procedure_version"],
        "procedure": copy.deepcopy(policy["procedure"]),
        "confirmation": copy.deepcopy(policy.get("confirmation")),
        "contract_sha256": model_metadata.get("contract_sha256"),
        "stats_sha256": model_metadata.get("stats_sha256"),
        "source_sha256": model_metadata.get("source_sha256"),
        "checkpoint_sha256": model_metadata.get("checkpoint_sha256"),
        "model": {
            "model_id": model_metadata.get("model_id"),
            "version": model_metadata.get("version"),
            "contract_status": (
                "contract_bound"
                if isinstance(model_metadata.get("contract_sha256"), str) and model_metadata.get("preprocessing_contract")
                else LEGACY_STATUS
            ),
        },
        "ea_metadata": copy.deepcopy(model_metadata.get("ea_metadata")),
        "dataset": copy.deepcopy(dict(dataset)) if dataset is not None else None,
        "split": copy.deepcopy(dict(split)) if split is not None else None,
        "seeds": list(seeds) if seeds is not None else list(policy["procedure"]["seeds"]),
        "ci_method": copy.deepcopy(policy["procedure"]["bootstrap"]),
        "environment": copy.deepcopy(dict(environment)) if environment is not None else {},
        "final_holdout": copy.deepcopy(dict(final_holdout)) if final_holdout is not None else None,
        "split_violation": copy.deepcopy(split_violation),
    }
    if extra:
        report.update(copy.deepcopy(dict(extra)))
    return report


class ModelTrustReportStore:
    """Immutable, canonical-JSON A1 report store."""

    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.reports_dir = self.data_root / "model-trust" / "reports"
        self._lock = threading.RLock()

    def _verify_payload(self, payload: Any, *, report_id: str) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ModelTrustError("REPORT_INTEGRITY_FAILED", "A1 報告格式無效", report_id=report_id, status_code=409)
        stored_hash = payload.get("report_sha256")
        without_hash = {key: value for key, value in payload.items() if key != "report_sha256"}
        expected = sha256_canonical(without_hash)
        if not isinstance(stored_hash, str) or stored_hash != expected:
            raise ModelTrustError(
                "REPORT_INTEGRITY_FAILED",
                "A1 報告內容與 report_sha256 不符（不可變性驗證失敗）",
                {"report_id": report_id, "expected": expected, "actual": stored_hash},
                status_code=409,
            )
        return payload

    def get_report(self, report_id: str) -> dict[str, Any]:
        if not isinstance(report_id, str) or not _REPORT_ID_RE.match(report_id):
            raise ModelTrustError("INVALID_REPORT_ID", "無效的 A1 報告 id")
        path = self.reports_dir / f"{report_id}.json"
        if not path.is_file() or path.is_symlink():
            raise ModelTrustError("REPORT_NOT_FOUND", f"找不到 A1 報告：{report_id}", status_code=404)
        try:
            payload = parse_json_strict(path.read_text(encoding="utf-8"))
        except (OSError, PreprocessingContractError) as exc:
            raise ModelTrustError("REPORT_INTEGRITY_FAILED", f"A1 報告無法讀取：{exc}", status_code=409) from exc
        verified = self._verify_payload(payload, report_id=report_id)
        return copy.deepcopy(verified)

    def list_reports(self) -> list[dict[str, Any]]:
        if not self.reports_dir.is_dir():
            return []
        files = sorted(
            (path for path in self.reports_dir.glob("A1REPORT-*.json") if path.is_file() and not path.is_symlink()),
            key=lambda path: path.stem,
            reverse=True,
        )
        return [self.get_report(path.stem) for path in files]

    def create_report(self, report: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(report, Mapping):
            raise ModelTrustError("INVALID_REPORT", "報告必須是物件")
        payload = copy.deepcopy(dict(report))
        payload.pop("report_sha256", None)
        payload.pop("report_id", None)
        payload.setdefault("generated_at", now_iso())
        payload.setdefault("generatedAt", payload["generated_at"])
        with self._lock:
            self.reports_dir.mkdir(parents=True, exist_ok=True)
            existing = sorted(
                path.name
                for path in self.reports_dir.iterdir()
                if path.is_file() and path.name.startswith("A1REPORT-") and path.name.endswith(".json")
            )
            next_number = 1
            if existing:
                numbers = []
                for name in existing:
                    stem = name[len("A1REPORT-") : -len(".json")]
                    if stem.isdigit():
                        numbers.append(int(stem))
                next_number = max(numbers or [0]) + 1
            while True:
                report_id = f"A1REPORT-{next_number:04d}"
                candidate = copy.deepcopy(payload)
                candidate["report_id"] = report_id
                candidate["report_sha256"] = sha256_canonical(candidate)
                path = self.reports_dir / f"{report_id}.json"
                try:
                    with path.open("x", encoding="utf-8") as handle:
                        handle.write(canonical_dumps(candidate))
                except FileExistsError:
                    next_number += 1
                    continue
                try:
                    path.chmod(0o444)
                except OSError:
                    pass
                return copy.deepcopy(candidate)
