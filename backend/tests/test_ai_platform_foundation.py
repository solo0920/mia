from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from backend.ai_platform import domain
from backend.ai_platform.canonical import canonical_hash, record_hash, sha256_text
from backend.ai_platform.paper_exercise import (
    DEFAULT_SOURCE_ROOT,
    build_exercise,
    check_field_usage_coverage,
    load_record_bundle,
    validate_committed_exercise,
)
from backend.ai_platform.schema_validator import (
    ContractError,
    definition_names,
    get_schema,
    validate_definition,
)


@pytest.fixture()
def records():
    return validate_committed_exercise()


def rehash(record: dict, field: str) -> dict:
    record[field] = record_hash(record, field)
    return record


def test_committed_paper_exercise_validates_and_all_schema_fields_are_used(records) -> None:
    assert set(records) >= {
        "dataset-snapshot.json",
        "execution-manifest.json",
        "training-job.json",
        "training-run-aborted.json",
        "training-run-completed.json",
        "artifact-records.json",
        "evaluation-manifest.json",
        "evaluation-report.json",
        "test-evaluation-usage.json",
        "model-version.json",
    }
    counts = check_field_usage_coverage()
    schema = get_schema()
    assert set(counts) == set(definition_names()) == set(schema["$defs"])
    assert sum(counts.values()) > 200
    assert len(records["artifact-records.json"]) == 4
    assert records["training-job.json"]["attempt_count"] == 2
    assert records["training-run-aborted.json"]["status"] == "aborted"
    assert records["training-run-completed.json"]["status"] == "completed"
    assert records["model-version.json"]["status"] == "candidate"
    # Every schema definition needs writer/reader metadata for the field usage table.
    for definition, definition_schema in schema["$defs"].items():
        assert definition_schema.get("x-writer"), definition
        assert definition_schema.get("x-reader"), definition


def test_canonical_json_and_schema_validator_basics() -> None:
    assert canonical_hash({"b": 1, "a": [2, 3]}) == canonical_hash({"a": [2, 3], "b": 1})
    with pytest.raises(ValueError):
        canonical_hash({"bad": float("nan")})
    with pytest.raises(ContractError) as exc:
        validate_definition("trainingRun", {"schema_version": 1})
    assert exc.value.code == "SCHEMA_VALIDATION"
    with pytest.raises(ContractError) as unknown:
        validate_definition("noSuchDefinition", {})
    assert unknown.value.code == "SCHEMA_DEFINITION_UNKNOWN"
    # schema_version is explicit; incompatible changes need a new schema version, not reinterpretation.
    future = {"schema_version": 2}
    with pytest.raises(ContractError):
        validate_definition("modelVersion", future)


def test_snapshot_immutability_split_leakage_and_source_hashes(records) -> None:
    snapshot = records["dataset-snapshot.json"]
    domain.validate_dataset_snapshot(snapshot)
    # Any tampering with immutable content without a new hash/version is rejected.
    tampered = copy.deepcopy(snapshot)
    tampered["cohort_definition"]["exclusion_rule"] = "changed"
    with pytest.raises(ContractError) as exc:
        domain.validate_dataset_snapshot(tampered)
    assert exc.value.code == "SNAPSHOT_HASH_MISMATCH"

    # Same subject in train and test is rejected even if hashes are recomputed.
    leaked = copy.deepcopy(snapshot)
    leaked["split_manifest"]["test"].append(leaked["split_manifest"]["train"][0])
    leaked["split_manifest_hash"] = canonical_hash(leaked["split_manifest"])
    rehash(leaked, "snapshot_manifest_hash")
    with pytest.raises(ContractError) as leakage:
        domain.validate_dataset_snapshot(leaked)
    assert leakage.value.code == "SUBJECT_SPLIT_LEAKAGE"

    # updated_at must stay equal to created_at for immutable records.
    changed_time = copy.deepcopy(snapshot)
    changed_time["updated_at"] = "2026-12-20T01:00:01Z"
    rehash(changed_time, "snapshot_manifest_hash")
    with pytest.raises(ContractError) as immutable:
        domain.validate_dataset_snapshot(changed_time)
    assert immutable.value.code == "IMMUTABLE_RECORD_MODIFIED"

    # Full file hash verification against source metadata catches replacement.
    files = {item["source_path"]: {"size_bytes": item["size_bytes"], "sha256": item["sha256"]} for item in snapshot["file_manifest"]}
    domain.validate_snapshot_file_hashes(snapshot, files)
    first = snapshot["file_manifest"][0]["source_path"]
    files[first] = {"size_bytes": files[first]["size_bytes"], "sha256": "0" * 64}
    with pytest.raises(ContractError) as mismatch:
        domain.validate_snapshot_file_hashes(snapshot, files)
    assert mismatch.value.code == "SNAPSHOT_FILE_HASH_MISMATCH"


