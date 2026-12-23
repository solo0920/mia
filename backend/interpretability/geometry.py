"""Channel coordinate validation, alignment and 2-D projection for A2 topomaps."""

from __future__ import annotations

import math
from typing import Any, Mapping, Sequence

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import InterpretabilityError


def normalize_electrode_name(name: Any) -> str:
    if not isinstance(name, str) or name.strip() == "":
        raise InterpretabilityError("INVALID_CHANNEL_NAME", "電極名稱必須是非空字串")
    return name.strip().rstrip(".").casefold()


def validate_channel_positions(
    channel_names: Sequence[str],
    positions: Any,
) -> tuple[list[str], np.ndarray]:
    if isinstance(channel_names, (str, bytes)) or not isinstance(channel_names, Sequence):
        raise InterpretabilityError("INVALID_CHANNEL_LIST", "channel_names 必須是字串陣列")
    names = [str(name) for name in channel_names]
    if not names:
        raise InterpretabilityError("COORDINATE_MISSING", "channel_names 不可為空")
    normalized = [normalize_electrode_name(name) for name in names]
    if len(set(normalized)) != len(normalized):
        raise InterpretabilityError("DUPLICATE_CHANNEL", "channel_names 含重複電極")
    if isinstance(positions, Mapping):
        mapped: dict[str, Any] = {}
        for key, value in positions.items():
            mapped[normalize_electrode_name(key)] = value
        missing = [names[index] for index, key in enumerate(normalized) if key not in mapped]
        if missing:
            raise InterpretabilityError("COORDINATE_MISSING", "缺少電極座標", {"missing_channels": missing})
        array = np.asarray([mapped[key] for key in normalized], dtype=np.float64)
    else:
        array = np.asarray(positions, dtype=np.float64)
    if array.ndim != 2 or array.shape[0] != len(names) or array.shape[1] not in {2, 3}:
        raise InterpretabilityError(
            "INVALID_COORDINATES",
            f"positions 形狀必須是 ({len(names)}, 2) 或 ({len(names)}, 3)，實際 {array.shape}",
            {"shape": list(array.shape)},
        )
    if not np.all(np.isfinite(array)):
        raise InterpretabilityError("INVALID_COORDINATES", "positions 含非有限數值")
    return names, array


def align_channel_positions(
    channel_names: Sequence[str],
    positions: Any,
    target_channel_names: Sequence[str],
    *,
    allow_extra: bool = False,
) -> dict[str, Any]:
    names, array = validate_channel_positions(channel_names, positions)
    source_map = {
        normalize_electrode_name(name): (name, array[index])
        for index, name in enumerate(names)
    }
    target = [str(name) for name in target_channel_names]
    target_norm = [normalize_electrode_name(name) for name in target]
    if len(set(target_norm)) != len(target_norm):
        raise InterpretabilityError("DUPLICATE_CHANNEL", "target_channel_names 含重複電極")
    missing = [target[index] for index, key in enumerate(target_norm) if key not in source_map]
    if missing:
        raise InterpretabilityError(
            "COORDINATE_MISSING",
            "目標電極缺少座標，拒絕猜測對齊",
            {"missing_channels": missing},
        )
    extra = [names[index] for index, key in enumerate(normalize_electrode_name(n) for n in names) if key not in set(target_norm)]
    if extra and not allow_extra:
        raise InterpretabilityError(
            "CHANNEL_ORDER_MISMATCH",
            "座標電極與模型通道集合不一致（多出電極）",
            {"extra_channels": extra, "target_channel_names": target},
        )
    ordered = np.stack([source_map[key][1] for key in target_norm], axis=0).astype(np.float64)
    coordinate_sha = sha256_canonical(
        {"channel_names": target, "positions": np.round(ordered, 12).tolist()}
    )
    return {
        "channel_names": target,
        "positions": ordered,
        "ignored_channels": extra if allow_extra else [],
        "order_verified": True,
        "coordinate_sha256": coordinate_sha,
    }


