"""A1 subject-level statistics, CI validity, primary/ablation/stress evaluation."""

from __future__ import annotations

import math
from typing import Any, Mapping, Sequence

import numpy as np

from .errors import ModelTrustError
from .policy import (
    DEFAULT_BOOTSTRAP_RESAMPLES,
    DEFAULT_BOOTSTRAP_SEED,
    DEFAULT_CONFIDENCE,
    MIN_BOOTSTRAP_RESAMPLES,
    MIN_DEVELOPMENT_SUBJECTS,
    MIN_RECORDINGS_PER_SUBJECT,
    MIN_SEEDS,
    MIN_TRIALS_PER_CLASS,
    REQUIRED_ABLATION_ELECTRODES,
    REQUIRED_SEEDS,
    absolute_thresholds,
)

PASSED = "passed"
FAILED = "failed"
INCONCLUSIVE = "inconclusive"
NOT_EXECUTED = "not_executed"


def _error(code: str, message: str, **details: Any) -> ModelTrustError:
    return ModelTrustError(code, message, details)


def _finite(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _error("INVALID_STATISTICS", f"{field} 必須是數值", field=field)
    number = float(value)
    if not math.isfinite(number):
        raise _error("INVALID_STATISTICS", f"{field} 必須是有限數值", field=field)
    return number


def _result(
    check_id: str,
    status: str,
    reason: str | None,
    *,
    threshold_policy: Mapping[str, Any] | None = None,
    **fields: Any,
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "check_id": check_id,
        "status": status,
        "reason": reason,
    }
    if threshold_policy is not None:
        result["threshold_status"] = threshold_policy.get("threshold_status")
    result.update(fields)
    return result


def ci_is_valid(point: Any, low: Any, high: Any) -> bool:
    values: list[float] = []
    for value in (point, low, high):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return False
        number = float(value)
        if not math.isfinite(number):
            return False
        values.append(number)
    point_v, low_v, high_v = values
    return low_v <= high_v and low_v <= point_v <= high_v


def aggregate_seeds_by_subject(subject_seed_values: Mapping[str, Mapping[Any, Any]]) -> dict[str, Any]:
    if not isinstance(subject_seed_values, Mapping) or not subject_seed_values:
        raise _error("INVALID_STATISTICS", "需要至少一位受試者的 seed 結果")
    subjects = sorted(subject_seed_values)
    if any(not isinstance(subject, str) or not subject.strip() for subject in subjects):
        raise _error("INVALID_STATISTICS", "受試者 id 必須是非空字串")
    all_seeds: set[int] = set()
    values_by_subject: dict[str, list[tuple[int, float]]] = {}
    for subject in subjects:
        seeds_raw = subject_seed_values[subject]
        if not isinstance(seeds_raw, Mapping) or not seeds_raw:
            raise _error("INVALID_STATISTICS", f"{subject} 缺少 seed 結果", subject=subject)
        records: list[tuple[int, float]] = []
        for seed, raw_value in seeds_raw.items():
            if isinstance(seed, bool) or not isinstance(seed, int):
                raise _error("INVALID_STATISTICS", f"{subject} 的 seed 必須是整數", subject=subject)
            value = _finite(raw_value, f"{subject}.seed[{seed}]")
            records.append((seed, value))
            all_seeds.add(seed)
        records.sort(key=lambda item: item[0])
        values_by_subject[subject] = records

    per_subject: list[dict[str, Any]] = []
    subject_values: list[float] = []
    seed_variability: list[dict[str, Any]] = []
    for subject in subjects:
        records = values_by_subject[subject]
        values = np.asarray([value for _, value in records], dtype=np.float64)
        mean_value = float(np.mean(values))
        sd = float(np.std(values, ddof=1)) if len(values) > 1 else 0.0
        subject_values.append(mean_value)
        per_subject.append(
            {
                "subject": subject,
                "value": mean_value,
                "seed_values": [{"seed": seed, "value": value} for seed, value in records],
                "seeds": [seed for seed, _ in records],
                "seed_min": float(np.min(values)),
                "seed_max": float(np.max(values)),
                "seed_sd": sd,
            }
        )
        seed_variability.append(
            {
                "subject": subject,
                "min": float(np.min(values)),
                "max": float(np.max(values)),
                "sd": sd,
            }
        )

    global_sd = (
        float(np.std([item["sd"] for item in seed_variability], ddof=1))
        if len(seed_variability) > 1
        else 0.0
    )
    subject_values_arr = np.asarray(subject_values, dtype=np.float64)
    return {
        "subject_count": len(subjects),
        "seed_count": len(all_seeds),
        "seeds": sorted(all_seeds),
        "sample_unit": "subject",
        "subjects": subjects,
        "subject_values": subject_values,
        "subject_mean": float(np.mean(subject_values_arr)),
        "subject_median": float(np.median(subject_values_arr)),
        "per_subject": per_subject,
        "seed_variability": {
            "unit": "subject",
            "per_subject": seed_variability,
            "max_seed_sd": max((item["sd"] for item in seed_variability), default=0.0),
            "mean_seed_sd": float(np.mean([item["sd"] for item in seed_variability])) if seed_variability else 0.0,
            "between_subject_seed_sd": global_sd,
        },
    }


def subject_bootstrap_ci(
    subject_values: Sequence[float],
    *,
    statistic: str = "mean",
    n_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
    confidence: float = DEFAULT_CONFIDENCE,
) -> dict[str, Any]:
    if statistic not in {"mean", "median"}:
        raise _error("INVALID_STATISTICS", f"不支援的 bootstrap statistic：{statistic}")
    if isinstance(n_resamples, bool) or not isinstance(n_resamples, int) or n_resamples < MIN_BOOTSTRAP_RESAMPLES:
        raise _error("INVALID_STATISTICS", f"bootstrap resamples 至少 {MIN_BOOTSTRAP_RESAMPLES}")
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise _error("INVALID_STATISTICS", "bootstrap seed 必須是整數")
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not (0.0 < float(confidence) < 1.0):
        raise _error("INVALID_STATISTICS", "confidence 必須介於 0 與 1")
    values = np.asarray(
        [_finite(value, "subject_values") for value in subject_values],
        dtype=np.float64,
    )
    if values.ndim != 1 or values.size < 1:
        raise _error("INVALID_STATISTICS", "subject_values 不可為空")
    n = int(values.size)
    rng = np.random.default_rng(int(seed))
    indices = rng.integers(0, n, size=(int(n_resamples), n))
    samples = values[indices]
    boot = np.mean(samples, axis=1) if statistic == "mean" else np.median(samples, axis=1)
    alpha = 1.0 - float(confidence)
    low = float(np.percentile(boot, (alpha / 2.0) * 100.0))
    high = float(np.percentile(boot, (1.0 - alpha / 2.0) * 100.0))
    point = float(np.mean(values)) if statistic == "mean" else float(np.median(values))
    return {
        "method": "subject_level_bootstrap_percentile",
        "statistic": statistic,
        "confidence": float(confidence),
        "resamples": int(n_resamples),
        "seed": int(seed),
        "unit": "subject",
        "subject_count": n,
        "point": point,
        "low": low,
        "high": high,
    }


def evaluate_data_sufficiency(
    development_subjects: Sequence[str],
    *,
    recordings_by_subject: Mapping[str, int],
    trials_by_class_by_subject: Mapping[str, Mapping[str, int]],
    seeds: Sequence[int] = REQUIRED_SEEDS,
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
) -> dict[str, Any]:
    subjects = [str(item) for item in development_subjects]
    reasons: list[str] = []
    if len(set(subjects)) < MIN_DEVELOPMENT_SUBJECTS:
        reasons.append("insufficient_development_subjects")
    for subject in subjects:
        recordings = recordings_by_subject.get(subject)
        if isinstance(recordings, bool) or not isinstance(recordings, int) or recordings < MIN_RECORDINGS_PER_SUBJECT:
            reasons.append(f"insufficient_recordings:{subject}")
        class_counts = trials_by_class_by_subject.get(subject)
        if not isinstance(class_counts, Mapping) or not class_counts:
            reasons.append(f"insufficient_trials:{subject}")
        else:
            for label, count in class_counts.items():
                if isinstance(count, bool) or not isinstance(count, int) or count < MIN_TRIALS_PER_CLASS:
                    reasons.append(f"insufficient_trials:{subject}:{label}")
    unique_seeds = {seed for seed in seeds if not isinstance(seed, bool) and isinstance(seed, int)}
    if len(unique_seeds) < MIN_SEEDS:
        reasons.append("insufficient_seeds")
    if isinstance(bootstrap_resamples, bool) or not isinstance(bootstrap_resamples, int) or bootstrap_resamples < MIN_BOOTSTRAP_RESAMPLES:
        reasons.append("insufficient_bootstrap_resamples")
    sufficient = not reasons
    return _result(
        "data_sufficiency",
        PASSED if sufficient else NOT_EXECUTED,
        None if sufficient else "insufficient_data",
        metric="data_sufficiency",
        details={"reasons": reasons},
        subject_count=len(set(subjects)),
        seed_count=len(unique_seeds),
    )


def _primary_result(status: str, reason: str | None, **fields: Any) -> dict[str, Any]:
    return _result("primary_performance", status, reason, **fields)


def evaluate_primary_performance(
    subject_seed_metrics: Mapping[str, Mapping[Any, Mapping[str, Any]]],
    *,
    threshold_policy: Mapping[str, Any],
    n_classes: int = 2,
    seeds: Sequence[int] | None = None,
    minimum_subjects: int | None = None,
    minimum_seeds: int = MIN_SEEDS,
) -> dict[str, Any]:
    thresholds = absolute_thresholds(threshold_policy, n_classes)
    expected_seeds = list(seeds) if seeds is not None else list(REQUIRED_SEEDS)
    if len(set(expected_seeds)) < minimum_seeds:
        return _primary_result(
            NOT_EXECUTED,
            "insufficient_data",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"missing": "seeds"},
        )
    if not isinstance(subject_seed_metrics, Mapping) or not subject_seed_metrics:
        return _primary_result(
            NOT_EXECUTED,
            "insufficient_data",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"missing": "subjects"},
        )
    subjects = sorted(subject_seed_metrics)
    min_subjects = minimum_subjects if minimum_subjects is not None else MIN_DEVELOPMENT_SUBJECTS
    if len(subjects) < min_subjects:
        return _primary_result(
            NOT_EXECUTED,
            "insufficient_data",
            threshold_status=threshold_policy.get("threshold_status"),
            details={
                "missing": "subjects",
                "subjects": len(subjects),
                "subject_count": len(subjects),
                "minimum": min_subjects,
            },
        )

    ba_by_subject: dict[str, dict[int, float]] = {}
    f1_by_subject: dict[str, dict[int, float]] = {}
    try:
        for subject in subjects:
            seed_data = subject_seed_metrics[subject]
            if not isinstance(seed_data, Mapping):
                raise _error("INVALID_STATISTICS", f"{subject} seed 資料格式無效")
            missing = [seed for seed in expected_seeds if seed not in seed_data]
            if missing:
                return _primary_result(
                    NOT_EXECUTED,
                    "insufficient_data",
                    threshold_status=threshold_policy.get("threshold_status"),
                    details={"missing": "seeds", "subject": subject, "seeds": missing},
                )
            ba_values: dict[int, float] = {}
            f1_values: dict[int, float] = {}
            for seed in expected_seeds:
                record = seed_data[seed]
                if not isinstance(record, Mapping):
                    raise _error("INVALID_STATISTICS", f"{subject}.seed[{seed}] 必須是物件")
                ba_raw = record.get("balanced_accuracy", record.get("balancedAccuracy"))
                f1_raw = record.get("macro_f1", record.get("macroF1"))
                ba_values[seed] = _finite(ba_raw, f"{subject}.{seed}.balanced_accuracy")
                f1_values[seed] = _finite(f1_raw, f"{subject}.{seed}.macro_f1")
            ba_by_subject[subject] = ba_values
            f1_by_subject[subject] = f1_values

        ba_agg = aggregate_seeds_by_subject(ba_by_subject)
        f1_agg = aggregate_seeds_by_subject(f1_by_subject)
    except ModelTrustError as exc:
        return _primary_result(
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"error": exc.to_dict()},
        )

    bootstrap = threshold_policy["procedure"]["bootstrap"]
    try:
        ci = subject_bootstrap_ci(
            ba_agg["subject_values"],
            n_resamples=int(bootstrap["resamples"]),
            seed=int(bootstrap["seed"]),
            confidence=float(bootstrap["confidence"]),
        )
    except ModelTrustError as exc:
        return _primary_result(
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"error": exc.to_dict()},
        )
    if not ci_is_valid(ci["point"], ci["low"], ci["high"]):
        return _primary_result(
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"ci": ci},
        )

    mean_ba = ba_agg["subject_mean"]
    mean_f1 = f1_agg["subject_mean"]
    ba_threshold = thresholds["primary_performance"]
    passed = (
        mean_ba >= ba_threshold["balanced_accuracy_mean_min"]
        and mean_f1 >= ba_threshold["macro_f1_mean_min"]
        and ci["low"] > ba_threshold["balanced_accuracy_ci_lower_exclusive"]
    )
    return _primary_result(
        PASSED if passed else FAILED,
        None if passed else "primary_performance_below_threshold",
        threshold_status=threshold_policy.get("threshold_status"),
        metric="balanced_accuracy",
        metrics={
            "balanced_accuracy_mean": mean_ba,
            "macro_f1_mean": mean_f1,
            "balanced_accuracy_ci_low": ci["low"],
            "balanced_accuracy_ci_high": ci["high"],
            "chance": thresholds["chance"],
        },
        ci={
            "point": ci["point"],
            "low": ci["low"],
            "high": ci["high"],
            "confidence": ci["confidence"],
            "resamples": ci["resamples"],
            "seed": ci["seed"],
            "method": ci["method"],
        },
        threshold=ba_threshold,
        subject_count=ba_agg["subject_count"],
        seed_count=ba_agg["seed_count"],
        seeds=ba_agg["seeds"],
        n_classes=n_classes,
        per_subject=ba_agg["per_subject"],
        seed_variability={
            "balanced_accuracy": ba_agg["seed_variability"],
            "macro_f1": f1_agg["seed_variability"],
        },
    )


