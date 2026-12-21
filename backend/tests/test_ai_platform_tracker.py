from __future__ import annotations

import hashlib
import json
import sqlite3
import stat
import uuid
from pathlib import Path

import pytest

from backend.ai_platform import domain
from backend.ai_platform.canonical import canonical_hash
from backend.ai_platform.schema_validator import validate_definition
from backend.ai_platform.tracker import (
    LocalArtifactStager,
    LocalTracker,
    TelemetrySanitizer,
    Tracker,
    TrackerError,
    next_tracking_status,
    sanitize_telemetry,
)
from backend.ai_platform.tracker import staging as staging_module


def make_event(event_type: str, payload: dict, *, sequence: int = 1) -> dict:
    return {
        "schema_version": 1,
        "event_id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"mia-test/{event_type}/{sequence}/{canonical_hash(payload)}")),
        "run_id": "RUN-0001",
        "sequence_number": sequence,
        "event_type": event_type,
        "timestamp": "2026-12-20T01:38:00Z",
        "payload": payload,
        "payload_hash": canonical_hash(payload),
    }


def test_tracker_error_is_structured_and_does_not_wrap_raw_values() -> None:
    error = TrackerError("PHI_GATE_REJECTED", "payload key 不在白名單：notes")
    assert error.code == "PHI_GATE_REJECTED"
    assert error.to_dict() == {
        "ok": False,
        "code": "PHI_GATE_REJECTED",
        "message": "payload key 不在白名單：notes",
    }


def test_tracker_protocol_surface_is_replaceable() -> None:
    for method in ("start_run", "log_params", "log_metrics", "set_tags", "log_artifact", "end_run"):
        assert hasattr(Tracker, method)


def test_tags_logged_schema_and_payload_allowlist_are_additive() -> None:
    event = make_event(
        "tags_logged",
        {"model_name": "EEGNet", "execution_manifest_id": "EM-0001"},
    )
    validated = validate_definition("trackerEvent", event)
    assert validated["event_type"] == "tags_logged"
    domain.validate_tracker_event(event)
    # Existing event types are still valid after the additive schema change.
    existing = make_event("params_logged", {"batch_size": 32, "seed": 42})
    validate_definition("trackerEvent", existing)

    for key in (
        "dataset_snapshot_id",
        "execution_manifest_id",
        "model_name",
        "code_bundle_hash",
        "template_id",
    ):
        assert key in domain.TRACKER_PAYLOAD_ALLOWLIST["tags_logged"]

    with pytest.raises(Exception) as exc:
        domain.sanitize_telemetry("tags_logged", {"notes": "free text"})
    assert getattr(exc.value, "code", None) == "PHI_GATE_REJECTED"


def test_sanitizer_accepts_structured_params_metrics_and_tags() -> None:
    sanitizer = TelemetrySanitizer()
    params = sanitizer.sanitize(
        "params_logged",
        {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42},
    )
    assert params == {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42}
    metrics = sanitizer.sanitize("metrics_logged", {"epoch": 3, "train_loss": 0.25, "macro_f1": 0.8})
    assert metrics["epoch"] == 3
    tags = sanitizer.sanitize_tags({"model_name": "EEGNet", "code_bundle_hash": "a" * 64})
    assert tags == {"model_name": "EEGNet", "code_bundle_hash": "a" * 64}
    assert sanitize_telemetry("run_finished", {"status": "completed"}) == {"status": "completed"}


def test_sanitizer_rejects_non_whitelist_phi_keys_and_free_text_without_echo() -> None:
    sanitizer = TelemetrySanitizer()
    secret = "secret-value-123"
    cases = [
        ("params_logged", {"notes": secret}),
        ("params_logged", {"patient_id": secret}),
        ("tags_logged", {"notes": secret}),
        ("tags_logged", {"subject": secret}),
        ("tags_logged", {"model_name": "alice@example.com"}),
        ("params_logged", {"unknown_key": secret}),
        ("params_logged", {"batch_size": "32"}),
        ("params_logged", {"batch_size": True}),
        ("params_logged", {"learning_rate": "0.001"}),
        ("run_finished", {"status": "alice@example.com"}),
        ("run_finished", {"status": "https://example.com/patient"}),
        ("run_finished", {"status": "123-45-6789"}),
        ("run_finished", {"status": "MRN: ABC12345"}),
        ("run_finished", {"status": "1234567"}),
        ("run_finished", {"status": "x" * 121}),
        ("not_a_real_event", {"value": 1}),
    ]
    for event_type, payload in cases:
        with pytest.raises(TrackerError) as exc:
            sanitizer.sanitize(event_type, payload)
        assert exc.value.code == "PHI_GATE_REJECTED"
        assert secret not in str(exc.value)
        assert secret not in exc.value.to_dict()["message"]
        if isinstance(payload, dict):
            for value in payload.values():
                if isinstance(value, str) and len(value) > 4:
                    assert value not in str(exc.value)


