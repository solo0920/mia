from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from backend.model_trust import (
    FINAL_HOLDOUT_NAME,
    HoldoutUsageRegistry,
    ModelTrustError,
    NOT_EXECUTED,
    PASSED,
    assert_holdout_naming,
    classify_subject_scope,
    evaluate_external_dataset_governance,
    evaluate_final_holdout_readiness,
    evaluate_governance_readiness,
    evaluate_subject_qc,
    qc_validate_eeg_file,
    select_preregistered_holdout,
    validate_pilot_subjects,
)
from backend.preprocessing_contract import default_contract, validate_contract
from backend.tests.eeg_fixtures import write_edf

SHA_A = "a" * 64
SHA_B = "b" * 64


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _subjects(start: int, count: int) -> list[str]:
    return [f"S{index:03d}" for index in range(start, start + count)]


def _passed_qc(subjects: list[str]):
    return {
        subject: {
            "subject_id": subject,
            "passed": True,
            "issues": [],
            "files": [],
            "qc_rule_version": "a1-qc-1",
            "evaluated_at": "2026-12-22T00:00:00Z",
        }
        for subject in subjects
    }


def _write_64ch_edf(
    path: Path,
    *,
    sfreq: float = 160.0,
    n_channels: int = 64,
    channel_names: list[str] | None = None,
    annotations: list[tuple[float, float, str]] | None = None,
) -> Path:
    n_samples = int(sfreq * 6.0)
    channels = []
    for index in range(n_channels):
        name = channel_names[index] if channel_names else f"E{index + 1}."
        digital = np.zeros(n_samples, dtype=np.int64)
        digital[:20] = np.arange(20)
        channels.append(
            {
                "label": name,
                "digital": digital.tolist(),
                "sfreq": sfreq,
                "physical_min": -100.0,
                "physical_max": 100.0,
                "digital_min": -32768,
                "digital_max": 32767,
            }
        )
    anns = annotations if annotations is not None else [(0.5, 0.2, "T1"), (1.0, 0.2, "T2")]
    return write_edf(path, channels=channels, annotations=anns)


def _qc_contract(channel_names: list[str] | None = None):
    names = channel_names or [f"E{index + 1}." for index in range(64)]
    contract = default_contract(channel_names=names, sampling_rate_hz=160.0)
    return validate_contract(contract)


def test_subject_scope_and_pilot_boundary():
    assert classify_subject_scope("S001") == "pilot_development"
    assert classify_subject_scope("S008") == "pilot_development"
    assert classify_subject_scope("S009") == "reserved"
    assert classify_subject_scope("S010") == "reserved"
    assert classify_subject_scope("S011") == "final_holdout_candidate"
    assert classify_subject_scope("S109") == "final_holdout_candidate"

    assert validate_pilot_subjects(["S001", "S008"])["valid"] is True
    for invalid in ("S009", "S010", "S011", "not-a-subject"):
        with pytest.raises(ModelTrustError) as exc:
            validate_pilot_subjects(["S001", invalid])
        assert exc.value.code == "PILOT_SPLIT_VIOLATION"
        assert exc.value.details["reason"] == "reserved_subject_used" if invalid in {"S009", "S010"} else True


