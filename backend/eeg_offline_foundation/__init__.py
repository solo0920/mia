"""B1 offline EEG analysis foundation."""

from .comparison import compare_processing
from .errors import OfflineFoundationError
from .processing import (
    apply_reference_mode,
    extract_epochs_half_open,
    fif_roundtrip,
    resample_data,
)
from .quality import analyze_channel_quality, interpolate_bad_channels, mark_bad_channels

__all__ = [
    "OfflineFoundationError",
    "analyze_channel_quality",
    "apply_reference_mode",
    "compare_processing",
    "extract_epochs_half_open",
    "fif_roundtrip",
    "interpolate_bad_channels",
    "mark_bad_channels",
    "resample_data",
]
