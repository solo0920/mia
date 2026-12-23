"""Automation helpers for the PyTorch EEG workbench (research-only).

Modules cover provenance, quality, baseline ladder, experiment ledger, HPO,
and the automation service layer. Every output is research-only and never a
clinical or formal A1 Gate approval.
"""

from .baselines import build_baseline_ladder
from .ledger import ExperimentsLedger
from .provenance import DatasetProvenanceStore, HoldoutLockStore, ensure_no_holdout_usage
from .quality import (
    apply_max_norm_constraints,
    apply_training_augmentation,
    check_channel_quality,
    reject_iqr_epochs,
    run_overfit_sanity_check,
)

__all__ = [
    "DatasetProvenanceStore",
    "ExperimentsLedger",
    "HoldoutLockStore",
    "apply_max_norm_constraints",
    "apply_training_augmentation",
    "build_baseline_ladder",
    "check_channel_quality",
    "ensure_no_holdout_usage",
    "reject_iqr_epochs",
    "run_overfit_sanity_check",
]