def test_snapshot_lifecycle_and_governance_eligibility_are_separate(records) -> None:
    snapshot = records["dataset-snapshot.json"]
    status = records["dataset-snapshot-status.json"]
    manifest = records["execution-manifest.json"]
    label_spec = records["label-spec.json"]
    preprocessing_spec = records["preprocessing-spec.json"]
    original_hash = snapshot["snapshot_manifest_hash"]
    revoked = copy.deepcopy(status)
    revoked["governance_eligibility"] = "revoked"
    revoked["reason"] = "paper exercise: approval revoked"
    revoked["updated_at"] = "2026-12-20T01:05:00Z"
    domain.validate_dataset_snapshot_status(revoked, snapshot)
    assert snapshot["snapshot_manifest_hash"] == original_hash
    with pytest.raises(ContractError) as exc:
        domain.validate_execution_manifest(manifest, snapshot, revoked, label_spec, preprocessing_spec)
    assert exc.value.code == "GOVERNANCE_ELIGIBILITY_DENIED"
    superseded = copy.deepcopy(status)
    superseded["lifecycle_status"] = "superseded"
    with pytest.raises(ContractError) as exc2:
        domain.validate_snapshot_for_execution(snapshot, superseded)
    assert exc2.value.code == "SNAPSHOT_SUPERSEDED"


def test_label_spec_run_conditioned_mapping_reject_conflicts_and_yaml_hash(records) -> None:
    spec = records["label-spec.json"]
    domain.validate_label_spec(spec)
    assert domain.apply_label_spec(spec, "04", "T1") == "imagine_left_fist"
    assert domain.apply_label_spec(spec, "04", "T2") == "imagine_right_fist"
    assert domain.apply_label_spec(spec, "06", "T1") == "imagine_both_fists"
    assert domain.apply_label_spec(spec, "06", "T2") == "imagine_both_feet"
    assert domain.apply_label_spec(spec, "08", "T0") == "rest"
    with pytest.raises(ContractError) as exc:
        domain.apply_label_spec(spec, "03", "T1")
    assert exc.value.code == "UNMAPPED_ANNOTATION"

    conflict = copy.deepcopy(spec)
    conflict["rules"].append(
        {"rule_id": "R06", "run_numbers": ["04"], "annotation_code": "T1", "label": "imagine_both_feet"}
    )
    with pytest.raises(ContractError) as conflict_exc:
        domain.validate_label_spec(conflict)
    assert conflict_exc.value.code == "LABEL_RULE_CONFLICT"

    # YAML and JSON representations produce the same canonical hash after parsing.
    yaml_text = """
schema_version: 1
spec_id: LABEL-EEGMMIDB-MI-1
task_name: motor_imagery_run_conditioned
task_labels:
  - imagine_left_fist
  - imagine_right_fist
  - imagine_both_fists
  - imagine_both_feet
unmapped_policy: reject
rules:
  - rule_id: R01
    run_numbers: ["04", "08", "12"]
    annotation_code: T1
    label: imagine_left_fist
  - rule_id: R02
    run_numbers: ["04", "08", "12"]
    annotation_code: T2
    label: imagine_right_fist
  - rule_id: R03
    run_numbers: ["06", "10", "14"]
    annotation_code: T1
    label: imagine_both_fists
  - rule_id: R04
    run_numbers: ["06", "10", "14"]
    annotation_code: T2
    label: imagine_both_feet
  - rule_id: R05
    run_numbers: ["04", "06", "08", "10", "12", "14"]
    annotation_code: T0
    label: rest
"""
    parsed = domain.parse_declarative_spec(yaml_text)
    assert canonical_hash(parsed) == canonical_hash(spec)