def classify_channel_ablation(
    mean_delta: Any,
    ci_low: Any,
    ci_high: Any,
    threshold_policy: Mapping[str, Any],
) -> dict[str, Any]:
    if not ci_is_valid(mean_delta, ci_low, ci_high):
        return _result(
            "channel_ablation",
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            ci={"point": mean_delta, "low": ci_low, "high": ci_high},
        )
    point = float(mean_delta)
    low = float(ci_low)
    high = float(ci_high)
    threshold = threshold_policy["thresholds"]["channel_ablation"]
    if point <= float(threshold["pass_mean_max"]) + 1e-12 and high <= float(threshold["pass_ci_upper_max"]) + 1e-12:
        status, reason = PASSED, None
    elif point >= float(threshold["fail_mean_min"]) - 1e-12 or low > float(threshold["fail_ci_lower_min_exclusive"]) + 1e-12:
        status, reason = FAILED, "ablation_drop"
    else:
        status, reason = INCONCLUSIVE, "ci_uncertain"
    return _result(
        "channel_ablation",
        status,
        reason,
        threshold_status=threshold_policy.get("threshold_status"),
        metric="ablation_delta_mean",
        metrics={"subject_mean_delta": point},
        ci={"point": point, "low": low, "high": high},
        threshold=dict(threshold),
    )