def test_sanitizer_tags_rejects_phi_pattern_values_and_requires_mapping() -> None:
    sanitizer = TelemetrySanitizer()
    for bad in (
        {"model_name": "alice@example.com"},
        {"template_id": "Patient Name: Alice"},
        {"dataset_snapshot_id": "1234567"},
        {"execution_manifest_id": "x" * 121},
    ):
        with pytest.raises(TrackerError) as exc:
            sanitizer.sanitize_tags(bad)
        assert exc.value.code == "PHI_GATE_REJECTED"
    with pytest.raises(TrackerError) as exc:
        sanitizer.sanitize("params_logged", ["not", "a", "mapping"])  # type: ignore[arg-type]
    assert exc.value.code == "PHI_GATE_REJECTED"


def test_sanitizer_sanitize_event_returns_sanitized_copy() -> None:
    sanitizer = TelemetrySanitizer()
    original = {"event_type": "params_logged", "payload": {"batch_size": 8}}
    result = sanitizer.sanitize_event(original)
    assert result["payload"] == {"batch_size": 8}
    assert result is not original
    with pytest.raises(TrackerError) as exc:
        sanitizer.sanitize_event({"event_type": "params_logged", "payload": {"notes": "free"}})
    assert exc.value.code == "PHI_GATE_REJECTED"


# ---------------------------------------------------------------------------
# LocalTracker SQLite WAL spool (2.x)
# ---------------------------------------------------------------------------


def make_local_tracker(tmp_path, **kwargs) -> LocalTracker:
    return LocalTracker(tmp_path / "spool.sqlite3", **kwargs)


def test_local_tracker_spool_records_complete_run_sequence(tmp_path) -> None:
    tracker = make_local_tracker(tmp_path)
    try:
        first = tracker.start_run(
            "RUN-0001",
            attempt=2,
            execution_manifest_id="EM-0001",
            timestamp="2026-12-20T01:00:00Z",
        )
        assert first["sequence_number"] == 1
        assert first["event_type"] == "run_started"
        assert first["payload"] == {"attempt": 2, "execution_manifest_id": "EM-0001"}
        tracker.log_params(
            "RUN-0001",
            {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42},
            timestamp="2026-12-20T01:01:00Z",
        )
        tracker.log_metrics(
            "RUN-0001",
            {"epoch": 12, "train_loss": 0.6931, "validation_accuracy": 0.5},
            timestamp="2026-12-20T01:02:00Z",
        )
        tracker.set_tags(
            "RUN-0001",
            {"model_name": "EEGNet", "execution_manifest_id": "EM-0001"},
            timestamp="2026-12-20T01:03:00Z",
        )
        tracker.end_run("RUN-0001", status="completed", timestamp="2026-12-20T01:04:00Z")

        events = tracker.get_events("RUN-0001")
        assert [event["event_type"] for event in events] == [
            "run_started",
            "params_logged",
            "metrics_logged",
            "tags_logged",
            "run_finished",
        ]
        assert [event["sequence_number"] for event in events] == [1, 2, 3, 4, 5]
        assert len({event["event_id"] for event in events}) == 5
        for event in events:
            validate_definition("trackerEvent", event)
            domain.validate_tracker_event(event)
            assert event["payload_hash"] == canonical_hash(event["payload"])

        conn = tracker.connection
        assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert int(conn.execute("PRAGMA synchronous").fetchone()[0]) == 2  # FULL
        assert conn.execute("SELECT schema_version FROM spool_meta WHERE id = 1").fetchone()[0] == 1
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        assert {"spool_meta", "events", "sync_bookmarks", "spool_errors"} <= tables
    finally:
        tracker.close()


