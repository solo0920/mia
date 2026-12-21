from __future__ import annotations

import json
import os
import stat
from pathlib import Path

import pytest

from backend.ai_platform.canonical import canonical_hash, canonical_json, record_hash
from backend.ai_platform.control_plane import ControlPlane
from backend.ai_platform.domain import validate_dataset_snapshot, validate_training_worker_projection
from backend.ai_platform.errors import PlatformError
from backend.ai_platform.snapshots import SnapshotService
from backend.tests.execution_fixtures import (
    build_governance_workspace,
    cleanup_readonly_tree,
    fixture_environment,
    label_spec_2class,
    make_tree_writable,
    model_spec_fixture,
    preprocessing_spec_fixture,
)

TS = "2026-12-21T00:00:00Z"
SPLIT = {"train": ["S001", "S002"], "validation": ["S003"], "test": ["S004"]}


def _make_service(tmp_path: Path, *, approve_training: bool = True) -> tuple[SnapshotService, Path]:
    workspace, data_root = build_governance_workspace(
        tmp_path, approve_training=approve_training
    )
    service = SnapshotService(workspace_root=workspace, data_root=data_root)
    return service, data_root


def _create(service: SnapshotService, *, split: dict | None = None) -> dict:
    return service.create_snapshot(
        dataset_id="eeg-fixture",
        version="1.0.0",
        label_spec=label_spec_2class(),
        preprocessing_spec=preprocessing_spec_fixture(),
        split=split or SPLIT,
        timestamp=TS,
    )


# ---------------------------------------------------------------------------
# 1.1 create / status
# ---------------------------------------------------------------------------


def test_create_snapshot_persists_immutable_record_status_quality_and_audit(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        result = _create(service)
        snapshot = result["snapshot"]
        assert result["snapshot_id"] == "SNAP-0001"
        assert snapshot["snapshot_manifest_hash"] == record_hash(snapshot, "snapshot_manifest_hash")
        validate_dataset_snapshot(snapshot)
        assert snapshot["quality_report_hash"] == canonical_hash(result["quality_report"])
        assert result["quality_report"]["recording_count"] == 4
        assert result["quality_report"]["subject_count"] == 4
        assert result["quality_report"]["checks"]["all_hashes_match_manifest"] is True
        assert result["quality_report"]["annotation_totals"].get("T1", 0) > 0
        assert len(snapshot["file_manifest"]) == 4
        assert {item["path"].split("/")[0] for item in snapshot["file_manifest"]} == {
            "SUBJ-0001",
            "SUBJ-0002",
            "SUBJ-0003",
            "SUBJ-0004",
        }
        assert all(item["path"].startswith("SUBJ-") for item in snapshot["file_manifest"])
        assert all(item["source_path"].startswith("S") for item in snapshot["file_manifest"])
        assert snapshot["split_manifest"]["train"] == ["eeg-fixture:SUBJ-0001", "eeg-fixture:SUBJ-0002"]
        assert snapshot["split_manifest"]["validation"] == ["eeg-fixture:SUBJ-0003"]
        assert snapshot["split_manifest"]["test"] == ["eeg-fixture:SUBJ-0004"]
        assert snapshot["cohort_definition"]["subject_count"] == 4
        assert snapshot["cohort_definition"]["recording_count"] == 4
        assert result["status"]["lifecycle_status"] == "active"
        assert result["status"]["governance_eligibility"] == "approved"

        snap_dir = Path(data_root) / "ai-platform" / "snapshots" / "SNAP-0001"
        for name in ("manifest.json", "status.json", "quality-report.json", "label-spec.json", "preprocessing-spec.json"):
            assert (snap_dir / name).is_file()
        persisted = json.loads((snap_dir / "manifest.json").read_text(encoding="utf-8"))
        assert canonical_json(persisted) == canonical_json(snapshot)
        assert service.get_status("SNAP-0001")["snapshot_id"] == "SNAP-0001"
        assert service.get_snapshot("SNAP-0001")["snapshot_manifest_hash"] == snapshot["snapshot_manifest_hash"]
        audit = service.cp.verify_audit()
        assert audit["valid"] is True
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "snapshot_created" in events
    finally:
        service.close()


def test_create_snapshot_rejects_unapproved_dataset_without_formal_snapshot(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path, approve_training=False)
    try:
        with pytest.raises(PlatformError) as exc:
            _create(service)
        assert exc.value.code == "GATE_DENIED"
        assert not (Path(data_root) / "ai-platform" / "snapshots" / "SNAP-0001").exists()
        assert service.cp.store.connection.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0] == 0
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "snapshot_create_failed" in events
    finally:
        service.close()