def _normalize_electrode(name: str) -> str:
    return str(name).strip().rstrip(".").strip().lower()


def evaluate_channel_ablation(
    full_subject_seed_ba: Mapping[str, Mapping[Any, Any]],
    ablated_subject_seed_ba: Mapping[str, Mapping[Any, Any]],
    *,
    threshold_policy: Mapping[str, Any],
    available_electrodes: Sequence[str],
    required_electrodes: Sequence[str] = REQUIRED_ABLATION_ELECTRODES,
    seeds: Sequence[int] | None = None,
    minimum_subjects: int = MIN_DEVELOPMENT_SUBJECTS,
) -> dict[str, Any]:
    available = {_normalize_electrode(item) for item in available_electrodes}
    missing = [name for name in required_electrodes if _normalize_electrode(name) not in available]
    if missing:
        return _result(
            "channel_ablation",
            NOT_EXECUTED,
            "missing_electrodes",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"missing_electrodes": sorted(missing)},
            threshold=dict(threshold_policy["thresholds"]["channel_ablation"]),
        )
    if not isinstance(ablated_subject_seed_ba, Mapping) or not ablated_subject_seed_ba:
        return _result(
            "channel_ablation",
            NOT_EXECUTED,
            "missing_ablation",
            threshold_status=threshold_policy.get("threshold_status"),
        )
    expected_seeds = list(seeds) if seeds is not None else list(REQUIRED_SEEDS)
    subjects = sorted(set(full_subject_seed_ba) & set(ablated_subject_seed_ba))
    if len(subjects) < minimum_subjects or len(set(expected_seeds)) < MIN_SEEDS:
        return _result(
            "channel_ablation",
            NOT_EXECUTED,
            "insufficient_data",
            threshold_status=threshold_policy.get("threshold_status"),
            details={
                "subject_count": len(subjects),
                "seed_count": len(set(expected_seeds)),
                "minimum_subjects": minimum_subjects,
            },
        )
    deltas: dict[str, dict[int, float]] = {}
    try:
        for subject in subjects:
            full_seeds = full_subject_seed_ba.get(subject)
            ablated_seeds = ablated_subject_seed_ba.get(subject)
            if not isinstance(full_seeds, Mapping) or not isinstance(ablated_seeds, Mapping):
                return _result(
                    "channel_ablation",
                    NOT_EXECUTED,
                    "missing_ablation",
                    threshold_status=threshold_policy.get("threshold_status"),
                    details={"subject": subject},
                )
            subject_deltas: dict[int, float] = {}
            for seed in expected_seeds:
                if seed not in full_seeds or seed not in ablated_seeds:
                    return _result(
                        "channel_ablation",
                        NOT_EXECUTED,
                        "insufficient_data",
                        threshold_status=threshold_policy.get("threshold_status"),
                        details={"subject": subject, "missing_seed": seed},
                    )
                full_value = _finite(full_seeds[seed], f"{subject}.{seed}.full")
                ablated_value = _finite(ablated_seeds[seed], f"{subject}.{seed}.ablated")
                subject_deltas[seed] = full_value - ablated_value
            deltas[subject] = subject_deltas
        aggregated = aggregate_seeds_by_subject(deltas)
        bootstrap = threshold_policy["procedure"]["bootstrap"]
        ci = subject_bootstrap_ci(
            aggregated["subject_values"],
            n_resamples=int(bootstrap["resamples"]),
            seed=int(bootstrap["seed"]),
            confidence=float(bootstrap["confidence"]),
        )
    except ModelTrustError as exc:
        return _result(
            "channel_ablation",
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            details={"error": exc.to_dict()},
        )
    if not ci_is_valid(ci["point"], ci["low"], ci["high"]):
        return _result(
            "channel_ablation",
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            ci=ci,
        )
    checked = classify_channel_ablation(
        aggregated["subject_mean"],
        ci["low"],
        ci["high"],
        threshold_policy,
    )
    checked.update(
        {
            "metrics": {
                "subject_mean": aggregated["subject_mean"],
                "subject_median": aggregated["subject_median"],
                "subject_mean_delta": aggregated["subject_mean"],
                "subject_median_delta": aggregated["subject_median"],
            },
            "ci": {
                "point": ci["point"],
                "low": ci["low"],
                "high": ci["high"],
                "confidence": ci["confidence"],
                "resamples": ci["resamples"],
                "seed": ci["seed"],
                "method": ci["method"],
            },
            "subject_count": aggregated["subject_count"],
            "seed_count": aggregated["seed_count"],
            "seeds": aggregated["seeds"],
            "per_subject": aggregated["per_subject"],
            "seed_variability": aggregated["seed_variability"],
        }
    )
    return checked