def test_preprocessing_spec_semantics_and_environment_version_lock(records) -> None:
    spec = records["preprocessing-spec.json"]
    manifest = records["execution-manifest.json"]
    domain.validate_preprocessing_spec(spec)
    domain.validate_preprocessing_spec_against_environment(spec, manifest["environment"])

    old_version = copy.deepcopy(spec)
    old_version["operators"][0]["implementation_version"] = "1.13.1"
    with pytest.raises(ContractError) as exc:
        domain.validate_preprocessing_spec_against_environment(old_version, manifest["environment"])
    assert exc.value.code == "ENVIRONMENT_SPEC_MISMATCH"

    bad_scope = copy.deepcopy(spec)
    bad_scope["operators"][3]["apply_to"] = ["train", "validation"]
    with pytest.raises(ContractError) as scope_exc:
        domain.validate_preprocessing_spec(bad_scope)
    assert scope_exc.value.code == "NORMALIZATION_APPLY_INVALID"

    missing_padding = copy.deepcopy(spec)
    del missing_padding["operators"][0]["padding"]
    with pytest.raises(ContractError) as missing_exc:
        domain.validate_preprocessing_spec(missing_padding)
    assert missing_exc.value.code == "PREPROCESSING_OPERATOR_INVALID"

    # Immutable manifest hash check catches a drift after approval.
    changed = copy.deepcopy(manifest)
    changed["timeout_policy"]["timeout_seconds"] = 601
    with pytest.raises(ContractError) as hash_exc:
        domain.validate_execution_manifest(
            changed, records["dataset-snapshot.json"], records["dataset-snapshot-status.json"], records["label-spec.json"], spec
        )
    assert hash_exc.value.code == "MANIFEST_HASH_MISMATCH"


def test_training_projection_excludes_test_and_access_contract_rejects(records) -> None:
    snapshot = records["dataset-snapshot.json"]
    manifest = records["execution-manifest.json"]
    projection = records["training-worker-projection.json"]
    domain.validate_training_worker_projection(projection, manifest, snapshot)

    serialized = json.dumps(projection, ensure_ascii=False, sort_keys=True)
    test_subjects = set(snapshot["split_manifest"]["test"])
    assert len(projection["files"]) == 48
    assert len(projection["train_subject_ids"]) == 6
    assert len(projection["validation_subject_ids"]) == 2
    for item in snapshot["file_manifest"]:
        if item["subject_id"] in test_subjects:
            assert item["path"] not in serialized
            assert item["sha256"] not in serialized
            assert item["subject_id"] not in serialized
    for item in snapshot["file_manifest"]:
        assert item["source_path"] not in serialized

    allowed = projection["files"][0]["path"]
    domain.validate_training_access(projection, snapshot, allowed)
    test_file = next(item for item in snapshot["file_manifest"] if item["subject_id"] in test_subjects)
    source_path = next(item for item in snapshot["file_manifest"] if item["subject_id"] not in test_subjects)["source_path"]
    for denied in [test_file["path"], test_file["source_path"], source_path, "../" + allowed, "/etc/passwd", ""]:
        with pytest.raises(ContractError) as exc:
            domain.validate_training_access(projection, snapshot, denied)
        assert exc.value.code == "TRAINING_ACCESS_DENIED"

    leaked = copy.deepcopy(projection)
    leaked["files"].append(
        {
            "path": test_file["path"],
            "subject_id": test_file["subject_id"],
            "size_bytes": test_file["size_bytes"],
            "sha256": test_file["sha256"],
        }
    )
    rehash(leaked, "projection_hash")
    with pytest.raises(ContractError) as leak_exc:
        domain.validate_training_worker_projection(leaked, manifest, snapshot)
    assert leak_exc.value.code == "PROJECTION_FILES_MISMATCH"


def test_job_and_run_state_machines_keep_failed_runs(records) -> None:
    job = records["training-job.json"]
    run_aborted = records["training-run-aborted.json"]
    run_completed = records["training-run-completed.json"]
    domain.validate_training_job(job)
    domain.validate_training_run(run_aborted)
    domain.validate_training_run(run_completed)
    assert job["run_ids"] == ["RUN-0001", "RUN-0002"]
    assert run_aborted["finished_at"] == "2026-12-20T01:35:00Z"
    assert run_completed["attempt"] == 2

    queued = {
        "schema_version": 1,
        "job_id": "JOB-0002",
        "execution_manifest_id": "EM-0001",
        "dataset_snapshot_id": "SNAP-0001",
        "state": "queued",
        "attempt_count": 0,
        "run_ids": [],
        "created_at": "2026-12-20T03:00:00Z",
        "updated_at": "2026-12-20T03:00:00Z",
    }
    with pytest.raises(ContractError) as exc:
        domain.apply_job_transition(queued, "succeeded", updated_at="2026-12-20T03:01:00Z")
    assert exc.value.code == "JOB_STATE_TRANSITION_INVALID"
    with pytest.raises(ContractError) as run_exc:
        domain.apply_run_transition(run_completed, "running", updated_at="2026-12-20T03:02:00Z")
    assert run_exc.value.code == "RUN_STATE_TRANSITION_INVALID"

    running = domain.apply_job_transition(queued, "leased", updated_at="2026-12-20T03:01:00Z", run_id="RUN-0003")
    assert running["attempt_count"] == 1
    with pytest.raises(ContractError) as tracking_exc:
        domain.validate_tracking_status_transition("synced", "pending")
    assert tracking_exc.value.code == "TRACKING_STATUS_TRANSITION_INVALID"
    domain.validate_tracking_status_transition("local_only", "pending")
    domain.validate_tracking_status_transition("pending", "synced")


