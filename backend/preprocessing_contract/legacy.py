"""Legacy model metadata helpers: read-only, no automatic backfill."""

from __future__ import annotations

import copy
import re
from typing import Any, Mapping

from .contract import contract_sha256, validate_contract
from .errors import PreprocessingContractError

LEGACY_STATUS = "legacy_unversioned"
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _error(code: str, message: str, **details: Any) -> PreprocessingContractError:
    return PreprocessingContractError(code, message, details)


def _contract_hash_from_meta(meta: Mapping[str, Any]) -> str | None:
    value = meta.get("contract_sha256")
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        return None
    return value.strip()


def classify_model_metadata(meta: Any) -> dict[str, Any]:
    """Classify model metadata as contract-bound or legacy_unversioned.

    Only an explicit valid `contract_sha256` + matching `preprocessing_contract`
    makes a record contract-bound. Missing contract hash is always legacy and
    read-only; defaults are never used to upgrade legacy records.
    """
    if not isinstance(meta, Mapping):
        raise _error("INVALID_MODEL_METADATA", "model metadata 必須是物件")
    contract_hash = _contract_hash_from_meta(meta)
    if contract_hash is None:
        return {
            "status": LEGACY_STATUS,
            "read_only": True,
            "strict_eligible": False,
        }
    if not _SHA256_RE.match(contract_hash):
        raise _error("CONTRACT_BINDING_INVALID", "contract_sha256 必須是 64 位小寫 hex")
    raw_contract = meta.get("preprocessing_contract")
    if not isinstance(raw_contract, Mapping):
        raise _error("CONTRACT_BINDING_INVALID", "contract-bound metadata 缺少 preprocessing_contract")
    validated = validate_contract(raw_contract)
    actual_hash = contract_sha256(validated)
    if actual_hash != contract_hash:
        raise _error(
            "CONTRACT_MISMATCH",
            "preprocessing_contract 的 canonical hash 與 contract_sha256 不符",
            expected=contract_hash,
            actual=actual_hash,
        )
    stats_sha = meta.get("stats_sha256")
    contract_stats_sha = validated["normalization"].get("stats_sha256")
    if stats_sha != contract_stats_sha:
        raise _error(
            "CONTRACT_MISMATCH",
            "模型 stats_sha256 與契約 normalization.stats_sha256 不符",
            model_stats_sha256=stats_sha,
            contract_stats_sha256=contract_stats_sha,
        )
    return {
        "status": "contract_bound",
        "read_only": False,
        "strict_eligible": True,
        "contract_sha256": contract_hash,
    }


def resolve_preprocessing_metadata(meta: Any) -> dict[str, Any]:
    """Resolve exactly one source of preprocessing metadata; never mix old/new."""
    if not isinstance(meta, Mapping):
        raise _error("INVALID_MODEL_METADATA", "model metadata 必須是物件")
    status = classify_model_metadata(meta)
    if status["status"] == LEGACY_STATUS:
        if "preprocessing" not in meta:
            return {
                "status": LEGACY_STATUS,
                "source": "none",
                "preprocessing": None,
                "read_only": True,
                "strict_eligible": False,
            }
        return {
            "status": LEGACY_STATUS,
            "source": "legacy_preprocessing",
            "preprocessing": copy.deepcopy(meta.get("preprocessing")),
            "read_only": True,
            "strict_eligible": False,
        }
    if "preprocessing" in meta:
        raise _error(
            "LEGACY_METADATA_MIXED",
            "同一紀錄同時含 preprocessing 與 preprocessing_contract，不得自動混用",
        )
    return {
        "status": "contract_bound",
        "source": "preprocessing_contract",
        "preprocessing": copy.deepcopy(dict(meta["preprocessing_contract"])),
        "contract_sha256": status["contract_sha256"],
        "read_only": False,
        "strict_eligible": True,
    }


def require_contract_for_strict_pipeline(meta: Any) -> dict[str, Any]:
    """Return contract metadata or reject legacy/invalid records from strict paths."""
    status = classify_model_metadata(meta)
    if status["status"] == LEGACY_STATUS:
        raise _error(
            "CONTRACT_MISSING",
            "legacy_unversioned 紀錄缺少 PreprocessingContract，不得進入嚴格管線",
            status=LEGACY_STATUS,
        )
    return {
        "contract": copy.deepcopy(dict(meta["preprocessing_contract"])),
        "contract_sha256": status["contract_sha256"],
        "stats_sha256": meta.get("stats_sha256"),
    }


def gate_eligibility(meta: Any) -> dict[str, Any]:
    """Legacy records cannot be A1-eligible; contract-bound records may proceed."""
    status = classify_model_metadata(meta)
    if status["status"] == LEGACY_STATUS:
        return {"eligible": False, "reason": LEGACY_STATUS}
    return {"eligible": True, "reason": None}