def classify_frequency_stress(
    probability: Any,
    ci_low: Any,
    ci_high: Any,
    *,
    n_classes: int,
    threshold_policy: Mapping[str, Any],
) -> dict[str, Any]:
    thresholds = absolute_thresholds(threshold_policy, n_classes)
    if not ci_is_valid(probability, ci_low, ci_high):
        return _result(
            "frequency_stress",
            NOT_EXECUTED,
            "invalid_statistics",
            threshold_status=threshold_policy.get("threshold_status"),
            ci={"point": probability, "low": ci_low, "high": ci_high},
        )
    point = float(probability)
    low = float(ci_low)
    high = float(ci_high)
    threshold = thresholds["frequency_stress"]
    if point <= float(threshold["pass_probability_max"]) + 1e-12 and high <= float(threshold["pass_ci_upper_max"]) + 1e-12:
        status, reason = PASSED, None
    elif point >= float(threshold["fail_probability_min"]) - 1e-12 or low > float(threshold["fail_ci_lower_exclusive"]) + 1e-12:
        status, reason = FAILED, "stress_above_chance"
    else:
        status, reason = INCONCLUSIVE, "ci_uncertain"
    return _result(
        "frequency_stress",
        status,
        reason,
        threshold_status=threshold_policy.get("threshold_status"),
        metric="stress_probability",
        metrics={"probability": point, "chance": thresholds["chance"]},
        ci={"point": point, "low": low, "high": high},
        threshold=threshold,
    )


