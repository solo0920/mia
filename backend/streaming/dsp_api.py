"""HTTP DSP session registry for the local streaming service (C/D integration)."""

from __future__ import annotations

import threading
import uuid
from typing import Any

from .dsp import RealtimeCausalPipeline
from .errors import StreamError


class DspSessionRegistry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._sessions: dict[str, RealtimeCausalPipeline] = {}

    def create(
        self,
        contract: Any,
        *,
        normalization_stats: Any = None,
        ea_matrix: Any = None,
    ) -> str:
        try:
            pipeline = RealtimeCausalPipeline(
                contract,
                ea_matrix=ea_matrix,
                normalization_stats=normalization_stats,
            )
        except StreamError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise StreamError("INVALID_DSP_CONTRACT", f"無法建立 DSP pipeline：{exc}") from exc
        session_id = f"dsp-{uuid.uuid4().hex[:16]}"
        with self._lock:
            self._sessions[session_id] = pipeline
        return session_id

    def get(self, session_id: str) -> RealtimeCausalPipeline:
        with self._lock:
            pipeline = self._sessions.get(session_id)
        if pipeline is None:
            raise StreamError("DSP_SESSION_NOT_FOUND", "找不到 DSP session", status_code=404)
        return pipeline

    def delete(self, session_id: str) -> bool:
        with self._lock:
            return self._sessions.pop(session_id, None) is not None

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()