def test_local_tracker_spool_appends_atomically_and_rejects_invalid_events(tmp_path) -> None:
    tracker = make_local_tracker(tmp_path)
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        # Rejected PHI payload does not append any event.
        with pytest.raises(TrackerError) as phi_exc:
            tracker.log_params("RUN-0001", {"notes": "free text secret"})
        assert phi_exc.value.code == "PHI_GATE_REJECTED"
        assert "free text secret" not in str(phi_exc.value)
        assert len(tracker.get_events("RUN-0001")) == 1

        # Wrong payload hash is rejected on explicit append.
        bad_hash = make_event("params_logged", {"batch_size": 8}, sequence=2)
        bad_hash["payload_hash"] = "0" * 64
        with pytest.raises(TrackerError) as hash_exc:
            tracker.append_event(bad_hash)
        assert hash_exc.value.code == "EVENT_PAYLOAD_HASH_MISMATCH"
        assert len(tracker.get_events("RUN-0001")) == 1

        # Sequence gap is rejected.
        gap = make_event("params_logged", {"batch_size": 8}, sequence=3)
        with pytest.raises(TrackerError) as gap_exc:
            tracker.append_event(gap)
        assert gap_exc.value.code == "EVENT_SEQUENCE_GAP"
        assert len(tracker.get_events("RUN-0001")) == 1

        # Valid explicit append uses sequence 2, then duplicate event_id is rejected.
        valid = make_event("params_logged", {"batch_size": 8}, sequence=2)
        appended = tracker.append_event(valid)
        assert appended["sequence_number"] == 2
        duplicate_same_seq = dict(valid)
        with pytest.raises(TrackerError) as dup_exc:
            tracker.append_event(duplicate_same_seq)
        assert dup_exc.value.code == "EVENT_ID_DUPLICATE"
        duplicate_new_seq = dict(valid)
        duplicate_new_seq["sequence_number"] = 3
        duplicate_new_seq["payload"] = {"batch_size": 16}
        duplicate_new_seq["payload_hash"] = canonical_hash(duplicate_new_seq["payload"])
        with pytest.raises(TrackerError) as dup2_exc:
            tracker.append_event(duplicate_new_seq)
        assert dup2_exc.value.code == "EVENT_ID_DUPLICATE"
        events = tracker.get_events("RUN-0001")
        assert [event["sequence_number"] for event in events] == [1, 2]
        assert events[1]["payload"] == {"batch_size": 8}
    finally:
        tracker.close()


# ---------------------------------------------------------------------------
# Capacity, corruption, canonical hash (2.2)
# ---------------------------------------------------------------------------


def test_capacity_probe_translates_to_spool_capacity_exceeded_and_records_error(tmp_path) -> None:
    free_bytes = {"value": 10**9}
    tracker = make_local_tracker(tmp_path, capacity_probe=lambda: free_bytes["value"])
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        events_before = tracker.get_events()
        free_bytes["value"] = 0
        with pytest.raises(TrackerError) as exc:
            tracker.log_params("RUN-0001", {"batch_size": 32})
        assert exc.value.code == "SPOOL_CAPACITY_EXCEEDED"
        assert tracker.get_events() == events_before
        errors = tracker.list_errors()
        assert errors
        assert errors[-1]["code"] == "SPOOL_CAPACITY_EXCEEDED"
        assert "32" not in errors[-1]["detail"]

        free_bytes["value"] = 10**9
        tracker.log_params("RUN-0001", {"batch_size": 32})
        assert len(tracker.get_events("RUN-0001")) == 2
    finally:
        tracker.close()


def test_sqlite_disk_full_and_capacity_write_error_translation(tmp_path) -> None:
    tracker = make_local_tracker(tmp_path)
    try:
        full = tracker._translate_sqlite_error(sqlite3.OperationalError("database or disk is full"), "write")
        assert full.code == "SPOOL_CAPACITY_EXCEEDED"
        other = tracker._translate_sqlite_error(sqlite3.OperationalError("disk I/O error"), "write")
        assert other.code == "SPOOL_WRITE_FAILED"

        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        tracker.connection.execute(
            "CREATE TRIGGER fail_events BEFORE INSERT ON events "
            "BEGIN SELECT RAISE(ABORT, 'injected write failure'); END"
        )
        with pytest.raises(TrackerError) as exc:
            tracker.log_params("RUN-0001", {"batch_size": 32})
        assert exc.value.code == "SPOOL_WRITE_FAILED"
        assert len(tracker.get_events("RUN-0001")) == 1
        errors = tracker.list_errors()
        assert errors[-1]["code"] == "SPOOL_WRITE_FAILED"
        assert "batch_size" not in errors[-1]["detail"] and "32" not in errors[-1]["detail"]
        tracker.connection.execute("DROP TRIGGER fail_events")
        tracker.log_params("RUN-0001", {"batch_size": 32})
        assert len(tracker.get_events("RUN-0001")) == 2
    finally:
        tracker.close()