def test_create_snapshot_rejects_replaced_source_hash(tmp_path: Path) -> None:
    workspace, data_root = build_governance_workspace(tmp_path)
    raw_file = Path(data_root) / "raw" / "eeg-fixture" / "1.0.0" / "S001" / "S001R04.edf"
    original = raw_file.read_bytes()
    raw_file.write_bytes(original[:-1] + bytes([original[-1] ^ 0xFF]))
    service = SnapshotService(workspace_root=workspace, data_root=data_root)
    try:
        with pytest.raises(PlatformError) as exc:
            _create(service)
        assert exc.value.code in {"SNAPSHOT_FILE_HASH_MISMATCH", "CHECKSUM_MISMATCH"}
        assert not (Path(data_root) / "ai-platform" / "snapshots" / "SNAP-0001").exists()
        assert service.cp.store.connection.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0] == 0
    finally:
        service.close()


def test_create_snapshot_rejects_subject_split_leakage(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        with pytest.raises(PlatformError) as exc:
            _create(
                service,
                split={"train": ["S001", "S002"], "validation": ["S003"], "test": ["S003", "S004"]},
            )
        assert exc.value.code == "SUBJECT_SPLIT_LEAKAGE"
        assert not (Path(data_root) / "ai-platform" / "snapshots" / "SNAP-0001").exists()
    finally:
        service.close()


def test_snapshot_status_update_revokes_without_modifying_immutable_snapshot(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot_id = created["snapshot_id"]
        before_hash = created["snapshot"]["snapshot_manifest_hash"]
        manifest_path = Path(data_root) / "ai-platform" / "snapshots" / snapshot_id / "manifest.json"
        before_manifest = manifest_path.read_text(encoding="utf-8")
        updated = service.update_status(
            snapshot_id,
            governance_eligibility="revoked",
            reason="reviewer revoked",
            timestamp="2026-12-21T00:05:00Z",
        )
        assert updated["governance_eligibility"] == "revoked"
        assert updated["lifecycle_status"] == "active"
        assert updated["reason"] == "reviewer revoked"
        assert service.get_snapshot(snapshot_id)["snapshot_manifest_hash"] == before_hash
        assert manifest_path.read_text(encoding="utf-8") == before_manifest
        status_file = json.loads(
            (Path(data_root) / "ai-platform" / "snapshots" / snapshot_id / "status.json").read_text(encoding="utf-8")
        )
        assert status_file["governance_eligibility"] == "revoked"
        with pytest.raises(PlatformError) as exc:
            service.cp.validate_snapshot_eligible(snapshot_id)
        assert exc.value.code == "GOVERNANCE_ELIGIBILITY_DENIED"
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "snapshot_status_updated" in events
        assert service.cp.verify_audit()["valid"] is True
    finally:
        service.close()


# ---------------------------------------------------------------------------
# 1.2 materialize / verify / read_only
# ---------------------------------------------------------------------------


def test_materialize_snapshot_read_only_permissions_and_quick_full_verify(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot_id = created["snapshot_id"]
        result = service.materialize(snapshot_id, timestamp="2026-12-21T00:01:00Z")
        files_dir = Path(result["materialized_dir"])
        assert files_dir.is_dir()
        assert result["already_materialized"] is False
        assert len(result["files"]) == 4
        for item in created["snapshot"]["file_manifest"]:
            path = files_dir / item["path"]
            assert path.is_file()
            mode = stat.S_IMODE(path.stat().st_mode)
            assert mode & 0o222 == 0
            assert mode == 0o444
            with pytest.raises(PermissionError):
                path.write_bytes(b"tamper")
        assert stat.S_IMODE(files_dir.stat().st_mode) == 0o555
        snap_dir = Path(data_root) / "ai-platform" / "snapshots" / snapshot_id
        assert (snap_dir / "materialization.json").is_file()
        assert (snap_dir / "manifest.json").is_file()
        assert (snap_dir / "status.json").is_file()
        quick = service.verify_materialization(snapshot_id, mode="quick")
        assert quick["verification"] == "quick"
        full = service.verify_for_confirmatory(snapshot_id)
        assert full["verification"] == "full"
        again = service.materialize(snapshot_id)
        assert again["already_materialized"] is True
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "snapshot_materialized" in events
        assert "snapshot_verified" in events
        assert service.cp.verify_audit()["valid"] is True
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()


def test_materialize_rejects_replaced_source_file_and_creates_no_files_dir(tmp_path: Path) -> None:
    workspace, data_root = build_governance_workspace(tmp_path)
    service = SnapshotService(workspace_root=workspace, data_root=data_root)
    try:
        created = _create(service)
        snapshot_id = created["snapshot_id"]
        raw_file = Path(data_root) / "raw" / "eeg-fixture" / "1.0.0" / "S001" / "S001R04.edf"
        content = raw_file.read_bytes()
        raw_file.write_bytes(content[:-2] + b"XX")
        with pytest.raises(PlatformError) as exc:
            service.materialize(snapshot_id)
        assert exc.value.code == "SNAPSHOT_FILE_HASH_MISMATCH"
        assert not (Path(data_root) / "ai-platform" / "snapshots" / snapshot_id / "files").exists()
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "snapshot_materialize_failed" in events
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()


def _tamper_file_with_size_or_mtime_change(path: Path, data_root: Path, mode: str) -> None:
    snap_dir = data_root / "ai-platform" / "snapshots"
    make_tree_writable(snap_dir)
    if mode == "replace":
        original = path.read_bytes()
        path.write_bytes(original[:-1] + bytes([original[-1] ^ 0xFF]))
    elif mode == "append":
        path.write_bytes(path.read_bytes() + b"x")
    elif mode == "mtime":
        stat_before = path.stat()
        os.utime(path, ns=(stat_before.st_atime_ns, stat_before.st_mtime_ns + 5_000_000_000))


def test_verify_detects_replaced_file_via_fast_check_and_full_hash(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot_id = created["snapshot_id"]
        result = service.materialize(snapshot_id)
        target = Path(result["materialized_dir"]) / "SUBJ-0001" / "S001R04.edf"
        _tamper_file_with_size_or_mtime_change(target, Path(data_root), "replace")
        with pytest.raises(PlatformError) as exc:
            service.verify_materialization(snapshot_id, mode="quick")
        assert exc.value.code in {"SNAPSHOT_FILE_HASH_MISMATCH", "SNAPSHOT_MATERIALIZATION_ANOMALY"}
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "snapshot_full_verify_triggered" in events
        assert "snapshot_verify_failed" in events
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()


def test_verify_mtime_anomaly_triggers_full_sha_and_rejects_until_rematerialized(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot_id = created["snapshot_id"]
        result = service.materialize(snapshot_id)
        target = Path(result["materialized_dir"]) / "SUBJ-0002" / "S002R04.edf"
        _tamper_file_with_size_or_mtime_change(target, Path(data_root), "mtime")
        with pytest.raises(PlatformError) as exc:
            service.verify_materialization(snapshot_id, mode="quick")
        assert exc.value.code == "SNAPSHOT_MATERIALIZATION_ANOMALY"
        assert exc.value.details["full_verify_files"] == 4
        entries = service.cp.list_audit_entries()
        events = [entry["event_type"] for entry in entries]
        assert "snapshot_full_verify_triggered" in events
        assert any(
            entry["event_type"] == "snapshot_verified" and entry["payload"].get("mode") == "full"
            for entry in entries
        )
        rebuilt = service.materialize(snapshot_id, force=True)
        assert rebuilt["already_materialized"] is False
        assert service.verify_materialization(snapshot_id, mode="quick")["verification"] == "quick"
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()


def test_verify_size_anomaly_and_confirmatory_full_hash_detect_tamper(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot_id = created["snapshot_id"]
        result = service.materialize(snapshot_id)
        target = Path(result["materialized_dir"]) / "SUBJ-0003" / "S003R04.edf"
        _tamper_file_with_size_or_mtime_change(target, Path(data_root), "append")
        with pytest.raises(PlatformError) as exc:
            service.verify_materialization(snapshot_id, mode="quick")
        assert exc.value.code == "SNAPSHOT_FILE_HASH_MISMATCH"
        # Recreate materialization, then replace content while preserving size
        # and mtime: fast check cannot be a cryptographic proof, full verify must
        # still catch it.
        service.materialize(snapshot_id, force=True)
        target = Path(result["materialized_dir"]) / "SUBJ-0003" / "S003R04.edf"
        make_tree_writable(Path(data_root) / "ai-platform" / "snapshots")
        original_stat = target.stat()
        content = target.read_bytes()
        replacement = content[:-1] + bytes([content[-1] ^ 0x01])
        target.write_bytes(replacement)
        os.utime(target, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
        # quick check (size/mtime unchanged) passes by design; full confirmatory rejects.
        assert service.verify_materialization(snapshot_id, mode="quick")["verification"] == "quick"
        with pytest.raises(PlatformError) as exc2:
            service.verify_for_confirmatory(snapshot_id)
        assert exc2.value.code == "SNAPSHOT_FILE_HASH_MISMATCH"
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()


# ---------------------------------------------------------------------------
# 1.3 projection / access
# ---------------------------------------------------------------------------


def _create_manifest(service: SnapshotService, snapshot_id: str) -> dict:
    return service.cp.create_execution_manifest(
        snapshot_id=snapshot_id,
        model_spec=model_spec_fixture(),
        environment=fixture_environment(),
        timestamp="2026-12-21T00:02:00Z",
    )


def test_training_projection_excludes_test_subjects_paths_hashes_and_source_paths(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot = created["snapshot"]
        snapshot_id = created["snapshot_id"]
        manifest = _create_manifest(service, snapshot_id)
        projection = service.build_training_projection(manifest["execution_manifest_id"])
        validate_training_worker_projection(projection, manifest, snapshot)
        assert set(projection["train_subject_ids"]) == {"eeg-fixture:SUBJ-0001", "eeg-fixture:SUBJ-0002"}
        assert projection["validation_subject_ids"] == ["eeg-fixture:SUBJ-0003"]
        projected_subjects = {item["subject_id"] for item in projection["files"]}
        assert projected_subjects == {
            "eeg-fixture:SUBJ-0001",
            "eeg-fixture:SUBJ-0002",
            "eeg-fixture:SUBJ-0003",
        }
        assert {item["path"].split("/")[0] for item in projection["files"]} == {
            "SUBJ-0001",
            "SUBJ-0002",
            "SUBJ-0003",
        }
        serialized = canonical_json(projection)
        test_items = [item for item in snapshot["file_manifest"] if item["subject_id"] == "eeg-fixture:SUBJ-0004"]
        for item in test_items:
            assert item["path"] not in serialized
            assert item["sha256"] not in serialized
            assert item["subject_id"] not in serialized
            assert item["source_path"] not in serialized
        for item in snapshot["file_manifest"]:
            assert item["source_path"] not in serialized
        assert "source_path" not in projection
        assert "test_subject_ids" not in projection
        assert all(item["read_only"] is True for item in projection["mounts"])
        assert {item["split"] for item in projection["mounts"]} == {"train", "validation"}
        events = [entry["event_type"] for entry in service.cp.list_audit_entries()]
        assert "training_projection_created" in events
        # Fetching by id revalidates hash/projection contract.
        assert service.get_training_projection(projection["projection_id"])["projection_hash"] == projection["projection_hash"]
    finally:
        service.close()


def test_training_access_guard_allows_projection_files_and_denies_bypasses(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot = created["snapshot"]
        snapshot_id = created["snapshot_id"]
        manifest = _create_manifest(service, snapshot_id)
        projection = service.build_training_projection(manifest["execution_manifest_id"])
        allowed_path = next(
            item["path"]
            for item in projection["files"]
            if item["subject_id"] == projection["train_subject_ids"][0]
        )
        granted = service.authorize_training_access(projection, allowed_path)
        assert granted["ok"] is True
        assert granted["path"] == allowed_path

        test_item = next(item for item in snapshot["file_manifest"] if item["subject_id"] in snapshot["split_manifest"]["test"])
        train_item = next(item for item in snapshot["file_manifest"] if item["subject_id"] in snapshot["split_manifest"]["train"])
        denied_paths = [
            test_item["path"],
            test_item["source_path"],
            train_item["source_path"],
            "../" + test_item["path"],
            f"/data/snapshot/{test_item['path']}",
            "/etc/passwd",
            "",
        ]
        for denied in denied_paths:
            with pytest.raises(PlatformError) as exc:
                service.authorize_training_access(projection, denied)
            assert exc.value.code == "TRAINING_ACCESS_DENIED", denied
        entries = service.cp.list_audit_entries()
        denied_events = [entry for entry in entries if entry["event_type"] == "training_access_denied"]
        assert len(denied_events) >= len(denied_paths)
        assert all(test_item["path"] not in canonical_json(entry) for entry in denied_events)
        assert any(entry["event_type"] == "training_access_granted" for entry in entries)
        assert service.cp.verify_audit()["valid"] is True
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()


def test_training_access_guard_rejects_symlink_escape_and_revoked_snapshot(tmp_path: Path) -> None:
    service, data_root = _make_service(tmp_path)
    try:
        created = _create(service)
        snapshot = created["snapshot"]
        snapshot_id = created["snapshot_id"]
        manifest = _create_manifest(service, snapshot_id)
        projection = service.build_training_projection(manifest["execution_manifest_id"])
        allowed_path = next(item["path"] for item in projection["files"])
        root = tmp_path / "projection-root"
        target = root / allowed_path
        target.parent.mkdir(parents=True, exist_ok=True)
        outside = tmp_path / "outside.edf"
        outside.write_bytes(b"secret")
        target.symlink_to(outside)
        with pytest.raises(PlatformError) as exc:
            service.authorize_training_access(projection, allowed_path, materialized_root=root)
        assert exc.value.code == "TRAINING_ACCESS_DENIED"

        # Revoking status blocks both new projection creation and access checks.
        service.update_status(
            snapshot_id,
            governance_eligibility="revoked",
            reason="revoked for access test",
            timestamp="2026-12-21T00:05:00Z",
        )
        with pytest.raises(PlatformError) as exc2:
            service.authorize_training_access(projection, allowed_path)
        assert exc2.value.code in {"GOVERNANCE_ELIGIBILITY_DENIED", "SNAPSHOT_SUPERSEDED"}
        with pytest.raises(PlatformError) as exc3:
            service.build_training_projection(manifest["execution_manifest_id"])
        assert exc3.value.code == "GOVERNANCE_ELIGIBILITY_DENIED"
    finally:
        cleanup_readonly_tree(Path(data_root) / "ai-platform")
        service.close()
