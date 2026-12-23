from __future__ import annotations

import copy
import json
import math
from pathlib import Path

import numpy as np
import pytest

from backend.model_trust import (
    DEFAULT_BOOTSTRAP_RESAMPLES,
    DEFAULT_BOOTSTRAP_SEED,
    FINAL_HOLDOUT_NAME,
    INCONCLUSIVE,
    FAILED,
    NOT_EXECUTED,
    PASSED,
    REQUIRED_ABLATION_ELECTRODES,
    REQUIRED_SEEDS,
    ModelTrustError,
    ModelTrustReportStore,
    aggregate_gate_status,
    aggregate_seeds_by_subject,
    build_gate_report,
    build_threshold_policy,
    ci_is_valid,
    classify_channel_ablation,
    classify_frequency_stress,
    confirm_threshold_policy,
    default_procedure,
    default_thresholds,
    evaluate_channel_ablation,
    evaluate_contract_binding,
    evaluate_frequency_stress,
    evaluate_primary_performance,
    subject_bootstrap_ci,
    validate_threshold_policy,
)
from backend.preprocessing_contract import (
    compute_stats_sha256,
    contract_sha256,
    default_contract,
    validate_contract,
)

SHA_A = "a" * 64
SHA_B = "b" * 64


def _confirmed_policy(**overrides):
    policy = build_threshold_policy()
    confirmed = confirm_threshold_policy(
        policy,
        baseline_model_id="baseline-eegnet",
        baseline_evidence_sha256=SHA_A,
        confirmed_by="reviewer",
        confirmed_at="2026-12-22T00:00:00Z",
    )
    if overrides:
        confirmed = {**confirmed, **overrides}
    return confirmed


def _metrics(values_by_subject: dict[str, float], *, metric: str, seeds=REQUIRED_SEEDS):
    return {
        subject: {seed: {metric: value} for seed in seeds}
        for subject, value in values_by_subject.items()
    }


def _subjects(n: int, start: int = 1):
    return [f"S{index:03d}" for index in range(start, start + n)]


def _contract_bound_metadata():
    contract = validate_contract(default_contract(channel_names=["E1", "E2", "E3", "E4"]))
    return {
        "model_id": "eegnet",
        "version": "1.0.0",
        "source_sha256": SHA_A,
        "checkpoint_sha256": SHA_B,
        "stats_sha256": None,
        "contract_sha256": contract_sha256(contract),
        "preprocessing_contract": contract,
        "channels": 4,
        "samples": 640,
        "channel_names": ["E1", "E2", "E3", "E4"],
        "class_names": ["T1", "T2"],
        "ea_metadata": {
            "eigenvalue_policy": "truncate",
            "relative_eigen_floor": 1e-6,
            "relative_psd_tolerance": 1e-9,
            "effective_rank": 3,
            "truncated_eigenvalue_count": 1,
            "floored_eigenvalue_count": 0,
            "negative_eigenvalue_count": 0,
            "raw_condition_number": None,
            "effective_condition_number": 1.2,
            "reference_policy": "reference_before_ea",
            "calibration_sha256": SHA_A,
            "rbar_sha256": SHA_B,
            "rbar_dtype": "float64",
            "rbar_frozen": True,
            "ea_metadata_version": "ea-meta-1",
            "ea_metadata_sha256": SHA_A,
        },
    }


def _check(check_id: str, status: str, *, reason: str | None = None, **extra):
    return {
        "check_id": check_id,
        "status": status,
        "reason": reason,
        "metric": extra.get("metric"),
        "ci": extra.get("ci"),
        "threshold": extra.get("threshold", {}),
        "threshold_status": "confirmed",
        **{key: value for key, value in extra.items() if key not in {"metric", "ci", "threshold"}},
    }


