from __future__ import annotations

import json
import time
from pathlib import Path

from fastapi.testclient import TestClient

from eeg_demo.server import create_app
from eeg_demo.tests.helpers import wait_for_empty_uploads, wait_for_job


def test_health_info_and_static_ui(client: TestClient) -> None:
    health = client.get("/health")
    assert health.status_code == 200
    body = health.json()
    assert body["ok"] is True
    assert body["service"] == "mia-eeg-research-demo"
    assert len(body["models"]["manifest_sha256"]) == 64
    assert body["models"]["eegnet"]["artifact_sha256"]

    info = client.get("/api/v1/demo/info")
    assert info.status_code == 200
    payload = info.json()
    assert payload["task"]["runs"] == [4, 8, 12]
    assert payload["task"]["classes"][0]["code"] == "T1"
    assert payload["sample"]["filename"] == "S030R04.edf"
    assert payload["sample"]["held_out_subject"] == "S030"
    assert payload["models"]["artifacts"]["eegnet"]["metrics"]["holdout"]

    index = client.get("/")
    assert index.status_code == 200
    html = index.text
    for element_id in (
        "file-input",
        "ica-mode",
        "analyze-btn",
        "sample-btn",
        "status-panel",
        "waveform-canvas",
        "ica-table-body",
        "psd-canvas",
        "band-bars",
        "trials-table-body",
        "download-report",
        "report-json",
    ):
        assert f'id="{element_id}"' in html
    assert '/static/app.js' in html and '/static/styles.css' in html

    js = client.get("/static/app.js")
    assert js.status_code == 200
    assert "/api/v1/demo/jobs/sample" in js.text
    css = client.get("/static/styles.css")
    assert css.status_code == 200

    # Offline UI: no external CDN or remote asset references.
    combined = html + js.text + css.text
    for forbidden in ("https://", "http://", "//cdn", "cdnjs", "unpkg", "googleapis"):
        assert forbidden not in combined


def test_sample_job_lifecycle_report_and_static_report(client: TestClient, tmp_path: Path) -> None:
    created = client.post("/api/v1/demo/jobs/sample?ica_mode=flagged")
    assert created.status_code == 202
    initial = created.json()
    assert initial["status"] in ("queued", "running", "completed")
    job_id = initial["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed", job.get("error")
    assert job["stage"] == "completed"
    assert job["progress"] == 100
    result = job["result"]
    assert set(result) == {"run_id", "visuals", "report"}
    assert result["run_id"] == job_id
    report = result["report"]
    assert report["input"]["sha256"]
    assert report["predictions"]["eegnet"]["predicted_code"] in ("T1", "T2")
    assert "visuals" in result and "waveforms" in result["visuals"]

    report_response = client.get(f"/api/v1/demo/jobs/{job_id}/report")
    assert report_response.status_code == 200
    assert "attachment" in report_response.headers["content-disposition"]
    downloaded = report_response.json()
    assert downloaded["input"]["sha256"] == report["input"]["sha256"]
    assert downloaded["result_fingerprint"] == report["result_fingerprint"]
    assert downloaded["models"]["manifest_sha256"] == report["models"]["manifest_sha256"]
    assert downloaded["parameters"] == report["parameters"]

    persisted = tmp_path / "reports" / f"{job_id}.json"
    assert persisted.is_file()
    persisted_json = json.loads(persisted.read_text(encoding="utf-8"))
    assert persisted_json["input"]["sha256"] == report["input"]["sha256"]
    assert persisted_json["predictions"]["psd_ml"]["predicted_code"] == report["predictions"]["psd_ml"]["predicted_code"]


def test_upload_job_lifecycle_and_temp_cleanup(
    client: TestClient, sample_path: Path, tmp_path: Path
) -> None:
    with sample_path.open("rb") as handle:
        response = client.post(
            "/api/v1/demo/jobs",
            files={"file": ("S030R04.edf", handle, "application/octet-stream")},
            data={"ica_mode": "none"},
        )
    assert response.status_code == 202
    job_id = response.json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed", job.get("error")
    assert job["source"] == "upload"
    assert job["ica_mode"] == "none"
    assert job["filename"] == "S030R04.edf"
    assert job["result"]["report"]["ica"]["excluded_components"] == []
    assert job["result"]["report"]["input"]["filename"] == "S030R04.edf"
    wait_for_empty_uploads(tmp_path)


def test_structured_errors_for_jobs(client: TestClient, tmp_path: Path) -> None:
    bad_mode = client.post("/api/v1/demo/jobs/sample?ica_mode=invalid")
    assert bad_mode.status_code == 422
    assert bad_mode.json()["detail"]["code"] == "INVALID_ICA_MODE"

    wrong_ext = client.post(
        "/api/v1/demo/jobs",
        files={"file": ("notes.txt", b"not an edf", "text/plain")},
        data={"ica_mode": "flagged"},
    )
    assert wrong_ext.status_code == 422
    assert wrong_ext.json()["detail"]["code"] == "UNSUPPORTED_FORMAT"

    empty = client.post(
        "/api/v1/demo/jobs",
        files={"file": ("empty.edf", b"", "application/octet-stream")},
        data={"ica_mode": "flagged"},
    )
    assert empty.status_code == 422
    assert empty.json()["detail"]["code"] == "FILE_EMPTY"

    broken = client.post(
        "/api/v1/demo/jobs",
        files={"file": ("broken.edf", b"definitely not an edf file", "application/octet-stream")},
        data={"ica_mode": "flagged"},
    )
    assert broken.status_code == 202
    job = wait_for_job(client, broken.json()["job_id"])
    assert job["status"] == "failed"
    assert job["error"]["code"] == "READ_FAILED"
    assert client.get(f"/api/v1/demo/jobs/{job['job_id']}/report").status_code == 409

    missing_file = client.post("/api/v1/demo/jobs", data={"ica_mode": "flagged"})
    assert missing_file.status_code == 422
    assert missing_file.json()["detail"]["code"] == "VALIDATION_ERROR"

    unknown = client.get("/api/v1/demo/jobs/job-does-not-exist")
    assert unknown.status_code == 404
    assert unknown.json()["detail"]["code"] == "JOB_NOT_FOUND"
    unknown_report = client.get("/api/v1/demo/jobs/job-does-not-exist/report")
    assert unknown_report.status_code == 404
    wait_for_empty_uploads(tmp_path)


def test_upload_size_limit(sample_path: Path, tmp_path: Path) -> None:
    app = create_app(data_root=tmp_path, max_upload_mb=0.001)
    with TestClient(app) as limited_client:
        with sample_path.open("rb") as handle:
            response = limited_client.post(
                "/api/v1/demo/jobs",
                files={"file": ("S030R04.edf", handle, "application/octet-stream")},
                data={"ica_mode": "flagged"},
            )
    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "FILE_TOO_LARGE"
    wait_for_empty_uploads(tmp_path)