def test_s011_selection_target_20_min_10_and_no_hardcoded_exclusions():
    qc = _passed_qc(_subjects(11, 25))
    result = select_preregistered_holdout(qc)
    assert result["ready"] is True
    assert result["status"] == PASSED
    assert result["reason"] is None
    assert result["holdout_name"] == FINAL_HOLDOUT_NAME
    assert result["selected_subjects"] == _subjects(11, 20)
    assert result["subject_count"] == 20
    assert result["target_count"] == 20
    assert result["min_count"] == 10
    assert len(result["split_hash"]) == 64
    assert result["selection_rule"]["start_subject"] == "S011"
    assert result["selection_rule"]["order"] == "ascending_subject"

    # S088/S092/S100 are not permanent exclusions: only objective QC decides.
    special = _passed_qc(["S011", "S012", "S088", "S092", "S100", *[f"S{index:03d}" for index in range(13, 18)]])
    special_result = select_preregistered_holdout(special)
    assert special_result["selected_subjects"] == ["S011", "S012", "S013", "S014", "S015", "S016", "S017", "S088", "S092", "S100"]

    # Below 10 QC-passing candidates is not enough for formal final holdout.
    failed_qc = _passed_qc(_subjects(11, 12))
    for subject, reason in (("S011", "bad_sfreq"), ("S012", "missing_t1_t2"), ("S013", "hash_mismatch")):
        failed_qc[subject] = {
            "subject_id": subject,
            "passed": False,
            "issues": [reason],
            "files": [{"path": f"{subject}/{subject}R04.edf", "issues": [reason]}],
            "qc_rule_version": "a1-qc-1",
            "evaluated_at": "2026-12-22T00:00:00Z",
        }
    insufficient = select_preregistered_holdout(failed_qc)
    assert insufficient["ready"] is False
    assert insufficient["status"] == NOT_EXECUTED
    assert insufficient["reason"] == "insufficient_final_holdout"
    assert insufficient["subject_count"] == 9
    assert len(insufficient["excluded"]) == 3
    excluded_by_subject = {item["subject_id"]: item for item in insufficient["excluded"]}
    assert excluded_by_subject["S011"]["issues"] == ["bad_sfreq"]
    assert excluded_by_subject["S012"]["qc_rule_version"] == "a1-qc-1"
    assert excluded_by_subject["S013"]["evaluated_at"] == "2026-12-22T00:00:00Z"
    assert insufficient["counts_before_exclusion"] == 12
    assert insufficient["counts_after_exclusion"] == 9
    assert insufficient["hardcoded_exclusions"] is False

    # S001-S010 never become final holdout candidates.
    pilot_only = _passed_qc(_subjects(1, 10))
    not_ready = select_preregistered_holdout(pilot_only)
    assert not_ready["ready"] is False
    assert not_ready["selected_subjects"] == []
    assert not_ready["subject_count"] == 0
    assert not_ready["reason"] == "insufficient_final_holdout"

    mixed = _passed_qc(_subjects(1, 20))
    mixed_result = select_preregistered_holdout(mixed)
    assert mixed_result["selected_subjects"] == _subjects(11, 10)
    assert mixed_result["subject_count"] == 10
    assert mixed_result["ready"] is True

    # No model-performance-based exclusion path exists.
    with pytest.raises(ModelTrustError) as exc:
        select_preregistered_holdout(
            qc,
            excluded_subjects={"S011": {"reason_code": "model_performance", "evidence": "low accuracy"}},
        )
    assert exc.value.code == "MODEL_BASED_EXCLUSION_FORBIDDEN"

    # Valid QC exclusion by pre-registered objective code is recorded with evidence.
    with_manual_exclusion = select_preregistered_holdout(
        qc,
        excluded_subjects={"S011": {"reason_code": "corrupt_file", "evidence": "hash mismatch"}},
    )
    assert with_manual_exclusion["ready"] is True
    assert "S011" not in with_manual_exclusion["selected_subjects"]
    assert any(item["subject_id"] == "S011" and item["reason_code"] == "corrupt_file" for item in with_manual_exclusion["excluded"])
    assert with_manual_exclusion["total_excluded_count"] == 1


def test_final_holdout_naming_rules():
    assert assert_holdout_naming(FINAL_HOLDOUT_NAME) == FINAL_HOLDOUT_NAME
    for invalid in ("external validation", "外部驗證", "eegmmidb subject validation", ""):
        with pytest.raises(ModelTrustError) as exc:
            assert_holdout_naming(invalid)
        assert exc.value.code == "INVALID_HOLDOUT_NAMING"


def test_qc_validates_sfreq_channels_events_integrity_and_exclusions(tmp_path: Path):
    contract = _qc_contract()
    good_path = _write_64ch_edf(tmp_path / "S011" / "S011R04.edf")
    good = qc_validate_eeg_file(
        good_path,
        contract,
        expected_sha256=_sha256(good_path),
        expected_size=good_path.stat().st_size,
    )
    assert good["passed"] is True
    assert good["issues"] == []
    assert good["sfreq"] == 160.0
    assert good["channel_count"] == 64
    assert good["sha256"] == _sha256(good_path)
    assert good["t1_t2_present"] is True

    bad_sfreq = _write_64ch_edf(tmp_path / "S012" / "S012R04.edf", sfreq=128.0)
    bad_sfreq_result = qc_validate_eeg_file(bad_sfreq, contract)
    assert bad_sfreq_result["passed"] is False
    assert any("sfreq" in issue or "sampling" in issue for issue in bad_sfreq_result["issues"])

    wrong_names = [f"Ch{index}" for index in range(64)]
    bad_names = _write_64ch_edf(tmp_path / "S013" / "S013R04.edf", channel_names=wrong_names)
    bad_names_result = qc_validate_eeg_file(bad_names, contract)
    assert bad_names_result["passed"] is False
    assert any("channel" in issue for issue in bad_names_result["issues"])

    bad_channels = _write_64ch_edf(tmp_path / "S014" / "S014R04.edf", n_channels=32)
    bad_channels_result = qc_validate_eeg_file(bad_channels, contract)
    assert bad_channels_result["passed"] is False
    assert any("channel" in issue for issue in bad_channels_result["issues"])

    no_events = _write_64ch_edf(tmp_path / "S015" / "S015R04.edf", annotations=[])
    no_events_result = qc_validate_eeg_file(no_events, contract)
    assert no_events_result["passed"] is False
    assert any("event" in issue or "annotation" in issue for issue in no_events_result["issues"])

    bad_hash = qc_validate_eeg_file(good_path, contract, expected_sha256=SHA_B)
    assert bad_hash["passed"] is False
    assert any("sha256" in issue or "hash" in issue for issue in bad_hash["issues"])
    bad_size = qc_validate_eeg_file(good_path, contract, expected_size=1)
    assert bad_size["passed"] is False

    subject_result = evaluate_subject_qc(
        "S011",
        [
            {
                "path": "S011/S011R04.edf",
                "absolute_path": str(good_path),
                "source_sha256": _sha256(good_path),
                "size_bytes": good_path.stat().st_size,
            },
            {
                "path": "S012/S012R04.edf",
                "absolute_path": str(bad_sfreq),
                "source_sha256": _sha256(bad_sfreq),
                "size_bytes": bad_sfreq.stat().st_size,
            },
        ],
        contract,
    )
    assert subject_result["passed"] is False
    assert subject_result["issues"]
    assert len(subject_result["files"]) == 2
    assert subject_result["files"][0]["passed"] is True
    assert subject_result["files"][1]["passed"] is False