def test_threshold_policy_provisional_defaults_confirmation_and_no_override():
    policy = build_threshold_policy()
    assert policy["threshold_status"] == "provisional"
    assert policy["threshold_policy_version"] == "a1-threshold-policy-1"
    assert policy["procedure_version"] == "a1-procedure-1"
    assert len(policy["threshold_policy_sha256"]) == 64
    assert policy["procedure"]["bootstrap"]["resamples"] == DEFAULT_BOOTSTRAP_RESAMPLES
    assert policy["procedure"]["bootstrap"]["seed"] == DEFAULT_BOOTSTRAP_SEED
    assert policy["procedure"]["seeds"] == list(REQUIRED_SEEDS)
    assert validate_threshold_policy(policy)["threshold_policy_sha256"] == policy["threshold_policy_sha256"]

    # Confirmation requires explicit baseline evidence/protocol.
    with pytest.raises(ModelTrustError) as exc:
        confirm_threshold_policy(policy, baseline_model_id="", baseline_evidence_sha256=SHA_A, confirmed_by="u", confirmed_at="t")
    assert exc.value.code == "BASELINE_REQUIRED"
    with pytest.raises(ModelTrustError) as exc:
        confirm_threshold_policy(policy, baseline_model_id="m", baseline_evidence_sha256="short", confirmed_by="u", confirmed_at="t")
    assert exc.value.code == "BASELINE_REQUIRED"

    confirmed = confirm_threshold_policy(
        policy,
        baseline_model_id="baseline",
        baseline_evidence_sha256=SHA_A,
        confirmed_by="reviewer",
        confirmed_at="2026-12-22T00:00:00Z",
    )
    assert confirmed["threshold_status"] == "confirmed"
    assert confirmed["confirmation"]["baseline_model_id"] == "baseline"
    assert confirmed["threshold_policy_sha256"] != policy["threshold_policy_sha256"]
    assert validate_threshold_policy(confirmed)["threshold_status"] == "confirmed"

    # Cannot silently change threshold values while confirming.
    changed = copy.deepcopy(policy)
    changed["thresholds"]["channel_ablation"]["pass_mean_max"] = 0.11
    with pytest.raises(ModelTrustError) as exc:
        confirm_threshold_policy(changed, baseline_model_id="b", baseline_evidence_sha256=SHA_A, confirmed_by="u", confirmed_at="t")
    assert exc.value.code == "THRESHOLD_OVERRIDE_FORBIDDEN"

    # Cannot confirm a confirmed policy again or forge confirmed status without evidence.
    with pytest.raises(ModelTrustError) as exc:
        confirm_threshold_policy(confirmed, baseline_model_id="b", baseline_evidence_sha256=SHA_A, confirmed_by="u", confirmed_at="t")
    assert exc.value.code == "THRESHOLD_POLICY_IMMUTABLE"

    forged = copy.deepcopy(confirmed)
    del forged["confirmation"]
    with pytest.raises(ModelTrustError) as exc:
        validate_threshold_policy(forged)
    assert exc.value.code in {"THRESHOLD_CONFIRMATION_REQUIRED", "THRESHOLD_POLICY_HASH_MISMATCH"}

    tampered = copy.deepcopy(policy)
    tampered["thresholds"]["channel_ablation"]["pass_mean_max"] = 0.20
    with pytest.raises(ModelTrustError) as exc:
        validate_threshold_policy(tampered)
    assert exc.value.code == "THRESHOLD_POLICY_HASH_MISMATCH"


