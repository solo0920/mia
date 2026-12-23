"""Research experiments for the PyTorch workbench.

Supports multi-seed runs, subject-wise k-fold cross-validation and
inference-time channel ablation. All outputs are research diagnostics: they do
not replace the A1 Model Trust Gate and never claim clinical validity.
"""

from __future__ import annotations

import math
import re
from typing import Any, Mapping, Sequence

import numpy as np

from .errors import WorkbenchError

EXPERIMENT_ID_RE = re.compile(r"^PTEXP-[0-9]{4,}$")
EXPERIMENT_KINDS = ("multi_seed", "k_fold", "ablation", "sweep")
MAX_SWEEP_VARIANTS = 8
MAX_SEEDS = 10
MIN_FOLDS = 2
MAX_FOLDS = 5
MAX_TRIALS = 30
DEFAULT_SEEDS = (42, 43, 44, 45, 46)
REQUIRED_ABLATION_ELECTRODES = ("Fp1", "Fp2", "AF3", "AF4", "F7", "F8", "T7", "T8")
EXPERIMENT_DISCLAIMER = (
    "研究用途，非臨床診斷；多 seed／k-fold／channel ablation 僅為研究診斷，"
    "不取代 A1 Model Trust Gate，也不代表因果或臨床效果。"
)
SMALL_SAMPLE_NOTE = (
    "受試者少於 5 位或 seed 少於 5 個，統計變異大，僅供流程驗證，不得作為模型有效性結論。"
)


def normalize_experiment_kind(raw: Any) -> str:
    if not isinstance(raw, str) or raw.strip().lower() not in EXPERIMENT_KINDS:
        raise WorkbenchError(
            "EXPERIMENT_KIND_INVALID",
            "kind 必須是 multi_seed、k_fold、ablation 或 sweep",
        )
    return raw.strip().lower()


SWEEP_PARAMETER_RULES: dict[str, tuple[bool, float, float]] = {
    "epochs": (True, 1, 50),
    "batchSize": (True, 1, 512),
    "learningRate": (False, 1e-6, 1.0),
    "maxFilesPerSubject": (True, 1, 64),
    "maxEpochsPerRecording": (True, 1, 512),
    "f1": (True, 1, 128),
    "d": (True, 1, 8),
    "f2": (True, 1, 256),
    "kernelLength": (True, 3, 513),
    "dropout": (False, 0.0, 0.95),
    "gradientAccumulationSteps": (True, 1, 16),
    "gradientClipNorm": (False, 0.0, 100.0),
    "earlyStoppingPatience": (True, 0, 20),
    "lrSchedulerStepSize": (True, 1, 50),
    "lrSchedulerGamma": (False, 0.01, 0.99),
}


def _sweep_value(parameter: str, value: Any) -> int | float:
    if parameter not in SWEEP_PARAMETER_RULES:
        raise WorkbenchError(
            "EXPERIMENT_SWEEP_INVALID",
            f"sweepParameter 不支援：{parameter}（可用：{', '.join(sorted(SWEEP_PARAMETER_RULES))}）",
        )
    is_integer, minimum, maximum = SWEEP_PARAMETER_RULES[parameter]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", f"sweepValues 中 {parameter} 必須是數值")
    number = float(value)
    if not math.isfinite(number) or number < minimum or number > maximum:
        raise WorkbenchError(
            "EXPERIMENT_SWEEP_INVALID",
            f"sweepValues 中 {parameter}={value} 必須介於 {minimum}–{maximum}",
        )
    if is_integer:
        if not float(number).is_integer():
            raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", f"{parameter} 掃描值必須是整數")
        return int(number)
    return round(number, 12)


def _format_sweep_value(value: Any) -> str:
    if isinstance(value, float):
        text = f"{value:.8g}"
        return "0" if text in {"-0", "-0.0"} else text
    return str(value)