def test_governance_readiness_and_inadequate_final_holdout(tmp_path: Path):
    subjects = _subjects(11, 10)
    raw_root = tmp_path / "raw" / "eegmmidb" / "1.0.0"
    entries = []
    lock_files = []
    for subject in subjects:
        path = _write_64ch_edf(raw_root / subject / f"{subject}R04.edf")
        digest = _sha256(path)
        entries.append(
            {
                "path": f"{subject}/{subject}R04.edf",
                "source_sha256": digest,
                "size_bytes": path.stat().st_size,
                "license_id": "ODC-By-1.0",
            }
        )
        lock_files.append(
            {
                "path": f"{subject}/{subject}R04.edf",
                "actual_sha256": digest,
                "source_sha256": digest,
                "size_bytes": path.stat().st_size,
            }
        )
    manifest = {"dataset_id": "eegmmidb", "version": "1.0.0", "entries": entries, "attribution": "ODC-By-1.0"}
    approval = {
        "approved_for": {
            "download": True,
            "training": True,
            "demo": True,
            "redistribution": False,
            "remote_transfer": False,
        },
        "manifest_sha256": "a" * 64,
    }
    lockfile = {"dataset_id": "eegmmidb", "version": "1.0.0", "files": lock_files}
    readiness = evaluate_governance_readiness(
        manifest,
        approval,
        lockfile,
        selected_subjects=subjects,
        raw_root=raw_root.parents[2],
    )
    assert readiness["ready"] is True
    assert readiness["selected_subjects"] == subjects

    # Missing/insufficient holdout candidates: formal gate must be not_executed.
    insufficient = evaluate_final_holdout_readiness(
        {"ready": False, "reason": "insufficient_final_holdout", "selected_subjects": subjects[:9], "split_hash": SHA_A},
        manifest=manifest,
        approval=approval,
        lockfile=lockfile,
        raw_root=raw_root.parents[2],
    )
    assert insufficient["ready"] is False
    assert insufficient["reason"] == "insufficient_final_holdout"
    assert insufficient["status"] == NOT_EXECUTED

    # Missing governance approval or redistribution violation blocks readiness.
    bad_approval = copy.deepcopy(approval)
    bad_approval["approved_for"]["download"] = False
    assert evaluate_governance_readiness(manifest, bad_approval, lockfile, selected_subjects=subjects, raw_root=raw_root.parents[2])["ready"] is False
    redistributing = copy.deepcopy(approval)
    redistributing["approved_for"]["redistribution"] = True
    assert evaluate_governance_readiness(manifest, approval, lockfile, selected_subjects=subjects, raw_root=raw_root.parents[2])["ready"] is True
    assert evaluate_governance_readiness(manifest, redistributing, lockfile, selected_subjects=subjects, raw_root=raw_root.parents[2])["ready"] is False

    # Tampered raw file / missing lockfile is not ready.
    tampered_path = raw_root / subjects[0] / f"{subjects[0]}R04.edf"
    tampered_path.write_bytes(tampered_path.read_bytes() + b"tamper")
    assert evaluate_governance_readiness(manifest, approval, lockfile, selected_subjects=subjects, raw_root=raw_root.parents[2])["ready"] is False
    assert evaluate_governance_readiness(manifest, approval, None, selected_subjects=subjects, raw_root=raw_root.parents[2])["ready"] is False

    # No S011+ data in repo-like manifest -> not ready, not passed.
    empty_holdout = evaluate_final_holdout_readiness(
        {"ready": False, "reason": "insufficient_final_holdout", "selected_subjects": [], "split_hash": SHA_A},
        manifest={"dataset_id": "eegmmidb", "version": "1.0.0", "entries": []},
        approval=approval,
        lockfile=None,
        raw_root=None,
    )
    assert empty_holdout["ready"] is False
    assert empty_holdout["status"] == NOT_EXECUTED


