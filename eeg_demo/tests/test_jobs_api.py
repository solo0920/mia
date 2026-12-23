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
    assert payload["limits"]["max_upload_mb"] > 0
    assert payload["limits"]["max_active_jobs"] >= 1
    assert "auth" in payload

    index = client.get("/")
    assert index.status_code == 200
    html = index.text
    for element_id in (
        "file-input",
        "ica-mode",
        "analyze-btn",
        "sample-btn",
        "status-panel",
        "review-only-banner",
        "summary-card",
        "waveform-canvas",
        "ica-table-body",
        "psd-canvas",
        "band-bars",
        "trials-table-body",
        "download-report",
        "report-json",
    ):
        assert f'id="{element_id}"' in html
    assert "Review only" in html
    assert "predictions/PSD disabled" in html
    assert 'id="waveform-filters"' in html
    assert 'id="waveform-channel-chips"' in html
    assert 'id="waveform-series-chips"' in html
    assert 'data-waveform-series="compare"' in html
    assert 'data-waveform-series="raw"' in html
    assert 'data-waveform-series="filtered"' in html
    assert 'data-waveform-series="ica"' in html
    assert 'id="waveform-channel"' not in html
    assert 'id="waveform-series"' not in html
    for button_id in ("analyze-btn", "sample-btn", "rerun-btn", "download-report"):
        assert f'id="{button_id}"' in html
    assert html.count("data-tooltip=") >= 10
    assert "data-tooltip=\"Filtered vs ICA cleaned" in html
    assert "data-tooltip=\"Raw：" in html
    assert "data-tooltip=\"Filtered (1–40 Hz, avg ref)：" in html
    assert "data-tooltip=\"ICA cleaned：" in html
    assert '/static/app.js' in html and '/static/styles.css' in html
    assert '/static/app.js?v=' in html and '/static/styles.css?v=' in html
    assert index.headers.get("cache-control") == "no-store"

    js = client.get("/static/app.js")
    assert js.status_code == 200
    assert js.headers.get("cache-control") == "no-store"
    assert "/api/v1/demo/jobs/sample" in js.text
    assert "CHANNEL_TOOLTIPS" in js.text
    assert "button.dataset.tooltip = channelTooltip(channel)" in js.text
    css = client.get("/static/styles.css")
    assert css.status_code == 200
    assert css.headers.get("cache-control") == "no-store"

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
    report = job["result"]["report"]
    assert report["ica"]["mode"] == "none"
    assert report["review_only"] is True
    assert report["ica"]["excluded_components"] == []
    assert report["models"] is None
    assert report["predictions"] is None
    assert report["psd"] is None
    assert report["evaluation_reference"] is None
    assert report["input"]["filename"] == "S030R04.edf"
    assert job["result"]["visuals"]["review_only"] is True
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
    body = response.json()
    assert body["detail"]["code"] == "FILE_TOO_LARGE"
    assert body["detail"]["details"]["stage"] == "content_length"
    wait_for_empty_uploads(tmp_path)


def test_job_queue_and_report_bounds(tmp_path: Path, sample_path: Path) -> None:
    import pytest

    from eeg_demo.errors import PipelineError
    from eeg_demo.jobs import JobManager

    manager = JobManager(
        data_root=tmp_path,
        max_active_jobs=1,
        max_jobs=2,
        max_reports=1,
        sample_path=sample_path,
    )
    try:
        first = manager.submit_sample("flagged")
        with pytest.raises(PipelineError) as excinfo:
            manager.submit_sample("flagged")
        assert excinfo.value.code == "JOB_QUEUE_FULL"
        assert excinfo.value.status_code == 429
        # Wait for the queued job to finish so the executor shuts down cleanly.
        import time

        deadline = time.time() + 30
        while time.time() < deadline:
            job = manager.get_job(first["job_id"])
            if job and job["status"] in ("completed", "failed"):
                break
            time.sleep(0.05)
        assert manager.get_job(first["job_id"])["status"] == "completed"
        # Report retention cap keeps only the newest report files.
        manager._persist_report("job-older", {"run_id": "job-older"})
        manager._persist_report("job-newer", {"run_id": "job-newer"})
        reports = sorted(path.name for path in (tmp_path / "reports").glob("job-*.json"))
        assert reports == ["job-newer.json"]
    finally:
        manager.close(wait=True)
