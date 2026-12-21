"""Remote transfer (x570 data egress) transport with sanitized metadata."""

from __future__ import annotations

import json
import mimetypes
import urllib.request
from pathlib import Path
from typing import Any


def _multipart(fields: list[tuple[str, str]], files: list[tuple[str, Path]]) -> tuple[bytes, str]:
    boundary = "----mia-remote-transfer-boundary"
    chunks: list[bytes] = []
    for name, value in fields:
        chunks.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode("utf-8")
        )
    for field_name, path in files:
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        # Temp file names are hash-based; never send original identifying names.
        chunks.append(
            (
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field_name}\"; "
                f"filename=\"{path.name}\"\r\nContent-Type: {content_type}\r\n\r\n"
            ).encode("utf-8")
        )
        chunks.append(path.read_bytes())
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def http_upload(
    *,
    endpoint: str,
    token: str,
    destination: str,
    dataset_id: str,
    version: str,
    request_id: str,
    files: list[dict[str, Any]],
    timeout: int = 120,
    urlopen: Any = urllib.request.urlopen,
) -> dict[str, Any]:
    """Upload sanitized temp files to x570 /api/v1/eeg/analyze with gate metadata."""
    if not endpoint.startswith(("https://", "http://")):
        raise ValueError("endpoint 必須是 http(s) URL")
    temp_files = [Path(item["temp_path"]) for item in files]
    if not temp_files:
        raise ValueError("沒有可傳輸的檔案")
    form_files = [("file", temp_files[0])] + [("companions", path) for path in temp_files[1:]]
    body, content_type = _multipart([], form_files)
    url = endpoint.rstrip("/") + "/api/v1/eeg/analyze"
    headers = {
        "Content-Type": content_type,
        "Content-Length": str(len(body)),
        "X-MIA-Dataset-Id": dataset_id,
        "X-MIA-Dataset-Version": version,
        "X-MIA-Request-Id": request_id,
        "X-MIA-Destination": destination,
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=body, method="POST", headers=headers)
    with urlopen(request, timeout=timeout) as response:
        raw = response.read().decode("utf-8", errors="replace")
    try:
        parsed = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        parsed = {"raw": raw[:500]}
    return parsed if isinstance(parsed, dict) else {"result": parsed}