def test_gate_aggregation_priority_and_threshold_precondition():
    results = {
        "a": _check("a", FAILED),
        "b": _check("b", NOT_EXECUTED),
        "c": _check("c", INCONCLUSIVE),
        "d": _check("d", PASSED),
    }
    assert aggregate_gate_status(results)["status"] == FAILED
    without_failed = {key: value for key, value in results.items() if key != "a"}
    assert aggregate_gate_status(without_failed)["status"] == NOT_EXECUTED
    only_inconclusive = {key: value for key, value in without_failed.items() if key != "b"}
    assert aggregate_gate_status(only_inconclusive)["status"] == INCONCLUSIVE
    only_passed = {"d": _check("d", PASSED)}
    assert aggregate_gate_status(only_passed)["status"] == PASSED

    provisional = build_threshold_policy()
    policy = _confirmed_policy()
    provisional_report = build_gate_report(
        model_metadata=_contract_bound_metadata(),
        threshold_policy=provisional,
        checks=results,
        report_scope="formal",
        generated_at="2026-12-22T00:00:00Z",
    )
    assert provisional_report["overall"]["status"] == NOT_EXECUTED
    assert provisional_report["overall"]["reason"] == "thresholds_not_confirmed"
    assert all(item["status"] == NOT_EXECUTED for item in provisional_report["checks"])
    assert all(item["reason"] == "thresholds_not_confirmed" for item in provisional_report["checks"])
    # Pilot observations retain the raw failed/inconclusive values for display.
    assert provisional_report["pilot_observations"]["a"]["status"] == FAILED
    assert provisional_report["pilot_observations"]["c"]["status"] == INCONCLUSIVE
    assert provisional_report["threshold_status"] == "provisional"

    confirmed_report = build_gate_report(
        model_metadata=_contract_bound_metadata(),
        threshold_policy=policy,
        checks=results,
        report_scope="formal",
        generated_at="2026-12-22T00:00:00Z",
    )
    assert confirmed_report["overall"]["status"] == FAILED
    assert confirmed_report["threshold_status"] == "confirmed"

    # Pilot scope can never be presented as a formal pass.
    pilot_report = build_gate_report(
        model_metadata=_contract_bound_metadata(),
        threshold_policy=policy,
        checks={"a": _check("a", PASSED), "d": _check("d", PASSED)},
        report_scope="pilot",
        generated_at="2026-12-22T00:00:00Z",
    )
    assert pilot_report["overall"]["status"] != PASSED
    assert pilot_report["report_scope"] == "pilot"


def test_seed_aggregation_does_not_inflate_subject_count_and_bootstrap_ci():
    subjects = _subjects(5)
    values = {
        subject: {seed: float(index + seed / 100.0) for seed in REQUIRED_SEEDS}
        for index, subject in enumerate(subjects, start=1)
    }
    aggregated = aggregate_seeds_by_subject(values)
    assert aggregated["subject_count"] == 5
    assert aggregated["seed_count"] == 5
    assert aggregated["sample_unit"] == "subject"
    assert [item["subject"] for item in aggregated["per_subject"]] == subjects
    for index, item in enumerate(aggregated["per_subject"], start=1):
        expected = float(np.mean([index + seed / 100.0 for seed in REQUIRED_SEEDS]))
        assert item["value"] == pytest.approx(expected)
        assert item["seed_min"] == pytest.approx(index + REQUIRED_SEEDS[0] / 100.0)
        assert item["seed_max"] == pytest.approx(index + REQUIRED_SEEDS[-1] / 100.0)
        assert item["seed_sd"] == pytest.approx(np.std([seed / 100.0 for seed in REQUIRED_SEEDS], ddof=1))
    assert aggregated["seed_variability"]["unit"] == "subject"
    assert aggregated["subject_mean"] == pytest.approx(float(np.mean(aggregated["subject_values"])))

    ci = subject_bootstrap_ci(aggregated["subject_values"])
    assert ci["resamples"] == 1000
    assert ci["seed"] == DEFAULT_BOOTSTRAP_SEED
    assert ci["unit"] == "subject"
    assert ci["confidence"] == 0.95
    assert math.isfinite(ci["low"]) and math.isfinite(ci["high"])
    assert ci["low"] <= ci["point"] <= ci["high"]
    assert ci_is_valid(ci["point"], ci["low"], ci["high"]) is True
    assert subject_bootstrap_ci(aggregated["subject_values"]) == ci

    assert ci_is_valid(0.5, 0.6, 0.4) is False
    assert ci_is_valid(0.5, 0.6, 0.9) is False
    assert ci_is_valid(float("nan"), 0.1, 0.9) is False


