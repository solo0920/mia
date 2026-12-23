from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.eeg_patterns.external_validation import (
    evaluate_validation_bundle,
    evaluate_validation_files,
    validate_authorization,
)


def _approval(**overrides):
    base = {
        "authorization_id": "AUTH-2026-001",
        "authorized": True,
        "approved_for_evaluation": True,
        "dataset_id": "synthetic-validation",
        "version": "1.0.0",
        "license": "CC0-1.0",
        "terms_version": "terms-1",
        "terms_sha256": "a" * 64,
        "label_definition": "synthetic label map v1",
        "approved_by": "synthetic-reviewer",
        "approved_at": "2026-12-23T00:00:00Z",
        "manifest_sha256": "b" * 64,
        "synthetic_fixture_only": True,
    }
    base.update(overrides)
    return base


def _bundle(**overrides):
    base = {
        "schema_version": 1,
        "synthetic_fixture_only": True,
        "authorization_id": "AUTH-2026-001",
        "dataset": {"id": "synthetic-validation", "version": "1.0.0", "manifest_sha256": "b" * 64},
        "recordings": [
            {
                "subject": "EXT001",
                "recording_id": "EXT001R01",
                "duration_sec": 3600.0,
                "ground_truth": [
                    {"kind": "spike_like", "onset_sec": 10.0, "duration_sec": 0.5, "quality": "good"},
                    {"kind": "spike_like", "onset_sec": 20.0, "duration_sec": 0.5, "quality": "good"},
                ],
                "candidates": [
                    {"kind": "spike_like", "onset_sec": 10.1, "duration_sec": 0.4, "quality": "good"},
                    {"kind": "spike_like", "onset_sec": 30.0, "duration_sec": 0.3, "quality": "noisy"},
                ],
            }
        ],
    }
    base.update(overrides)
    return base


def test_authorization_gate_requires_complete_approval():
    with pytest.raises(ValueError, match="authorized"):
        validate_authorization(_approval(authorized=False), dataset_id="synthetic-validation", version="1.0.0", manifest_sha256="b" * 64)
    with pytest.raises(ValueError, match="missing|缺少"):
        validate_authorization({k: v for k, v in _approval().items() if k != "terms_sha256"}, dataset_id="synthetic-validation", version="1.0.0", manifest_sha256="b" * 64)
    with pytest.raises(ValueError, match="manifest"):
        validate_authorization(_approval(), dataset_id="synthetic-validation", version="1.0.0", manifest_sha256="c" * 64)
    with pytest.raises(ValueError, match="S001R04"):
        evaluate_validation_bundle(
            _bundle(
                recordings=[
                    {
                        "subject": "S001",
                        "recording_id": "S001R04",
                        "duration_sec": 60,
                        "ground_truth": [],
                        "candidates": [],
                    }
                ]
            ),
            approval=_approval(),
            input_sha256="d" * 64,
        )


def _run_external_validation_worker(request: dict) -> tuple[dict, int, str]:
    import json
    import subprocess
    import sys

    proc = subprocess.Popen(
        [sys.executable, "-u", "-m", "backend.eeg_analysis.worker"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    assert proc.stdin and proc.stdout and proc.stderr
    proc.stdin.write(json.dumps(request) + "\n")
    proc.stdin.flush()
    line = proc.stdout.readline().strip()
    final = json.loads(line)
    code = proc.wait(timeout=30)
    stderr = proc.stderr.read()
    try:
        proc.stdin.close()
    except Exception:
        pass
    return final, code, stderr


def test_external_validation_worker_returns_report_and_rejects_unauthorized(tmp_path: Path):
    import json

    bundle_path = tmp_path / "bundle.json"
    approval_path = tmp_path / "approval.json"
    bundle_path.write_text(json.dumps(_bundle(), ensure_ascii=False), encoding="utf-8")
    approval_path.write_text(json.dumps(_approval(), ensure_ascii=False), encoding="utf-8")
    request = {
        "kind": "external_validation",
        "operation_id": "extval-1",
        "input_path": str(bundle_path),
        "approval_path": str(approval_path),
        "tolerance_sec": 0.5,
    }
    payload, code, stderr = _run_external_validation_worker(request)
    assert code == 0, stderr
    assert payload["type"] == "result"
    assert payload["kind"] == "external_validation"
    assert payload["result"]["report_sha256"]
    assert payload["result"]["by_kind"]["spike_like"]["sensitivity"] == pytest.approx(0.5)

    approval_path.write_text(json.dumps(_approval(authorized=False), ensure_ascii=False), encoding="utf-8")
    error, rejected_code, rejected_stderr = _run_external_validation_worker({**request, "operation_id": "extval-2"})
    assert rejected_code == 1, rejected_stderr
    assert error["type"] == "error"
    assert error["error"]["code"] == "EXTERNAL_VALIDATION_REJECTED"


def test_event_metrics_and_reproducible_report_from_files(tmp_path: Path):
    bundle_path = tmp_path / "bundle.json"
    approval_path = tmp_path / "approval.json"
    bundle_path.write_text(json.dumps(_bundle(), ensure_ascii=False), encoding="utf-8")
    approval_path.write_text(json.dumps(_approval(), ensure_ascii=False), encoding="utf-8")
    report = evaluate_validation_files(bundle_path, approval_path, tolerance_sec=0.5)
    metrics = report["by_kind"]["spike_like"]
    assert metrics["true_positive"] == 1
    assert metrics["false_positive"] == 1
    assert metrics["false_negative"] == 1
    assert metrics["sensitivity"] == pytest.approx(0.5)
    assert metrics["precision"] == pytest.approx(0.5)
    assert metrics["fp_per_hour"] == pytest.approx(1.0)
    assert metrics["duration_abs_error_mean_sec"] == pytest.approx(0.1)
    assert report["report_sha256"]
    assert report["quality_groups"]["good"]["candidate_count"] == 1
    assert report["quality_groups"]["noisy"]["ground_truth_count"] == 0
    assert "非臨床診斷" in report["disclaimer"]

    # Determinism: same input hashes same bytes/report hash.
    again = evaluate_validation_files(bundle_path, approval_path, tolerance_sec=0.5)
    assert again == report

    # Write through CLI helper logic; output file has report hash.
    out = tmp_path / "report.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    assert json.loads(out.read_text(encoding="utf-8"))["report_sha256"] == report["report_sha256"]
