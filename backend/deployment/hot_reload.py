"""Atomic model hot reload with immutable ModelBundle snapshots (D)."""

from __future__ import annotations

import copy
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from .errors import DeploymentError


@dataclass
class ModelBundle:
    model_id: str
    version: str
    model: Any
    contract_sha256: str | None = None
    checkpoint_sha256: str | None = None
    input_shape: tuple[int, ...] | None = None
    metadata: dict[str, Any] = field(default_factory=dict)

    def snapshot(self) -> "ModelBundle":
        return copy.copy(self)


class HotReloadService:
    """Single-active-bundle inferencer with atomic reload and failure rollback."""

    def __init__(
        self,
        initial: ModelBundle | None = None,
        *,
        predict_fn: Callable[[Any, np.ndarray], Any] | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._active = initial.snapshot() if initial is not None else None
        self._predict_fn = predict_fn
        self.history: list[dict[str, Any]] = []
        self.reload_count = 0
        self.failed_reloads = 0

    def active(self) -> ModelBundle | None:
        with self._lock:
            return self._active.snapshot() if self._active is not None else None

    def _warmup_validate(self, bundle: ModelBundle, dummy_input: Any) -> dict[str, Any]:
        if not isinstance(bundle, ModelBundle):
            raise DeploymentError("INVALID_BUNDLE", "需要 ModelBundle")
        if dummy_input is None:
            raise DeploymentError("WARMUP_REQUIRED", "熱重載需要 dummy_input 驗證 shape 與 forward")
        array = np.asarray(dummy_input, dtype=np.float32)
        if not np.all(np.isfinite(array)):
            raise DeploymentError("INVALID_WARMUP_INPUT", "dummy_input 含非有限數值")
        if bundle.input_shape is not None and tuple(array.shape) != tuple(bundle.input_shape):
            raise DeploymentError(
                "INPUT_SHAPE_MISMATCH",
                f"warmup 形狀 {tuple(array.shape)} 與 bundle input_shape {bundle.input_shape} 不符",
            )
        try:
            output = self._predict_fn(bundle.model, array) if self._predict_fn is not None else self._default_predict(bundle.model, array)
        except DeploymentError:
            raise
        except Exception as exc:
            raise DeploymentError("WARMUP_FAILED", f"新模型 warm-up 失敗：{type(exc).__name__}: {exc}") from exc
        return {"shape": list(np.asarray(output).shape) if not hasattr(output, "shape") else list(output.shape)}

    @staticmethod
    def _default_predict(model: Any, array: np.ndarray) -> Any:
        if hasattr(model, "eval") and hasattr(model, "parameters"):
            import torch

            model.eval()
            with torch.no_grad():
                tensor = torch.from_numpy(array)
                parameter = next(model.parameters(), None)
                if parameter is not None and parameter.is_floating_point():
                    tensor = tensor.to(dtype=parameter.dtype)
                return model(tensor)
        if callable(model):
            return model(array)
        if hasattr(model, "predict"):
            return model.predict(array)
        raise DeploymentError("INVALID_MODEL", "模型不可呼叫")

    def predict(self, array: Any) -> Any:
        with self._lock:
            bundle = self._active
        if bundle is None:
            raise DeploymentError("NO_ACTIVE_MODEL", "尚未載入任何模型")
        value = np.asarray(array, dtype=np.float32)
        if not np.all(np.isfinite(value)):
            raise DeploymentError("INVALID_INPUT", "推論輸入含非有限數值")
        if bundle.input_shape is not None and tuple(value.shape) != tuple(bundle.input_shape):
            raise DeploymentError(
                "INPUT_SHAPE_MISMATCH",
                f"輸入形狀 {tuple(value.shape)} 與模型契約 {bundle.input_shape} 不符",
            )
        try:
            return self._predict_fn(bundle.model, value) if self._predict_fn is not None else self._default_predict(bundle.model, value)
        except Exception as exc:
            if isinstance(exc, DeploymentError):
                raise
            raise DeploymentError("INFERENCE_FAILED", f"推論失敗：{type(exc).__name__}: {exc}") from exc

    def reload(
        self,
        candidate: ModelBundle,
        *,
        dummy_input: Any,
        operator: str = "system",
        allow_contract_change: bool = False,
    ) -> dict[str, Any]:
        started = time.monotonic()
        with self._lock:
            old = self._active
            if (
                old is not None
                and old.contract_sha256
                and candidate.contract_sha256
                and old.contract_sha256 != candidate.contract_sha256
                and not allow_contract_change
            ):
                self.failed_reloads += 1
                event = {
                    "status": "rejected",
                    "reason": "CONTRACT_MISMATCH",
                    "old_version": old.version,
                    "new_version": candidate.version,
                    "operator": operator,
                    "timestamp": time.time(),
                    "duration_ms": round((time.monotonic() - started) * 1000, 3),
                }
                self.history.append(event)
                raise DeploymentError("CONTRACT_MISMATCH", "新模型契約與目前 active 模型不同；若需換契約須明確重建 pipeline", event)
            try:
                warmup = self._warmup_validate(candidate, dummy_input)
            except DeploymentError as exc:
                self.failed_reloads += 1
                self.history.append(
                    {
                        "status": "failed",
                        "reason": exc.code,
                        "old_version": old.version if old else None,
                        "new_version": candidate.version,
                        "operator": operator,
                        "timestamp": time.time(),
                        "duration_ms": round((time.monotonic() - started) * 1000, 3),
                    }
                )
                raise
            self._active = candidate.snapshot()
            self.reload_count += 1
            event = {
                "status": "completed",
                "old_version": old.version if old else None,
                "new_version": candidate.version,
                "new_checkpoint_sha256": candidate.checkpoint_sha256,
                "old_checkpoint_sha256": old.checkpoint_sha256 if old else None,
                "contract_sha256": candidate.contract_sha256,
                "operator": operator,
                "timestamp": time.time(),
                "duration_ms": round((time.monotonic() - started) * 1000, 3),
                "warmup": warmup,
                "contract_change": bool(old and old.contract_sha256 != candidate.contract_sha256),
            }
            self.history.append(event)
            return event