def test_holdout_usage_lock_disclosure_and_reuse_violation(tmp_path: Path):
    split = select_preregistered_holdout(_passed_qc(_subjects(11, 12)))
    assert split["ready"] is True
    registry = HoldoutUsageRegistry(tmp_path)
    model = {"model_id": "eegnet", "source_sha256": SHA_A, "checkpoint_sha256": SHA_B}
    with pytest.raises(ModelTrustError) as exc:
        registry.authorize_evaluation(
            split["split_hash"], model=model, contract_sha256=SHA_A, protocol_sha256=SHA_B
        )
    assert exc.value.code == "HOLDOUT_LOCK_ORDER_VIOLATION"

    not_ready = {"ready": False, "reason": "insufficient_final_holdout", "selected_subjects": [], "split_hash": SHA_A, "holdout_name": FINAL_HOLDOUT_NAME}
    with pytest.raises(ModelTrustError) as exc:
        registry.lock_holdout(
            not_ready,
            model=model,
            contract_sha256=SHA_A,
            protocol_sha256=SHA_B,
            locked_at="2026-12-22T00:00:00Z",
        )
    assert exc.value.code == "HOLDOUT_NOT_READY"

    bad_name_split = {**split, "holdout_name": "external validation"}
    with pytest.raises(ModelTrustError) as exc:
        registry.lock_holdout(
            bad_name_split,
            model=model,
            contract_sha256=SHA_A,
            protocol_sha256=SHA_B,
            locked_at="2026-12-22T00:00:00Z",
        )
    assert exc.value.code == "INVALID_HOLDOUT_NAMING"

    locked = registry.lock_holdout(
        split,
        model=model,
        contract_sha256=SHA_A,
        protocol_sha256=SHA_B,
        locked_at="2026-12-22T00:00:00Z",
    )
    assert locked["state"] == "locked"
    assert locked["holdout_name"] == FINAL_HOLDOUT_NAME
    assert locked["split_hash"] == split["split_hash"]

    # Reloading from disk keeps the frozen lock.
    reloaded = HoldoutUsageRegistry(tmp_path)
    reloaded.authorize_evaluation(
        split["split_hash"], model=model, contract_sha256=SHA_A, protocol_sha256=SHA_B
    )
    with pytest.raises(ModelTrustError) as exc:
        reloaded.authorize_evaluation(
            split["split_hash"],
            model={"model_id": "eegnet", "source_sha256": SHA_B, "checkpoint_sha256": SHA_B},
            contract_sha256=SHA_A,
            protocol_sha256=SHA_B,
        )
    assert exc.value.code == "HOLDOUT_FROZEN_MISMATCH"

    disclosed = reloaded.mark_disclosed(
        split["split_hash"],
        report_sha256=SHA_A,
        disclosed_at="2026-12-22T00:01:00Z",
    )
    assert disclosed["state"] == "disclosed"
    assert disclosed["disclosure_report_sha256"] == SHA_A

    # After disclosure, the same holdout split cannot be reused or re-locked.
    with pytest.raises(ModelTrustError) as exc:
        reloaded.authorize_evaluation(
            split["split_hash"], model=model, contract_sha256=SHA_A, protocol_sha256=SHA_B
        )
    assert exc.value.code == "HOLDOUT_REUSED_AFTER_DISCLOSURE"
    with pytest.raises(ModelTrustError) as exc:
        reloaded.lock_holdout(
            split, model=model, contract_sha256=SHA_A, protocol_sha256=SHA_A, locked_at="2026-12-22T00:02:00Z"
        )
    assert exc.value.code == "HOLDOUT_REUSED_AFTER_DISCLOSURE"


def test_external_dataset_governance_requires_approval():
    result = evaluate_external_dataset_governance("chb-mit", "1.0.0", manifest=None, approval=None)
    assert result["status"] == NOT_EXECUTED
    assert result["reason"] == "external_data_not_approved"
    assert result["eligible"] is False
    manifest = {"dataset_id": "chb-mit", "version": "1.0.0", "entries": []}
    approval = {"approved_for": {"download": True, "training": True, "redistribution": False, "remote_transfer": False}}
    approved = evaluate_external_dataset_governance("chb-mit", "1.0.0", manifest=manifest, approval=approval)
    assert approved["eligible"] is True
    revoked = evaluate_external_dataset_governance(
        "chb-mit",
        "1.0.0",
        manifest=manifest,
        approval={"approved_for": {"download": False, "training": True}},
    )
    assert revoked["eligible"] is False
    assert revoked["status"] == NOT_EXECUTED