def test_worker_lease_heartbeat_and_fencing_rejects_stale_generations(records) -> None:
    lease2_released = records["worker-lease-released.json"]
    active = copy.deepcopy(lease2_released)
    active["state"] = "active"
    active["updated_at"] = active["created_at"]
    domain.validate_worker_lease(active)
    current = domain.heartbeat_contract(active, "x570-gpu-01", 2, "2026-12-20T01:40:00Z")
    assert current["accepted"] is True
    assert current["server_time"] == "2026-12-20T01:40:00Z"
    stale = domain.heartbeat_contract(active, "x570-gpu-01", 1, "2026-12-20T01:40:00Z")
    assert stale["accepted"] is False
    expired = domain.heartbeat_contract(active, "x570-gpu-01", 2, "2026-12-20T02:38:00Z")
    assert expired["accepted"] is False
    with pytest.raises(ContractError) as exc:
        domain.validate_active_fencing(
            active,
            lease_id="LEASE-0002",
            fencing_token=1,
            worker_id="x570-gpu-01",
            server_time="2026-12-20T01:40:00Z",
            context="test",
        )
    assert exc.value.code == "FENCING_TOKEN_REJECTED"
    # Lease uses MIA server time, not a Worker-supplied clock.
    with pytest.raises(ContractError) as expired_exc:
        domain.validate_active_fencing(
            active,
            lease_id="LEASE-0002",
            fencing_token=2,
            worker_id="x570-gpu-01",
            server_time="2026-12-20T02:38:00Z",
            context="test",
        )
    assert expired_exc.value.code == "LEASE_EXPIRED"


