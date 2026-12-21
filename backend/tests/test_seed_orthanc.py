from __future__ import annotations

import io
import json
import sys
import urllib.error
import urllib.parse
from pathlib import Path
from typing import Any

import pydicom
import pytest

from backend.governance import GovernanceError, GovernanceService, OcrResult
from backend.governance.t0 import (
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_PATHS,
    PACS_DEMO_SEED,
    PACS_DEMO_SOP_INSTANCE_UIDS,
    PACS_DEMO_VERSION,
    generate_content,
)

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "datasets"))
from seed_orthanc import seed_orthanc  # noqa: E402

EXPECTED_APPROVAL_SHA256 = "76052ab19b5613298c6224904dda58c2ec181b52965a912bf8cb4be234f67964"


def missing_ocr(_tmp: Path, _dataset: object) -> OcrResult:
    return OcrResult(executed=False, reason="ocr_unavailable: test")


class FakeResponse:
    def __init__(self, status: int, body: bytes = b"") -> None:
        self.status = status
        self._body = body

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def read(self) -> bytes:
        return self._body


class FakeOrthanc:
    def __init__(self) -> None:
        self.instances: dict[str, dict[str, Any]] = {}
        self.by_sop: dict[str, list[str]] = {}
        self.counter = 0
        self.requests: list[tuple[str, str]] = []

    def add_bytes(self, data: bytes, *, allow_duplicate: bool = False) -> str:
        dataset = pydicom.dcmread(io.BytesIO(data), stop_before_pixels=True, force=False)
        sop = str(dataset.SOPInstanceUID)
        if sop in self.by_sop and not allow_duplicate:
            return self.by_sop[sop][0]
        self.counter += 1
        instance_id = f"fake-instance-{self.counter:04d}"
        self.instances[instance_id] = {
            "bytes": data,
            "sop": sop,
            "study": str(dataset.StudyInstanceUID),
            "series": str(dataset.SeriesInstanceUID),
        }
        self.by_sop.setdefault(sop, []).append(instance_id)
        return instance_id

    def post_instance_count(self) -> int:
        return sum(1 for method, path in self.requests if method == "POST" and path == "/instances")

    def statistics(self) -> dict[str, int]:
        studies = {item["study"] for item in self.instances.values()}
        series = {item["series"] for item in self.instances.values()}
        return {
            "CountStudies": len(studies),
            "CountSeries": len(series),
            "CountInstances": len(self.instances),
        }

    def urlopen(self, request: Any, timeout: int = 30) -> FakeResponse:
        method = request.get_method() or "GET"
        url = request.full_url
        parsed = urllib.parse.urlparse(url)
        path = parsed.path
        self.requests.append((method, path))
        authorization = request.get_header("Authorization")
        if not authorization or not authorization.startswith("Basic "):
            raise urllib.error.HTTPError(url, 401, "Unauthorized", None, None)
        if method == "POST" and path == "/tools/find":
            payload = json.loads(request.data.decode("utf-8"))
            query = payload.get("Query") or {}
            sop = str(query.get("SOPInstanceUID") or "")
            return FakeResponse(200, json.dumps(self.by_sop.get(sop, [])).encode("utf-8"))
        if method == "POST" and path == "/instances":
            data = request.data
            dataset = pydicom.dcmread(io.BytesIO(data), stop_before_pixels=True, force=False)
            sop = str(dataset.SOPInstanceUID)
            if sop in self.by_sop:
                existing_id = self.by_sop[sop][0]
                return FakeResponse(
                    200,
                    json.dumps({"ID": existing_id, "Status": "AlreadyStored"}).encode("utf-8"),
                )
            instance_id = self.add_bytes(data)
            return FakeResponse(
                200,
                json.dumps({"ID": instance_id, "Status": "Success"}).encode("utf-8"),
            )
        if method == "GET" and path.startswith("/instances/") and path.endswith("/file"):
            instance_id = urllib.parse.unquote(path.split("/")[2])
            instance = self.instances.get(instance_id)
            if instance is None:
                raise urllib.error.HTTPError(url, 404, "Not Found", None, None)
            return FakeResponse(200, instance["bytes"])
        if method == "GET" and path == "/statistics":
            return FakeResponse(200, json.dumps(self.statistics()).encode("utf-8"))
        raise urllib.error.HTTPError(url, 404, "Not Found", None, None)


def audit_entries(data_root: Path) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
        for line in audit_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
    return entries


def audit_bytes(data_root: Path) -> bytes:
    chunks: list[bytes] = []
    for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
        chunks.append(audit_file.read_bytes())
    return b"".join(chunks)


def approval_path() -> Path:
    return ROOT / "datasets" / "approvals" / PACS_DEMO_DATASET_ID / f"{PACS_DEMO_VERSION}.json"


