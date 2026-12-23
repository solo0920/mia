"""One-shot A1 Gate evaluation from per-subject/seed metric inputs."""

from __future__ import annotations

from typing import Any, Mapping, Sequence

from .gate import build_gate_report
from .statistics import (
    evaluate_channel_ablation,
    evaluate_frequency_stress,
    evaluate_primary_performance,
)


def evaluate_a1_bundle(
    *,
    model_metadata: Mapping[str, Any],
    threshold_policy: Mapping[str, Any],
    primary_subject_seed_metrics: Mapping[str, Any] | None = None,
    ablation_full: Mapping[str, Any] | None = None,
    ablation_ablated: Mapping[str, Any] | None = None,
    available_electrodes: Sequence[str] | None = None,
    stress_bands: Mapping[str, Any] | None = None,
    stress_unavailable_reasons: Mapping[str, str] | None = None,
    final_holdout: Mapping[str, Any] | None = None,
    dataset: Mapping[str, Any] | None = None,
    split: Mapping[str, Any] | None = None,
    environment: Mapping[str, Any] | None = None,
    seeds: Sequence[int] | None = None,
    n_classes: int = 2,
    report_scope: str = "formal",
    generated_at: str | None = None,
) -> dict[str, Any]:
    checks: dict[str, Any] = {}
    if primary_subject_seed_metrics is not None:
        checks["primary_performance"] = evaluate_primary_performance(
            primary_subject_seed_metrics,
            threshold_policy=threshold_policy,
            n_classes=n_classes,
            seeds=seeds,
        )
    if ablation_full is not None and ablation_ablated is not None and available_electrodes is not None:
        checks["channel_ablation"] = evaluate_channel_ablation(
            ablation_full,
            ablation_ablated,
            threshold_policy=threshold_policy,
            available_electrodes=available_electrodes,
            seeds=seeds,
        )
    if stress_bands is not None:
        checks["frequency_stress"] = evaluate_frequency_stress(
            stress_bands,
            threshold_policy=threshold_policy,
            n_classes=n_classes,
            seeds=seeds,
            unavailable_reasons=stress_unavailable_reasons,
        )
    return build_gate_report(
        model_metadata=model_metadata,
        threshold_policy=threshold_policy,
        checks=checks,
        report_scope=report_scope,
        final_holdout=final_holdout,
        dataset=dataset,
        split=split,
        environment=environment,
        seeds=seeds,
        generated_at=generated_at,
    )