def test_hash_validation_corruption_detection_and_non_phi_error_record(tmp_path) -> None:
    tracker = make_local_tracker(tmp_path)
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        params = tracker.log_params("RUN-0001", {"batch_size": 32}, timestamp="2026-12-20T01:01:00Z")
        assert params["payload_hash"] == canonical_hash({"batch_size": 32})

        # Tamper the stored payload without updating payload_hash.
        tracker.connection.execute(
            "UPDATE events SET payload_json = ? WHERE run_id = ? AND sequence_number = 2",
            (json.dumps({"batch_size": 64}), "RUN-0001"),
        )
        with pytest.raises(TrackerError) as exc:
            tracker.get_events("RUN-0001")
        assert exc.value.code == "EVENT_PAYLOAD_HASH_MISMATCH"
        errors = tracker.list_errors()
        assert any(error["code"] == "EVENT_PAYLOAD_HASH_MISMATCH" for error in errors)
        for error in errors:
            assert "64" not in error["detail"] or "sequence" in error["detail"]

        # Reopening detects the same corruption and does not repair/deleting data.
        tracker.close()
        with pytest.raises(TrackerError) as reopen_exc:
            LocalTracker(tmp_path / "spool.sqlite3")
        assert reopen_exc.value.code == "EVENT_PAYLOAD_HASH_MISMATCH"

        raw = sqlite3.connect(tmp_path / "spool.sqlite3")
        try:
            codes = {row[0] for row in raw.execute("SELECT code FROM spool_errors").fetchall()}
            assert "EVENT_PAYLOAD_HASH_MISMATCH" in codes
            assert raw.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 2
        finally:
            raw.close()
    finally:
        tracker.close()


def test_spool_corruption_sequence_gap_and_physical_file_detected(tmp_path) -> None:
    tracker = make_local_tracker(tmp_path)
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        tracker.connection.execute("UPDATE events SET sequence_number = 1 WHERE run_id = ? AND sequence_number = 1", ("RUN-0001",))
        tracker.connection.execute(
            "INSERT INTO events(run_id, sequence_number, event_id, event_type, timestamp, payload_json, payload_hash, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "RUN-0001",
                4,
                str(uuid.uuid5(uuid.NAMESPACE_URL, "mia-test/corrupt-seq")),
                "params_logged",
                "2026-12-20T01:02:00Z",
                json.dumps({"batch_size": 8}),
                canonical_hash({"batch_size": 8}),
                "2026-12-20T01:02:00Z",
            ),
        )
        with pytest.raises(TrackerError) as exc:
            tracker.validate_integrity()
        assert exc.value.code == "EVENT_SEQUENCE_GAP"
    finally:
        tracker.close()

    garbage = tmp_path / "garbage.sqlite3"
    garbage.write_bytes(b"not a sqlite database" * 10)
    with pytest.raises(TrackerError) as corrupt_exc:
        LocalTracker(garbage)
    assert corrupt_exc.value.code == "SPOOL_CORRUPTED"
    sidecar = tmp_path / "errors.jsonl"
    if sidecar.exists():
        assert "SPOOL_CORRUPTED" in sidecar.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# Reopen / crash recovery (2.3)
# ---------------------------------------------------------------------------


def test_close_reopen_preserves_committed_events_and_continues_sequence(tmp_path) -> None:
    spool = tmp_path / "spool.sqlite3"
    tracker = LocalTracker(spool)
    tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
    tracker.log_params("RUN-0001", {"batch_size": 8}, timestamp="2026-12-20T01:01:00Z")
    tracker.log_metrics("RUN-0001", {"epoch": 1}, timestamp="2026-12-20T01:02:00Z")
    tracker.close()

    reopened = LocalTracker(spool)
    try:
        events = reopened.get_events("RUN-0001")
        assert len(events) == 3
        assert [event["sequence_number"] for event in events] == [1, 2, 3]
        next_event = reopened.end_run("RUN-0001", timestamp="2026-12-20T01:03:00Z")
        assert next_event["sequence_number"] == 4
        assert reopened.reopen().get_events("RUN-0001")[-1]["event_type"] == "run_finished"
    finally:
        reopened.close()


