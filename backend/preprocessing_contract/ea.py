"""EA contract v1: frozen calibration covariance, rank-aware truncate/floor."""

from __future__ import annotations

import copy
import math
import re
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

import numpy as np

from .contract import (
    DEFAULT_COVARIANCE_ESTIMATOR,
    EA_METADATA_VERSION,
    contract_sha256,
    sha256_canonical,
    validate_contract,
)
from .errors import PreprocessingContractError

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_FORBIDDEN_CALIBRATION_SPLIT_TOKENS = ("test", "holdout", "evaluat", "eval")


def _error(code: str, message: str, **details: Any) -> PreprocessingContractError:
    return PreprocessingContractError(code, message, details)


@dataclass
class FrozenEACalibration:
    metadata: dict[str, Any]
    matrix: np.ndarray


@dataclass
class EaTransformResult:
    data: np.ndarray
    metadata: dict[str, Any]


def _matrix_sha256(matrix: Any) -> str:
    array = np.asarray(matrix, dtype=np.float64)
    return sha256_canonical(array.tolist())


def _validate_signal(data: Any, num_channels: int) -> np.ndarray:
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("INVALID_SIGNAL_SHAPE", f"資料無法轉為 float64：{exc}") from exc
    if array.ndim == 0 or array.size == 0:
        raise _error("INVALID_SIGNAL_SHAPE", "資料不可為空")
    if array.ndim == 2:
        if array.shape[0] != num_channels:
            raise _error("INVALID_SIGNAL_SHAPE", f"通道數不符：{array.shape[0]} != {num_channels}")
    elif array.ndim == 3:
        if array.shape[1] != num_channels:
            raise _error("INVALID_SIGNAL_SHAPE", f"通道數不符：{array.shape[1]} != {num_channels}")
    else:
        raise _error("INVALID_SIGNAL_SHAPE", "資料必須是 (C, T) 或 (N, C, T)")
    if not np.all(np.isfinite(array)):
        raise _error("INVALID_SIGNAL_SHAPE", "資料含非有限數值")
    return array


def apply_reference(data: Any, contract: Any) -> np.ndarray:
    """Apply the contract's reference step (v1: none/raw/average_reference)."""
    normalized = validate_contract(contract)
    array = _validate_signal(data, normalized["channel_count"])
    reference = normalized["reference"]
    ref_type = reference["type"]
    if ref_type in {"none", "raw"}:
        return array.copy()
    if ref_type == "average_reference":
        if reference["channels"]:
            indices = [normalized["channel_names"].index(name) for name in reference["channels"]]
            subset = array[..., indices, :] if array.ndim == 3 else array[indices, :]
            mean = subset.mean(axis=-2, keepdims=True)
            output = array.copy()
            if array.ndim == 3:
                output[:, indices, :] = output[:, indices, :] - mean
            else:
                output[indices, :] = output[indices, :] - mean
            return output
        mean = array.mean(axis=0, keepdims=True) if array.ndim == 2 else array.mean(axis=1, keepdims=True)
        return array - mean
    raise _error("INVALID_REFERENCE", f"A0 未支援的 reference.type：{ref_type}")


def estimate_calibration_covariance(data: Any, covariance_estimator: str = DEFAULT_COVARIANCE_ESTIMATOR) -> np.ndarray:
    """Estimate a float64 spatial covariance with the center_sample estimator."""
    if covariance_estimator != DEFAULT_COVARIANCE_ESTIMATOR:
        raise _error("INVALID_CONTRACT", f"不支援的 covariance_estimator：{covariance_estimator}")
    try:
        array = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("EA_INVALID_CALIBRATION_DATA", f"校準資料無法轉為 float64：{exc}") from exc
    if array.ndim not in (2, 3):
        raise _error("EA_INVALID_CALIBRATION_DATA", "校準資料必須是 (C, T) 或 (N, C, T)")
    if array.ndim == 2:
        channels, n_times = array.shape
        n_trials = 1
        trials = array[None, :, :]
    else:
        n_trials, channels, n_times = array.shape
        trials = array
    if channels < 1 or n_times < 2 or n_trials < 1:
        raise _error("EA_INVALID_CALIBRATION_DATA", "校準資料需要至少 2 個時間樣本與 1 個 trial")
    if not np.all(np.isfinite(array)):
        raise _error("EA_INVALID_CALIBRATION_DATA", "校準資料含非有限數值")
    centered = trials - trials.mean(axis=2, keepdims=True)
    covariances = np.einsum("nct,ndt->ncd", centered, centered) / float(n_times - 1)
    covariance = covariances.mean(axis=0)
    covariance = 0.5 * (covariance + covariance.T)
    return np.asarray(covariance, dtype=np.float64)