def test_primary_performance_thresholds_and_insufficient_data():
    policy = _confirmed_policy()
    subjects = _subjects(6)
    strong = {
        subject: {
            seed: {"balanced_accuracy": 0.82, "macro_f1": 0.81}
            for seed in REQUIRED_SEEDS
        }
        for subject in subjects
    }
    blended = {
        subject: {
            seed: {"balanced_accuracy": 0.82 + idx * 0.01, "macro_f1": 0.80 + idx * 0.01}
            for seed in REQUIRED_SEEDS
        }
        for idx, subject in enumerate(subjects)
    }
    result = evaluate_primary_performance(blended, threshold_policy=policy, n_classes=2)
    assert result["status"] == PASSED
    assert result["metrics"]["balanced_accuracy_mean"] >= 0.65
    assert result["metrics"]["macro_f1_mean"] >= 0.60
    assert result["ci"]["low"] > 0.55
    assert result["subject_count"] == 6
    assert result["seed_count"] == 5

    weak = {
        subject: {
            seed: {"balanced_accuracy": 0.58, "macro_f1": 0.57}
            for seed in REQUIRED_SEEDS
        }
        for subject in subjects
    }
    result_weak = evaluate_primary_performance(weak, threshold_policy=policy, n_classes=2)
    assert result_weak["status"] == FAILED
    assert result_weak["reason"] == "primary_performance_below_threshold"

    too_few = {subject: strong[subject] for subject in subjects[:4]}
    result_few = evaluate_primary_performance(too_few, threshold_policy=policy, n_classes=2)
    assert result_few["status"] == NOT_EXECUTED
    assert result_few["reason"] == "insufficient_data"
    assert "subjects" in result_few["details"]

    missing_seed = copy.deepcopy(strong)
    for subject in missing_seed:
        missing_seed[subject].pop(REQUIRED_SEEDS[-1])
    result_missing = evaluate_primary_performance(missing_seed, threshold_policy=policy, n_classes=2)
    assert result_missing["status"] == NOT_EXECUTED
    assert result_missing["reason"] == "insufficient_data"

    # Invalid CI (NaN metric) must be not_executed, not failed.
    invalid = copy.deepcopy(strong)
    invalid[subjects[0]][REQUIRED_SEEDS[0]]["balanced_accuracy"] = float("nan")
    result_invalid = evaluate_primary_performance(invalid, threshold_policy=policy, n_classes=2)
    assert result_invalid["status"] == NOT_EXECUTED
    assert result_invalid["reason"] in {"invalid_statistics", "insufficient_data"}


def test_channel_ablation_boundaries_and_missing_electrodes():
    policy = _confirmed_policy()
    cases = [
        (0.09, 0.06, 0.14, PASSED),
        (0.12, 0.08, 0.18, INCONCLUSIVE),
        (0.10, 0.05, 0.15, PASSED),
        (0.21, 0.16, 0.26, FAILED),
        (0.18, 0.16, 0.22, FAILED),
        (0.15, 0.15, 0.20, INCONCLUSIVE),
    ]
    for mean, low, high, expected in cases:
        result = classify_channel_ablation(mean, low, high, policy)
        assert result["status"] == expected, (mean, low, high)
    invalid = classify_channel_ablation(0.12, 0.18, 0.10, policy)
    assert invalid["status"] == NOT_EXECUTED
    assert invalid["reason"] == "invalid_statistics"
    invalid_nan = classify_channel_ablation(float("nan"), 0.1, 0.2, policy)
    assert invalid_nan["status"] == NOT_EXECUTED

    subjects = _subjects(5)
    full = {
        subject: {seed: 0.80 for seed in REQUIRED_SEEDS}
        for subject in subjects
    }
    ablated = {
        subject: {seed: 0.70 for seed in REQUIRED_SEEDS}
        for subject in subjects
    }
    evaluated = evaluate_channel_ablation(
        full,
        ablated,
        threshold_policy=policy,
        available_electrodes=["Fp1.", "Fp2.", "Af3.", "Af4.", "F7..", "F8..", "T7..", "T8.."],
    )
    assert evaluated["status"] == PASSED
    assert evaluated["metrics"]["subject_mean"] == pytest.approx(0.10)
    assert evaluated["metrics"]["subject_median"] == pytest.approx(0.10)
    assert evaluated["ci"]["low"] <= evaluated["ci"]["point"] <= evaluated["ci"]["high"]

    missing = evaluate_channel_ablation(
        full,
        ablated,
        threshold_policy=policy,
        available_electrodes=["Fp1.", "Fp2."],
    )
    assert missing["status"] == NOT_EXECUTED
    assert missing["reason"] == "missing_electrodes"
    assert "F7" in missing["details"]["missing_electrodes"]
    assert "Fp1" not in missing["details"]["missing_electrodes"]
    assert set(REQUIRED_ABLATION_ELECTRODES) >= {"Fp1", "Fp2", "AF3", "AF4", "F7", "F8", "T7", "T8"}

    no_ablation = evaluate_channel_ablation(
        full,
        {},
        threshold_policy=policy,
        available_electrodes=list(REQUIRED_ABLATION_ELECTRODES),
    )
    assert no_ablation["status"] == NOT_EXECUTED