def test_artifact_upload_double_fencing_staging_orphan_and_phi_gate(records) -> None:
    manifest = records["execution-manifest.json"]
    run_running = copy.deepcopy(records["training-run-completed.json"])
    run_running["status"] = "running"
    run_running["finished_at"] = None
    run_running["exit_reason"] = "PENDING"
    run_running["updated_at"] = run_running["started_at"]
    lease_active = copy.deepcopy(records["worker-lease-released.json"])
    lease_active["state"] = "active"
    lease_active["updated_at"] = lease_active["created_at"]

    auth = domain.authorize_artifact_upload(
        manifest,
        run_running,
        lease_active,
        upload_id="UPL-0099",
        worker_id="x570-gpu-01",
        fencing_token=2,
        artifact_type="metrics",
        filename="metrics.json",
        server_time="2026-12-20T01:45:00Z",
        expires_at="2026-12-20T01:55:00Z",
    )
    request = {
        "schema_version": 1,
        "upload_id": "UPL-0099",
        "job_id": "JOB-0001",
        "run_id": "RUN-0002",
        "worker_id": "x570-gpu-01",
        "lease_id": "LEASE-0002",
        "fencing_token": 2,
        "sha256": sha256_text("paper metrics"),
        "size_bytes": 14,
    }
    pending = domain.begin_artifact_registration(
        auth,
        request,
        manifest,
        run_running,
        lease_active,
        artifact_id="ART-0099",
        created_at="2026-12-20T01:46:00Z",
        retention_policy="retain_research_record",
    )
    assert pending["status"] == "pending_staging"
    available = domain.complete_artifact_registration(
        pending,
        lease=lease_active,
        current_fencing_token=2,
        server_time="2026-12-20T01:46:30Z",
        atomic_rename_completed=True,
    )
    assert available["status"] == "available"

    # Failure after staging remains recoverable and cannot become available.
    orphan = domain.complete_artifact_registration(
        pending,
        lease=lease_active,
        current_fencing_token=2,
        server_time="2026-12-20T01:46:30Z",
        atomic_rename_completed=False,
    )
    assert orphan["status"] == "orphaned"

    # A new worker generation (token 3) takes over; token 2 cannot finalize.
    lease3 = copy.deepcopy(lease_active)
    lease3["lease_id"] = "LEASE-0003"
    lease3["fencing_token"] = 3
    with pytest.raises(ContractError) as stale:
        domain.complete_artifact_registration(
            pending,
            lease=lease3,
            current_fencing_token=3,
            server_time="2026-12-20T01:47:00Z",
            atomic_rename_completed=True,
        )
    assert stale.value.code in {"FENCING_TOKEN_REJECTED", "LEASE_MISMATCH"}
    assert pending["status"] == "pending_staging"
    domain.validate_artifact_status_transition("available", "quarantined")
    with pytest.raises(ContractError) as transition_exc:
        domain.validate_artifact_status_transition("available", "pending_staging")
    assert transition_exc.value.code == "ARTIFACT_STATUS_TRANSITION_INVALID"

    # Artifact gate: path traversal, raw clinical files, unsupported types and size.
    with pytest.raises(ContractError) as path_exc:
        domain.authorize_artifact_upload(
            manifest, run_running, lease_active, upload_id="UPL-0100", worker_id="x570-gpu-01", fencing_token=2,
            artifact_type="metrics", filename="../metrics.json", server_time="2026-12-20T01:45:00Z", expires_at="2026-12-20T01:55:00Z",
        )
    assert path_exc.value.code == "INVALID_ARTIFACT_FILENAME"
    with pytest.raises(ContractError) as ext_exc:
        domain.authorize_artifact_upload(
            manifest, run_running, lease_active, upload_id="UPL-0101", worker_id="x570-gpu-01", fencing_token=2,
            artifact_type="metrics", filename="raw.edf", server_time="2026-12-20T01:45:00Z", expires_at="2026-12-20T01:55:00Z",
        )
    assert ext_exc.value.code == "ARTIFACT_EXTENSION_NOT_ALLOWED"
    with pytest.raises(ContractError) as type_exc:
        domain.authorize_artifact_upload(
            manifest, run_running, lease_active, upload_id="UPL-0102", worker_id="x570-gpu-01", fencing_token=2,
            artifact_type="plot", filename="plot.png", server_time="2026-12-20T01:45:00Z", expires_at="2026-12-20T01:55:00Z",
        )
    assert type_exc.value.code == "ARTIFACT_TYPE_NOT_ALLOWED"
    with pytest.raises(ContractError) as privacy_exc:
        domain.validate_artifact_privacy_gate("checkpoint", "fold-0.pt", 10, privacy_class="internal", access_policy="project_reviewers")
    assert privacy_exc.value.code == "ARTIFACT_PRIVACY_POLICY_VIOLATION"
    records_checkpoint = next(item for item in records["artifact-records.json"] if item["artifact_type"] == "checkpoint")
    bad_privacy = copy.deepcopy(records_checkpoint)
    bad_privacy["privacy_class"] = "internal"
    with pytest.raises(ContractError) as record_privacy:
        domain.validate_artifact_record(bad_privacy)
    assert record_privacy.value.code == "ARTIFACT_PRIVACY_POLICY_VIOLATION"


def test_tracker_event_spool_idempotency_crash_and_telemetry_phi_gate(records) -> None:
    events = records["tracker-events.json"]
    domain.validate_event_sequence(events)
    appended = domain.append_event_contract(events[:2], events[2])
    assert len(appended) == 3
    idempotent = domain.append_event_contract(appended, events[2])
    assert len(idempotent) == 3
    with pytest.raises(ContractError) as gap_exc:
        domain.append_event_contract(events[:2], events[4])
    assert gap_exc.value.code == "EVENT_SEQUENCE_GAP"
    assert len(domain.plan_event_sync(events, set())) == len(events)
    synced_ids = {events[0]["event_id"], events[1]["event_id"]}
    assert len(domain.plan_event_sync(events, synced_ids)) == len(events) - 2
    assert domain.plan_event_sync(events, {item["event_id"] for item in events}) == []
    with pytest.raises(ContractError) as cap_exc:
        domain.check_spool_capacity(10, 11)
    assert cap_exc.value.code == "SPOOL_CAPACITY_EXCEEDED"

    tampered = copy.deepcopy(events)
    tampered[1]["payload"]["batch_size"] = 64
    with pytest.raises(ContractError) as hash_exc:
        domain.validate_event_sequence(tampered)
    assert hash_exc.value.code == "EVENT_PAYLOAD_HASH_MISMATCH"
    sequence_gap = copy.deepcopy(events)
    sequence_gap[2]["sequence_number"] = 4
    with pytest.raises(ContractError) as seq_exc:
        domain.validate_event_sequence(sequence_gap)
    assert seq_exc.value.code == "EVENT_SEQUENCE_GAP"

    allowed = domain.sanitize_telemetry("params_logged", {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42})
    assert allowed["seed"] == 42
    tags = domain.sanitize_telemetry(
        "tags_logged",
        {"dataset_snapshot_id": "SNAP-0001", "execution_manifest_id": "EM-0001", "model_name": "EEGNet"},
    )
    assert tags["model_name"] == "EEGNet"
    with pytest.raises(ContractError) as tags_exc:
        domain.sanitize_telemetry("tags_logged", {"notes": "free text"})
    assert tags_exc.value.code == "PHI_GATE_REJECTED"
    secret_value = "alice@example.com"
    for event_type, payload, code in [
        ("params_logged", {"notes": "free text"}, "PHI_GATE_REJECTED"),
        ("params_logged", {"patient_id": "P-001"}, "PHI_GATE_REJECTED"),
        ("run_finished", {"status": secret_value}, "PHI_GATE_REJECTED"),
        ("params_logged", {"not_allowed": 1}, "PHI_GATE_REJECTED"),
        ("run_finished", {"status": "1234567"}, "PHI_GATE_REJECTED"),
    ]:
        with pytest.raises(ContractError) as exc:
            domain.sanitize_telemetry(event_type, payload)
        assert exc.value.code == code
        assert secret_value not in str(exc.value)


