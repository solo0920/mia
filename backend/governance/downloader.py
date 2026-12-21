"""Resumable HTTP download helper for quarantine downloads."""

from __future__ import annotations

import os
import urllib.request
from pathlib import Path
from typing import Any, Callable

from .errors import GovernanceError


def _response_status(response: Any) -> int:
    status = getattr(response, "status", None)
    if status is None:
        getcode = getattr(response, "getcode", None)
        if callable(getcode):
            status = getcode()
    if status is None:
        status = 200
    return int(status)


def download_url(
    url: str,
    destination: Path,
    *,
    expected_size: int | None = None,
    resume: bool = True,
    timeout: int = 120,
    urlopen: Callable[..., Any] = urllib.request.urlopen,
) -> dict[str, Any]:
    """Download url into destination using a .part file for resume."""
    if not url.startswith(("https://", "http://")):
        raise GovernanceError("INVALID_SOURCE_URL", f"不支援的下載 URL：{url}")
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    part = destination.with_name(destination.name + ".part")
    existing = part.stat().st_size if part.is_file() else 0
    headers = {"User-Agent": "MIA-Dataset-Governance/1.0"}
    if resume and existing > 0:
        headers["Range"] = f"bytes={existing}-"
    last_error: Exception | None = None
    written = 0
    for attempt in range(5):
        headers = {"User-Agent": "MIA-Dataset-Governance/1.0"}
        if resume and part.is_file() and part.stat().st_size > 0:
            headers["Range"] = f"bytes={part.stat().st_size}-"
        request = urllib.request.Request(url, headers=headers)
        response = None
        try:
            response = urlopen(request, timeout=timeout)
            status = _response_status(response)
            existing_now = part.stat().st_size if part.is_file() else 0
            if existing_now > 0 and resume and status == 206:
                mode = "ab"
                written = existing_now
            else:
                mode = "wb"
                written = 0
            with part.open(mode) as handle:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
                    written += len(chunk)
            last_error = None
            break
        except Exception as exc:
            last_error = exc
            if attempt < 4:
                import time

                time.sleep(1 + attempt)
        finally:
            if response is not None:
                try:
                    response.close()
                except Exception:
                    pass
    if last_error is not None:
        raise GovernanceError(
            "DOWNLOAD_FAILED",
            f"下載失敗：{url}（{type(last_error).__name__}: {last_error}）",
        ) from last_error
    if expected_size is not None and written != expected_size:
        raise GovernanceError(
            "DOWNLOAD_SIZE_MISMATCH",
            f"下載大小不符：{url}（預期 {expected_size}，實際 {written}）",
        )
    os.replace(part, destination)
    return {"url": url, "path": str(destination), "size_bytes": written}