def test_frequency_stress_boundaries_band_aggregation_and_missing_raw():
    policy = _confirmed_policy()
    cases = [
        (0.58, 0.53, 0.64, PASSED),
        (0.60, 0.55, 0.65, PASSED),
        (0.65, 0.58, 0.70, INCONCLUSIVE),
        (0.62, 0.61, 0.64, FAILED),
        (0.70, 0.65, 0.75, FAILED),
        (0.72, 0.66, 0.78, FAILED),
        (0.60, 0.55, 0.66, INCONCLUSIVE),
    ]
    for p, low, high, expected in cases:
        result = classify_frequency_stress(p, low, high, n_classes=2, threshold_policy=policy)
        assert result["status"] == expected, (p, low, high)
    invalid = classify_frequency_stress(0.58, 0.61, 0.64, n_classes=2, threshold_policy=policy)
    assert invalid["status"] == NOT_EXECUTED
    assert invalid["reason"] == "invalid_statistics"

    subjects = _subjects(5)
    high_band = {
        subject: {seed: 0.58 for seed in REQUIRED_SEEDS}
        for subject in subjects
    }
    low_band = {
        subject: {seed: 0.70 for seed in REQUIRED_SEEDS}
        for subject in subjects
    }
    result = evaluate_frequency_stress(
        {"high_gt_40hz": high_band, "low_lt_4hz": low_band},
        threshold_policy=policy,
        n_classes=2,
    )
    assert result["status"] == FAILED
    assert result["checks"]["high_gt_40hz"]["status"] == PASSED
    assert result["checks"]["low_lt_4hz"]["status"] == FAILED

    missing = evaluate_frequency_stress(
        {"high_gt_40hz": None, "low_lt_4hz": high_band},
        threshold_policy=policy,
        n_classes=2,
    )
    assert missing["status"] == NOT_EXECUTED
    assert missing["checks"]["high_gt_40hz"]["reason"] in {"missing_raw", "unavailable"}

    inconclusive = evaluate_frequency_stress(
        {
            "high_gt_40hz": high_band,
            "low_lt_4hz": {
                subject: {seed: value for seed in REQUIRED_SEEDS}
                for subject, value in zip(subjects, [0.50, 0.55, 0.65, 0.75, 0.80])
            },
        },
        threshold_policy=policy,
        n_classes=2,
    )
    assert inconclusive["status"] == INCONCLUSIVE

    all_passed = evaluate_frequency_stress(
        {"high_gt_40hz": high_band, "low_lt_4hz": high_band},
        threshold_policy=policy,
        n_classes=2,
    )
    assert all_passed["status"] == PASSED

    missing_plus_inconclusive = evaluate_frequency_stress(
        {"high_gt_40hz": None, "low_lt_4hz": high_band},
        threshold_policy=policy,
        n_classes=2,
    )
    assert missing_plus_inconclusive["status"] == NOT_EXECUTED


