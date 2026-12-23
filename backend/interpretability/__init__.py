"""A2 interpretability: topomap, Haufe patterns, integrated gradients."""

from .errors import InterpretabilityError
from .geometry import (
    align_channel_positions,
    normalize_electrode_name,
    project_positions_2d,
    resolve_positions_from_montage,
    validate_channel_positions,
)
from .methods import (
    build_interpretability_report,
    compute_topomap,
    haufe_activation_patterns,
    integrated_gradients,
)

__all__ = [
    "InterpretabilityError",
    "align_channel_positions",
    "build_interpretability_report",
    "compute_topomap",
    "haufe_activation_patterns",
    "integrated_gradients",
    "normalize_electrode_name",
    "project_positions_2d",
    "resolve_positions_from_montage",
    "validate_channel_positions",
]