def test_seed_first_run_imports_all_missing_through_governance(tmp_path: Path) -> None:
    approval_before = approval_path().read_bytes()
    fake = FakeOrthanc()
    data_root = tmp_path / "data"
    service = GovernanceService(ROOT, data_root)
    summary = seed_orthanc(
        service,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert summary["ok"] is True
    assert summary["imported"] == 53
    assert summary["skipped"] == 0
    assert summary["study_count"] == 3
    assert summary["series_count"] == 5
    assert summary["instance_count"] == 53
    assert summary["imported_paths"] == list(PACS_DEMO_PATHS)
    assert summary["skipped_paths"] == []
    assert fake.post_instance_count() == 53
    assert fake.statistics() == {"CountStudies": 3, "CountSeries": 5, "CountInstances": 53}
    assert "test-password" not in json.dumps(summary)

    entries = audit_entries(data_root)
    completed = [entry for entry in entries if entry["event"] == "orthanc_import_completed"]
    assert len(completed) == 53
    assert {entry["sop_instance_uid"] for entry in completed} == set(PACS_DEMO_SOP_INSTANCE_UIDS)
    for entry in completed:
        assert entry["dataset_id"] == PACS_DEMO_DATASET_ID
        assert entry["version"] == PACS_DEMO_VERSION
        assert entry["privacy_status"] == "manual_review"
        assert entry["orthanc_instance_id"]
    events = [entry["event"] for entry in entries]
    assert events.count("privacy_inspection_manual_review_accepted") >= 53
    assert "privacy_inspection_passed" not in events
    assert approval_path().read_bytes() == approval_before


def test_seed_partial_existing_skips_matching_and_imports_remaining(tmp_path: Path) -> None:
    approval_before = approval_path().read_bytes()
    fake = FakeOrthanc()
    existing_paths = PACS_DEMO_PATHS[:5]
    for path in existing_paths:
        fake.add_bytes(generate_content(path, PACS_DEMO_SEED))

    service = GovernanceService(ROOT, tmp_path / "data")
    summary = seed_orthanc(
        service,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert summary["imported"] == 48
    assert summary["skipped"] == 5
    assert summary["skipped_paths"] == list(existing_paths)
    assert summary["imported_paths"] == list(PACS_DEMO_PATHS[5:])
    assert summary["study_count"] == 3
    assert summary["series_count"] == 5
    assert summary["instance_count"] == 53
    assert fake.post_instance_count() == 48
    assert len(fake.instances) == 53
    assert approval_path().read_bytes() == approval_before


def test_seed_second_run_is_idempotent_zero_imported(tmp_path: Path) -> None:
    approval_before = approval_path().read_bytes()
    fake = FakeOrthanc()
    data_root = tmp_path / "data"
    service = GovernanceService(ROOT, data_root)
    first = seed_orthanc(
        service,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert first["imported"] == 53
    assert first["skipped"] == 0
    posts_after_first = fake.post_instance_count()
    audit_before_second = audit_bytes(data_root)
    completed_before = len(
        [entry for entry in audit_entries(data_root) if entry["event"] == "orthanc_import_completed"]
    )

    second = seed_orthanc(
        service,
        password="test-password",
        urlopen=fake.urlopen,
        ocr_engine=missing_ocr,
    )
    assert second["imported"] == 0
    assert second["skipped"] == 53
    assert second["imported_paths"] == []
    assert second["skipped_paths"] == list(PACS_DEMO_PATHS)
    assert second["study_count"] == 3
    assert second["series_count"] == 5
    assert second["instance_count"] == 53
    assert fake.post_instance_count() == posts_after_first
    assert len(fake.instances) == 53
    audit_after_second = audit_bytes(data_root)
    assert audit_after_second.startswith(audit_before_second)
    completed_after = len(
        [entry for entry in audit_entries(data_root) if entry["event"] == "orthanc_import_completed"]
    )
    assert completed_after == completed_before
    assert approval_path().read_bytes() == approval_before


def test_seed_same_uid_different_content_fails_without_overwrite_or_import(
    tmp_path: Path,
) -> None:
    approval_before = approval_path().read_bytes()
    fake = FakeOrthanc()
    original = generate_content(PACS_DEMO_PATHS[0], PACS_DEMO_SEED)
    tampered = bytearray(original)
    tampered[-1] ^= 0xFF
    tampered_bytes = bytes(tampered)
    fake.add_bytes(tampered_bytes)
    assert len(fake.instances) == 1

    data_root = tmp_path / "data"
    service = GovernanceService(ROOT, data_root)
    with pytest.raises(GovernanceError) as exc:
        seed_orthanc(
            service,
            password="test-password",
            urlopen=fake.urlopen,
            ocr_engine=missing_ocr,
        )
    assert exc.value.code == "ORTHANC_CONTENT_CONFLICT"
    assert fake.post_instance_count() == 0
    assert len(fake.instances) == 1
    assert next(iter(fake.instances.values()))["bytes"] == tampered_bytes
    events = [entry["event"] for entry in audit_entries(data_root)]
    assert "orthanc_import_completed" not in events
    assert approval_path().read_bytes() == approval_before


def test_seed_fails_when_final_counts_do_not_match_baseline(tmp_path: Path) -> None:
    approval_before = approval_path().read_bytes()
    fake = FakeOrthanc()
    fake.add_bytes((ROOT / "tests" / "fixtures" / "dicom" / "ct_gray_1.dcm").read_bytes())
    service = GovernanceService(ROOT, tmp_path / "data")
    with pytest.raises(GovernanceError) as exc:
        seed_orthanc(
            service,
            password="test-password",
            urlopen=fake.urlopen,
            ocr_engine=missing_ocr,
        )
    assert exc.value.code == "ORTHANC_COUNT_MISMATCH"
    assert "CountStudies" in exc.value.message
    assert fake.statistics() == {"CountStudies": 4, "CountSeries": 6, "CountInstances": 54}
    assert fake.post_instance_count() == 53
    assert approval_path().read_bytes() == approval_before


def test_seed_partial_materialization_state_fails_without_http(tmp_path: Path) -> None:
    fake = FakeOrthanc()
    data_root = tmp_path / "data"
    service = GovernanceService(ROOT, data_root)
    service.storage.raw_dir(PACS_DEMO_DATASET_ID, PACS_DEMO_VERSION).mkdir(parents=True, exist_ok=True)
    with pytest.raises(GovernanceError) as exc:
        seed_orthanc(
            service,
            password="test-password",
            urlopen=fake.urlopen,
            ocr_engine=missing_ocr,
        )
    assert exc.value.code == "PARTIAL_MATERIALIZATION"
    assert fake.requests == []
