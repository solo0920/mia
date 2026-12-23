"""B1 before/after processing comparison reports."""

from __future__ import annotations

import math
from typing import Any, Sequence

import numpy as np

from backend.preprocessing_contract import sha256_canonical

from .errors import OfflineFoundationError


def compare_processing(
    before: Any,
    after: Any,
    *,
    sfreq: Any | None = None,
    channel_names: Sequence[str] | None = None,
) -> dict[str, Any]:
    try:
        a = np.asarray(before, dtype=np.float64)
        b = np.asarray(after, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise OfflineFoundationError("INVALID_DATA", f"before／after 無法轉為 float64：{exc}") from exc
    if a.ndim != 2 or b.ndim != 2 or a.shape[0] != b.shape[0] or a.shape[1] != b.shape[1]:
        raise OfflineFoundationError("SHAPE_MISMATCH", "before 與 after 形狀必須一致")
    if not (np.all(np.isfinite(a)) and np.all(np.isfinite(b))):
        raise OfflineFoundationError("INVALID_DATA", "before／after 含非有限數值")
    diff = b - a
    before_rms = float(np.sqrt(np.mean(a**2)))
    after_rms = float(np.sqrt(np.mean(b**2)))
    diff_rms = float(np.sqrt(np.mean(diff**2)))
    max_abs = float(np.max(np.abs(diff))) if diff.size else 0.0
    residual_ratio = diff_rms / max(before_rms, 1e-12)
    attenuation_db = float(20.0 * math.log10(max(after_rms, 1e-12) / max(before_rms, 1e-12)))
    flat_a = a.reshape(-1)
    flat_b = b.reshape(-1)
    if np.std(flat_a) > 1e-12 and np.std(flat_b) > 1e-12:
        correlation = float(np.corrcoef(flat_a, flat_b)[0, 1])
    else:
        correlation = 1.0
    names = list(channel_names) if channel_names is not None else [f"Ch{index + 1}" for index in range(a.shape[0])]
    report = {
        "method_version": "b1-compare-1",
        "channel_names": names,
        "shape": [int(a.shape[0]), int(a.shape[1])],
        "sfreq": float(sfreq) if sfreq is not None else None,
        "before_rms": before_rms,
        "after_rms": after_rms,
        "rms_diff": diff_rms,
        "max_abs_diff": max_abs,
        "residual_ratio": residual_ratio,
        "attenuation_db": attenuation_db,
        "correlation": correlation,
        "before_sha256": sha256_canonical(np.round(a, 12).tolist()),
        "after_sha256": sha256_canonical(np.round(b, 12).tolist()),
        "comparison_sha256": sha256_canonical(
            {
                "before": np.round(a, 12).tolist(),
                "after": np.round(b, 12).tolist(),
                "sfreq": float(sfreq) if sfreq is not None else None,
            }
        ),
    }
    return report