def test_crash_recovery_rolls_back_uncommitted_wal_transaction(tmp_path) -> None:
    spool = tmp_path / "spool.sqlite3"
    tracker = LocalTracker(spool)
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        tracker.log_params("RUN-0001", {"batch_size": 8}, timestamp="2026-12-20T01:01:00Z")

        # Simulate a crashed writer: stage a row in an uncommitted transaction
        # on another WAL connection, then close without COMMIT.
        crashed = sqlite3.connect(spool, isolation_level=None)
        crashed.execute("PRAGMA journal_mode=WAL")
        crashed.execute("PRAGMA synchronous=FULL")
        crashed.execute("BEGIN IMMEDIATE")
        crashed.execute(
            "INSERT INTO events(run_id, sequence_number, event_id, event_type, timestamp, payload_json, payload_hash, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "RUN-0001",
                3,
                str(uuid.uuid5(uuid.NAMESPACE_URL, "mia-test/uncommitted")),
                "params_logged",
                "2026-12-20T01:02:00Z",
                json.dumps({"batch_size": 16}),
                canonical_hash({"batch_size": 16}),
                "2026-12-20T01:02:00Z",
            ),
        )
        crashed.close()

        assert len(tracker.get_events("RUN-0001")) == 2
        next_event = tracker.log_metrics("RUN-0001", {"epoch": 1})
        assert next_event["sequence_number"] == 3
    finally:
        tracker.close()

    reopened = LocalTracker(spool)
    try:
        events = reopened.get_events("RUN-0001")
        assert [event["sequence_number"] for event in events] == [1, 2, 3]
        assert events[-1]["event_type"] == "metrics_logged"
        assert all(event["event_id"] != str(uuid.uuid5(uuid.NAMESPACE_URL, "mia-test/uncommitted")) for event in events)
    finally:
        reopened.close()


# ---------------------------------------------------------------------------
# Sync bookmarks and tracking_status (3.1)
# ---------------------------------------------------------------------------


def test_sync_bookmarks_are_idempotent_and_pending_events_only_unsynced(tmp_path) -> None:
    tracker = make_local_tracker(tmp_path)
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        tracker.log_params("RUN-0001", {"batch_size": 8}, timestamp="2026-12-20T01:01:00Z")
        tracker.log_metrics("RUN-0001", {"epoch": 1}, timestamp="2026-12-20T01:02:00Z")
        tracker.start_run("RUN-0002", timestamp="2026-12-20T01:03:00Z")

        pending = tracker.get_pending_events()
        assert len(pending) == 4
        assert [(e["run_id"], e["sequence_number"]) for e in pending] == [
            ("RUN-0001", 1),
            ("RUN-0001", 2),
            ("RUN-0001", 3),
            ("RUN-0002", 1),
        ]
        event_a, event_b = pending[0], pending[1]
        tracker.mark_synced(event_a["event_id"])
        remaining = tracker.get_pending_events()
        assert [event["event_id"] for event in remaining] == [e["event_id"] for e in pending[1:]]
        # Repeated mark_synced is idempotent.
        tracker.mark_synced([event_a["event_id"]])
        assert len(tracker.get_pending_events()) == 3
        assert tracker.get_synced_event_ids() == [event_a["event_id"]]
        assert len(tracker.get_pending_events("RUN-0001")) == 2
        assert len(tracker.get_pending_events("RUN-0002")) == 1

        tracker.mark_synced([event_b["event_id"], *[e["event_id"] for e in pending[2:]]])
        assert tracker.get_pending_events() == []
        assert sorted(tracker.get_synced_event_ids()) == sorted(e["event_id"] for e in pending)

        with pytest.raises(TrackerError) as exc:
            tracker.mark_synced("00000000-0000-5000-8000-000000000000")
        assert exc.value.code == "EVENT_NOT_FOUND"
    finally:
        tracker.close()