def project_positions_2d(positions: Any) -> np.ndarray:
    array = np.asarray(positions, dtype=np.float64)
    if array.ndim != 2 or array.shape[0] < 1 or array.shape[1] not in {2, 3}:
        raise InterpretabilityError("INVALID_COORDINATES", "positions 必須是 (C,2) 或 (C,3)")
    if not np.all(np.isfinite(array)):
        raise InterpretabilityError("INVALID_COORDINATES", "positions 含非有限數值")
    if array.shape[1] == 2:
        return array.copy()
    if array.shape[0] == 1:
        return np.zeros((1, 2), dtype=np.float64)
    centered = array - array.mean(axis=0, keepdims=True)
    try:
        _, _, vt = np.linalg.svd(centered, full_matrices=False)
    except np.linalg.LinAlgError as exc:
        raise InterpretabilityError("INVALID_COORDINATES", f"座標投影失敗：{exc}") from exc
    projected = centered @ vt[:2].T
    # Deterministic sign convention: largest-magnitude x coordinate positive.
    if projected.shape[0] > 1:
        index = int(np.argmax(np.abs(projected[:, 0]))) if np.any(projected[:, 0] != 0) else 0
        if projected[index, 0] < 0:
            projected[:, 0] *= -1.0
        index_y = int(np.argmax(np.abs(projected[:, 1]))) if np.any(projected[:, 1] != 0) else 0
        if projected[index_y, 1] < 0:
            projected[:, 1] *= -1.0
    return projected


def resolve_montage_positions_partial(
    channel_names: Sequence[str],
    *,
    montage_name: str = "standard_1005",
) -> dict[str, Any]:
    """Resolve all available coordinates from a standard montage.

    Missing channels are reported instead of rejecting the whole montage so UI
    panels can show available electrodes and let the user decide what to do.
    """
    try:
        import mne
    except Exception as exc:  # pragma: no cover
        raise InterpretabilityError("MONTAGE_UNAVAILABLE", f"缺少 MNE：{exc}") from exc
    try:
        montage = mne.channels.make_standard_montage(montage_name)
        ch_pos = montage.get_positions().get("ch_pos", {}) if hasattr(montage, "get_positions") else montage.ch_pos
        montage_positions = {
            normalize_electrode_name(name): np.asarray(pos[:3], dtype=np.float64)
            for name, pos in ch_pos.items()
        }
    except Exception as exc:
        raise InterpretabilityError("MONTAGE_UNAVAILABLE", f"無法建立 montage：{exc}") from exc
    positions: dict[str, list[float]] = {}
    available_names: list[str] = []
    missing: list[str] = []
    for name in channel_names:
        key = normalize_electrode_name(str(name))
        pos = montage_positions.get(key)
        if pos is None or not np.all(np.isfinite(pos)):
            missing.append(str(name))
            continue
        positions[str(name)] = pos.tolist()
        available_names.append(str(name))
    positions_2d: dict[str, list[float]] = {}
    if available_names:
        array = np.asarray([positions[name] for name in available_names], dtype=np.float64)
        projected = project_positions_2d(array)
        positions_2d = {
            name: [round(float(projected[index, 0]), 8), round(float(projected[index, 1]), 8)]
            for index, name in enumerate(available_names)
        }
    coordinate_sha256 = sha256_canonical(
        {"montage": montage_name, "positions": {key: np.round(value, 12).tolist() for key, value in positions.items()}}
    )
    return {
        "montage": montage_name,
        "channel_names": list(channel_names),
        "available_channels": available_names,
        "missing_channels": missing,
        "positions": positions,
        "positions_2d": positions_2d,
        "coordinate_sha256": coordinate_sha256,
    }


def resolve_positions_from_montage(
    channel_names: Sequence[str],
    *,
    montage_name: str = "standard_1020",
) -> dict[str, Any]:
    """Resolve positions from an MNE standard montage with normalized name matching."""
    resolved = resolve_montage_positions_partial(channel_names, montage_name=montage_name)
    missing = resolved["missing_channels"]
    if missing:
        raise InterpretabilityError("COORDINATE_MISSING", "montage 找不到部分電極座標", {"missing_channels": missing})
    return {
        "channel_names": list(channel_names),
        "positions": resolved["positions"],
        "montage": montage_name,
    }