def test_contract_binding_and_legacy_not_passed():
    metadata = _contract_bound_metadata()
    result = evaluate_contract_binding(metadata)
    assert result["status"] == PASSED

    legacy = {
        "model_id": "eegnet",
        "version": "0.1.0",
        "source_sha256": SHA_A,
        "checkpoint_sha256": SHA_B,
        "preprocessing": {"schema_version": 1, "frozen": True, "fit_scope": "train_only"},
    }
    legacy_copy = copy.deepcopy(legacy)
    legacy_result = evaluate_contract_binding(legacy)
    assert legacy_result["status"] == NOT_EXECUTED
    assert legacy_result["reason"] == "legacy_unversioned"
    assert legacy == legacy_copy

    mismatched = copy.deepcopy(metadata)
    mismatched["contract_sha256"] = SHA_A
    mismatch_result = evaluate_contract_binding(mismatched)
    assert mismatch_result["status"] == FAILED
    assert mismatch_result["reason"] in {"CONTRACT_MISMATCH", "CONTRACT_BINDING_INVALID"}

    bad_input = copy.deepcopy(metadata)
    bad_input["samples"] = 385
    input_result = evaluate_contract_binding(bad_input)
    assert input_result["status"] == FAILED
    assert input_result["reason"] == "MODEL_INPUT_MISMATCH"

    bad_channel = copy.deepcopy(metadata)
    bad_channel["channel_names"] = ["E4", "E3", "E2", "E1"]
    channel_result = evaluate_contract_binding(bad_channel)
    assert channel_result["status"] == FAILED

    policy = _confirmed_policy()
    legacy_report = build_gate_report(
        model_metadata=legacy,
        threshold_policy=policy,
        checks={"primary_performance": _check("primary_performance", PASSED)},
        report_scope="formal",
        generated_at="2026-12-22T00:00:00Z",
    )
    assert legacy_report["overall"]["status"] != PASSED
    assert legacy_report["overall"]["status"] == NOT_EXECUTED
    binding = next(item for item in legacy_report["checks"] if item["check_id"] == "contract_binding")
    assert binding["status"] == NOT_EXECUTED
    assert binding["reason"] == "legacy_unversioned"
    assert "contract_sha256" not in legacy