def test_tracking_status_helper_allows_only_valid_transitions(tmp_path) -> None:
    assert next_tracking_status("local_only", "pending") == "pending"
    assert next_tracking_status("pending", "synced") == "synced"
    assert next_tracking_status("pending", "failed") == "failed"
    assert next_tracking_status("failed", "pending") == "pending"

    tracker = make_local_tracker(tmp_path)
    try:
        assert tracker.tracking_status("local_only", "pending") == "pending"
        for current, target in [
            ("synced", "pending"),
            ("synced", "failed"),
            ("local_only", "synced"),
            ("failed", "synced"),
        ]:
            with pytest.raises(TrackerError) as exc:
                tracker.transition_tracking_status(current, target)
            assert exc.value.code == "TRACKING_STATUS_TRANSITION_INVALID"
    finally:
        tracker.close()


# ---------------------------------------------------------------------------
# LocalArtifactStager (3.2 / 3.3)
# ---------------------------------------------------------------------------


def make_workspace_and_stager(tmp_path, **stager_kwargs):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    staging_root = tmp_path / "staging"
    stager = LocalArtifactStager(staging_root, **stager_kwargs)
    return workspace, staging_root, stager


def test_stager_success_streams_hash_size_atomic_metadata_and_clean_temp(tmp_path) -> None:
    workspace, staging_root, stager = make_workspace_and_stager(tmp_path)
    content = b'{"balanced_accuracy": 0.82, "macro_f1": 0.81}\n'
    source = workspace / "outputs" / "metrics.json"
    source.parent.mkdir()
    source.write_bytes(content)

    result = stager.stage(
        "outputs/metrics.json",
        artifact_type="metrics",
        workspace_root=workspace,
    )
    assert result["artifact_id"].startswith("ART-")
    assert result["artifact_type"] == "metrics"
    assert result["filename"] == "metrics.json"
    assert result["sha256"] == hashlib.sha256(content).hexdigest()
    assert result["size_bytes"] == len(content)
    assert result["status"] == "staged"
    assert result["staging_status"] == "staged"
    assert result["relative_path"].endswith("/metrics.json")
    staged_path = Path(result["staged_path"])
    assert staged_path.read_bytes() == content
    assert staged_path.parent == staging_root / result["staging_id"]
    metadata_path = Path(result["metadata_path"])
    assert metadata_path.is_file()
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    assert metadata["sha256"] == result["sha256"]
    assert metadata["status"] == "staged"
    assert metadata["staging_status"] == "staged"
    assert "available" not in json.dumps(metadata).lower()
    assert not list(staging_root.rglob(".tmp-*"))
    assert stat.S_IMODE(staged_path.parent.stat().st_mode) & 0o077 == 0


def test_stager_rejects_path_traversal_absolute_backslash_and_symlink_escape(tmp_path) -> None:
    workspace, staging_root, stager = make_workspace_and_stager(tmp_path)
    (workspace / "metrics.json").write_text('{"ok": true}', encoding="utf-8")
    outside = tmp_path / "outside.json"
    outside.write_text('{"secret": true}', encoding="utf-8")
    link = workspace / "escape.json"
    link.symlink_to(outside)

    for bad_source, code in [
        ("../evil.json", "UNSAFE_PATH"),
        (str(tmp_path / "evil.json"), "UNSAFE_PATH"),
        ("..\\evil.json", "UNSAFE_PATH"),
        ("a/../../evil.json", "UNSAFE_PATH"),
        ("escape.json", "UNSAFE_PATH"),
        ("link.json", None),
    ]:
        if code is None:
            continue
        with pytest.raises(TrackerError) as exc:
            stager.stage(bad_source, artifact_type="metrics", workspace_root=workspace)
        assert exc.value.code in {code, "ARTIFACT_PATH_DENIED"}

    # Calling the symlink by its real name with a relative path still escapes.
    symlink_named = workspace / "metrics-link.json"
    symlink_named.symlink_to(outside)
    with pytest.raises(TrackerError) as sym_exc:
        stager.stage("metrics-link.json", artifact_type="metrics", workspace_root=workspace)
    assert sym_exc.value.code in {"UNSAFE_PATH", "ARTIFACT_PATH_DENIED"}
    assert list(staging_root.iterdir()) == []
    assert outside.exists()