def test_audit_hash_chain_is_tamper_evident(records) -> None:
    chain = records["audit-chain.json"]
    domain.validate_audit_chain(chain)
    extended = domain.append_audit_entry(
        chain,
        timestamp="2026-12-20T02:31:00Z",
        actor="mia-control-plane",
        event_type="test_event",
        subject_ref="MVER-0001",
        payload={"ok": True},
    )
    assert len(extended) == len(chain) + 1
    domain.validate_audit_chain(extended)

    tampered_payload = copy.deepcopy(chain)
    tampered_payload[2]["payload"]["execution_manifest_hash"] = "0" * 64
    with pytest.raises(ContractError) as exc:
        domain.validate_audit_chain(tampered_payload)
    assert exc.value.code == "AUDIT_HASH_MISMATCH"

    tampered_prev = copy.deepcopy(chain)
    tampered_prev[3]["prev_hash"] = "1" * 64
    with pytest.raises(ContractError) as prev_exc:
        domain.validate_audit_chain(tampered_prev)
    assert prev_exc.value.code in {"AUDIT_HASH_MISMATCH", "AUDIT_PREV_HASH_MISMATCH"}


def test_evaluation_authority_environment_tolerance_and_contamination(records) -> None:
    report = records["evaluation-report.json"]
    manifest = records["evaluation-manifest.json"]
    snapshot = records["dataset-snapshot.json"]
    status = records["dataset-snapshot-status.json"]
    label_spec = records["label-spec.json"]
    preprocessing_spec = records["preprocessing-spec.json"]
    template = records["model-template-approval.json"]
    training_manifest = records["execution-manifest.json"]
    package = records["model-package-manifest.json"]

    def check(candidate: dict, *, training=training_manifest, model_package=package, eval_manifest=manifest, snap=snapshot, stat=status):
        rehash(candidate, "evaluation_report_hash")
        return domain.validate_evaluation_report(
            candidate,
            evaluation_manifest=eval_manifest,
            snapshot=snap,
            status=stat,
            label_spec=label_spec,
            preprocessing_spec=preprocessing_spec,
            template_approval=template,
            training_manifest=training,
            model_package=model_package,
        )

    check(copy.deepcopy(report))

    warning = copy.deepcopy(report)
    warning["training_self_report_status"] = "reproducibility_warning"
    warning["status"] = "reproducibility_warning"
    check(warning)

    inconsistent = copy.deepcopy(report)
    inconsistent["training_self_report_status"] = "reproducibility_warning"
    with pytest.raises(ContractError) as status_exc:
        check(inconsistent)
    assert status_exc.value.code == "EVALUATION_STATUS_INCONSISTENT"

    label_mismatch = copy.deepcopy(report)
    label_mismatch["label_exact_match"] = False
    label_mismatch["status"] = "reproducibility_warning"
    check(label_mismatch)

    # Environment mismatch must be explicit, not silently accepted as complete.
    other_training_env = copy.deepcopy(training_manifest)
    other_training_env["environment"]["gpu_model"] = "different GPU"
    with pytest.raises(ContractError) as env_exc:
        check(copy.deepcopy(report), training=other_training_env)
    assert env_exc.value.code == "ENVIRONMENT_MISMATCH"
    mismatched = copy.deepcopy(report)
    mismatched["environment_match"] = False
    mismatched["status"] = "environment_mismatch"
    check(mismatched, training=other_training_env)

    tampered_tolerance = copy.deepcopy(report)
    tampered_tolerance["tolerance_policy"]["metric_abs_tolerance"]["balanced_accuracy"] = 0.5
    with pytest.raises(ContractError) as tol_exc:
        check(tampered_tolerance)
    assert tol_exc.value.code == "TOLERANCE_POLICY_HASH_MISMATCH"
    unfixed = copy.deepcopy(report)
    unfixed["tolerance_policy"]["fixed_before_evaluation"] = False
    rehash(unfixed["tolerance_policy"], "policy_hash")
    with pytest.raises(ContractError) as fixed_exc:
        check(unfixed)
    assert fixed_exc.value.code == "TOLERANCE_POLICY_NOT_FIXED"
    bitwise = copy.deepcopy(report)
    bitwise["reproducibility_level"] = "bitwise"
    with pytest.raises(ContractError) as bitwise_exc:
        check(bitwise)
    assert bitwise_exc.value.code == "BITWISE_REPRODUCIBILITY_NOT_CLAIMED"

    train_leak = copy.deepcopy(report)
    train_leak["metrics"]["per_subject"][0]["subject_id"] = snapshot["split_manifest"]["train"][0]
    with pytest.raises(ContractError) as leak_exc:
        check(train_leak)
    assert leak_exc.value.code == "PER_SUBJECT_SPLIT_LEAKAGE"

    frozen_mismatch = copy.deepcopy(report)
    frozen_mismatch["preprocessing_state_sha256"] = "0" * 64
    bad_eval_manifest = copy.deepcopy(manifest)
    bad_eval_manifest["preprocessing_state_sha256"] = "0" * 64
    rehash(bad_eval_manifest, "evaluation_manifest_hash")
    with pytest.raises(ContractError) as state_exc:
        check(frozen_mismatch, eval_manifest=bad_eval_manifest)
    assert state_exc.value.code == "PREPROCESSING_STATE_MISMATCH"

    # Additive baseline comparison: new reports must include both baselines
    # with labels in task_labels order; missing or mismatched baselines reject.
    baseline = report["metrics"]["baseline_comparison"]
    assert set(baseline) == {"majority_class", "logistic_regression", "note"}
    assert baseline["majority_class"]["confusion_matrix"]["labels"] == label_spec["task_labels"]
    assert baseline["logistic_regression"]["confusion_matrix"]["labels"] == label_spec["task_labels"]
    assert baseline["logistic_regression"]["feature"]
    missing_baseline = copy.deepcopy(report)
    del missing_baseline["metrics"]["baseline_comparison"]
    with pytest.raises(ContractError) as baseline_exc:
        check(missing_baseline)
    assert baseline_exc.value.code == "BASELINE_COMPARISON_REQUIRED"
    wrong_baseline = copy.deepcopy(report)
    wrong_baseline["metrics"]["baseline_comparison"]["majority_class"]["confusion_matrix"]["labels"] = ["wrong"]
    with pytest.raises(ContractError) as baseline_labels_exc:
        check(wrong_baseline)
    assert baseline_labels_exc.value.code == "BASELINE_COMPARISON_INVALID"
    wrong_baseline_shape = copy.deepcopy(report)
    wrong_baseline_shape["metrics"]["baseline_comparison"]["logistic_regression"]["confusion_matrix"]["labels"] = list(
        label_spec["task_labels"]
    )
    wrong_baseline_shape["metrics"]["baseline_comparison"]["logistic_regression"]["confusion_matrix"]["values"] = [[1, 2]]
    with pytest.raises(ContractError) as baseline_shape_exc:
        check(wrong_baseline_shape)
    assert baseline_shape_exc.value.code == "BASELINE_COMPARISON_INVALID"

    # TestEvaluationUsage: confirmatory requires approval; repeat requires new approval and raises risk.
    usage = records["test-evaluation-usage.json"]
    assert domain.validate_test_evaluation_usage(usage, report, history=[]) == "none"
    missing_approval = copy.deepcopy(usage)
    missing_approval["approval_id"] = None
    with pytest.raises(ContractError) as approval_exc:
        domain.validate_test_evaluation_usage(missing_approval, report, history=[])
    assert approval_exc.value.code == "CONFIRMATORY_APPROVAL_REQUIRED"

    second_report = copy.deepcopy(report)
    second_report["evaluation_id"] = "EVAL-0002"
    second_report["test_contamination_risk"] = "possible"
    rehash(second_report, "evaluation_report_hash")
    second_usage = copy.deepcopy(usage)
    second_usage["evaluation_id"] = "EVAL-0002"
    second_usage["approval_id"] = "APR-EVAL-0002"
    assert domain.validate_test_evaluation_usage(second_usage, second_report, history=[usage]) == "possible"
    reused = copy.deepcopy(second_usage)
    reused["approval_id"] = usage["approval_id"]
    with pytest.raises(ContractError) as reuse_exc:
        domain.validate_test_evaluation_usage(reused, second_report, history=[usage])
    assert reuse_exc.value.code == "REPEAT_APPROVAL_REUSED"
    wrong_risk = copy.deepcopy(second_report)
    wrong_risk["test_contamination_risk"] = "none"
    rehash(wrong_risk, "evaluation_report_hash")
    with pytest.raises(ContractError) as risk_exc:
        domain.validate_test_evaluation_usage(second_usage, wrong_risk, history=[usage])
    assert risk_exc.value.code == "TEST_CONTAMINATION_RISK_MISMATCH"


