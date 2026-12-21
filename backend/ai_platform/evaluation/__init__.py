"""MIA Evaluation Center runtime package.

This package implements the evaluation runtime and governance layer on top of
the Foundation contracts. It does not modify training code and does not add
third-party dependencies (numpy/torch/MNE are already present).
"""

from __future__ import annotations

from .errors import EvaluationError

EVALUATOR_VERSION = "mia-evaluation-center-1.0.0"
METRIC_AUTHORITY = "independent_evaluation_center"
REPRODUCIBILITY_LEVEL = "computational"

__all__ = [
    "EVALUATOR_VERSION",
    "METRIC_AUTHORITY",
    "REPRODUCIBILITY_LEVEL",
    "EvaluationError",
]
