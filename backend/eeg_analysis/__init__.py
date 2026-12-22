"""MIA EEG Analysis Foundation package.

This package owns the analysis recipe contract, MNE offline processing,
Preview/Run executors and the JSON Lines worker entry point.
"""

from __future__ import annotations

from .errors import EegAnalysisError
from .recipe import (
    OPERATOR_CATALOG_VERSION,
    RECIPE_SCHEMA_VERSION,
    canonical_recipe_json,
    canonical_recipe_sha256,
    canonicalize_recipe,
    parse_json_strict,
    recipe_sha256,
    validate_recipe,
)

__all__ = [
    "EegAnalysisError",
    "OPERATOR_CATALOG_VERSION",
    "RECIPE_SCHEMA_VERSION",
    "canonical_recipe_json",
    "canonical_recipe_sha256",
    "canonicalize_recipe",
    "parse_json_strict",
    "recipe_sha256",
    "validate_recipe",
]