def test_stager_rejects_raw_edf_dicom_unknown_type_and_bad_filename(tmp_path) -> None:
    workspace, staging_root, stager = make_workspace_and_stager(tmp_path)
    (workspace / "raw.edf").write_bytes(b"EDF")
    (workspace / "raw.dcm").write_bytes(b"DICM")
    (workspace / "metrics.json").write_text('{"ok": true}', encoding="utf-8")

    with pytest.raises(TrackerError) as edf_exc:
        stager.stage("raw.edf", artifact_type="metrics", workspace_root=workspace)
    assert edf_exc.value.code == "ARTIFACT_EXTENSION_NOT_ALLOWED"
    with pytest.raises(TrackerError) as dcm_exc:
        stager.stage("raw.dcm", artifact_type="metrics", workspace_root=workspace)
    assert dcm_exc.value.code == "ARTIFACT_EXTENSION_NOT_ALLOWED"
    with pytest.raises(TrackerError) as type_exc:
        stager.stage("metrics.json", artifact_type="raw_eeg", workspace_root=workspace)
    assert type_exc.value.code == "ARTIFACT_TYPE_NOT_ALLOWED"
    with pytest.raises(TrackerError) as name_exc:
        stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace, filename="../evil.json")
    assert name_exc.value.code in {"ARTIFACT_PATH_DENIED", "UNSAFE_PATH"}
    assert list(staging_root.iterdir()) == []


def test_stager_checkpoint_privacy_and_access_policy_gate(tmp_path) -> None:
    workspace, staging_root, stager = make_workspace_and_stager(tmp_path)
    (workspace / "fold-0.pt").write_bytes(b"weights")

    with pytest.raises(TrackerError) as privacy_exc:
        stager.stage(
            "fold-0.pt",
            artifact_type="checkpoint",
            workspace_root=workspace,
            privacy_class="internal",
            access_policy="restricted_governance",
        )
    assert privacy_exc.value.code == "ARTIFACT_PRIVACY_POLICY_VIOLATION"
    with pytest.raises(TrackerError) as access_exc:
        stager.stage(
            "fold-0.pt",
            artifact_type="checkpoint",
            workspace_root=workspace,
            privacy_class="restricted",
            access_policy="project_reviewers",
        )
    assert access_exc.value.code in {"ARTIFACT_ACCESS_POLICY_VIOLATION", "ARTIFACT_PRIVACY_POLICY_VIOLATION"}
    assert list(staging_root.iterdir()) == []

    ok = stager.stage("fold-0.pt", artifact_type="checkpoint", workspace_root=workspace)
    assert ok["privacy_class"] == "restricted"
    assert ok["access_policy"] == "restricted_governance"
    assert ok["status"] == "staged"
    assert stat.S_IMODE(Path(ok["staged_path"]).stat().st_mode) & 0o077 == 0


def test_stager_size_capacity_and_write_failure_cleanup_preserves_existing(tmp_path, monkeypatch) -> None:
    workspace, staging_root, stager = make_workspace_and_stager(tmp_path, max_size_bytes=64)
    (workspace / "metrics.json").write_text('{"ok": true}', encoding="utf-8")
    (workspace / "big.json").write_text("x" * 200, encoding="utf-8")

    first = stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace)
    first_path = Path(first["staged_path"])
    first_bytes = first_path.read_bytes()

    with pytest.raises(TrackerError) as large_exc:
        stager.stage("big.json", artifact_type="metrics", workspace_root=workspace)
    assert large_exc.value.code == "ARTIFACT_TOO_LARGE"

    # Injected capacity check failure.
    free_bytes = {"value": 0}
    capacity_stager = LocalArtifactStager(staging_root, capacity_probe=lambda: free_bytes["value"])
    with pytest.raises(TrackerError) as cap_exc:
        capacity_stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace)
    assert cap_exc.value.code == "SPOOL_CAPACITY_EXCEEDED"
    assert not list(staging_root.rglob(".tmp-*"))

    # Mid-write fsync failure cleans the temp file and writes non-PHI error metadata.
    real_fsync = staging_module.os.fsync
    calls = {"count": 0}

    def flaky_fsync(fd):
        calls["count"] += 1
        if calls["count"] == 1:
            raise OSError(5, "injected write failure")
        return real_fsync(fd)

    monkeypatch.setattr(staging_module.os, "fsync", flaky_fsync)
    before_dirs = set(staging_root.iterdir())
    with pytest.raises(TrackerError) as write_exc:
        stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace)
    assert write_exc.value.code == "SPOOL_WRITE_FAILED"
    new_dirs = set(staging_root.iterdir()) - before_dirs
    assert len(new_dirs) == 1
    failed_dir = new_dirs.pop()
    assert not (failed_dir / "metrics.json").exists()
    assert not list(failed_dir.glob(".tmp-*"))
    error_meta = json.loads((failed_dir / "error.json").read_text(encoding="utf-8"))
    assert error_meta["code"] == "SPOOL_WRITE_FAILED"
    assert error_meta["status"] == "staging_failed"
    assert first_path.exists() and first_path.read_bytes() == first_bytes


