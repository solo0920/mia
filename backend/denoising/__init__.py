"""B2 adaptive denoising: regression, ICA, ASR, wavelet and EMD."""

from .asr import ASRProcessor
from .errors import DenoisingError
from .ica import apply_ica_clean, find_artifact_components, fit_ica, ica_sources
from .regression import regress_reference
from .wavelet import empirical_mode_decomposition, wavelet_denoise

__all__ = [
    "ASRProcessor",
    "DenoisingError",
    "apply_ica_clean",
    "empirical_mode_decomposition",
    "find_artifact_components",
    "fit_ica",
    "ica_sources",
    "regress_reference",
    "wavelet_denoise",
]
