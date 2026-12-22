"""Formal Phase 1A worker contracts and bounded snapshot helpers.

Backend-only implementation for the per-job process detection worker.
No pattern detectors are implemented in this module yet.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from typing import Any, Iterable

PATTERN_PROTOCOL_VERSION = 1
PATTERN_ALGORITHM_VERSION = "2.2.0-worker"
PATTERN_WORKER_MODE = "per-job-process"

MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024
SNAPSHOT_BLOCK_CHANNELS = 2
SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 * 1024 * 1024
SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE = 20
PATTERN_RESPONSE_MAX_BYTES = 4 * 1024 * 1024
MAX_BLOCK_CHANNELS = 64

WORKER_BASE_ESTIMATE_BYTES = 96 * 1024 * 1024
PARENT_BASE_ESTIMATE_BYTES = 64 * 1024 * 1024
MEMORY_SAFETY_MARGIN_BYTES = 64 * 1024 * 1024
AVAILABLE_MEMORY_ENV = "MIA_PATTERN_AVAILABLE_MEMORY_BYTES"

PATTERN_KINDS: tuple[tuple[str, str], ...] = (
    ("spike_sharp", "priority"),
    ("focal_delta", "priority"),
    ("generalized_slow", "priority"),
    ("low_voltage_flat", "priority"),
    ("spike_wave_3hz", "experimental"),
    ("burst_suppression", "experimental"),
)
DETECTOR_VERSIONS = {kind: "0.0.0-placeholder" for kind, _ in PATTERN_KINDS}
DETECTOR_VERSIONS["spike_sharp"] = "spike_sharp-1.0.0"
DEFAULT_TOP_N = 50


class PatternError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}


def error_payload(
    code: str,
    message: str,
    *,
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"code": code, "message": message}
    if details:
        payload.update(details)
    return payload


def encode_worker_message(
    payload: dict[str, Any], max_bytes: int = PATTERN_RESPONSE_MAX_BYTES
) -> bytes:
    raw = json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")
    if len(raw) > max_bytes:
        raise PatternError(
            "PATTERN_RESPONSE_TOO_LARGE",
            f"worker 回應 {len(raw)} bytes 超過上限 {max_bytes} bytes",
        )
    return raw


def snapshot_byte_size(n_channels: int, n_times: int) -> int:
    return int(n_channels) * int(n_times) * 4


def ensure_snapshot_fits(
    n_channels: int,
    n_times: int,
    max_bytes: int = MAX_SNAPSHOT_BYTES,
    *,
    requested_block_channels: int = SNAPSHOT_BLOCK_CHANNELS,
) -> dict[str, Any]:
    if n_channels <= 0 or n_times <= 0:
        raise PatternError("BAD_REQUEST", "通道數與取樣點數必須大於 0")
    required = snapshot_byte_size(n_channels, n_times)
    if required > max_bytes:
        raise PatternError(
            "PATTERN_INPUT_TOO_LARGE",
            (
                f"檔案超過搜尋上限（{max_bytes / (1024 * 1024):.0f} MiB），"
                f"需要約 {required / (1024 * 1024):.1f} MiB float32 snapshot"
            ),
            details={
                "snapshotBytes": required,
                "maxSnapshotBytes": max_bytes,
            },
        )
    per_channel = int(n_times) * SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE
    max_channels = SNAPSHOT_TRANSIENT_BUDGET_BYTES // max(1, per_channel)
    if max_channels < 1:
        raise PatternError(
            "PATTERN_INPUT_TOO_LARGE",
            "單通道讀取暫存超過 64 MiB transient budget",
            details={
                "snapshotBytes": required,
                "maxSnapshotBytes": max_bytes,
            },
        )
    block_channels = max(1, min(int(requested_block_channels), max_channels))
    transient_bytes = int(n_times) * block_channels * SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE
    return {
        "snapshotBytes": required,
        "blockChannels": block_channels,
        "blockChannelsRequested": int(requested_block_channels),
        "estimatedTransientBytes": transient_bytes,
        "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
    }


def estimate_loaded_cache_bytes(loaded_files: Iterable[Any]) -> int:
    """Estimate resident memory for preloaded LoadedFile raw objects."""

    total = 0
    for loaded in loaded_files:
        raw = getattr(loaded, "raw", None)
        if raw is None:
            continue
        try:
            preload = bool(getattr(raw, "preload", False))
        except Exception:
            preload = False
        if not preload:
            continue
        try:
            channels = len(getattr(raw, "ch_names", []))
            n_times = int(getattr(raw, "n_times", 0))
        except Exception:
            continue
        if channels > 0 and n_times > 0:
            total += channels * n_times * 8
    return total


def memory_estimate(
    *,
    snapshot_bytes: int,
    transient_bytes: int,
    loaded_cache_bytes: int = 0,
) -> dict[str, int]:
    required = (
        int(snapshot_bytes)
        + int(transient_bytes)
        + WORKER_BASE_ESTIMATE_BYTES
        + PARENT_BASE_ESTIMATE_BYTES
        + MEMORY_SAFETY_MARGIN_BYTES
        + max(0, int(loaded_cache_bytes))
    )
    return {
        "snapshotBytes": int(snapshot_bytes),
        "transientBudgetBytes": SNAPSHOT_TRANSIENT_BUDGET_BYTES,
        "estimatedTransientBytes": int(transient_bytes),
        "loadedCacheEstimateBytes": max(0, int(loaded_cache_bytes)),
        "workerBaseEstimateBytes": WORKER_BASE_ESTIMATE_BYTES,
        "parentBaseEstimateBytes": PARENT_BASE_ESTIMATE_BYTES,
        "safetyMarginBytes": MEMORY_SAFETY_MARGIN_BYTES,
        "estimatedRequiredBytes": required,
    }


def available_memory_bytes() -> int | None:
    """Best-effort available physical memory; test override via env var."""

    override = os.environ.get(AVAILABLE_MEMORY_ENV)
    if override is not None and override.strip() != "":
        try:
            value = int(override)
            return value if value >= 0 else None
        except ValueError:
            return None
    try:
        page = os.sysconf("SC_PAGE_SIZE")
        if sys.platform == "darwin":
            out = subprocess.check_output(
                ["vm_stat"], text=True, timeout=2.0
            )
            page_size = page
            free_pages = 0
            for line in out.splitlines():
                if line.startswith("Mach Virtual Memory Statistics"):
                    continue
                if "page size of" in line:
                    try:
                        page_size = int(line.split("page size of", 1)[1].split("bytes", 1)[0].strip())
                    except ValueError:
                        pass
                    continue
                for key in ("Pages free:", "Pages inactive:", "Pages speculative:"):
                    if line.startswith(key):
                        digits = "".join(ch for ch in line[len(key) :] if ch.isdigit())
                        if digits:
                            free_pages += int(digits)
                        break
            if free_pages > 0:
                return free_pages * page_size
            return None
        if sys.platform.startswith("linux"):
            pages = os.sysconf("SC_AVPHYS_PAGES")
            return int(pages) * int(page)
        return None
    except Exception:
        return None


def admission_check(
    estimate: dict[str, int],
    *,
    available_bytes: int | None,
) -> dict[str, Any]:
    if available_bytes is None:
        return {
            "checked": False,
            "availableBytes": None,
            "estimatedRequiredBytes": estimate["estimatedRequiredBytes"],
            "reason": "available-memory-unavailable",
        }
    if estimate["estimatedRequiredBytes"] > available_bytes:
        raise PatternError(
            "PATTERN_MEMORY_INSUFFICIENT",
            (
                "可用記憶體不足，無法啟動搜尋 worker"
                f"（需要約 {estimate['estimatedRequiredBytes'] / (1024 * 1024):.0f} MiB，"
                f"可用約 {available_bytes / (1024 * 1024):.0f} MiB）"
            ),
            details={
                **estimate,
                "availableBytes": available_bytes,
            },
        )
    return {
        "checked": True,
        "availableBytes": available_bytes,
        "estimatedRequiredBytes": estimate["estimatedRequiredBytes"],
    }


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def pattern_parameters(spec: dict[str, Any]) -> dict[str, Any]:
    return {
        "topN": int(spec.get("topN", DEFAULT_TOP_N)),
        "blockChannels": int(spec.get("blockChannels", SNAPSHOT_BLOCK_CHANNELS)),
        "transientBudgetBytes": int(
            spec.get("transientBudgetBytes", SNAPSHOT_TRANSIENT_BUDGET_BYTES)
        ),
    }


def pattern_parameters_hash(parameters: dict[str, Any]) -> str:
    return sha256_hex(canonical_json(parameters))


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def empty_groups_payload() -> list[dict[str, Any]]:
    return [
        {
            "kind": kind,
            "maturity": maturity,
            "totalCount": 0,
            "returnedCount": 0,
            "truncated": False,
            "candidates": [],
        }
        for kind, maturity in PATTERN_KINDS
    ]


def worker_pid_info() -> dict[str, Any]:
    return {"pid": os.getpid(), "platform": sys.platform, "timestamp": time.time()}