def test_stager_atomic_rename_failure_cleans_temp_and_keeps_existing(tmp_path, monkeypatch) -> None:
    workspace, staging_root, stager = make_workspace_and_stager(tmp_path)
    (workspace / "metrics.json").write_text('{"ok": true}', encoding="utf-8")
    first = stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace)
    first_path = Path(first["staged_path"])
    first_bytes = first_path.read_bytes()

    real_replace = staging_module.os.replace
    calls = {"count": 0}

    def flaky_replace(src, dst):
        calls["count"] += 1
        if calls["count"] == 1:
            raise OSError(5, "injected rename failure")
        return real_replace(src, dst)

    monkeypatch.setattr(staging_module.os, "replace", flaky_replace)
    before_dirs = set(staging_root.iterdir())
    with pytest.raises(TrackerError) as exc:
        stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace)
    assert exc.value.code == "SPOOL_WRITE_FAILED"
    new_dirs = set(staging_root.iterdir()) - before_dirs
    assert len(new_dirs) == 1
    failed_dir = new_dirs.pop()
    assert not (failed_dir / "metrics.json").exists()
    assert not list(failed_dir.glob(".tmp-*"))
    assert json.loads((failed_dir / "error.json").read_text(encoding="utf-8"))["code"] == "SPOOL_WRITE_FAILED"
    assert first_path.exists() and first_path.read_bytes() == first_bytes


def test_staging_event_records_artifact_staged_with_whitelist_payload_and_no_formal_record(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    content = b'{"accuracy": 0.9}'
    (workspace / "metrics.json").write_bytes(content)
    tracker = LocalTracker(tmp_path / "spool.sqlite3")
    try:
        tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
        stager = LocalArtifactStager(
            tmp_path / "staging",
            tracker=tracker,
            artifact_id_factory=lambda: "ART-0042",
            clock=lambda: "2026-12-20T01:05:00Z",
        )
        result = stager.stage(
            "metrics.json",
            artifact_type="metrics",
            workspace_root=workspace,
            run_id="RUN-0001",
        )
        events = tracker.get_events("RUN-0001")
        assert [event["event_type"] for event in events] == ["run_started", "artifact_staged"]
        staged_event = events[-1]
        assert staged_event["sequence_number"] == 2
        assert staged_event["payload"] == {
            "artifact_id": "ART-0042",
            "artifact_type": "metrics",
            "size_bytes": len(content),
        }
        assert staged_event["payload_hash"] == canonical_hash(staged_event["payload"])
        validate_definition("trackerEvent", staged_event)
        domain.validate_tracker_event(staged_event)

        metadata = json.loads(Path(result["metadata_path"]).read_text(encoding="utf-8"))
        assert metadata["status"] == "staged"
        assert metadata["staging_status"] == "staged"
        assert metadata["record_kind"] == "staged_artifact"
        serialized = json.dumps(metadata).lower()
        assert "artifactrecord" not in serialized.replace("_", "")
        assert "available" not in serialized
        assert not hasattr(tracker, "register_artifact")
        assert not hasattr(tracker, "create_artifact_record")
    finally:
        tracker.close()


def test_staging_event_failure_cleans_staged_artifact_and_records_error(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "metrics.json").write_text('{"ok": true}', encoding="utf-8")
    tracker = LocalTracker(tmp_path / "spool.sqlite3")
    stager = LocalArtifactStager(tmp_path / "staging", tracker=tracker)
    tracker.close()
    with pytest.raises(TrackerError) as exc:
        stager.stage(
            "metrics.json",
            artifact_type="metrics",
            workspace_root=workspace,
            run_id="RUN-0001",
        )
    assert exc.value.code == "SPOOL_CLOSED"
    staging_root = tmp_path / "staging"
    dirs = [path for path in staging_root.iterdir() if path.is_dir()]
    assert len(dirs) == 1
    assert not (dirs[0] / "metrics.json").exists()
    assert not (dirs[0] / "metadata.json").exists()
    assert json.loads((dirs[0] / "error.json").read_text(encoding="utf-8"))["code"] == "SPOOL_CLOSED"
