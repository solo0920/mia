"""D deployment: ONNX parity, Parquet, calibration and hot reload."""

from .calibration import adapt_batchnorm, apply_ea_calibration_matrix, fine_tune_model
from .errors import DeploymentError
from .hot_reload import HotReloadService, ModelBundle
from .onnx_runtime import export_onnx_model, validate_parity, verify_onnx_parity
from .parquet_recorder import ParquetRecorder, read_parquet_recording, reconstruct_epochs_from_parquet

__all__ = [
    "DeploymentError",
    "HotReloadService",
    "ModelBundle",
    "ParquetRecorder",
    "adapt_batchnorm",
    "apply_ea_calibration_matrix",
    "export_onnx_model",
    "fine_tune_model",
    "read_parquet_recording",
    "reconstruct_epochs_from_parquet",
    "validate_parity",
    "verify_onnx_parity",
]