def evaluate_frequency_stress(
    band_subject_seed_probabilities: Mapping[str, Mapping[str, Mapping[Any, Any]] | None],
    *,
    threshold_policy: Mapping[str, Any],
    n_classes: int = 2,
    seeds: Sequence[int] | None = None,
    minimum_subjects: int = MIN_DEVELOPMENT_SUBJECTS,
    unavailable_reasons: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    if not isinstance(band_subject_seed_probabilities, Mapping) or not band_subject_seed_probabilities:
        return _result(
            "frequency_stress",
            NOT_EXECUTED,
            "missing_bands",
            threshold_status=threshold_policy.get("threshold_status"),
            checks={},
        )
    expected_seeds = list(seeds) if seeds is not None else list(REQUIRED_SEEDS)
    band_results: dict[str, dict[str, Any]] = {}
    for band_name in sorted(band_subject_seed_probabilities):
        raw_values = band_subject_seed_probabilities[band_name]
        if raw_values is None:
            reason = (unavailable_reasons or {}).get(band_name, "missing_raw")
            band_results[band_name] = _result(
                "frequency_stress_band",
                NOT_EXECUTED,
                reason,
                threshold_status=threshold_policy.get("threshold_status"),
                band=band_name,
            )
            continue
        if not isinstance(raw_values, Mapping) or len(raw_values) < minimum_subjects:
            band_results[band_name] = _result(
                "frequency_stress_band",
                NOT_EXECUTED,
                "insufficient_data",
                threshold_status=threshold_policy.get("threshold_status"),
                band=band_name,
                details={"subject_count": len(raw_values) if isinstance(raw_values, Mapping) else 0},
            )
            continue
        subject_values: dict[str, dict[int, float]] = {}
        missing_seed = False
        for subject, seed_map in raw_values.items():
            if not isinstance(seed_map, Mapping):
                band_results[band_name] = _result(
                    "frequency_stress_band",
                    NOT_EXECUTED,
                    "invalid_statistics",
                    threshold_status=threshold_policy.get("threshold_status"),
                    band=band_name,
                    details={"subject": subject},
                )
                missing_seed = True
                break
            if any(seed not in seed_map for seed in expected_seeds):
                band_results[band_name] = _result(
                    "frequency_stress_band",
                    NOT_EXECUTED,
                    "insufficient_data",
                    threshold_status=threshold_policy.get("threshold_status"),
                    band=band_name,
                    details={"subject": subject, "missing": "seeds"},
                )
                missing_seed = True
                break
            try:
                subject_values[subject] = {
                    seed: _finite(seed_map[seed], f"{band_name}.{subject}.{seed}")
                    for seed in expected_seeds
                }
            except ModelTrustError as exc:
                band_results[band_name] = _result(
                    "frequency_stress_band",
                    NOT_EXECUTED,
                    "invalid_statistics",
                    threshold_status=threshold_policy.get("threshold_status"),
                    band=band_name,
                    details={"error": exc.to_dict()},
                )
                missing_seed = True
                break
        if missing_seed:
            continue
        if len(subject_values) < minimum_subjects or len(set(expected_seeds)) < MIN_SEEDS:
            band_results[band_name] = _result(
                "frequency_stress_band",
                NOT_EXECUTED,
                "insufficient_data",
                threshold_status=threshold_policy.get("threshold_status"),
                band=band_name,
                details={"subject_count": len(subject_values)},
            )
            continue
        try:
            aggregated = aggregate_seeds_by_subject(subject_values)
            bootstrap = threshold_policy["procedure"]["bootstrap"]
            ci = subject_bootstrap_ci(
                aggregated["subject_values"],
                n_resamples=int(bootstrap["resamples"]),
                seed=int(bootstrap["seed"]),
                confidence=float(bootstrap["confidence"]),
            )
            classified = classify_frequency_stress(
                aggregated["subject_mean"],
                ci["low"],
                ci["high"],
                n_classes=n_classes,
                threshold_policy=threshold_policy,
            )
        except ModelTrustError as exc:
            band_results[band_name] = _result(
                "frequency_stress_band",
                NOT_EXECUTED,
                "invalid_statistics",
                threshold_status=threshold_policy.get("threshold_status"),
                band=band_name,
                details={"error": exc.to_dict()},
            )
            continue
        classified.update(
            {
                "band": band_name,
                "subject_count": aggregated["subject_count"],
                "seed_count": aggregated["seed_count"],
                "seeds": aggregated["seeds"],
                "per_subject": aggregated["per_subject"],
                "seed_variability": aggregated["seed_variability"],
            }
        )
        band_results[band_name] = classified

    statuses = [item["status"] for item in band_results.values()]
    if FAILED in statuses:
        overall_status, overall_reason = FAILED, next(
            (item.get("reason") for item in band_results.values() if item["status"] == FAILED and item.get("reason")),
            "stress_band_failed",
        )
    elif NOT_EXECUTED in statuses:
        overall_status, overall_reason = NOT_EXECUTED, next(
            (item.get("reason") for item in band_results.values() if item["status"] == NOT_EXECUTED and item.get("reason")),
            "missing_raw",
        )
    elif INCONCLUSIVE in statuses:
        overall_status, overall_reason = INCONCLUSIVE, "ci_uncertain"
    elif statuses and all(status == PASSED for status in statuses):
        overall_status, overall_reason = PASSED, None
    else:
        overall_status, overall_reason = NOT_EXECUTED, "missing_bands"
    return _result(
        "frequency_stress",
        overall_status,
        overall_reason,
        threshold_status=threshold_policy.get("threshold_status"),
        checks=band_results,
        threshold=absolute_thresholds(threshold_policy, n_classes)["frequency_stress"],
    )