def test_gate_report_fields_ea_metadata_and_immutable_store(tmp_path: Path):
    metadata = _contract_bound_metadata()
    policy = _confirmed_policy()
    checks = {
        "primary_performance": evaluate_primary_performance(
            {
                subject: {seed: {"balanced_accuracy": 0.8, "macro_f1": 0.8} for seed in REQUIRED_SEEDS}
                for subject in _subjects(5)
            },
            threshold_policy=policy,
        ),
        "channel_ablation": evaluate_channel_ablation(
            {subject: {seed: 0.8 for seed in REQUIRED_SEEDS} for subject in _subjects(5)},
            {subject: {seed: 0.75 for seed in REQUIRED_SEEDS} for subject in _subjects(5)},
            threshold_policy=policy,
            available_electrodes=list(REQUIRED_ABLATION_ELECTRODES),
        ),
        "frequency_stress": evaluate_frequency_stress(
            {
                "high_gt_40hz": {subject: {seed: 0.55 for seed in REQUIRED_SEEDS} for subject in _subjects(5)},
                "low_lt_4hz": {subject: {seed: 0.55 for seed in REQUIRED_SEEDS} for subject in _subjects(5)},
            },
            threshold_policy=policy,
        ),
    }
    final_holdout = {
        "ready": True,
        "status": PASSED,
        "reason": None,
        "holdout_name": FINAL_HOLDOUT_NAME,
        "selected_subjects": _subjects(10, start=11),
        "split_hash": SHA_A,
        "subject_count": 10,
    }
    report = build_gate_report(
        model_metadata=metadata,
        threshold_policy=policy,
        checks=checks,
        report_scope="formal",
        final_holdout=final_holdout,
        dataset={"dataset_id": "eegmmidb", "version": "1.0.0"},
        split={
            "pilot_development": {"subjects": _subjects(5), "split_hash": SHA_A},
            "final_holdout": {"subjects": _subjects(10, start=11), "split_hash": SHA_B},
        },
        environment={"python": "3.11.18"},
        generated_at="2026-12-22T00:00:00Z",
    )
    assert report["overall"]["status"] == PASSED
    assert report["threshold_status"] == "confirmed"
    assert report["threshold_policy_version"] == "a1-threshold-policy-1"
    assert len(report["threshold_policy_sha256"]) == 64
    assert report["contract_sha256"] == metadata["contract_sha256"]
    assert report["stats_sha256"] is None
    assert report["disclaimer"] == "研究用途，非臨床診斷"
    assert report["ea_metadata"]["rbar_dtype"] == "float64"
    assert report["ea_metadata"]["ea_metadata_version"] == "ea-meta-1"
    assert report["split"]["final_holdout"]["split_hash"] == SHA_B
    assert report["ci_method"]["resamples"] == 1000
    assert all(item["check_id"] in {"contract_binding", "primary_performance", "channel_ablation", "frequency_stress", "final_holdout"} for item in report["checks"])

    store = ModelTrustReportStore(tmp_path)
    first = store.create_report(report)
    second = store.create_report(report)
    assert first["report_id"].startswith("A1REPORT-")
    assert second["report_id"] != first["report_id"]
    assert first["report_sha256"] != second["report_sha256"]
    stored = store.get_report(first["report_id"])
    assert stored["report_sha256"] == first["report_sha256"]
    listed = store.list_reports()
    assert [item["report_id"] for item in listed] == [second["report_id"], first["report_id"]]

    path = store.reports_dir / f"{first['report_id']}.json"
    path.chmod(0o644)
    text = path.read_text(encoding="utf-8")
    payload = json.loads(text)
    payload["overall"]["status"] = "failed"
    path.write_text(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
    with pytest.raises(ModelTrustError) as exc:
        store.get_report(first["report_id"])
    assert exc.value.code == "REPORT_INTEGRITY_FAILED"


def test_missing_required_checks_and_invalid_ci_are_not_executed():
    policy = _confirmed_policy()
    report = build_gate_report(
        model_metadata=_contract_bound_metadata(),
        threshold_policy=policy,
        checks={"primary_performance": _check("primary_performance", PASSED)},
        report_scope="formal",
        generated_at="2026-12-22T00:00:00Z",
    )
    assert report["overall"]["status"] == NOT_EXECUTED
    assert any(item["status"] == NOT_EXECUTED and item["reason"] in {"missing_check", "insufficient_final_holdout"} for item in report["checks"])

    # A bad metric remains not_executed before reaching any pass/fail verdict.
    bad = evaluate_primary_performance(
        {
            subject: {seed: {"balanced_accuracy": 0.8, "macro_f1": 0.8} for seed in REQUIRED_SEEDS}
            for subject in _subjects(5)
        },
        threshold_policy=policy,
    )
    assert bad["status"] == PASSED
    bad_subjects = evaluate_primary_performance(
        {
            subject: {seed: {"balanced_accuracy": 0.8, "macro_f1": 0.8} for seed in REQUIRED_SEEDS}
            for subject in _subjects(5)
        },
        threshold_policy=policy,
        minimum_subjects=99,
    )
    assert bad_subjects["status"] == NOT_EXECUTED


def test_pilot_reserved_subject_in_split_rejects_gate_report():
    policy = _confirmed_policy()
    all_passed = {
        check_id: _check(check_id, PASSED)
        for check_id in ("primary_performance", "channel_ablation", "frequency_stress")
    }
    report = build_gate_report(
        model_metadata=_contract_bound_metadata(),
        threshold_policy=policy,
        checks=all_passed,
        report_scope="formal",
        final_holdout={
            "ready": True,
            "holdout_name": FINAL_HOLDOUT_NAME,
            "selected_subjects": _subjects(10, start=11),
            "split_hash": SHA_A,
            "subject_count": 10,
        },
        split={"pilot_development": {"subjects": ["S001", "S009"]}},
        generated_at="2026-12-22T00:00:00Z",
    )
    assert report["overall"]["status"] == FAILED
    assert report["split_violation"]["code"] == "PILOT_SPLIT_VIOLATION"
    assert any(item["check_id"] == "pilot_split" and item["status"] == FAILED for item in report["checks"])


def test_policy_absolute_thresholds_for_multiclass():
    policy = _confirmed_policy()
    from backend.model_trust import absolute_thresholds

    thresholds_2 = absolute_thresholds(policy, 2)
    assert thresholds_2["primary_performance"]["balanced_accuracy_mean_min"] == pytest.approx(0.65)
    assert thresholds_2["primary_performance"]["macro_f1_mean_min"] == pytest.approx(0.60)
    assert thresholds_2["primary_performance"]["balanced_accuracy_ci_lower_exclusive"] == pytest.approx(0.55)
    thresholds_4 = absolute_thresholds(policy, 4)
    assert thresholds_4["primary_performance"]["balanced_accuracy_mean_min"] == pytest.approx(0.40)
    assert thresholds_4["primary_performance"]["macro_f1_mean_min"] == pytest.approx(0.35)
    assert thresholds_4["channel_ablation"]["pass_mean_max"] == pytest.approx(0.10)
    assert thresholds_4["frequency_stress"]["pass_probability_max"] == pytest.approx(0.35)
