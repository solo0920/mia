"""Model bundle validation helpers for A1 Gate and strict inference paths."""

from __future__ import annotations

from typing import Any, Mapping

from .errors import ModelTrustError
from .gate import evaluate_contract_binding
from .statistics import FAILED, NOT_EXECUTED, PASSED


def evaluate_model_bundle(
    model_metadata: Mapping[str, Any],
    *,
    expected_contract_sha256: str | None = None,
    expected_stats_sha256: str | None = None,
) -> dict[str, Any]:
    result = evaluate_contract_binding(model_metadata)
    if result["status"] != PASSED:
        return result
    if expected_contract_sha256 is not None and model_metadata.get("contract_sha256") != expected_contract_sha256:
        return {
            "check_id": "contract_binding",
            "status": FAILED,
            "reason": "CONTRACT_MISMATCH",
            "details": {
                "expected_contract_sha256": expected_contract_sha256,
                "actual_contract_sha256": model_metadata.get("contract_sha256"),
            },
        }
    if expected_stats_sha256 is not None and model_metadata.get("stats_sha256") != expected_stats_sha256:
        return {
            "check_id": "contract_binding",
            "status": FAILED,
            "reason": "STATS_HASH_MISMATCH",
            "details": {
                "expected_stats_sha256": expected_stats_sha256,
                "actual_stats_sha256": model_metadata.get("stats_sha256"),
            },
        }
    return result


def require_model_bundle(
    model_metadata: Mapping[str, Any],
    *,
    expected_contract_sha256: str | None = None,
    expected_stats_sha256: str | None = None,
) -> dict[str, Any]:
    result = evaluate_model_bundle(
        model_metadata,
        expected_contract_sha256=expected_contract_sha256,
        expected_stats_sha256=expected_stats_sha256,
    )
    if result["status"] == PASSED:
        return result
    code = result.get("reason") or ("CONTRACT_MISSING" if result["status"] == NOT_EXECUTED else "CONTRACT_MISMATCH")
    raise ModelTrustError(code, "模型 bundle 未通過契約／統計／輸入驗證", {"check": result})