def _normalize_calibration_source(calibration_source: Any) -> dict[str, Any]:
    if not isinstance(calibration_source, Mapping):
        raise _error("EA_INVALID_CALIBRATION_SOURCE", "calibration_source 必須是物件")
    source = copy.deepcopy(dict(calibration_source))
    for key in ("dataset_id", "version", "split"):
        value = source.get(key)
        if not isinstance(value, str) or not value.strip():
            raise _error("EA_INVALID_CALIBRATION_SOURCE", f"calibration_source.{key} 必須是非空字串")
        source[key] = value.strip()
    split_lower = source["split"].lower()
    if any(token in split_lower for token in _FORBIDDEN_CALIBRATION_SPLIT_TOKENS):
        raise _error(
            "EA_CALIBRATION_LEAKAGE",
            "校準段 split 不得是評估／測試／final holdout",
            split=source["split"],
        )
    subject_ids = source.get("subject_ids")
    if not isinstance(subject_ids, list) or not subject_ids or not all(isinstance(item, str) and item.strip() for item in subject_ids):
        raise _error("EA_INVALID_CALIBRATION_SOURCE", "calibration_source.subject_ids 必須是非空字串陣列")
    source["subject_ids"] = sorted(dict.fromkeys(item.strip() for item in subject_ids))
    file_hashes = source.get("file_sha256s")
    if not isinstance(file_hashes, list) or not file_hashes or not all(isinstance(item, str) and _SHA256_RE.match(item) for item in file_hashes):
        raise _error("EA_INVALID_CALIBRATION_SOURCE", "calibration_source.file_sha256s 必須是 64 位 hex 陣列")
    source["file_sha256s"] = list(file_hashes)
    return source


def freeze_ea_calibration(
    calibration_data: Any,
    *,
    contract: Any,
    calibration_source: Mapping[str, Any],
    evaluation_subject_ids: Sequence[str] | None = None,
) -> FrozenEACalibration:
    """Estimate and freeze R̄ from the designated calibration segment only."""
    normalized = validate_contract(contract)
    spatial = normalized["spatial_alignment"]
    if not spatial["enabled"]:
        raise _error("EA_NOT_ENABLED", "契約未啟用 spatial_alignment/EA")
    source = _normalize_calibration_source(calibration_source)
    if evaluation_subject_ids is not None:
        eval_ids = {str(item) for item in evaluation_subject_ids}
        overlap = sorted(set(source["subject_ids"]) & eval_ids)
        if overlap:
            raise _error(
                "EA_CALIBRATION_LEAKAGE",
                "校準受試者不得與評估／final holdout 受試者重疊",
                overlap=overlap,
            )

    order = spatial["order"]
    if order == "reference_before_ea":
        prepared = apply_reference(calibration_data, normalized)
    else:
        prepared = _validate_signal(calibration_data, normalized["channel_count"])
    covariance = estimate_calibration_covariance(
        prepared, covariance_estimator=spatial["covariance_estimator"]
    )
    metadata = {
        "contract_sha256": contract_sha256(normalized),
        "calibration_source": source,
        "calibration_sha256": sha256_canonical(source),
        "rbar_sha256": _matrix_sha256(covariance),
        "rbar_dtype": "float64",
        "rbar_frozen": True,
        "covariance_estimator": spatial["covariance_estimator"],
        "reference_policy": order,
        "eigenvalue_policy": spatial["eigenvalue_policy"],
        "relative_eigen_floor": float(spatial["relative_eigen_floor"]),
        "relative_psd_tolerance": float(spatial["relative_psd_tolerance"]),
    }
    return FrozenEACalibration(metadata=metadata, matrix=covariance)


