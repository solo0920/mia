"""Backend fingerprint helpers and search-result cache (Phase 1A 2.5)."""

from __future__ import annotations

import copy
import hashlib
import os
import threading
import time
from typing import Any

from .contracts import canonical_json


def stat_fingerprint(path: str) -> dict[str, Any]:
    stat = os.stat(path)
    return {
        "sha256": None,
        "sizeBytes": int(stat.st_size),
        "mtimeMs": int(stat.st_mtime_ns // 1_000_000),
        "source": "stat-fallback",
    }


def fingerprint_key(fingerprint: dict[str, Any] | None) -> str:
    if not fingerprint:
        return "missing"
    sha = fingerprint.get("sha256")
    if isinstance(sha, str) and sha != "":
        return f"sha256:{sha}"
    return f"stat:{int(fingerprint.get('sizeBytes', 0))}:{int(fingerprint.get('mtimeMs', 0))}"


def stat_matches_fingerprint(path: str, fingerprint: dict[str, Any] | None) -> bool:
    if not isinstance(fingerprint, dict):
        return False
    try:
        current = stat_fingerprint(path)
    except OSError:
        return False
    return (
        current["sizeBytes"] == int(fingerprint.get("sizeBytes", -1))
        and current["mtimeMs"] == int(fingerprint.get("mtimeMs", -1))
    )


def hash_file_stream(
    path: str,
    cancel_event: threading.Event | None = None,
    *,
    chunk_bytes: int | None = None,
) -> str | None:
    """Stream SHA-256; returns None on cancellation or I/O failure."""

    if chunk_bytes is None:
        try:
            chunk_bytes = int(os.environ.get("MIA_PATTERN_HASH_CHUNK_BYTES", str(1024 * 1024)))
        except ValueError:
            chunk_bytes = 1024 * 1024
    chunk_bytes = max(1, int(chunk_bytes))
    try:
        delay_ms = float(os.environ.get("MIA_PATTERN_HASH_CHUNK_DELAY_MS", "0") or "0")
    except ValueError:
        delay_ms = 0.0
    try:
        digest = hashlib.sha256()
        with open(path, "rb") as fh:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    return None
                chunk = fh.read(chunk_bytes)
                if not chunk:
                    break
                digest.update(chunk)
                if delay_ms > 0:
                    time.sleep(delay_ms / 1000.0)
        if cancel_event is not None and cancel_event.is_set():
            return None
        return digest.hexdigest()
    except OSError:
        return None


def search_cache_key(
    file_id: str,
    fingerprint: dict[str, Any] | None,
    algorithm_version: str,
    detector_versions: dict[str, str],
    parameters_hash: str,
) -> str:
    return "|".join(
        [
            str(file_id),
            fingerprint_key(fingerprint),
            str(algorithm_version),
            canonical_json(detector_versions),
            str(parameters_hash),
        ]
    )


class SearchResultCache:
    """In-memory backend search-result cache keyed by fingerprint identity."""

    def __init__(self) -> None:
        self._entries: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()

    def get(self, key: str) -> dict[str, Any] | None:
        with self._lock:
            value = self._entries.get(key)
            return copy.deepcopy(value) if value is not None else None

    def put(self, key: str, result: dict[str, Any]) -> None:
        with self._lock:
            self._entries[key] = copy.deepcopy(result)

    def rekey_file(
        self,
        file_id: str,
        old_fp_key: str,
        new_fp_key: str,
        new_fingerprint: dict[str, Any],
    ) -> int:
        old_prefix = f"{file_id}|{old_fp_key}|"
        new_prefix = f"{file_id}|{new_fp_key}|"
        with self._lock:
            moved = 0
            for key in list(self._entries.keys()):
                if not key.startswith(old_prefix):
                    continue
                value = self._entries.pop(key)
                value["dataFingerprint"] = copy.deepcopy(new_fingerprint)
                self._entries[new_prefix + key[len(old_prefix) :]] = value
                moved += 1
            return moved

    def invalidate_file(self, file_id: str) -> int:
        prefix = f"{file_id}|"
        with self._lock:
            keys = [key for key in self._entries if key.startswith(prefix)]
            for key in keys:
                self._entries.pop(key, None)
            return len(keys)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)