def test_model_template_package_and_model_version_lifecycle(records) -> None:
    template = records["model-template-approval.json"]
    package = records["model-package-manifest.json"]
    report = records["evaluation-report.json"]
    version = records["model-version.json"]
    artifact = next(item for item in records["artifact-records.json"] if item["artifact_id"] == version["artifact_id"])
    domain.validate_model_template_approval(template)
    domain.validate_model_package_manifest(package, template_approval=template, environment=records["execution-manifest.json"]["environment"])
    domain.validate_model_version(version, report=report, artifact_record=artifact, model_package=package, template_approval=template)

    bad_template = copy.deepcopy(package)
    bad_template["template_hash"] = "0" * 64
    with pytest.raises(ContractError) as exc:
        domain.validate_model_package_manifest(bad_template, template_approval=template)
    assert exc.value.code == "TEMPLATE_MISMATCH"
    bad_env = copy.deepcopy(package)
    bad_env["container_digest"] = "sha256:" + "0" * 64
    with pytest.raises(ContractError) as env_exc:
        domain.validate_model_package_manifest(bad_env, template_approval=template, environment=records["execution-manifest.json"]["environment"])
    assert env_exc.value.code == "ENVIRONMENT_MISMATCH"
    bad_path = copy.deepcopy(package)
    bad_path["weights_path"] = "../weights.pt"
    with pytest.raises(ContractError) as path_exc:
        domain.validate_model_package_manifest(bad_path, template_approval=template)
    assert path_exc.value.code == "UNSAFE_PATH"

    with pytest.raises(ContractError) as jump_exc:
        domain.validate_model_version_transition("candidate", "released", human_review_status="approved", evaluation_status="complete")
    assert jump_exc.value.code == "MODEL_STATUS_TRANSITION_INVALID"
    with pytest.raises(ContractError) as review_exc:
        domain.validate_model_version_transition("evaluating", "validated", human_review_status="pending", evaluation_status="complete")
    assert review_exc.value.code == "HUMAN_REVIEW_REQUIRED"
    with pytest.raises(ContractError) as eval_exc:
        domain.validate_model_version_transition("evaluating", "validated", human_review_status="approved", evaluation_status="reproducibility_warning")
    assert eval_exc.value.code == "EVALUATION_NOT_COMPLETE"
    domain.validate_model_version_transition("evaluating", "validated", human_review_status="approved", evaluation_status="complete")
    domain.validate_model_version_transition("validated", "released", human_review_status="approved", evaluation_status="complete")

    unreviewed = copy.deepcopy(version)
    unreviewed["status"] = "validated"
    unreviewed["human_review_status"] = "pending"
    with pytest.raises(ContractError) as version_exc:
        domain.validate_model_version(unreviewed, report=report, artifact_record=artifact, model_package=package, template_approval=template)
    assert version_exc.value.code == "HUMAN_REVIEW_REQUIRED"


@pytest.mark.skipif(not DEFAULT_SOURCE_ROOT.is_dir(), reason="local EEGMMIDB raw data not materialized")
def test_actual_eegmmidb_paper_exercise_builds_and_covers_fields() -> None:
    bundle = build_exercise()
    snapshot = bundle["records"]["dataset-snapshot.json"]
    assert snapshot["cohort_definition"]["subject_count"] == 10
    assert snapshot["cohort_definition"]["recording_count"] == 60
    assert len(snapshot["split_manifest"]["train"]) == 6
    assert len(snapshot["split_manifest"]["validation"]) == 2
    assert len(snapshot["split_manifest"]["test"]) == 2
    assert len(bundle["records"]["training-worker-projection.json"]["files"]) == 48
    assert bundle["meta"]["label_spot_checks"] == {
        "run04_T1": "imagine_left_fist",
        "run04_T2": "imagine_right_fist",
        "run06_T1": "imagine_both_fists",
        "run06_T2": "imagine_both_feet",
    }
    check_field_usage_coverage({"records": bundle["records"]})