def build_ea_transform_from_covariance(
    covariance: Any,
    *,
    contract: Any,
    calibration_metadata: Mapping[str, Any] | None = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Build an EA transform and full traceable metadata from a covariance matrix."""
    normalized = validate_contract(contract)
    spatial = normalized["spatial_alignment"]
    if not spatial["enabled"]:
        raise _error("EA_NOT_ENABLED", "契約未啟用 spatial_alignment/EA")
    channels = normalized["channel_count"]
    try:
        cov = np.asarray(covariance, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise _error("EA_INVALID_COVARIANCE", f"covariance 無法轉為 float64：{exc}") from exc
    if cov.ndim != 2 or cov.shape != (channels, channels):
        raise _error("EA_INVALID_COVARIANCE", f"covariance 形狀必須是 ({channels}, {channels})")
    if not np.all(np.isfinite(cov)):
        raise _error("EA_INVALID_COVARIANCE", "covariance 含非有限數值")
    if not np.allclose(cov, cov.T, rtol=0.0, atol=1e-10):
        raise _error("EA_INVALID_COVARIANCE", "covariance 必須對稱")

    try:
        eigenvalues, eigenvectors = np.linalg.eigh(cov.astype(np.float64, copy=False))
    except np.linalg.LinAlgError as exc:
        raise _error("EA_INVALID_COVARIANCE", f"特徵分解失敗：{exc}") from exc
    eigenvalues = np.asarray(eigenvalues, dtype=np.float64)
    eigenvectors = np.asarray(eigenvectors, dtype=np.float64)
    lambda_max = float(eigenvalues[-1])
    if not math.isfinite(lambda_max) or lambda_max <= 0.0:
        raise _error("EA_ZERO_COVARIANCE", "協方差最大特徵值必須大於 0")
    relative_psd = float(spatial["relative_psd_tolerance"])
    psd_tolerance = relative_psd * lambda_max
    min_before = float(eigenvalues[0])
    if min_before < -psd_tolerance:
        raise _error(
            "EA_NON_PSD_COVARIANCE",
            "協方差矩陣非 PSD，超出 numerical tolerance",
            minimum_eigenvalue=min_before,
            tolerance=psd_tolerance,
        )
    negative_count = int(np.sum(eigenvalues < 0.0))

    relative_floor = float(spatial["relative_eigen_floor"])
    threshold = relative_floor * lambda_max
    mask = eigenvalues > threshold
    effective_rank = int(np.sum(mask))
    if effective_rank < 1:
        raise _error("EA_ZERO_EFFECTIVE_RANK", "沒有高於 eigenvalue threshold 的有效方向")

    policy = spatial["eigenvalue_policy"]
    if policy == "truncate":
        retained_values = eigenvalues[mask]
        retained_vectors = eigenvectors[:, mask]
        inv_sqrt = 1.0 / np.sqrt(retained_values)
        transform = (retained_vectors * inv_sqrt[None, :]) @ retained_vectors.T
        truncated_count = channels - effective_rank
        floored_count = 0
        effective_condition = float(lambda_max / float(retained_values.min()))
    elif policy == "floor":
        clamped = np.maximum(eigenvalues, threshold)
        inv_sqrt = 1.0 / np.sqrt(clamped)
        transform = (eigenvectors * inv_sqrt[None, :]) @ eigenvectors.T
        truncated_count = 0
        floored_count = channels - effective_rank
        effective_condition = float(lambda_max / float(clamped.min()))
    else:  # validated earlier; defensive guard
        raise _error("EA_POLICY_REQUIRED", f"不支援的 eigenvalue_policy：{policy}")

    transform = np.asarray(transform, dtype=np.float64)
    if not np.all(np.isfinite(transform)):
        raise _error("EA_NON_PSD_COVARIANCE", "EA transform 產生非有限數值")

    raw_condition = float(lambda_max / min_before) if min_before > 0.0 else None
    column_rank_deficient = bool(raw_condition is None)
    calibration = copy.deepcopy(dict(calibration_metadata)) if calibration_metadata is not None else {}
    metadata: dict[str, Any] = {
        "ea_metadata_version": EA_METADATA_VERSION,
        "contract_sha256": calibration.get("contract_sha256") or contract_sha256(normalized),
        "reference_policy": spatial["order"],
        "eigenvalue_policy": policy,
        "relative_eigen_floor": relative_floor,
        "relative_psd_tolerance": relative_psd,
        "effective_rank": effective_rank,
        "truncated_eigenvalue_count": int(truncated_count),
        "floored_eigenvalue_count": int(floored_count),
        "negative_eigenvalue_count": negative_count,
        "minimum_eigenvalue_before_policy": min_before,
        "raw_condition_number": raw_condition,
        "effective_condition_number": effective_condition,
        "column_rank_deficient": column_rank_deficient,
        "structural_rank_deficiency": bool(normalized["reference"]["type"] == "average_reference"),
        "calibration_source": calibration.get("calibration_source"),
        "calibration_sha256": calibration.get("calibration_sha256"),
        "rbar_sha256": calibration.get("rbar_sha256") or _matrix_sha256(cov),
        "rbar_dtype": "float64",
        "rbar_frozen": True,
    }
    metadata["ea_metadata_sha256"] = sha256_canonical(metadata)
    return transform, metadata


def apply_frozen_ea(data: Any, contract: Any, calibration: FrozenEACalibration) -> EaTransformResult:
    """Apply a frozen calibration R̄ (same matrix for offline and online)."""
    normalized = validate_contract(contract)
    spatial = normalized["spatial_alignment"]
    if not spatial["enabled"]:
        raise _error("EA_NOT_ENABLED", "契約未啟用 spatial_alignment/EA")
    if not isinstance(calibration, FrozenEACalibration):
        raise _error("EA_INVALID_CALIBRATION", "calibration 必須是 FrozenEACalibration")
    meta = calibration.metadata
    if meta.get("rbar_dtype") != "float64" or meta.get("rbar_frozen") is not True:
        raise _error("EA_CALIBRATION_HASH_MISMATCH", "calibration 未標記為 float64 凍結矩陣")
    actual_rbar_hash = _matrix_sha256(calibration.matrix)
    if actual_rbar_hash != meta.get("rbar_sha256"):
        raise _error("EA_CALIBRATION_HASH_MISMATCH", "calibration 矩陣 hash 與 metadata 不符")
    if meta.get("calibration_sha256") is None or not _SHA256_RE.match(str(meta.get("calibration_sha256"))):
        raise _error("EA_INVALID_CALIBRATION", "calibration 缺少有效 calibration_sha256")

    expected_meta = {
        "contract_sha256": contract_sha256(normalized),
        "reference_policy": spatial["order"],
        "eigenvalue_policy": spatial["eigenvalue_policy"],
        "relative_eigen_floor": float(spatial["relative_eigen_floor"]),
        "relative_psd_tolerance": float(spatial["relative_psd_tolerance"]),
        "covariance_estimator": spatial["covariance_estimator"],
    }
    for key, expected in expected_meta.items():
        if meta.get(key) != expected:
            raise _error(
                "EA_CONTRACT_MISMATCH",
                f"calibration metadata {key} 與契約不一致",
                field=key,
                expected=expected,
                actual=meta.get(key),
            )

    array = _validate_signal(data, normalized["channel_count"])
    prepared = apply_reference(array, normalized) if spatial["order"] == "reference_before_ea" else array.copy()
    transform, metadata = build_ea_transform_from_covariance(
        calibration.matrix,
        contract=normalized,
        calibration_metadata=meta,
    )
    if prepared.ndim == 2:
        output = transform @ prepared
    else:
        output = np.einsum("ij,njt->nit", transform, prepared)
    if spatial["order"] == "ea_before_reference_experimental":
        output = apply_reference(output, normalized)
    return EaTransformResult(data=np.asarray(output, dtype=np.float64), metadata=metadata)
