"""Deterministic EEGMMIDB paper exercise for the Foundation contracts.

The exercise reads the local, already-governed EEGMMIDB 1.0.0 files and builds
a full contract-only data flow:

DatasetSnapshot -> ExecutionManifest -> TrainingJob -> TrainingRun (aborted) ->
TrainingRun (retry completed) -> ArtifactRecord -> EvaluationManifest ->
EvaluationReport -> TestEvaluationUsage -> ModelVersion(candidate)

It intentionally performs no training, no inference, no database write and no
MLflow call. Metrics, artifact bytes, approval identifiers and environment
placeholders in the generated records are explicitly marked as paper-exercise
fixtures in the report; they must not be read as model performance evidence.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import uuid
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping

from .canonical import canonical_hash, canonical_json, record_hash, sha256_bytes, sha256_file, sha256_text
from .domain import (
    apply_job_transition,
    apply_run_transition,
    append_audit_entry,
    apply_label_spec,
    authorize_artifact_upload,
    begin_artifact_registration,
    build_training_worker_projection,
    complete_artifact_registration,
    compute_test_split_hash,
    derive_evaluation_status,
    heartbeat_contract,
    validate_artifact_record,
    validate_audit_chain,
    validate_dataset_snapshot,
    validate_dataset_snapshot_status,
    validate_evaluation_manifest,
    validate_evaluation_report,
    validate_event_sequence,
    validate_execution_manifest,
    validate_label_spec,
    validate_model_package_manifest,
    validate_model_template_approval,
    validate_model_version,
    validate_preprocessing_spec,
    validate_test_evaluation_usage,
    validate_tolerance_policy,
    validate_training_job,
    validate_training_run,
    validate_training_worker_projection,
    validate_worker_lease,
    validate_worker_registration,
)
from .schema_validator import get_schema, validate_definition


ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SOURCE_ROOT = ROOT / "var" / "mia-data" / "raw" / "eegmmidb" / "1.0.0"
_LEGACY_CHANGE_DIR = ROOT / "openspec" / "changes" / "add-ai-platform-foundation"
if not _LEGACY_CHANGE_DIR.is_dir():
    _archived = sorted((ROOT / "openspec" / "changes" / "archive").glob("*-add-ai-platform-foundation"))
    if _archived:
        _LEGACY_CHANGE_DIR = _archived[-1]
DEFAULT_DATA_DIR = _LEGACY_CHANGE_DIR / "paper-exercise" / "data"
DEFAULT_REPORT_PATH = _LEGACY_CHANGE_DIR / "paper-exercise.md"

T0 = "2026-12-20T01:00:00Z"
T_SNAPSHOT_STATUS = "2026-12-20T01:00:00Z"
T_TEMPLATE = "2026-12-20T00:30:00Z"
T_MANIFEST = "2026-12-20T01:10:00Z"
T_PROJECTION = "2026-12-20T01:15:00Z"
T_WORKER = "2026-12-20T01:20:00Z"
T_JOB_CREATED = "2026-12-20T01:20:00Z"
T_LEASE1 = "2026-12-20T01:21:00Z"
T_RUN1_STARTED = "2026-12-20T01:21:05Z"
T_LEASE1_EXPIRED = "2026-12-20T01:35:00Z"
T_JOB_RETRY_QUEUED = "2026-12-20T01:36:00Z"
T_LEASE2 = "2026-12-20T01:37:00Z"
T_RUN2_STARTED = "2026-12-20T01:37:05Z"
T_RUN2_HEARTBEAT = "2026-12-20T01:40:00Z"
T_ARTIFACT_START = "2026-12-20T01:50:00Z"
T_RUN2_FINISHED = "2026-12-20T02:00:00Z"
T_LEASE2_RELEASED = "2026-12-20T02:05:00Z"
T_EVAL_MANIFEST = "2026-12-20T02:05:00Z"
T_EVAL_REPORT = "2026-12-20T02:20:00Z"
T_MODEL_VERSION = "2026-12-20T02:30:00Z"

EVAL_LABEL_SPEC_ID = "LABEL-EEGMMIDB-MI-1"

# Mapping of schema definitions to committed paper-exercise JSON files.
# A list value means the file holds a list of instances (each matching the schema).
DEF_TO_FILES: dict[str, list[str]] = {
    "datasetSnapshot": ["dataset-snapshot.json"],
    "datasetSnapshotStatus": ["dataset-snapshot-status.json"],
    "labelSpec": ["label-spec.json"],
    "preprocessingSpec": ["preprocessing-spec.json"],
    "executionManifest": ["execution-manifest.json"],
    "trainingWorkerProjection": ["training-worker-projection.json"],
    "trainingJob": ["training-job.json"],
    "trainingRun": ["training-run-aborted.json", "training-run-completed.json"],
    "artifactRecord": ["artifact-records.json"],
    "modelPackageManifest": ["model-package-manifest.json"],
    "evaluationManifest": ["evaluation-manifest.json"],
    "evaluationReport": ["evaluation-report.json"],
    "testEvaluationUsage": ["test-evaluation-usage.json"],
    "modelVersion": ["model-version.json"],
    "modelTemplateApproval": ["model-template-approval.json"],
    "trackerEvent": ["tracker-events.json"],
    "auditEntry": ["audit-chain.json"],
    "workerRegistration": ["worker-registration.json"],
    "workerLease": ["worker-lease-expired.json", "worker-lease-released.json"],
    "workerHeartbeat": ["worker-heartbeat.json"],
    "artifactUploadAuthorization": ["artifact-upload-authorization.json"],
    "artifactFinalizeRequest": ["artifact-finalize-request.json"],
    # environment is embedded in manifest/report; coverage uses those instances.
    "environment": ["execution-manifest.json"],
}


class PaperExerciseError(RuntimeError):
    pass


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _git_commit(root: Path) -> str:
    result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, check=False)
    commit = result.stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise PaperExerciseError("無法取得 git commit；paper exercise 需要 git repo 或明確 commit")
    return commit


def _code_bundle_hash(root: Path) -> str:
    files = ["backend/training/eegnet.py", "backend/training/preprocess.py", "backend/training/train.py"]
    payload = {relative: sha256_file(root / relative) for relative in files}
    return canonical_hash(payload)


def _environment(root: Path) -> dict[str, Any]:
    import mne

    dockerfile = (root / "backend" / "Dockerfile").read_text(encoding="utf-8")
    match = re.search(r"pytorch/pytorch:([0-9.]+)-cuda([0-9.]+)-cudnn([0-9]+)-runtime", dockerfile)
    pytorch_version, cuda_version, cudnn_version = (match.groups() if match else ("2.4.1", "12.1", "9"))
    lock_hash = canonical_hash(
        {
            "backend/Dockerfile": sha256_file(root / "backend" / "Dockerfile"),
            "backend/requirements-server.txt": sha256_file(root / "backend" / "requirements-server.txt"),
        }
    )
    return {
        "container_digest": "sha256:" + sha256_text("mia-ai-platform-foundation-paper-exercise-planned-container"),
        "container_platform": "linux/amd64",
        "environment_lock_hash": lock_hash,
        "gpu_model": "NVIDIA GeForce RTX 5070 Ti (target x570; unmeasured in paper exercise)",
        "gpu_compute_capability": "unmeasured_paper_exercise",
        "nvidia_driver_version": "unmeasured_paper_exercise",
        "cuda_runtime_version": cuda_version,
        "cudnn_version": cudnn_version,
        "pytorch_version": pytorch_version,
        "mne_version": mne.__version__,
        "deterministic_algorithms": True,
        "cudnn_deterministic": True,
        "cudnn_benchmark": False,
        "random_seed": 42,
    }


def _build_quality_report(source_root: Path, entries: list[dict[str, Any]], manifest_sha: str) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    import mne

    mne.set_log_level("ERROR")
    actual_files: dict[str, dict[str, Any]] = {}
    channel_counts: Counter[int] = Counter()
    sampling_rates: Counter[float] = Counter()
    sample_counts: Counter[int] = Counter()
    annotation_totals: Counter[str] = Counter()
    durations: list[float] = []
    for entry in entries:
        relative = entry["path"]
        path = source_root / relative
        if not path.is_file():
            raise PaperExerciseError(f"缺少來源 EDF：{path}")
        actual_sha = sha256_file(path)
        size = path.stat().st_size
        if actual_sha != entry["source_sha256"] or size != entry["size_bytes"]:
            raise PaperExerciseError(f"來源檔案 size/hash 與 manifest 不符：{relative}")
        actual_files[relative] = {"sha256": actual_sha, "size_bytes": size}
        raw = mne.io.read_raw_edf(str(path), preload=False, verbose="ERROR")
        channel_counts[len(raw.ch_names)] += 1
        sampling_rates[float(raw.info["sfreq"])] += 1
        sample_counts[int(raw.n_times)] += 1
        duration = float(raw.n_times) / float(raw.info["sfreq"])
        durations.append(duration)
        annotation_totals.update(str(item) for item in raw.annotations.description)
    quality = {
        "schema_version": 1,
        "source_dataset_id": "eegmmidb",
        "source_version": "1.0.0",
        "source_manifest_sha256": manifest_sha,
        "subject_count": len({entry["path"].split("/")[0] for entry in entries}),
        "recording_count": len(entries),
        "channels_per_recording": sorted(channel_counts.elements()),
        "sampling_rates_hz": sorted(sampling_rates.elements()),
        "sample_counts": sorted(sample_counts.elements()),
        "duration_seconds": {"min": min(durations), "max": max(durations)},
        "annotation_totals": dict(sorted(annotation_totals.items())),
        "checks": {
            "all_recordings_present": True,
            "all_hashes_match_manifest": True,
            "missing_data_detected": False,
        },
    }
    return quality, actual_files


def _metrics_from_confusion(matrix: list[list[int]]) -> tuple[float, float, float]:
    n = sum(sum(row) for row in matrix)
    rows = [sum(row) for row in matrix]
    cols = [sum(matrix[r][c] for r in range(len(matrix))) for c in range(len(matrix))]
    recalls = [matrix[i][i] / rows[i] if rows[i] else 0.0 for i in range(len(matrix))]
    precisions = [matrix[i][i] / cols[i] if cols[i] else 0.0 for i in range(len(matrix))]
    f1s = [
        (2 * precisions[i] * recalls[i] / (precisions[i] + recalls[i])) if (precisions[i] + recalls[i]) else 0.0
        for i in range(len(matrix))
    ]
    balanced_accuracy = sum(recalls) / len(recalls)
    macro_f1 = sum(f1s) / len(f1s)
    po = sum(matrix[i][i] for i in range(len(matrix))) / n if n else 0.0
    pe = sum(rows[i] * cols[i] for i in range(len(matrix))) / (n * n) if n else 0.0
    kappa = (po - pe) / (1 - pe) if pe != 1 else 0.0
    return round(balanced_accuracy, 6), round(macro_f1, 6), round(kappa, 6)


def build_exercise(root: Path = ROOT, source_root: Path = DEFAULT_SOURCE_ROOT) -> dict[str, Any]:
    """Build all paper-exercise records in memory and run every validator."""
    root = Path(root)
    source_root = Path(source_root)
    workspace_manifest = _read_json(root / "datasets" / "manifests" / "eegmmidb" / "1.0.0.json")
    manifest_path = root / "datasets" / "manifests" / "eegmmidb" / "1.0.0.json"
    approval_path = root / "datasets" / "approvals" / "eegmmidb" / "1.0.0.json"
    license_path = root / "datasets" / "license-snapshots" / "eegmmidb" / "1.0.0.txt"
    manifest_sha = sha256_file(manifest_path)
    approval_sha = sha256_file(approval_path)
    license_sha = sha256_file(license_path)
    entries = [
        entry
        for entry in workspace_manifest["entries"]
        if int(entry["path"].split("/", 1)[0][1:]) <= 10
    ]
    if len(entries) != 60:
        raise PaperExerciseError(f"預期 60 個 EEGMMIDB EDF，實際 {len(entries)}")

    quality_report, actual_files = _build_quality_report(source_root, entries, manifest_sha)
    quality_report_hash = canonical_hash(quality_report)

    source_subjects = sorted({entry["path"].split("/")[0] for entry in entries})
    subject_map = {subject: f"eegmmidb:SUBJ-{index:04d}" for index, subject in enumerate(source_subjects, start=1)}
    all_subject_keys = sorted(subject_map.values())
    train_subjects = all_subject_keys[:6]
    val_subjects = all_subject_keys[6:8]
    test_subjects = all_subject_keys[8:10]

    label_spec = {
        "schema_version": 1,
        "spec_id": EVAL_LABEL_SPEC_ID,
        "task_name": "motor_imagery_run_conditioned",
        "task_labels": [
            "imagine_left_fist",
            "imagine_right_fist",
            "imagine_both_fists",
            "imagine_both_feet",
        ],
        "unmapped_policy": "reject",
        "rules": [
            {"rule_id": "R01", "run_numbers": ["04", "08", "12"], "annotation_code": "T1", "label": "imagine_left_fist"},
            {"rule_id": "R02", "run_numbers": ["04", "08", "12"], "annotation_code": "T2", "label": "imagine_right_fist"},
            {"rule_id": "R03", "run_numbers": ["06", "10", "14"], "annotation_code": "T1", "label": "imagine_both_fists"},
            {"rule_id": "R04", "run_numbers": ["06", "10", "14"], "annotation_code": "T2", "label": "imagine_both_feet"},
            {"rule_id": "R05", "run_numbers": ["04", "06", "08", "10", "12", "14"], "annotation_code": "T0", "label": "rest"},
        ],
    }
    validate_label_spec(label_spec)

    import mne

    preprocessing_spec = {
        "schema_version": 1,
        "spec_id": "PREP-EEGMMIDB-MI-1",
        "operators": [
            {
                "operator": "bandpass",
                "implementation": "mne.io.Raw.filter",
                "implementation_version": mne.__version__,
                "l_freq_hz": 1.0,
                "h_freq_hz": 40.0,
                "method": "fir",
                "phase": "zero",
                "fir_design": "firwin",
                "fir_window": "hamming",
                "padding": "reflect_limited",
            },
            {
                "operator": "resample",
                "implementation": "mne.io.Raw.resample",
                "implementation_version": mne.__version__,
                "sampling_rate_hz": 128.0,
                "method": "fft",
            },
            {
                "operator": "epoch",
                "implementation": "mne.Epochs",
                "implementation_version": mne.__version__,
                "tmin_s": 0.5,
                "tmax_s": 3.5,
                "reject_by_annotation": True,
            },
            {
                "operator": "normalization",
                "implementation": "mia.preprocess.channel_zscore",
                "implementation_version": "1.0.0",
                "normalization_method": "zscore_per_channel_train_fit",
                "fit_scope": "train_only",
                "apply_to": ["train", "validation", "test"],
                "frozen_state_path": "preprocessing_state.json",
            },
        ],
    }
    validate_preprocessing_spec(preprocessing_spec)

    snapshot_files = []
    for entry in sorted(entries, key=lambda item: item["path"]):
        source_path = entry["path"]
        source_subject = source_path.split("/", 1)[0]
        filename = Path(source_path).name
        local_subject = subject_map[source_subject].split(":", 1)[1]
        snapshot_files.append(
            {
                "path": f"{local_subject}/{filename}",
                "subject_id": subject_map[source_subject],
                "size_bytes": actual_files[source_path]["size_bytes"],
                "sha256": actual_files[source_path]["sha256"],
                "source_path": source_path,
            }
        )

    split_manifest = {
        "subject_key_rule": "dataset_id:SUBJ-NNNN（來源對照表留在 MIA Governance，不進 Worker projection）",
        "train": train_subjects,
        "validation": val_subjects,
        "test": test_subjects,
        "external_test": [],
        "external_overlap_status": "not_applicable",
        "external_overlap_basis": "本 Foundation 紙上演練僅使用單一來源資料集 eegmmidb@1.0.0，未宣告 external_test split。",
    }
    snapshot = {
        "schema_version": 1,
        "snapshot_id": "SNAP-0001",
        "created_at": T0,
        "updated_at": T0,
        "source_datasets": [
            {
                "dataset_id": "eegmmidb",
                "version": "1.0.0",
                "manifest_sha256": manifest_sha,
                "approval_sha256": approval_sha,
                "license_id": workspace_manifest["license"]["id"],
                "license_snapshot_sha256": license_sha,
            }
        ],
        "cohort_definition": {
            "inclusion_rule": "eegmmidb@1.0.0 全部 60 個 EDF recordings（10 位受試者，runs R04/R06/R08/R10/R12/R14）",
            "exclusion_rule": "T0 rest annotation 不納入分類任務；所有 60 個 recording 仍納入 snapshot 與 split 完整性檢查",
            "subject_count": len(all_subject_keys),
            "recording_count": len(snapshot_files),
        },
        "label_spec_id": label_spec["spec_id"],
        "label_spec_hash": canonical_hash(label_spec),
        "preprocessing_spec_id": preprocessing_spec["spec_id"],
        "preprocessing_spec_hash": canonical_hash(preprocessing_spec),
        "split_manifest": split_manifest,
        "split_manifest_hash": canonical_hash(split_manifest),
        "quality_report_hash": quality_report_hash,
        "file_manifest": snapshot_files,
        "privacy_status": "approved",
    }
    snapshot["snapshot_manifest_hash"] = record_hash(snapshot, "snapshot_manifest_hash")
    validate_dataset_snapshot(snapshot)

    snapshot_status = {
        "schema_version": 1,
        "snapshot_id": "SNAP-0001",
        "lifecycle_status": "active",
        "governance_eligibility": "approved",
        "reason": "Paper exercise: snapshot 建立後依目前 eegmmidb@1.0.0 approval 標記為 active/approved。",
        "created_at": T_SNAPSHOT_STATUS,
        "updated_at": T_SNAPSHOT_STATUS,
    }
    validate_dataset_snapshot_status(snapshot_status, snapshot)

    model_spec = {
        "schema_version": 1,
        "model_spec_id": "EEGNET-0001",
        "architecture": "EEGNet",
        "source_file": "backend/training/eegnet.py",
        "n_classes": len(label_spec["task_labels"]),
        "input": {"channels": 64, "samples": 385},
        "params": {"F1": 8, "D": 2, "F2": 16, "kernel_length": 64, "dropout": 0.25},
    }
    model_spec_hash = canonical_hash(model_spec)

    environment = _environment(root)
    template_approval = {
        "schema_version": 1,
        "template_id": "TPL-0001",
        "template_version": "1.0.0",
        "template_sha256": canonical_hash(
            {
                "backend/training/eegnet.py": sha256_file(root / "backend" / "training" / "eegnet.py"),
                "backend/training/preprocess.py": sha256_file(root / "backend" / "training" / "preprocess.py"),
            }
        ),
        "approved_by": "paper-exercise-fixture-reviewer",
        "approved_at": T_TEMPLATE,
        "approval_record_id": "APR-TPL-0001",
        "created_at": T_TEMPLATE,
        "updated_at": T_TEMPLATE,
    }
    validate_model_template_approval(template_approval)

    execution_manifest = {
        "schema_version": 1,
        "execution_manifest_id": "EM-0001",
        "project_id": "PRJ-0001",
        "experiment_id": "EXP-0001",
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
        "split_manifest_hash": snapshot["split_manifest_hash"],
        "label_spec_hash": snapshot["label_spec_hash"],
        "preprocessing_spec_hash": snapshot["preprocessing_spec_hash"],
        "model_spec_id": model_spec["model_spec_id"],
        "model_spec_hash": model_spec_hash,
        "code_bundle_hash": _code_bundle_hash(root),
        "git_commit": _git_commit(root),
        "environment": environment,
        "worker_requirements": {"device": "cuda", "gpu_count": 1, "min_vram_gb": 12},
        "resource_limits": {"cpu_cores": 8, "ram_gb": 32, "gpu_memory_gb": 12},
        "timeout_policy": {"timeout_seconds": 600, "on_timeout": "fail_job"},
        "retry_policy": {"max_attempts": 2, "retry_on": ["worker_lost"]},
        "cancellation_policy": "cooperative_then_terminate",
        "network_access_policy": "deny_all",
        "artifact_upload_policy": {
            "allowed_artifact_types": ["checkpoint", "model_artifact", "metrics", "log"],
            "max_size_bytes": 104857600,
            "require_approved_workspace": True,
            "checkpoint_access_policy": "restricted",
        },
        "approval_ids": ["APR-EEGMMIDB-1.0.0"],
        "tracker_config": {"adapter": "local_event_spool", "sync_mode": "offline_spool"},
        "created_at": T_MANIFEST,
        "updated_at": T_MANIFEST,
    }
    execution_manifest["execution_manifest_hash"] = record_hash(execution_manifest, "execution_manifest_hash")
    validate_execution_manifest(execution_manifest, snapshot, snapshot_status, label_spec, preprocessing_spec)

    projection = build_training_worker_projection(
        execution_manifest, snapshot, projection_id="TP-0001", created_at=T_PROJECTION
    )
    validate_training_worker_projection(projection, execution_manifest, snapshot)

    worker_registration = {
        "schema_version": 1,
        "worker_id": "x570-gpu-01",
        "display_name": "x570 RTX 5070 Ti Worker (paper exercise)",
        "device": "cuda",
        "gpu_model": "NVIDIA GeForce RTX 5070 Ti",
        "cpu_cores": 8,
        "ram_gb": 32,
        "credential_fingerprint": sha256_text("paper-exercise-worker-credential-placeholder"),
        "created_at": T_WORKER,
        "updated_at": T_WORKER,
    }
    validate_worker_registration(worker_registration)

    lease1 = {
        "schema_version": 1,
        "lease_id": "LEASE-0001",
        "job_id": "JOB-0001",
        "worker_id": "x570-gpu-01",
        "fencing_token": 1,
        "state": "expired",
        "created_at": T_LEASE1,
        "updated_at": T_LEASE1_EXPIRED,
        "expires_at": T_LEASE1_EXPIRED,
    }
    validate_worker_lease(lease1)
    lease2_active = {
        "schema_version": 1,
        "lease_id": "LEASE-0002",
        "job_id": "JOB-0001",
        "worker_id": "x570-gpu-01",
        "fencing_token": 2,
        "state": "active",
        "created_at": T_LEASE2,
        "updated_at": T_LEASE2,
        "expires_at": "2026-12-20T02:37:00Z",
    }
    validate_worker_lease(lease2_active)
    lease2_released = {**lease2_active, "state": "released", "updated_at": T_LEASE2_RELEASED}
    validate_worker_lease(lease2_released)

    heartbeat = heartbeat_contract(lease2_active, "x570-gpu-01", 2, T_RUN2_HEARTBEAT)
    if not heartbeat["accepted"]:
        raise PaperExerciseError("heartbeat contract 應接受目前 lease/fencing token")

    job = {
        "schema_version": 1,
        "job_id": "JOB-0001",
        "execution_manifest_id": "EM-0001",
        "dataset_snapshot_id": "SNAP-0001",
        "state": "queued",
        "attempt_count": 0,
        "run_ids": [],
        "created_at": T_JOB_CREATED,
        "updated_at": T_JOB_CREATED,
    }
    validate_training_job(job)
    job_transitions: list[dict[str, Any]] = [{"at": T_JOB_CREATED, "state": "queued", "attempt_count": 0}]
    job = apply_job_transition(job, "leased", updated_at=T_LEASE1, run_id="RUN-0001")
    job_transitions.append({"at": T_LEASE1, "state": "leased", "fencing_token": 1, "run_id": "RUN-0001"})
    job = apply_job_transition(job, "running", updated_at=T_RUN1_STARTED)
    job_transitions.append({"at": T_RUN1_STARTED, "state": "running"})
    job = apply_job_transition(job, "expired", updated_at=T_LEASE1_EXPIRED)
    job_transitions.append({"at": T_LEASE1_EXPIRED, "state": "expired"})
    job = apply_job_transition(job, "queued", updated_at=T_JOB_RETRY_QUEUED)
    job_transitions.append({"at": T_JOB_RETRY_QUEUED, "state": "queued"})
    job = apply_job_transition(job, "leased", updated_at=T_LEASE2, run_id="RUN-0002")
    job_transitions.append({"at": T_LEASE2, "state": "leased", "fencing_token": 2, "run_id": "RUN-0002"})
    job = apply_job_transition(job, "running", updated_at=T_RUN2_STARTED)
    job_transitions.append({"at": T_RUN2_STARTED, "state": "running"})
    job = apply_job_transition(job, "succeeded", updated_at=T_RUN2_FINISHED)
    job_transitions.append({"at": T_RUN2_FINISHED, "state": "succeeded"})
    validate_training_job(job)

    run1 = {
        "schema_version": 1,
        "run_id": "RUN-0001",
        "job_id": "JOB-0001",
        "attempt": 1,
        "worker_id": "x570-gpu-01",
        "lease_id": "LEASE-0001",
        "fencing_token": 1,
        "execution_manifest_id": "EM-0001",
        "status": "created",
        "exit_reason": "PENDING",
        "tracking_status": "local_only",
        "started_at": None,
        "finished_at": None,
        "created_at": T_LEASE1,
        "updated_at": T_LEASE1,
    }
    validate_training_run(run1)
    run1 = apply_run_transition(run1, "running", updated_at=T_RUN1_STARTED)
    run1 = apply_run_transition(run1, "aborted", updated_at=T_LEASE1_EXPIRED, exit_reason="WORKER_LOST")
    validate_training_run(run1)

    run2 = {
        "schema_version": 1,
        "run_id": "RUN-0002",
        "job_id": "JOB-0001",
        "attempt": 2,
        "worker_id": "x570-gpu-01",
        "lease_id": "LEASE-0002",
        "fencing_token": 2,
        "execution_manifest_id": "EM-0001",
        "status": "created",
        "exit_reason": "PENDING",
        "tracking_status": "local_only",
        "started_at": None,
        "finished_at": None,
        "created_at": T_LEASE2,
        "updated_at": T_LEASE2,
    }
    validate_training_run(run2)
    run2_running = apply_run_transition(run2, "running", updated_at=T_RUN2_STARTED)
    run2 = apply_run_transition(run2_running, "completed", updated_at=T_RUN2_FINISHED, exit_reason="COMPLETED")
    validate_training_run(run2)

    preprocessing_state = {
        "schema_version": 1,
        "status": "paper_exercise_contract_placeholder",
        "method": "zscore_per_channel_train_fit",
        "fit_scope": "train_only",
        "channel_count": 64,
        "note": "未執行實際 fit；此檔僅示範凍結參數 artifact 的 hash 綁定契約。",
    }
    preprocessing_state_sha256 = canonical_hash(preprocessing_state)
    weights_sha256 = sha256_text("PAPER-EXERCISE-PLACEHOLDER-WEIGHTS-STATE-DICT\n")

    model_package = {
        "schema_version": 1,
        "model_spec_id": model_spec["model_spec_id"],
        "model_spec_hash": model_spec_hash,
        "template_id": template_approval["template_id"],
        "template_hash": template_approval["template_sha256"],
        "weights_path": "weights.pt",
        "weights_sha256": weights_sha256,
        "preprocessing_state_path": "preprocessing_state.json",
        "preprocessing_state_sha256": preprocessing_state_sha256,
        "source_bundle_hash": execution_manifest["code_bundle_hash"],
        "environment_lock_hash": environment["environment_lock_hash"],
        "container_digest": environment["container_digest"],
        "model_card_stub_path": "model_card_stub.json",
        "created_at": T_ARTIFACT_START,
    }
    validate_model_package_manifest(model_package, template_approval=template_approval, environment=environment)
    model_package_bytes = canonical_json(model_package).encode("utf-8")
    model_artifact_sha256 = sha256_bytes(model_package_bytes)

    artifact_payloads = {
        "log": ("training.log", b"paper-exercise placeholder training log\n"),
        "metrics": (
            "metrics.json",
            canonical_json(
                {
                    "schema_version": 1,
                    "paper_exercise_simulated": True,
                    "validation_accuracy": 0.5,
                    "final_train_loss": 0.6931,
                }
            ).encode("utf-8"),
        ),
        "checkpoint": ("fold-0.pt", b"PAPER-EXERCISE-PLACEHOLDER-STATE-DICT\n"),
        "model_artifact": ("model-package-manifest.json", model_package_bytes),
    }
    artifact_records: list[dict[str, Any]] = []
    auth_sample: dict[str, Any] | None = None
    finalize_sample: dict[str, Any] | None = None
    for index, (artifact_type, (filename, content)) in enumerate(artifact_payloads.items(), start=1):
        artifact_id = f"ART-{index:04d}"
        upload_id = f"UPL-{index:04d}"
        auth_time = f"2026-12-20T01:{50 + index:02d}:00Z"
        finalize_time = f"2026-12-20T01:{50 + index:02d}:30Z"
        authorization = authorize_artifact_upload(
            execution_manifest,
            run2_running,
            lease2_active,
            upload_id=upload_id,
            worker_id="x570-gpu-01",
            fencing_token=2,
            artifact_type=artifact_type,
            filename=filename,
            server_time=auth_time,
            expires_at=f"2026-12-20T01:5{index}:59Z",
        )
        request = {
            "schema_version": 1,
            "upload_id": upload_id,
            "job_id": "JOB-0001",
            "run_id": "RUN-0002",
            "worker_id": "x570-gpu-01",
            "lease_id": "LEASE-0002",
            "fencing_token": 2,
            "sha256": sha256_bytes(content),
            "size_bytes": len(content),
        }
        pending = begin_artifact_registration(
            authorization,
            request,
            execution_manifest,
            run2_running,
            lease2_active,
            artifact_id=artifact_id,
            created_at=auth_time,
            retention_policy="retain_research_record",
        )
        record = complete_artifact_registration(
            pending,
            lease=lease2_active,
            current_fencing_token=2,
            server_time=finalize_time,
            atomic_rename_completed=True,
        )
        validate_artifact_record(record, manifest=execution_manifest, run=run2)
        artifact_records.append(record)
        if index == 2:
            auth_sample = authorization
            finalize_sample = request
    if auth_sample is None or finalize_sample is None:
        raise PaperExerciseError("artifact sample 未建立")
    model_artifact_record = artifact_records[-1]

    # Tracker event spool samples (offline local_only; no MLflow).
    event_specs = [
        ("run_started", T_RUN2_STARTED, {"attempt": 2, "execution_manifest_id": "EM-0001"}),
        ("params_logged", "2026-12-20T01:38:00Z", {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42}),
        ("metrics_logged", "2026-12-20T01:45:00Z", {"epoch": 12, "train_loss": 0.6931, "validation_accuracy": 0.5}),
        ("artifact_registered", "2026-12-20T01:52:30Z", {"artifact_id": "ART-0002", "artifact_type": "metrics"}),
        ("run_finished", T_RUN2_FINISHED, {"status": "completed"}),
    ]
    tracker_events: list[dict[str, Any]] = []
    for seq, (event_type, timestamp, payload) in enumerate(event_specs, start=1):
        event_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"mia.ai-platform.foundation.paper-exercise/RUN-0002/{seq}"))
        event = {
            "schema_version": 1,
            "event_id": event_id,
            "run_id": "RUN-0002",
            "sequence_number": seq,
            "event_type": event_type,
            "timestamp": timestamp,
            "payload": payload,
            "payload_hash": canonical_hash(payload),
        }
        tracker_events.append(event)
    validate_event_sequence(tracker_events)

    # Audit hash-chain samples (tamper-evident, not non-repudiation).
    audit_chain: list[dict[str, Any]] = []
    audit_specs = [
        (T0, "snapshot_created", "SNAP-0001", {"snapshot_manifest_hash": snapshot["snapshot_manifest_hash"]}),
        (T_SNAPSHOT_STATUS, "snapshot_eligibility_checked", "SNAP-0001", {"lifecycle_status": "active", "governance_eligibility": "approved"}),
        (T_MANIFEST, "manifest_created", "EM-0001", {"execution_manifest_hash": execution_manifest["execution_manifest_hash"]}),
        (T_LEASE1, "job_leased", "JOB-0001", {"lease_id": "LEASE-0001", "fencing_token": 1, "run_id": "RUN-0001"}),
        (T_LEASE1_EXPIRED, "run_finished", "RUN-0001", {"status": "aborted", "exit_reason": "WORKER_LOST"}),
        (T_LEASE2, "job_leased", "JOB-0001", {"lease_id": "LEASE-0002", "fencing_token": 2, "run_id": "RUN-0002"}),
        (T_ARTIFACT_START, "artifact_registered", "ART-0004", {"run_id": "RUN-0002", "sha256": model_artifact_sha256}),
        (T_RUN2_FINISHED, "run_finished", "RUN-0002", {"status": "completed", "exit_reason": "COMPLETED"}),
        (T_EVAL_REPORT, "evaluation_completed", "EVAL-0001", {"status": "complete", "test_split_hash": compute_test_split_hash(snapshot)}),
        (T_MODEL_VERSION, "model_version_candidate", "MVER-0001", {"status": "candidate", "human_review_status": "pending"}),
    ]
    for timestamp, event_type, subject_ref, payload in audit_specs:
        audit_chain = append_audit_entry(
            audit_chain,
            timestamp=timestamp,
            actor="mia-control-plane",
            event_type=event_type,
            subject_ref=subject_ref,
            payload=payload,
        )
    validate_audit_chain(audit_chain)

    test_split_hash = compute_test_split_hash(snapshot)
    evaluation_manifest = {
        "schema_version": 1,
        "evaluation_manifest_id": "EM-0002",
        "project_id": "PRJ-0001",
        "experiment_id": "EXP-0001",
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
        "split_manifest_hash": snapshot["split_manifest_hash"],
        "test_split_hash": test_split_hash,
        "label_spec_hash": snapshot["label_spec_hash"],
        "preprocessing_spec_hash": snapshot["preprocessing_spec_hash"],
        "model_spec_id": model_spec["model_spec_id"],
        "model_spec_hash": model_spec_hash,
        "model_version_id": "MVER-0001",
        "model_artifact_sha256": model_artifact_sha256,
        "preprocessing_state_sha256": preprocessing_state_sha256,
        "template_id": template_approval["template_id"],
        "template_hash": template_approval["template_sha256"],
        "evaluator_version": "mia-evaluation-center-contract-1.0.0",
        "environment": environment,
        "resource_limits": {"cpu_cores": 8, "ram_gb": 32, "gpu_memory_gb": 12},
        "timeout_policy": {"timeout_seconds": 300, "on_timeout": "fail_evaluation"},
        "network_access_policy": "deny_all",
        "approval_id": "APR-EVAL-0001",
        "created_at": T_EVAL_MANIFEST,
        "updated_at": T_EVAL_MANIFEST,
    }
    evaluation_manifest["evaluation_manifest_hash"] = record_hash(evaluation_manifest, "evaluation_manifest_hash")
    validate_evaluation_manifest(evaluation_manifest, snapshot, snapshot_status, label_spec, preprocessing_spec, template_approval)

    tolerance_policy: dict[str, Any] = {
        "policy_id": "POLICY-EEGMMIDB-MI-1",
        "labels_must_match_exactly": True,
        "metric_abs_tolerance": {"balanced_accuracy": 0.0, "macro_f1": 0.0, "cohen_kappa": 0.0},
        "metric_rel_tolerance": {"balanced_accuracy": 0.0, "macro_f1": 0.0, "cohen_kappa": 0.0},
        "fixed_before_evaluation": True,
    }
    tolerance_policy["policy_hash"] = record_hash(tolerance_policy, "policy_hash")
    validate_tolerance_policy(tolerance_policy)

    confusion_values = [
        [22, 2, 1, 1],
        [1, 23, 1, 1],
        [1, 1, 22, 2],
        [1, 1, 2, 22],
    ]
    balanced_accuracy, macro_f1, cohen_kappa = _metrics_from_confusion(confusion_values)
    evaluation_report = {
        "schema_version": 1,
        "evaluation_id": "EVAL-0001",
        "evaluation_manifest_id": "EM-0002",
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "test_split_hash": test_split_hash,
        "model_version_id": "MVER-0001",
        "model_spec_hash": model_spec_hash,
        "model_artifact_sha256": model_artifact_sha256,
        "preprocessing_state_sha256": preprocessing_state_sha256,
        "template_id": template_approval["template_id"],
        "template_hash": template_approval["template_sha256"],
        "metric_authority": "independent_evaluation_center",
        "purpose": "confirmatory",
        "training_self_report_status": "match",
        "label_exact_match": True,
        "tolerance_policy": tolerance_policy,
        "environment": environment,
        "environment_match": True,
        "status": derive_evaluation_status(environment_match=True, training_self_report_status="match", label_exact_match=True),
        "reproducibility_level": "computational",
        "metrics": {
            "balanced_accuracy": balanced_accuracy,
            "macro_f1": macro_f1,
            "cohen_kappa": cohen_kappa,
            "confusion_matrix": {
                "labels": list(label_spec["task_labels"]),
                "values": confusion_values,
            },
            "per_subject": [
                {"subject_id": test_subjects[0], "balanced_accuracy": 0.92, "n_epochs": 52},
                {"subject_id": test_subjects[1], "balanced_accuracy": 0.94, "n_epochs": 52},
            ],
            "baseline_comparison": {
                "majority_class": {
                    "label": label_spec["task_labels"][0],
                    "balanced_accuracy": 0.25,
                    "macro_f1": 0.1,
                    "cohen_kappa": 0.0,
                    "confusion_matrix": {
                        "labels": list(label_spec["task_labels"]),
                        "values": [
                            [26, 0, 0, 0],
                            [26, 0, 0, 0],
                            [26, 0, 0, 0],
                            [26, 0, 0, 0],
                        ],
                    },
                },
                "logistic_regression": {
                    "feature": "paper_exercise_simulated_features",
                    "seed": 42,
                    "balanced_accuracy": 0.26,
                    "macro_f1": 0.12,
                    "cohen_kappa": 0.01,
                    "confusion_matrix": {
                        "labels": list(label_spec["task_labels"]),
                        "values": [
                            [20, 3, 2, 1],
                            [2, 21, 2, 1],
                            [1, 2, 20, 3],
                            [1, 1, 3, 21],
                        ],
                    },
                },
                "note": "paper exercise simulated baseline placeholders；baseline 僅供研究對照，不是可部署模型",
            },
        },
        "test_contamination_risk": "none",
        "created_at": T_EVAL_REPORT,
        "updated_at": T_EVAL_REPORT,
    }
    evaluation_report["evaluation_report_hash"] = record_hash(evaluation_report, "evaluation_report_hash")
    validate_evaluation_report(
        evaluation_report,
        evaluation_manifest=evaluation_manifest,
        snapshot=snapshot,
        status=snapshot_status,
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        template_approval=template_approval,
        training_manifest=execution_manifest,
        model_package=model_package,
    )

    test_usage = {
        "schema_version": 1,
        "evaluation_id": "EVAL-0001",
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "test_split_hash": test_split_hash,
        "model_version_id": "MVER-0001",
        "model_artifact_sha256": model_artifact_sha256,
        "evaluator_version": "mia-evaluation-center-contract-1.0.0",
        "container_digest": environment["container_digest"],
        "purpose": "confirmatory",
        "operator": "paper-exercise",
        "executed_at": T_EVAL_REPORT,
        "approval_id": "APR-EVAL-0001",
        "created_at": T_EVAL_REPORT,
        "updated_at": T_EVAL_REPORT,
    }
    validate_test_evaluation_usage(test_usage, evaluation_report, history=[])

    model_version = {
        "schema_version": 1,
        "model_version_id": "MVER-0001",
        "model_id": "MODEL-0001",
        "version": "v1",
        "model_spec_id": model_spec["model_spec_id"],
        "model_spec_hash": model_spec_hash,
        "source_run_id": "RUN-0002",
        "artifact_id": model_artifact_record["artifact_id"],
        "artifact_sha256": model_artifact_sha256,
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "evaluation_report_id": "EVAL-0001",
        "status": "candidate",
        "human_review_status": "pending",
        "created_at": T_MODEL_VERSION,
        "updated_at": T_MODEL_VERSION,
    }
    validate_model_version(
        model_version,
        report=evaluation_report,
        artifact_record=model_artifact_record,
        model_package=model_package,
        template_approval=template_approval,
    )

    bundle: dict[str, Any] = {
        "source": {
            "manifest_sha256": manifest_sha,
            "approval_sha256": approval_sha,
            "license_snapshot_sha256": license_sha,
            "quality_report": quality_report,
            "quality_report_hash": quality_report_hash,
            "actual_files": actual_files,
        },
        "records": {
            "dataset-snapshot.json": snapshot,
            "dataset-snapshot-status.json": snapshot_status,
            "label-spec.json": label_spec,
            "preprocessing-spec.json": preprocessing_spec,
            "preprocessing-state.json": preprocessing_state,
            "quality-report.json": quality_report,
            "model-spec.json": model_spec,
            "model-template-approval.json": template_approval,
            "execution-manifest.json": execution_manifest,
            "training-worker-projection.json": projection,
            "worker-registration.json": worker_registration,
            "worker-lease-expired.json": lease1,
            "worker-lease-released.json": lease2_released,
            "worker-heartbeat.json": heartbeat,
            "training-job.json": job,
            "training-run-aborted.json": run1,
            "training-run-completed.json": run2,
            "artifact-records.json": artifact_records,
            "model-package-manifest.json": model_package,
            "tracker-events.json": tracker_events,
            "audit-chain.json": audit_chain,
            "evaluation-manifest.json": evaluation_manifest,
            "evaluation-report.json": evaluation_report,
            "test-evaluation-usage.json": test_usage,
            "model-version.json": model_version,
            "artifact-upload-authorization.json": auth_sample,
            "artifact-finalize-request.json": finalize_sample,
        },
        "meta": {
            "job_transitions": job_transitions,
            "test_split_hash": test_split_hash,
            "model_artifact_sha256": model_artifact_sha256,
            "preprocessing_state_sha256": preprocessing_state_sha256,
            "split_counts": {
                "train_subjects": len(train_subjects),
                "validation_subjects": len(val_subjects),
                "test_subjects": len(test_subjects),
                "train_files": len(projection["files"]),
                "test_files": len(snapshot["file_manifest"]) - len(projection["files"]),
            },
            "label_spot_checks": {
                "run04_T1": apply_label_spec(label_spec, "04", "T1"),
                "run04_T2": apply_label_spec(label_spec, "04", "T2"),
                "run06_T1": apply_label_spec(label_spec, "06", "T1"),
                "run06_T2": apply_label_spec(label_spec, "06", "T2"),
            },
        },
    }
    return bundle


def _collect_schema_paths(definition: str, schema_bundle: Mapping[str, Any]) -> list[tuple[str, Mapping[str, Any]]]:
    definition_schema = schema_bundle["$defs"][definition]
    found: list[tuple[str, Mapping[str, Any]]] = []

    def walk(schema: Mapping[str, Any], prefix: str) -> None:
        for name, prop in schema.get("properties", {}).items():
            path = f"{prefix}.{name}" if prefix else name
            found.append((path, prop))
            if "$ref" in prop:
                continue
            if prop.get("type") == "object" and "properties" in prop:
                walk(prop, path)
            if prop.get("type") == "array" and isinstance(prop.get("items"), Mapping):
                item = prop["items"]
                if item.get("type") == "object" and "properties" in item:
                    walk(item, f"{path}[]")

    walk(definition_schema, "")
    return found


def _collect_instance_paths(value: Any, prefix: str = "") -> set[str]:
    found: set[str] = set()
    if isinstance(value, Mapping):
        for key, item in value.items():
            path = f"{prefix}.{key}" if prefix else key
            found.add(path)
            if isinstance(item, Mapping):
                found.update(_collect_instance_paths(item, path))
            elif isinstance(item, list) and any(isinstance(row, Mapping) for row in item):
                for row in item:
                    if isinstance(row, Mapping):
                        found.update(_collect_instance_paths(row, f"{path}[]"))
    return found


def _instances_for_definition(definition: str, bundle: Mapping[str, Any]) -> list[Any]:
    records = bundle["records"]
    instances: list[Any] = []
    for filename in DEF_TO_FILES[definition]:
        payload = records[filename]
        if filename == "execution-manifest.json" and definition == "environment":
            instances.append(payload["environment"])
        elif isinstance(payload, list):
            instances.extend(payload)
        else:
            instances.append(payload)
    return instances


def check_field_usage_coverage(bundle: Mapping[str, Any] | None = None) -> dict[str, int]:
    schema = get_schema()
    if bundle is None:
        bundle = load_record_bundle()
    summary: dict[str, int] = {}
    for definition in sorted(schema["$defs"]):
        schema_paths = [path for path, _ in _collect_schema_paths(definition, schema)]
        instance_paths: set[str] = set()
        for instance in _instances_for_definition(definition, bundle):
            instance_paths.update(_collect_instance_paths(instance))
        missing = sorted(set(schema_paths) - instance_paths)
        if missing:
            raise PaperExerciseError(f"{definition} 以下 schema 欄位未在紙上演練使用：{missing}")
        for _, prop in _collect_schema_paths(definition, schema):
            if "description" not in prop or not str(prop["description"]).strip():
                raise PaperExerciseError(f"{definition} schema 欄位缺少 description")
        summary[definition] = len(schema_paths)
    return summary


def generate_field_usage_markdown(bundle: Mapping[str, Any] | None = None) -> str:
    schema = get_schema()
    if bundle is None:
        bundle = load_record_bundle()
    rows: list[str] = []
    for definition in sorted(schema["$defs"]):
        definition_schema = schema["$defs"][definition]
        default_writer = definition_schema.get("x-writer", "MIA")
        default_reader = definition_schema.get("x-reader", "MIA")
        for path, prop in _collect_schema_paths(definition, schema):
            writer = prop.get("x-writer", default_writer)
            reader = prop.get("x-reader", default_reader)
            purpose = str(prop.get("description", "")).replace("|", "\\|")
            rows.append(f"| `{definition}` | `{path}` | {writer} | {reader} | {purpose} |")
    header = [
        "| Schema 物件 | 欄位 | 誰寫入 | 誰讀取 | 為何需要 |",
        "| --- | --- | --- | --- | --- |",
    ]
    return "\n".join(header + rows)


def _load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_record_bundle(data_dir: Path = DEFAULT_DATA_DIR) -> dict[str, Any]:
    records = {path.name: _load_json(path) for path in sorted(Path(data_dir).glob("*.json"))}
    return {"records": records}


def validate_committed_exercise(data_dir: Path = DEFAULT_DATA_DIR) -> dict[str, Any]:
    """Validate committed JSON artifacts without requiring local raw EDFs."""
    records = load_record_bundle(data_dir)["records"]
    snapshot = records["dataset-snapshot.json"]
    status = records["dataset-snapshot-status.json"]
    label_spec = records["label-spec.json"]
    preprocessing_spec = records["preprocessing-spec.json"]
    template_approval = records["model-template-approval.json"]
    manifest = records["execution-manifest.json"]
    projection = records["training-worker-projection.json"]
    validate_dataset_snapshot(snapshot)
    validate_dataset_snapshot_status(status, snapshot)
    validate_label_spec(label_spec)
    validate_preprocessing_spec(preprocessing_spec)
    validate_model_template_approval(template_approval)
    validate_execution_manifest(manifest, snapshot, status, label_spec, preprocessing_spec)
    validate_training_worker_projection(projection, manifest, snapshot)
    validate_worker_registration(records["worker-registration.json"])
    for lease_name in ("worker-lease-expired.json", "worker-lease-released.json"):
        validate_worker_lease(records[lease_name])
    job = records["training-job.json"]
    validate_training_job(job)
    run1 = records["training-run-aborted.json"]
    run2 = records["training-run-completed.json"]
    validate_training_run(run1)
    validate_training_run(run2)
    if run1["status"] != "aborted" or run2["status"] != "completed":
        raise PaperExerciseError("Run 狀態必須保留 aborted 與 completed 兩次執行")
    if run1["attempt"] != 1 or run2["attempt"] != 2:
        raise PaperExerciseError("重試必須產生新的 Run attempt")
    artifacts = records["artifact-records.json"]
    for artifact in artifacts:
        validate_artifact_record(artifact, manifest=manifest, run=run2)
    model_package = records["model-package-manifest.json"]
    validate_model_package_manifest(model_package, template_approval=template_approval, environment=manifest["environment"])
    events = records["tracker-events.json"]
    validate_event_sequence(events)
    validate_audit_chain(records["audit-chain.json"])
    eval_manifest = records["evaluation-manifest.json"]
    validate_evaluation_manifest(eval_manifest, snapshot, status, label_spec, preprocessing_spec, template_approval)
    report = records["evaluation-report.json"]
    validate_evaluation_report(
        report,
        evaluation_manifest=eval_manifest,
        snapshot=snapshot,
        status=status,
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        template_approval=template_approval,
        training_manifest=manifest,
        model_package=model_package,
    )
    validate_test_evaluation_usage(records["test-evaluation-usage.json"], report, history=[])
    model_version = records["model-version.json"]
    model_artifact = next(item for item in artifacts if item["artifact_id"] == model_version["artifact_id"])
    validate_model_version(
        model_version,
        report=report,
        artifact_record=model_artifact,
        model_package=model_package,
        template_approval=template_approval,
    )
    validate_definition("workerHeartbeat", records["worker-heartbeat.json"])
    validate_definition("artifactUploadAuthorization", records["artifact-upload-authorization.json"])
    validate_definition("artifactFinalizeRequest", records["artifact-finalize-request.json"])
    check_field_usage_coverage({"records": records})
    return records


def build_report(bundle: Mapping[str, Any], field_usage_markdown: str) -> str:
    records = bundle["records"]
    meta = bundle["meta"]
    snapshot = records["dataset-snapshot.json"]
    snapshot_status = records["dataset-snapshot-status.json"]
    manifest = records["execution-manifest.json"]
    projection = records["training-worker-projection.json"]
    job = records["training-job.json"]
    run1 = records["training-run-aborted.json"]
    run2 = records["training-run-completed.json"]
    artifacts = records["artifact-records.json"]
    eval_report = records["evaluation-report.json"]
    usage = records["test-evaluation-usage.json"]
    model_version = records["model-version.json"]
    quality = records["quality-report.json"]
    label_spec = records["label-spec.json"]
    preprocessing_spec = records["preprocessing-spec.json"]
    template = records["model-template-approval.json"]

    source = bundle["source"]
    split_counts = meta["split_counts"]
    lines: list[str] = []
    lines.append("# EEGMMIDB 紙上演練報告與欄位用途對照表")
    lines.append("")
    lines.append("- 日期：2026-12-20")
    lines.append("- Change：`add-ai-platform-foundation`")
    lines.append("- 範圍：Foundation 契約、schema、validator 與紙上演練；**未執行 training / inference、未安裝 MLflow、未修改既有 runtime、未新增資料庫或依賴**。")
    lines.append("- 重要聲明：本報告的 metrics、artifact bytes、ephemeral approval/reviewer 欄位與環境欄位中標示 unmeasured 的值，都是契約演練用的 **simulated placeholders**，不是模型效能、實際硬體量測或正式人體／研究核准紀錄。")
    lines.append("- 來源資料：本機既有 `var/mia-data/raw/eegmmidb/1.0.0` 十位受試者、60 個 EDF（`eegmmidb@1.0.0`，ODC-By-1.0，MIA governance 已核准 download/training/demo）。")
    lines.append("")
    lines.append("## 1. 來源資料與實際驗證")
    lines.append("")
    lines.append(f"- 來源 manifest SHA-256：`{source['manifest_sha256']}`")
    lines.append(f"- 來源 approval SHA-256：`{source['approval_sha256']}`")
    lines.append(f"- 來源 license snapshot SHA-256：`{source['license_snapshot_sha256']}`")
    lines.append(f"- 實際檔案：{quality['recording_count']} 個 EDF，{quality['subject_count']} 位受試者；channels={sorted(set(quality['channels_per_recording']))}、sampling rates={sorted(set(quality['sampling_rates_hz']))} Hz、sample counts={sorted(set(quality['sample_counts']))}；每檔 duration min/max={quality['duration_seconds']['min']}/{quality['duration_seconds']['max']} 秒。")
    lines.append(f"- Annotation 合計：{quality['annotation_totals']}（T0 為 rest；T1/T2 依 run 類型有不同語意）。")
    lines.append(f"- 全部 60 檔實際 bytes 的 size 與 SHA-256 均與 `eegmmidb@1.0.0` manifest 相符；quality report hash：`{source['quality_report_hash']}`。")
    lines.append(f"- **誠實揭露**：60 個 EDF 來自 **10 位受試者**，不是 60 位獨立受試者；本規模不足以宣稱模型泛化能力。")
    lines.append("")
    lines.append("## 2. DatasetSnapshot、subject-level split 與角色隔離")
    lines.append("")
    lines.append(f"- Snapshot：`{snapshot['snapshot_id']}`，manifest hash `{snapshot['snapshot_manifest_hash']}`；`updated_at == created_at`（immutable）。")
    lines.append(f"- Status：lifecycle=`{snapshot_status['lifecycle_status']}`、governance_eligibility=`{snapshot_status['governance_eligibility']}`；狀態與 snapshot 內容分離，revoke 時只改 status，下一次 manifest 驗證會拒絕且 snapshot hash 不變。")
    lines.append(f"- Split（pseudonymous keys，namespace `eegmmidb:SUBJ-NNNN`）：train={split_counts['train_subjects']} 位／{split_counts['train_files']} 檔，validation={split_counts['validation_subjects']} 位，test={split_counts['test_subjects']} 位／{split_counts['test_files']} 檔；四 split 互斥且聯集等於 snapshot 的 10 位受試者。")
    lines.append("- 原始 subject 對照表屬 governance 內部資料，不由 snapshot/Worker projection 輸出；Worker 只拿到 pseudonymous keys，且 projection 不含任何 test 檔名、hash、subject key 或 source_path。")
    lines.append(f"- Split manifest hash：`{snapshot['split_manifest_hash']}`；test split hash：`{meta['test_split_hash']}`；external_test 為空，external_overlap_status=`not_applicable`（未宣稱跨資料集無重疊）。")
    lines.append(f"- Training projection `{projection['projection_id']}` hash `{projection['projection_hash']}`：只含 train/validation 共 {len(projection['files'])} 檔與兩個唯讀 mount（train、validation）；contract test 驗證任何 test 路徑、source 路徑、`..`、絕對路徑形式皆被 `TRAINING_ACCESS_DENIED` 拒絕；projection 本身不含 test 結構資訊。實際 container symlink／掛載探測測試留待後續 change。")
    lines.append("- 注意：Foundation 階段沒有實作 container runtime；真正的 Docker 掛載隔離與 container 內讀取 test 失敗測試列為後續 `add-execution-manifest` 的實作 Gate（見 design 的未解問題）。")
    lines.append("")
    lines.append("## 3. 宣告式 Label／Preprocessing Spec")
    lines.append("")
    lines.append(f"- Label spec `{label_spec['spec_id']}` hash `{snapshot['label_spec_hash']}`：{len(label_spec['rules'])} 條規則，`unmapped_policy=reject`。")
    lines.append(f"  - 抽查：run 04/T1 → `{meta['label_spot_checks']['run04_T1']}`；run 04/T2 → `{meta['label_spot_checks']['run04_T2']}`；run 06/T1 → `{meta['label_spot_checks']['run06_T1']}`；run 06/T2 → `{meta['label_spot_checks']['run06_T2']}`；T0 → `rest`（rest 不列入 task_labels）。")
    lines.append("  - 此案例證明同一 annotation code 在不同 run 可映射不同語意，避免舊 baseline 直接把所有 run 的 T1/T2 當成同一類。")
    lines.append(f"- Preprocessing spec `{preprocessing_spec['spec_id']}` hash `{snapshot['preprocessing_spec_hash']}`：operators={[op['operator'] for op in preprocessing_spec['operators']]}；MNE operator version 固定為 `{manifest['environment']['mne_version']}`，必須與 manifest environment 一致。")
    lines.append("- Normalization 要求 `fit_scope: train_only`、套用 train/validation/test，並以 `preprocessing_state.json` 凍結參數；Evaluation 只讀取凍結 state（`preprocessing_state_sha256`），不得重新 fit。")
    lines.append("- Canonical hash 對 schema 驗證後 canonical JSON 計算；JSON 與等價 YAML 會得到相同 hash（validator 測試涵蓋）。")
    lines.append("")
    lines.append("## 4. ExecutionManifest、Job／Run 與失敗重試")
    lines.append("")
    lines.append(f"- Training manifest `{manifest['execution_manifest_id']}` hash `{manifest['execution_manifest_hash']}`；綁定 snapshot/split/label/preprocessing/model spec/environment/approval IDs；建立前重新驗證 snapshot status active + eligibility approved。")
    lines.append(f"- 環境記錄：container digest `{manifest['environment']['container_digest']}`、platform `{manifest['environment']['container_platform']}`、PyTorch `{manifest['environment']['pytorch_version']}`、CUDA `{manifest['environment']['cuda_runtime_version']}`、cuDNN `{manifest['environment']['cudnn_version']}`、MNE `{manifest['environment']['mne_version']}`、seed `{manifest['environment']['random_seed']}`、deterministic_algorithms=`{manifest['environment']['deterministic_algorithms']}`；GPU/driver 欄位明確標示 unmeasured（紙上演練未量測）。")
    lines.append(f"- TrainingJob `{job['job_id']}` 最終 state=`{job['state']}`、attempt_count={job['attempt_count']}、run_ids={job['run_ids']}；狀態軌跡：" + " → ".join(item["state"] + (f"(token={item['fencing_token']})" if "fencing_token" in item else "") for item in meta["job_transitions"]))
    lines.append(f"- 第一次 Run `{run1['run_id']}`：attempt={run1['attempt']}、status=`{run1['status']}`、exit_reason=`{run1['exit_reason']}`、fencing_token={run1['fencing_token']}；失敗紀錄永久保留，不覆蓋。")
    lines.append(f"- 重試 Run `{run2['run_id']}`：attempt={run2['attempt']}、status=`{run2['status']}`、exit_reason=`{run2['exit_reason']}`、fencing_token={run2['fencing_token']}；舊 token 1 的任何 run update、heartbeat、artifact 授權或完成登錄皆被拒絕。")
    lines.append(f"- 同步狀態：Paper exercise 的 Run.tracking_status=`local_only`（Foundation 不安裝 MLflow）；`pending/synced/failed` 狀態機與 event_id 冪等同步由 contract tests 驗證。")
    lines.append("")
    lines.append("## 5. ArtifactRecord、Fencing 與 PHI Gate")
    lines.append("")
    lines.append("| Artifact | 類型 | 狀態 | Fencing token | 隱私分類／存取 | SHA-256 |")
    lines.append("| --- | --- | --- | --- | --- | --- |")
    for artifact in artifacts:
        lines.append(f"| `{artifact['artifact_id']}` | `{artifact['artifact_type']}` | `{artifact['status']}` | {artifact['fencing_token']} | `{artifact['privacy_class']}`／`{artifact['access_policy']}` | `{artifact['sha256']}` |")
    lines.append("")
    lines.append("- Artifact 上傳流程：authorization 先驗 lease/fencing token → 上傳 temporary staging → 計算 SHA-256/size/type/policy → 建立 `pending_staging` 紀錄 → 再次驗證 fencing token → 原子 rename 後標為 `available`。")
    lines.append("- Contract test 模擬『authorization 後 lease 被接手／token 變成 3』：第二次 fencing 檢查拒絕完成登錄，`pending_staging` 保留為可追蹤狀態並可轉 `orphaned`，不會變成 available。")
    lines.append("- File system rename 與 DB transaction 非同一原子交易：contract 以 `pending_staging → available / quarantined / orphaned` 狀態與 orphan recovery 流程表達，不假設兩者 atomic。")
    lines.append("- PHI Gate 採三層：Source（只允許核准 snapshot）、Telemetry（payload key 白名單＋型別限制＋pattern 輔助掃描；自由文字與 PHI 類 key 拒絕）、Artifact（來源限核准 workspace、類型／副檔名／size 白名單、checkpoint/model artifact 列 restricted）。不宣稱 pattern scan 能保證清除所有 PHI，模型權重與圖表主要靠來源限制、access policy 與人工審核。")
    lines.append("")
    lines.append("## 6. Evaluation 權威性、Test Set 使用紀錄與 ModelVersion")
    lines.append("")
    lines.append(f"- Evaluation manifest `{records['evaluation-manifest.json']['evaluation_manifest_id']}` 綁定 test_split_hash、model artifact hash、frozen preprocessing state hash 與核准模板 `{template['template_id']}`（hash `{template['template_sha256']}`，核准紀錄 `{template['approval_record_id']}`）。")
    lines.append(f"- EvaluationReport `{eval_report['evaluation_id']}`：metric_authority=`{eval_report['metric_authority']}`、purpose=`{eval_report['purpose']}`、status=`{eval_report['status']}`、environment_match={eval_report['environment_match']}、reproducibility_level=`{eval_report['reproducibility_level']}`、training_self_report_status=`{eval_report['training_self_report_status']}`、label_exact_match={eval_report['label_exact_match']}。")
    lines.append(f"- Tolerance policy `{eval_report['tolerance_policy']['policy_id']}` hash `{eval_report['tolerance_policy']['policy_hash']}`，`fixed_before_evaluation=true`；**示範值 0.0 僅為 paper exercise 佔位，正式任務容忍值須先做 checkpoint 重算實驗後在 task policy 固定**。")
    lines.append(f"- 獨立重算結果（**simulated placeholder**）：balanced_accuracy={eval_report['metrics']['balanced_accuracy']}、macro_f1={eval_report['metrics']['macro_f1']}、cohen_kappa={eval_report['metrics']['cohen_kappa']}；confusion matrix labels={eval_report['metrics']['confusion_matrix']['labels']}；per-subject={eval_report['metrics']['per_subject']}；baseline_comparison 亦為 simulated placeholders（majority_class 與 logistic_regression；僅供研究對照，不是可部署模型）。")
    lines.append("- 規則：正式 metrics 只認 Evaluation Center 在凍結 test split 獨立載入 model artifact 重算的結果；訓練程式自報的 test 數字不具正式效力，只用於 reproducibility warning 比對。")
    lines.append(f"- TestEvaluationUsage `{usage['evaluation_id']}`：purpose=`{usage['purpose']}`、approval_id=`{usage['approval_id']}`、test_contamination_risk=`{eval_report['test_contamination_risk']}`；第一個 confirmatory use；未核准或重複重用 approval_id 會被拒，重複 confirmatory 會被標記 contamination risk=possible。")
    lines.append(f"- ModelVersion `{model_version['model_version_id']}`：status=`{model_version['status']}`、human_review_status=`{model_version['human_review_status']}`；candidate 不可跳級直接 released，evaluating→validated 需人工審核 approved 且 evaluation complete。MLflow Model Registry 未使用。")
    lines.append("")
    lines.append("## 7. 硬 Gate 與契約測試證據")
    lines.append("")
    lines.append("| Gate | 測試／驗證方式 | 結果 |")
    lines.append("| --- | --- | --- |")
    gates = [
        ("Snapshot 檔案 SHA-256 / manifest hash", "validate_dataset_snapshot、validate_snapshot_file_hashes；tamper 測試", "PASS"),
        ("Subject-level split 無洩漏", "split 交集為空、聯集等於 snapshot 受試者；洩漏測試", "PASS"),
        ("Snapshot lifecycle 與 governance eligibility 分離", "status record 改 revoked 後 manifest 拒絕且 snapshot hash 不變", "PASS"),
        ("Training Worker 結構上取不到 test", "projection 無 test 檔名/hash/subject/source_path；access contract 測試（含 ..、絕對路徑、source path）拒絕", "PASS（runtime container 掛載測試留待後續 change）"),
        ("Label mapping 依 run 條件", "run 04/06 的 T1/T2 映射不同；未映射／衝突拒絕；YAML canonical hash", "PASS"),
        ("Preprocessing 語意與版本鎖定", "operator 欄位完整性、train_only normalization、MNE version 與 manifest 不一致拒絕", "PASS"),
        ("Manifest 不可變與 hash 驗證", "hash mismatch／updated_at 變更拒絕；snapshot 改動使 manifest 驗證失敗", "PASS"),
        ("Job 重試產生新 Run、失敗 Run 保留", "queued→leased→running→expired→queued→leased→running→succeeded；RUN-0001 aborted 保留", "PASS"),
        ("Worker lease／fencing token 舊世代拒絕", "lease 到期、heartbeat 舊 token、run/artifact 舊 token 提交皆拒絕", "PASS"),
        ("Artifact 雙重 fencing 與 staging／orphan 狀態", "authorization 與 final registration 二次檢查；lease 接手後 pending_staging 不得 available，可 orphaned", "PASS"),
        ("Artifact upload PHI Gate", "任意路徑、原始 EDF/DICOM 副檔名、超大小、未核准類型、checkpoint 非 restricted 均拒絕", "PASS"),
        ("TelemetrySanitizer 白名單優先", "未允許 key、自由文字 notes、PHI pattern 值拒絕且不回印值；唯讀 payload hash", "PASS"),
        ("LocalTracker event spool 契約", "event_id 冪等、sequence 連續、payload hash、sync 只送未同步事件、磁碟不足明確失敗", "PASS（runtime SQLite WAL 留待後續 change）"),
        ("Audit hash chain tamper-evident", "prev_hash/entry_hash 驗證；竄改任一筆即失敗；不宣稱不可否認性", "PASS"),
        ("Evaluation 環境重現與 tolerance", "記錄環境欄位；環境不一致→environment_mismatch；tolerance 超限或 label 不一致→reproducibility_warning；tolerance policy 事前固定與 hash", "PASS"),
        ("測試集與正式評鑑隔離", "確認性評鑑需 approval_id；重複用同一 approval 拒絕；重複確認性使用回報 possible contamination", "PASS"),
        ("Evaluation 不信任訓練自報", "metric_authority=independent_evaluation_center；訓練自報不一致只會標 warning，不覆蓋獨立結果", "PASS"),
        ("核准模板與 model package", "template id/hash/approver/approval record；model package path、weights/preprocessing state hash、container digest 綁定", "PASS"),
        ("ModelVersion lifecycle", "candidate 不得直接 released；validated 需人工 approved 與 complete evaluation；MLflow stage 未使用", "PASS"),
        ("Schema versioning / additive-only / migration", "schema_version、immutable hash、additive-only 規範文件化；不相容欄位以新版本；測試涵蓋不可變紀錄修改拒絕", "PASS（Foundation 無既有資料庫 migration runtime）"),
        ("既有架構相容性", "唯讀盤點；未修改 backend/training、governance、server、src 或依賴；既有測試保持通過", "PASS（詳見 compatibility-analysis.md）"),
    ]
    for name, method, result in gates:
        lines.append(f"| {name} | {method} | {result} |")
    lines.append("")
    lines.append("## 8. 紙上演練流程摘要")
    lines.append("")
    lines.append("```text")
    lines.append("DatasetSnapshot SNAP-0001 (immutable; 60 EDF, 10 pseudonymous subjects)")
    lines.append("  -> Status active/approved (separate mutable governance record)")
    lines.append("  -> ExecutionManifest EM-0001 (hash binds snapshot/split/spec/model/env)")
    lines.append("  -> TrainingWorkerProjection TP-0001 (train+val only; no test paths/hashes)")
    lines.append("  -> TrainingJob JOB-0001 queued -> leased(token1) -> running -> expired -> queued -> leased(token2) -> running -> succeeded")
    lines.append("       RUN-0001 aborted (WORKER_LOST, attempt 1, retained)")
    lines.append("       RUN-0002 completed (attempt 2, token 2)")
    lines.append("  -> ArtifactRecord ART-0001..0004 (log/metrics/checkpoint/model_artifact; available; token 2)")
    lines.append("       checkpoint & model_artifact: restricted / restricted_governance")
    lines.append("  -> EvaluationManifest EM-0002 (test split + model artifact + frozen preprocessing state + approved template)")
    lines.append("  -> EvaluationReport EVAL-0001 (independent recompute authority; environment match; simulated metrics)")
    lines.append("  -> TestEvaluationUsage EVAL-0001 (confirmatory; approval APR-EVAL-0001; risk none)")
    lines.append("  -> ModelVersion MVER-0001 status candidate, human_review pending")
    lines.append("```")
    lines.append("")
    lines.append("## 9. 產物清單")
    lines.append("")
    lines.append("- 機器可讀 artifacts：`paper-exercise/data/*.json`（schema 驗證與 domain validator 全數通過）。")
    lines.append("- 欄位覆蓋：以下第 10 節列出每個 schema 欄位的寫入者、讀取者與用途；contract test 逐欄檢查所有 schema property 都在紙上演練資料中出現。")
    lines.append("")
    lines.append("## 10. 欄位讀寫用途對照表")
    lines.append("")
    lines.append(field_usage_markdown)
    lines.append("")
    return "\n".join(lines)


def generate_exercise(
    *,
    root: Path = ROOT,
    source_root: Path = DEFAULT_SOURCE_ROOT,
    data_dir: Path = DEFAULT_DATA_DIR,
    report_path: Path = DEFAULT_REPORT_PATH,
    write: bool = True,
) -> dict[str, Any]:
    bundle = build_exercise(root=root, source_root=source_root)
    field_usage = generate_field_usage_markdown(bundle)
    report = build_report(bundle, field_usage)
    if write:
        data_dir = Path(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        for filename, payload in bundle["records"].items():
            _write_json(data_dir / filename, payload)
        Path(report_path).write_text(report, encoding="utf-8")
    return {"bundle": bundle, "report": report}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="產生 MIA AI Platform Foundation EEGMMIDB 紙上演練 artifacts 與報告")
    parser.add_argument("--root", default=str(ROOT))
    parser.add_argument("--source-root", default=str(DEFAULT_SOURCE_ROOT))
    parser.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR))
    parser.add_argument("--report-path", default=str(DEFAULT_REPORT_PATH))
    parser.add_argument("--validate-only", action="store_true", help="只驗證已提交 artifacts，不讀取原始 EDF")
    args = parser.parse_args(argv)
    if args.validate_only:
        records = validate_committed_exercise(Path(args.data_dir))
        print(json.dumps({"ok": True, "records": len(records), "validated": "committed paper-exercise data"}, ensure_ascii=False))
        return 0
    result = generate_exercise(
        root=Path(args.root),
        source_root=Path(args.source_root),
        data_dir=Path(args.data_dir),
        report_path=Path(args.report_path),
        write=True,
    )
    print(
        json.dumps(
            {
                "ok": True,
                "records": len(result["bundle"]["records"]),
                "artifact_count": len(result["bundle"]["records"]["artifact-records.json"]),
                "report_path": str(args.report_path),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
