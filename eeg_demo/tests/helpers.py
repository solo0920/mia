from __future__ import annotations

import time
from pathlib import Path

from fastapi.testclient import TestClient


def wait_for_job(client: TestClient, job_id: str, timeout: float = 30.0) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        response = client.get(f"/api/v1/demo/jobs/{job_id}")
        response.raise_for_status()
        last = response.json()
        if last["status"] in ("completed", "failed"):
            return last
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish in {timeout}s; last={last}")


def wait_for_empty_uploads(data_root: Path, timeout: float = 2.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        files = list((data_root / "uploads").glob("*"))
        if not files:
            return
        time.sleep(0.05)
    raise AssertionError(f"uploads were not cleaned: {list((data_root / 'uploads').glob('*'))}")
