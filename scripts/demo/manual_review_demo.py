#!/usr/bin/env python3
"""Isolated manual-review demo for t0-pacs-demo.

The demo never writes to the tracked approval, the formal MIA data root, or a
live Orthanc server. It copies the tracked manifest / license snapshot and
approval metadata into a temporary workspace, removes one review, shows the
governance block, records the review only in the temporary approval, and
performs an isolated import call against a fake HTTP endpoint.
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DATASETS = ROOT / "scripts" / "datasets"
for entry in (ROOT, SCRIPTS_DATASETS):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from backend.governance import GovernanceError, GovernanceService  # noqa: E402
from backend.governance.checksum import sha256_bytes, sha256_file  # noqa: E402
from backend.governance.privacy import OcrResult  # noqa: E402
from backend.governance.t0 import (  # noqa: E402
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_PATHS,
    PACS_DEMO_SEED,
    PACS_DEMO_VERSION,
    generate_content,
)
from import_orthanc import import_file  # noqa: E402

MANUAL_REVIEW_NOTE = (
    "Isolated manual review demo: geometry-only synthetic T0 DICOM; "
    "PatientName empty, PatientID=ANONYMOUS, PatientSex=O; OCR unavailable; no private tags."
)


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: isolated demo")


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


class _FakeResponse:
    status = 200

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def read(self) -> bytes:
        return b'{"ID": "temp-orthanc-instance-1"}'


def main() -> int:
    tracked_approval = (
        ROOT / "datasets" / "approvals" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
    )
    tracked_approval_before = sha256_file(tracked_approval)
    removed_path = PACS_DEMO_PATHS[0]
    removed_sha = sha256_bytes(generate_content(removed_path, PACS_DEMO_SEED))

    with tempfile.TemporaryDirectory(prefix="mia-manual-review-demo-") as temp_dir:
        temp_root = Path(temp_dir)
        workspace = temp_root / "workspace"
        data_root = temp_root / "data"

        manifest_rel = Path("datasets") / "manifests" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
        approval_rel = Path("datasets") / "approvals" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"
        tracked_manifest = ROOT / manifest_rel
        manifest = json.loads(tracked_manifest.read_text(encoding="utf-8"))
        (workspace / manifest_rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(tracked_manifest, workspace / manifest_rel)
        snapshot_rel = Path(manifest["license"]["snapshot_path"])
        (workspace / snapshot_rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / snapshot_rel, workspace / snapshot_rel)

        approval = json.loads(tracked_approval.read_text(encoding="utf-8"))
        reviews = approval.get("privacy_reviews") or []
        assert any(review.get("file_sha256") == removed_sha for review in reviews)
        approval["privacy_reviews"] = [
            review for review in reviews if review.get("file_sha256") != removed_sha
        ]
        _write_json(workspace / approval_rel, approval)

        service = GovernanceService(workspace, data_root)
        materialized = service.materialize(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION)
        assert len(materialized["files"]) == 53

        blocked_http_calls: list[str] = []

        def forbidden_urlopen(*_args: object, **_kwargs: object) -> _FakeResponse:
            blocked_http_calls.append("unexpected-http-call")
            raise AssertionError("HTTP must not be called before manual review")

        blocked_code: str | None = None
        try:
            import_file(
                service,
                PACS_DEMO_DATASET_ID,
                PACS_DEMO_VERSION,
                removed_path,
                username="orthanc",
                password="isolated-demo-password",
                ocr_engine=missing_ocr,
                urlopen=forbidden_urlopen,
            )
        except GovernanceError as exc:
            if exc.code != "PRIVACY_MANUAL_REVIEW_REQUIRED":
                raise
            blocked_code = exc.code
        assert blocked_code == "PRIVACY_MANUAL_REVIEW_REQUIRED"
        assert blocked_http_calls == []

        record = service.record_privacy_review(
            PACS_DEMO_DATASET_ID,
            PACS_DEMO_VERSION,
            removed_path,
            review_note=MANUAL_REVIEW_NOTE,
            reviewed_at="2026-12-20T00:00:00Z",
            ocr_engine=missing_ocr,
        )
        assert record["ok"] is True

        precheck = service.verify_dicom_import(
            PACS_DEMO_DATASET_ID,
            PACS_DEMO_VERSION,
            removed_path,
            action="demo",
            ocr_engine=missing_ocr,
        )
        assert precheck["ok"] is True
        assert precheck["status"] == "manual_review"

        import_http_calls: list[str] = []

        def fake_urlopen(request: Any, timeout: int = 30) -> _FakeResponse:
            import_http_calls.append(request.full_url)
            return _FakeResponse()

        imported = import_file(
            service,
            PACS_DEMO_DATASET_ID,
            PACS_DEMO_VERSION,
            removed_path,
            username="orthanc",
            password="isolated-demo-password",
            ocr_engine=missing_ocr,
            urlopen=fake_urlopen,
        )
        assert imported["ok"] is True
        assert import_http_calls == ["http://127.0.0.1:8042/instances"]

        audit_events: list[str] = []
        for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
            for line in audit_file.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    audit_events.append(json.loads(line).get("event", ""))
        assert "privacy_inspection_manual_review_required" in audit_events
        assert "privacy_manual_review_recorded" in audit_events
        assert "privacy_inspection_manual_review_accepted" in audit_events
        assert "orthanc_import_completed" in audit_events
        assert "privacy_inspection_passed" not in audit_events

        summary = {
            "mode": "isolated-temp-workspace",
            "dataset_id": PACS_DEMO_DATASET_ID,
            "version": PACS_DEMO_VERSION,
            "removed_path": removed_path,
            "blocked": {
                "code": blocked_code,
                "http_requests": len(blocked_http_calls),
            },
            "manual_review_recorded": True,
            "after_review": {
                "precheck_ok": precheck["ok"],
                "privacy_status": precheck["status"],
                "import_ok": imported["ok"],
                "orthanc_instance_id": imported["orthanc_instance_id"],
                "http_requests": len(import_http_calls),
            },
            "audit_events": sorted(set(audit_events)),
            "temp_workspace_cleaned": True,
        }

    tracked_approval_after = sha256_file(tracked_approval)
    if tracked_approval_after != tracked_approval_before:
        raise RuntimeError("tracked approval changed during isolated manual review demo")
    summary["tracked_approval_sha256"] = tracked_approval_after
    summary["tracked_approval_unchanged"] = True
    print(json.dumps(summary, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