def normalize_sweep(raw_parameter: Any, raw_values: Any, config: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(raw_parameter, str) or raw_parameter.strip() == "":
        raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", "sweep 需要 sweepParameter")
    parameter = raw_parameter.strip()
    if parameter not in SWEEP_PARAMETER_RULES:
        raise WorkbenchError(
            "EXPERIMENT_SWEEP_INVALID",
            f"sweepParameter 不支援：{parameter}",
        )
    if isinstance(raw_values, str):
        raw_list: list[Any] = [part.strip() for part in raw_values.split(",") if part.strip() != ""]
    elif isinstance(raw_values, (list, tuple)):
        raw_list = list(raw_values)
    else:
        raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", "sweepValues 必須是非空數值陣列")
    if not raw_list:
        raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", "sweepValues 至少需要一個數值")
    parsed: list[int | float] = []
    for item in raw_list:
        if isinstance(item, str):
            try:
                numeric: Any = float(item) if parameter not in {
                    "epochs", "batchSize", "maxFilesPerSubject", "maxEpochsPerRecording",
                    "f1", "d", "f2", "kernelLength", "gradientAccumulationSteps",
                    "earlyStoppingPatience", "lrSchedulerStepSize",
                } else int(item)
            except ValueError as exc:
                raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", f"sweepValues 無效：{item}") from exc
        else:
            numeric = item
        parsed.append(_sweep_value(parameter, numeric))
    if len(parsed) > MAX_SWEEP_VARIANTS:
        raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", f"sweepValues 最多 {MAX_SWEEP_VARIANTS} 個值")
    baseline = _sweep_value(parameter, config.get(parameter, 0))
    unique: list[int | float] = []
    for value in parsed:
        if value not in unique:
            unique.append(value)
    if baseline not in unique:
        unique.insert(0, baseline)
    if len(unique) < 2:
        raise WorkbenchError("EXPERIMENT_SWEEP_INVALID", "sweep 至少需要兩個不同數值（含基準值）")
    variants = [
        {"variant": "baseline" if value == baseline else f"{parameter}={_format_sweep_value(value)}", "value": value}
        for value in unique
    ]
    return {
        "parameter": parameter,
        "baselineValue": baseline,
        "values": [variant["value"] for variant in variants],
        "variants": variants,
    }


def paired_significance(
    baseline_values: Sequence[float],
    candidate_values: Sequence[float],
    *,
    alpha: float = 0.05,
) -> dict[str, Any]:
    """Two-sided paired t-test with bootstrap CI and Cohen's d on paired differences."""
    n = min(len(baseline_values), len(candidate_values))
    baseline = [float(value) for value in baseline_values[:n]]
    candidate = [float(value) for value in candidate_values[:n]]
    deltas = [candidate[index] - baseline[index] for index in range(n)]
    if len(deltas) < 2:
        return {
            "available": False,
            "reason": "insufficient_paired_subjects",
            "pairedSubjectCount": len(deltas),
            "n": len(deltas),
            "alpha": float(alpha),
            "significant": False,
            "test": "paired_t_test",
        }
    mean_delta = float(np.mean(deltas))
    std_delta = float(np.std(deltas, ddof=1))
    if std_delta <= 1e-12:
        t_stat = 0.0 if abs(mean_delta) <= 1e-12 else float("inf") * (1 if mean_delta > 0 else -1)
        p_value = 1.0 if abs(mean_delta) <= 1e-12 else 0.0
    else:
        t_stat = mean_delta / (std_delta / math.sqrt(len(deltas)))
        try:
            from scipy.stats import t as student_t

            p_value = float(2.0 * student_t.sf(abs(t_stat), df=len(deltas) - 1))
        except Exception:
            # Normal approximation fallback when SciPy is unavailable.
            z = abs(t_stat)
            p_value = float(math.erfc(z / math.sqrt(2.0)))
    p_value = max(0.0, min(1.0, p_value))
    d_value = _cohens_d(deltas)
    return {
        "available": True,
        "pairedSubjectCount": len(deltas),
        "n": len(deltas),
        "meanDelta": round(mean_delta, 6),
        "medianDelta": round(float(np.median(deltas)), 6),
        "deltaStd": round(std_delta, 6),
        "tStatistic": round(float(t_stat), 6) if math.isfinite(float(t_stat)) else (1e9 if t_stat > 0 else -1e9),
        "pValue": round(p_value, 8),
        "alpha": float(alpha),
        "significant": bool(p_value < float(alpha)),
        "ci": _bootstrap(deltas),
        "cohensD": _cohens_d(deltas),
        "deltas": [round(value, 6) for value in deltas],
        "test": "paired_t_test",
        "note": "配對檢定以共同測試受試者為單位；小樣本僅供研究選型，不代表臨床效果。",
    }


def normalize_seeds(raw: Any, *, default: Sequence[int], field: str = "seeds") -> list[int]:
    values_raw: Sequence[Any]
    if raw is None:
        values_raw = list(default)
    elif isinstance(raw, (list, tuple)):
        values_raw = list(raw)
    else:
        raise WorkbenchError("EXPERIMENT_SEEDS_INVALID", f"{field} 必須是整數陣列")
    if len(values_raw) == 0:
        values_raw = list(default)
    if len(values_raw) > MAX_SEEDS:
        raise WorkbenchError("EXPERIMENT_SEEDS_INVALID", f"{field} 最多 {MAX_SEEDS} 個")
    values: list[int] = []
    seen: set[int] = set()
    for item in values_raw:
        if isinstance(item, bool) or not isinstance(item, int):
            raise WorkbenchError("EXPERIMENT_SEEDS_INVALID", f"{field} 的每個 seed 必須是整數")
        if item < 0 or item > 2147483647:
            raise WorkbenchError("EXPERIMENT_SEEDS_INVALID", f"{field} 必須介於 0–2147483647")
        if item in seen:
            raise WorkbenchError("EXPERIMENT_SEEDS_INVALID", f"{field} 不可重複：{item}")
        seen.add(item)
        values.append(item)
    return values


def normalize_folds(raw: Any, subject_count: int) -> int:
    if subject_count < 4:
        raise WorkbenchError(
            "EXPERIMENT_DATASET_INVALID",
            "subject-wise k-fold 至少需要 4 位受試者",
        )
    if raw is None:
        folds = min(MAX_FOLDS, max(MIN_FOLDS, subject_count - 2))
    else:
        if isinstance(raw, bool) or not isinstance(raw, int) or raw < MIN_FOLDS or raw > MAX_FOLDS:
            raise WorkbenchError(
                "EXPERIMENT_FOLDS_INVALID",
                f"folds 必須是 {MIN_FOLDS}–{MAX_FOLDS} 的整數",
            )
        folds = raw
    fold_size = int(math.ceil(subject_count / folds))
    if folds > subject_count or subject_count - fold_size < 2:
        raise WorkbenchError(
            "EXPERIMENT_FOLDS_INVALID",
            "k-fold 每折保留測試後，仍需至少 2 位受試者可作為 train／validation",
        )
    return folds


def normalize_ablation_channels(raw: Any) -> list[str]:
    if raw is None:
        values = list(REQUIRED_ABLATION_ELECTRODES)
    elif isinstance(raw, str):
        values = [part.strip() for part in raw.split(",") if part.strip()]
    elif isinstance(raw, (list, tuple)):
        values = [part.strip() for part in raw if isinstance(part, str) and part.strip()]
    else:
        raise WorkbenchError("EXPERIMENT_ABLATION_INVALID", "ablationChannels 必須是通道名稱陣列")
    if not values:
        raise WorkbenchError("EXPERIMENT_ABLATION_INVALID", "ablationChannels 至少需要一個通道")
    if len(values) > 64:
        raise WorkbenchError("EXPERIMENT_ABLATION_INVALID", "ablationChannels 最多 64 個通道")
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        if len(value) > 64:
            raise WorkbenchError("EXPERIMENT_ABLATION_INVALID", "通道名稱過長")
        key = value.rstrip(".").strip().lower()
        if not key or key in seen:
            continue
        seen.add(key)
        result.append(value)
    if not result:
        raise WorkbenchError("EXPERIMENT_ABLATION_INVALID", "ablationChannels 至少需要一個有效通道")
    return result


def split_subjects_kfold(subjects: Sequence[str], folds: int) -> list[dict[str, Any]]:
    ordered = sorted(dict.fromkeys(str(subject) for subject in subjects))
    if folds < 2 or folds > len(ordered):
        raise WorkbenchError("EXPERIMENT_FOLDS_INVALID", "folds 超過可用受試者數")
    groups: list[list[str]] = [[] for _ in range(folds)]
    for index, subject in enumerate(ordered):
        groups[index % folds].append(subject)
    result: list[dict[str, Any]] = []
    for fold_index, test_group in enumerate(groups, start=1):
        remaining = [subject for subject in ordered if subject not in test_group]
        if len(remaining) < 2:
            raise WorkbenchError(
                "EXPERIMENT_FOLDS_INVALID",
                "k-fold 每折保留測試後，仍需至少 2 位受試者可作為 train／validation",
            )
        validation = [remaining[-1]]
        train = remaining[:-1]
        result.append(
            {
                "fold": fold_index,
                "train": train,
                "validation": validation,
                "test": list(test_group),
            }
        )
    return result


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _mean(values: Sequence[float]) -> float | None:
    return float(np.mean(values)) if values else None


def _std(values: Sequence[float]) -> float | None:
    if not values:
        return None
    return float(np.std(values, ddof=1)) if len(values) > 1 else 0.0


def _bootstrap(values: Sequence[float]) -> dict[str, Any]:
    if len(values) < 2:
        return {
            "available": False,
            "reason": "insufficient_subjects",
            "subject_count": len(values),
        }
    from backend.model_trust.statistics import subject_bootstrap_ci

    ci = subject_bootstrap_ci(list(values), n_resamples=1000, seed=20261222, confidence=0.95)
    return {
        "available": True,
        **ci,
        "subject_count": len(values),
    }


def _cohens_d(values: Sequence[float]) -> float | None:
    if len(values) < 2:
        return None
    mean = float(np.mean(values))
    sd = float(np.std(values, ddof=1))
    if sd <= 1e-12:
        return 0.0 if abs(mean) <= 1e-12 else None
    return mean / sd


def trial_metrics_from_result(result: Mapping[str, Any]) -> dict[str, float]:
    metric_names = (
        "balancedAccuracy",
        "accuracy",
        "macroF1",
        "cohenKappa",
        "aurocMacro",
        "auprcMacro",
        "ece",
        "brierScore",
    )
    metrics: dict[str, float] = {}
    for name in metric_names:
        value = _finite_number(result.get(name))
        if value is not None:
            metrics[name] = value
    for item in result.get("metrics") or []:
        if not isinstance(item, Mapping):
            continue
        name = item.get("name")
        if name not in metric_names or name in metrics:
            continue
        value = _finite_number(item.get("value"))
        if value is not None:
            metrics[str(name)] = value
    return metrics


def build_trial(
    *,
    trial_id: str,
    variant: str,
    seed: int,
    fold: int | None,
    train_subjects: Sequence[str],
    validation_subjects: Sequence[str],
    test_subjects: Sequence[str],
    result: Mapping[str, Any],
    checkpoint_sha256: str | None = None,
    error: str | None = None,
) -> dict[str, Any]:
    status = "completed" if error is None and result.get("status") == "completed" else "failed"
    per_subject: list[dict[str, Any]] = []
    raw_per_subject = result.get("perSubject")
    if isinstance(raw_per_subject, list):
        for item in raw_per_subject:
            if not isinstance(item, Mapping):
                continue
            subject = item.get("subject")
            if not isinstance(subject, str) or not subject.strip():
                continue
            entry: dict[str, Any] = {"subject": subject}
            for key in ("balancedAccuracy", "accuracy", "macroF1", "cohenKappa"):
                value = _finite_number(item.get(key))
                if value is not None:
                    entry[key] = value
            count = item.get("epochCount")
            if isinstance(count, int) and not isinstance(count, bool):
                entry["epochCount"] = count
            per_subject.append(entry)
    return {
        "trialId": trial_id,
        "variant": variant,
        "seed": seed,
        "fold": fold,
        "status": status,
        "trainSubjects": list(train_subjects),
        "validationSubjects": list(validation_subjects),
        "testSubjects": list(test_subjects),
        "metrics": trial_metrics_from_result(result),
        "perSubject": per_subject,
        "epochCount": result.get("epochCount"),
        "fileCount": result.get("fileCount"),
        "durationMs": result.get("durationMs"),
        "checkpointSha256": checkpoint_sha256 or result.get("checkpointSha256"),
        "ablatedChannels": list(result.get("ablatedChannels") or []),
        "error": error or (None if status == "completed" else str(result.get("error") or "實驗 trial 失敗")),
    }


def _variant_summary(trials: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    completed = [trial for trial in trials if trial.get("status") == "completed"]
    if not completed:
        return {
            "trialCount": len(trials),
            "completedTrials": 0,
            "seedCount": 0,
            "subjectCount": 0,
            "metrics": {},
            "subjects": [],
            "ci": {"available": False, "reason": "no_completed_trials", "subject_count": 0},
        }
    subject_values: dict[str, dict[str, list[float]]] = {}
    for trial in completed:
        for item in trial.get("perSubject") or []:
            if not isinstance(item, Mapping):
                continue
            subject = item.get("subject")
            if not isinstance(subject, str) or not subject:
                continue
            bucket = subject_values.setdefault(subject, {"balancedAccuracy": [], "macroF1": []})
            for key in ("balancedAccuracy", "macroF1"):
                value = _finite_number(item.get(key))
                if value is not None:
                    bucket[key].append(value)
    metric_summaries: dict[str, Any] = {}
    metric_names = ("balancedAccuracy", "macroF1", "accuracy", "cohenKappa", "aurocMacro", "auprcMacro", "ece", "brierScore")
    for name in metric_names:
        values = [
            value
            for trial in completed
            for value in [_finite_number((trial.get("metrics") or {}).get(name))]
            if value is not None
        ]
        if not values:
            continue
        metric_summaries[name] = {
            "mean": _mean(values),
            "std": _std(values),
            "min": float(min(values)),
            "max": float(max(values)),
            "count": len(values),
        }
    ba_values = [
        value
        for trial in completed
        for value in [_finite_number((trial.get("metrics") or {}).get("balancedAccuracy"))]
        if value is not None
    ]
    subjects = []
    subject_means: list[float] = []
    for subject in sorted(subject_values):
        bucket = subject_values[subject]
        ba_mean = _mean(bucket["balancedAccuracy"])
        f1_mean = _mean(bucket["macroF1"])
        if ba_mean is not None:
            subject_means.append(ba_mean)
        subjects.append(
            {
                "subject": subject,
                "balancedAccuracy": ba_mean,
                "macroF1": f1_mean,
                "trialCount": max(len(bucket["balancedAccuracy"]), len(bucket["macroF1"])),
            }
        )
    ci = _bootstrap(subject_means)
    if ba_values and "balancedAccuracy" in metric_summaries:
        metric_summaries["balancedAccuracy"]["ci"] = ci
    return {
        "trialCount": len(trials),
        "completedTrials": len(completed),
        "seedCount": len({trial.get("seed") for trial in completed}),
        "subjectCount": len(subject_means),
        "metrics": metric_summaries,
        "subjects": subjects,
        "ci": ci,
    }


def _subject_balanced_accuracy(trials: Sequence[Mapping[str, Any]]) -> dict[str, float]:
    buckets: dict[str, list[float]] = {}
    for trial in trials:
        if trial.get("status") != "completed":
            continue
        for item in trial.get("perSubject") or []:
            if not isinstance(item, Mapping):
                continue
            subject = item.get("subject")
            value = _finite_number(item.get("balancedAccuracy"))
            if isinstance(subject, str) and subject and value is not None:
                buckets.setdefault(subject, []).append(value)
    return {subject: float(np.mean(values)) for subject, values in buckets.items() if values}


def summarize_sweep(
    trials: Sequence[Mapping[str, Any]],
    sweep_meta: Mapping[str, Any] | None,
) -> dict[str, Any]:
    a, values = 0.05, {}
    meta = dict(sweep_meta or {})
    parameter = str(meta.get("parameter") or "")
    all_variants = [item for item in (meta.get("variants") or []) if isinstance(item, Mapping)]
    variant_label_by_value: dict[float, str] = {}
    for item in all_variants:
        value = _finite_number(item.get("value"))
        if value is not None:
            variant_label_by_value[value] = str(item.get("variant") or "")
    baseline_variant = "baseline"
    grouped: dict[str, list[Mapping[str, Any]]] = {}
    for trial in trials:
        grouped.setdefault(str(trial.get("variant") or "full"), []).append(trial)
    baseline_subjects = _subject_balanced_accuracy(grouped.get(baseline_variant, []))
    rows: list[dict[str, Any]] = []
    raw_p_values: list[float | None] = []
    for item in all_variants:
        variant = str(item.get("variant") or "")
        value = item.get("value")
        group = grouped.get(variant, [])
        subject_means = _subject_balanced_accuracy(group)
        common = sorted(set(baseline_subjects) & set(subject_means))
        base_values = [baseline_subjects[subject] for subject in common]
        cand_values = [subject_means[subject] for subject in common]
        test = paired_significance(base_values, cand_values, alpha=a)
        rows.append(
            {
                "variant": variant,
                "value": value,
                "isBaseline": variant == baseline_variant,
                "trialCount": len(group),
                "completedTrials": sum(1 for trial in group if trial.get("status") == "completed"),
                "subjectCount": len(subject_means),
                "pairedSubjectCount": len(common),
                "meanBalancedAccuracy": _mean([_finite_number((trial.get("metrics") or {}).get("balancedAccuracy")) for trial in group if _finite_number((trial.get("metrics") or {}).get("balancedAccuracy")) is not None]),
                "pairedBySubject": [
                    {
                        "subject": subject,
                        "baseline": round(baseline_subjects[subject], 6),
                        "variant": round(subject_means[subject], 6),
                        "delta": round(subject_means[subject] - baseline_subjects[subject], 6),
                    }
                    for subject in common
                ],
                **test,
            }
        )
        raw_p_values.append(test.get("pValue") if test.get("available") else None)
    # Holm-Bonferroni correction across non-baseline comparisons.
    indexed = [(index, p) for index, p in enumerate(raw_p_values) if isinstance(p, (int, float)) and rows[index].get("variant") != baseline_variant]
    if indexed:
        indexed.sort(key=lambda pair: float(pair[1]))
        m = len(indexed)
        running = 0.0
        adjusted: dict[int, float] = {}
        for rank, (index, p_value) in enumerate(indexed):
            adjusted_value = min(1.0, float(p_value) * (m - rank))
            running = max(running, adjusted_value)
            adjusted[index] = min(1.0, running)
        for index, adjusted_value in adjusted.items():
            rows[index]["correctedPValue"] = round(adjusted_value, 8)
            rows[index]["significantAfterCorrection"] = bool(adjusted_value < a)
        for index, p_value in enumerate(raw_p_values):
            if index not in adjusted:
                rows[index]["correctedPValue"] = None
                rows[index]["significantAfterCorrection"] = False
    return {
        "parameter": parameter,
        "baselineVariant": baseline_variant,
        "baselineValue": meta.get("baselineValue"),
        "values": meta.get("values") or [],
        "alpha": a,
        "correction": "holm_bonferroni",
        "comparisons": rows,
        "interpretation": "單一超參數掃描以相同受試者配對比較（paired t-test、Holm 校正、bootstrap CI 與 Cohen's d）；僅供研究選型，不代表因果或臨床效果。",
    }


def summarize_experiment(
    kind: str,
    trials: Sequence[Mapping[str, Any]],
    *,
    sweep_meta: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    completed = [trial for trial in trials if trial.get("status") == "completed"]
    by_variant: dict[str, list[Mapping[str, Any]]] = {}
    for trial in trials:
        variant = str(trial.get("variant") or "full")
        by_variant.setdefault(variant, []).append(trial)
    variants = {name: _variant_summary(group) for name, group in sorted(by_variant.items())}
    if kind == "sweep":
        primary = variants.get("baseline") or (next(iter(variants.values())) if variants else None)
    else:
        primary = variants.get("full") or (next(iter(variants.values())) if variants else None)
    summary: dict[str, Any] = {
        "totalTrials": len(trials),
        "completedTrials": len(completed),
        "seedCount": len({trial.get("seed") for trial in completed}),
        "variants": variants,
        "primary": primary,
        "disclaimer": EXPERIMENT_DISCLAIMER,
        "smallSampleWarning": None,
    }
    if primary and (primary.get("subjectCount", 0) < 5 or summary["seedCount"] < 5):
        summary["smallSampleWarning"] = SMALL_SAMPLE_NOTE
    if kind == "k_fold":
        summary["foldCount"] = len({trial.get("fold") for trial in completed if trial.get("fold") is not None})
    if kind == "sweep":
        summary["sweep"] = summarize_sweep(trials, sweep_meta)
    if kind == "ablation":
        full_subjects = {
            item["subject"]: item
            for item in ((variants.get("full") or {}).get("subjects") or [])
            if isinstance(item, Mapping) and isinstance(item.get("subject"), str)
        }
        ablated_subjects = {
            item["subject"]: item
            for item in ((variants.get("ablated") or {}).get("subjects") or [])
            if isinstance(item, Mapping) and isinstance(item.get("subject"), str)
        }
        paired: list[dict[str, Any]] = []
        deltas: list[float] = []
        for subject in sorted(set(full_subjects) & set(ablated_subjects)):
            full_value = _finite_number(full_subjects[subject].get("balancedAccuracy"))
            ablated_value = _finite_number(ablated_subjects[subject].get("balancedAccuracy"))
            if full_value is None or ablated_value is None:
                continue
            delta = full_value - ablated_value
            deltas.append(delta)
            paired.append(
                {
                    "subject": subject,
                    "full": full_value,
                    "ablated": ablated_value,
                    "delta": delta,
                }
            )
        summary["ablation"] = {
            "pairedBySubject": paired,
            "pairedSubjectCount": len(paired),
            "meanDelta": _mean(deltas),
            "medianDelta": float(np.median(deltas)) if deltas else None,
            "ci": _bootstrap(deltas),
            "cohensD": _cohens_d(deltas),
            "interpretation": "channel ablation 差異僅描述推論時遮蔽指定通道造成的模型輸出變化，不代表因果或臨床效果。",
        }
    return summary
