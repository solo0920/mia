"""Experiment-only ONNX streaming inference and sliding-window metrics.

Model bundles are supplied by the Electron main process (fetched from the
authenticated backend export API) and evaluated inside the local loopback
streaming service. Predictions are research diagnostics, never clinical.
"""

from __future__ import annotations

import base64
import hashlib
import math
import threading
import uuid
from collections import deque
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any, Mapping

import numpy as np

from backend.preprocessing_contract import PreprocessingContractError, validate_contract

from .dsp import RealtimeCausalPipeline
from .errors import StreamError

MAX_MODEL_BYTES = 64 * 1024 * 1024
MAX_CLASSES = 32
MAX_HISTORY = 256
RESEARCH_NOTE = (
    "即時串流推論與滑動窗 balanced accuracy 僅供研究與流程驗證；"
    "模擬資料與模擬標註不可作為臨床診斷、療效或準確度宣稱。"
)


def _error(code: str, message: str, status_code: int = 400) -> StreamError:
    return StreamError(code, message, status_code=status_code)


class WindowOfflinePreprocessor:
    """Transparent research-mode emulation of a zero-phase FIR/resample contract.

    Applies a deterministic zero-phase band filter and resampling on the
    buffered live stream window. This is explicitly labelled
    ``offline_window_emulation`` and does not claim parity with the full
    recording MNE FIR boundary behavior.
    """

    def __init__(
        self,
        contract: Mapping[str, Any],
        *,
        normalization_stats: Any = None,
        ea_matrix: Any = None,
        max_gap_sec: float = 0.5,
    ) -> None:
        self.contract = validate_contract(contract)
        self.channels = int(self.contract["channel_count"])
        self.sfreq = float(self.contract["sampling_rate_hz"])
        self.n_times = int(self.contract["epoch"]["n_times"])
        self.keep_samples = max(self.n_times * 3, int(round(self.sfreq * 6.0)))
        self.ea_matrix = None
        if ea_matrix is not None:
            matrix = np.asarray(ea_matrix, dtype=np.float64)
            if matrix.shape != (self.channels, self.channels) or not np.all(np.isfinite(matrix)):
                raise _error("INVALID_EA_MATRIX", "EA transform 必須是有限的 (C, C) 矩陣")
            self.ea_matrix = matrix.copy()
        self.norm_means: np.ndarray | None = None
        self.norm_stds: np.ndarray | None = None
        profile = self.contract["normalization"]["profile"]
        if profile in {"frozen_train_zscore", "robust_scaler"}:
            if not isinstance(normalization_stats, Mapping):
                raise _error("STATS_REQUIRED", "此 normalization profile 需要 frozen stats")
            means = np.asarray(normalization_stats.get("channel_means", normalization_stats.get("channel_medians")), dtype=np.float64)
            stds = np.asarray(normalization_stats.get("channel_stds", normalization_stats.get("channel_iqrs")), dtype=np.float64)
            if means.shape != (self.channels,) or stds.shape != (self.channels,) or not (np.all(np.isfinite(means)) and np.all(np.isfinite(stds))):
                raise _error("INVALID_NORMALIZATION_STATS", "normalization stats 長度或數值無效")
            self.norm_means = means
            self.norm_stds = np.where(np.abs(stds) < 1e-12, 1.0, stds)
        self.filters = list(self.contract["filters"])
        self.resample_target = (
            float(self.contract["resample"]["target_hz"])
            if self.contract["resample"].get("enabled")
            else None
        )
        self._sos_filters: list[np.ndarray] = []
        from scipy.signal import butter, iirnotch, tf2sos

        for item in self.filters:
            try:
                if item["kind"] == "notch":
                    for frequency in item.get("frequencies_hz") or []:
                        b, a = iirnotch(float(frequency), float(item.get("q", 30.0)), fs=self.sfreq)
                        self._sos_filters.append(np.asarray(tf2sos(b, a), dtype=np.float64))
                elif item["kind"] == "bandpass":
                    order = int(item.get("order", 4))
                    low = float(item["low_hz"])
                    high = float(item["high_hz"])
                    self._sos_filters.append(
                        np.asarray(butter(order, [low, high], btype="bandpass", fs=self.sfreq, output="sos"), dtype=np.float64)
                    )
                elif item["kind"] == "highpass":
                    self._sos_filters.append(
                        np.asarray(butter(int(item.get("order", 4)), float(item["low_hz"]), btype="highpass", fs=self.sfreq, output="sos"), dtype=np.float64)
                    )
                elif item["kind"] == "lowpass":
                    self._sos_filters.append(
                        np.asarray(butter(int(item.get("order", 4)), float(item["high_hz"]), btype="lowpass", fs=self.sfreq, output="sos"), dtype=np.float64)
                    )
            except Exception as exc:
                raise _error("INVALID_FILTER", f"無法建立視窗模擬濾波器：{exc}") from exc
        self.buffer = np.zeros((self.channels, 0), dtype=np.float64)
        self.last_timestamp: float | None = None
        self.processed_samples = 0
        self.reset_count = 0
        self.last_window: np.ndarray | None = None
        self._warned_rate: float | None = None

    def reset(self) -> None:
        self.buffer = np.zeros((self.channels, 0), dtype=np.float64)
        self.last_timestamp = None
        self.reset_count += 1

    def process_chunk(
        self,
        chunk: Any,
        *,
        timestamp: float | None = None,
        sampling_rate: float | None = None,
    ) -> dict[str, Any]:
        try:
            array = np.asarray(chunk, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise _error("INVALID_SIGNAL_SHAPE", f"chunk 無法轉為 float64：{exc}") from exc
        if array.ndim != 2 or array.shape[0] != self.channels or array.shape[1] < 1:
            raise _error("INVALID_SIGNAL_SHAPE", f"chunk 形狀必須是 ({self.channels}, T)")
        if not np.all(np.isfinite(array)):
            raise _error("INVALID_SIGNAL_SHAPE", "chunk 含非有限數值")
        reset_for_gap = False
        if timestamp is not None and isinstance(timestamp, (int, float)) and not isinstance(timestamp, bool):
            if self.last_timestamp is not None and float(timestamp) - self.last_timestamp > 0.5:
                self.reset()
                reset_for_gap = True
            self.last_timestamp = float(timestamp)
        source_rate = float(sampling_rate) if isinstance(sampling_rate, (int, float)) and not isinstance(sampling_rate, bool) and float(sampling_rate) > 0 else self.sfreq
        data = array.copy()
        target_rate = self.resample_target or self.sfreq
        if abs(source_rate - target_rate) > 1e-6:
            from scipy.signal import resample_poly

            fraction = Fraction(target_rate / source_rate).limit_denominator(10000)
            data = resample_poly(data, fraction.numerator, fraction.denominator, axis=-1)
        self.processed_samples += int(array.shape[1])
        if data.shape[1] > 0:
            self.buffer = np.concatenate([self.buffer, data], axis=1)[:, -self.keep_samples :]
        filtered = self.buffer.copy()
        for sos in self._sos_filters:
            if filtered.shape[1] < 12:
                continue
            padlen = min(filtered.shape[1] - 1, 3 * (2 * len(sos) + 1))
            try:
                from scipy.signal import sosfiltfilt

                filtered = sosfiltfilt(sos, filtered, axis=-1, padlen=padlen)
            except Exception:
                from scipy.signal import sosfilt

                filtered = sosfilt(sos, filtered, axis=-1)
        reference = self.contract["reference"]["type"]
        if reference == "average_reference":
            filtered = filtered - filtered.mean(axis=0, keepdims=True)
        if self.ea_matrix is not None:
            filtered = self.ea_matrix @ filtered
        profile = self.contract["normalization"]["profile"]
        if profile == "per_trial_zscore":
            if filtered.shape[1] >= 2:
                filtered = (filtered - filtered.mean(axis=1, keepdims=True)) / np.where(filtered.std(axis=1, keepdims=True) < 1e-12, 1.0, filtered.std(axis=1, keepdims=True))
        elif self.norm_means is not None and self.norm_stds is not None:
            filtered = (filtered - self.norm_means[:, None]) / self.norm_stds[:, None]
        if not np.all(np.isfinite(filtered)):
            raise _error("STREAM_DSP_INVALID", "視窗模擬前處理輸出含非有限數值")
        window = None
        model_input = None
        if filtered.shape[1] >= self.n_times:
            window = filtered[:, -self.n_times :]
            model_input = window[None, None, :, :]
            self.last_window = window
        return {
            "data": filtered,
            "window": window,
            "model_input": model_input,
            "ready": window is not None,
            "samples_processed": int(data.shape[1]),
            "total_samples": self.processed_samples,
            "reset_for_gap": reset_for_gap,
            "reset_count": self.reset_count,
        }


@dataclass
class InferenceSession:
    model_sha256: str
    contract: Mapping[str, Any]
    contract_sha256: str
    input_name: str
    class_names: list[str]
    label_source: str
    history_size: int
    pipeline: Any
    session: Any
    processing_mode: str = "causal_iir"
    preprocessing_warning: str | None = None
    last_window: np.ndarray | None = None
    outputs: list[dict[str, Any]] = field(default_factory=list)
    labels: deque[int] = field(default_factory=deque)
    predictions_total: int = 0
    window_count: int = 0
    total_samples: int = 0
    reset_count: int = 0
    by_subject: dict[str, dict[str, Any]] = field(default_factory=dict)

    def inference(self, model_input: np.ndarray, *, truth: Any = None) -> dict[str, Any]:
        array = np.asarray(model_input, dtype=np.float32)
        if array.ndim != 4 or array.shape[:2] != (1, 1):
            raise _error("INFERENCE_INPUT_INVALID", "推論輸入形狀必須是 [1, 1, channels, samples]", 409)
        try:
            outputs = self.session.run(None, {self.input_name: array})
        except Exception as exc:
            raise _error("INFERENCE_FAILED", f"ONNX 推論失敗：{exc}", 502) from exc
        if not outputs:
            raise _error("INFERENCE_FAILED", "ONNX session 沒有輸出", 502)
        logits = np.asarray(outputs[0], dtype=np.float64)
        if logits.ndim == 2:
            row = logits[0]
        elif logits.ndim == 1:
            row = logits
        else:
            raise _error("INFERENCE_OUTPUT_INVALID", "ONNX 輸出必須是 [batch, classes] 或 [classes]", 502)
        if row.ndim != 1 or row.shape[0] != len(self.class_names) or not np.all(np.isfinite(row)):
            raise _error("INFERENCE_OUTPUT_INVALID", f"ONNX 輸出類別數與 classNames 不符（{row.shape}）", 502)
        shifted = row - np.max(row)
        exp = np.exp(shifted)
        probs = exp / float(np.sum(exp))
        prediction = int(np.argmax(probs))
        label: int | None = None
        label_simulated = False
        if self.label_source == "none":
            label = None
        elif truth is not None:
            label = self._resolve_label(truth)
        elif self.label_source == "simulated":
            basis = self.last_window if self.last_window is not None else np.asarray(array[0, 0], dtype=np.float64)
            digest = hashlib.sha256(np.round(np.asarray(basis, dtype=np.float64), 4).tobytes()).hexdigest()
            label = int(digest[:8], 16) % len(self.class_names)
            label_simulated = True
        if label is not None:
            self.labels.append(label)
        self.predictions_total += 1
        entry = {
            "index": self.predictions_total,
            "prediction": prediction,
            "predictedLabel": self.class_names[prediction],
            "probs": [round(float(value), 6) for value in probs.tolist()],
            "label": label,
            "labelSimulated": label_simulated,
            "correct": bool(label is not None and prediction == label),
        }
        self.outputs.append(entry)
        if len(self.outputs) > max(32, self.history_size):
            self.outputs = self.outputs[-max(32, self.history_size):]
        metrics = self._sliding_metrics()
        return {
            "ready": True,
            **entry,
            "windowCount": self.window_count,
            "labeledWindowCount": len(self.labels),
            **metrics,
        }

    def _resolve_label(self, raw: Any) -> int:
        if isinstance(raw, bool):
            raise _error("INVALID_TRUTH_LABEL", "truth 不可為布林值")
        if isinstance(raw, int) and 0 <= raw < len(self.class_names):
            return raw
        if isinstance(raw, str):
            if raw in self.class_names:
                return self.class_names.index(raw)
            try:
                value = int(raw)
            except ValueError as exc:
                raise _error("INVALID_TRUTH_LABEL", f"truth 無效：{raw}") from exc
            if 0 <= value < len(self.class_names):
                return value
        raise _error("INVALID_TRUTH_LABEL", f"truth 必須是 0–{len(self.class_names) - 1} 或 classNames 之一")

    def _sliding_metrics(self) -> dict[str, Any]:
        labeled = [entry for entry in self.outputs if entry.get("label") is not None]
        if not labeled:
            return {
                "slidingBalancedAccuracy": None,
                "slidingAccuracy": None,
                "perClassRecall": {name: None for name in self.class_names},
                "insufficientMetrics": True,
            }
        recalls: list[float] = []
        per_class: dict[str, float | None] = {}
        for class_index, name in enumerate(self.class_names):
            indices = [entry for entry in labeled if entry["label"] == class_index]
            if not indices:
                per_class[name] = None
                continue
            hits = sum(1 for entry in indices if entry["prediction"] == class_index)
            recall = hits / len(indices)
            per_class[name] = round(recall, 6)
            recalls.append(recall)
        correct_total = sum(1 for entry in labeled if entry["prediction"] == entry["label"])
        return {
            "slidingBalancedAccuracy": round(float(np.mean(recalls)), 6) if recalls else None,
            "slidingAccuracy": round(correct_total / len(labeled), 6),
            "perClassRecall": per_class,
            "insufficientMetrics": len(recalls) < len(self.class_names),
        }

    def process_chunk(self, body: Mapping[str, Any]) -> dict[str, Any]:
        if "samples" not in body:
            raise _error("INVALID_REQUEST", "需要 samples")
        try:
            samples = np.asarray(body.get("samples"), dtype=np.float64)
            timestamp = body.get("timestamp")
            if timestamp is not None and (isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)) or not math.isfinite(float(timestamp))):
                raise _error("INVALID_REQUEST", "timestamp 必須是有限數值")
            sampling_rate = body.get("samplingRate")
            if sampling_rate is not None and (
                isinstance(sampling_rate, bool)
                or not isinstance(sampling_rate, (int, float))
                or not math.isfinite(float(sampling_rate))
                or float(sampling_rate) <= 0
            ):
                raise _error("INVALID_REQUEST", "samplingRate 必須是正有限數值")
            if isinstance(self.pipeline, RealtimeCausalPipeline):
                result = self.pipeline.process_chunk(samples, timestamp=float(timestamp) if timestamp is not None else None)
            else:
                result = self.pipeline.process_chunk(
                    samples,
                    timestamp=float(timestamp) if timestamp is not None else None,
                    sampling_rate=float(sampling_rate) if sampling_rate is not None else None,
                )
        except StreamError:
            raise
        except PreprocessingContractError as exc:
            raise _error(exc.code, exc.message) from exc
        except Exception as exc:
            raise _error("INVALID_SAMPLES", f"samples 形狀或數值無效：{exc}") from exc
        self.total_samples += int(result["samples_processed"])
        self.reset_count = int(self.pipeline.reset_count)
        response: dict[str, Any] = {
            "ready": False,
            "windowCount": self.window_count,
            "labeledWindowCount": len(self.labels),
            "totalSamples": self.total_samples,
            "resetForGap": bool(result["reset_for_gap"]),
            "resetCount": self.reset_count,
            "modelSha256": self.model_sha256,
            "labelSource": self.label_source,
            "processingMode": self.processing_mode,
            "preprocessingWarning": self.preprocessing_warning,
            "classNames": list(self.class_names),
            "recentPredictions": list(self.outputs[-8:]),
            **self._sliding_metrics(),
        }
        if result["model_input"] is not None and result["ready"]:
            self.window_count += 1
            self.last_window = result["window"]
            inference = self.inference(np.asarray(result["model_input"]), truth=body.get("truth"))
            response.update(inference)
            response["recentPredictions"] = list(self.outputs[-8:])
        return response


class InferenceSessionRegistry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._sessions: dict[str, InferenceSession] = {}

    def create(self, body: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
        if not isinstance(body, Mapping):
            raise _error("INVALID_REQUEST", "請求 body 必須是 JSON 物件")
        raw_model = body.get("modelBase64")
        if not isinstance(raw_model, str) or raw_model.strip() == "":
            raise _error("INVALID_REQUEST", "需要 modelBase64")
        try:
            model_bytes = base64.b64decode(raw_model.encode("ascii"), validate=True)
        except Exception as exc:
            raise _error("INVALID_MODEL_BUNDLE", f"modelBase64 無效：{exc}") from exc
        if not model_bytes or len(model_bytes) > MAX_MODEL_BYTES:
            raise _error("INVALID_MODEL_BUNDLE", f"模型大小必須介於 1–{MAX_MODEL_BYTES} bytes")
        contract = body.get("contract")
        try:
            normalized_contract = validate_contract(contract)
        except PreprocessingContractError as exc:
            raise _error(exc.code, exc.message) from exc
        shape = normalized_contract.get("model_input", {}).get("shape")
        if (
            not isinstance(shape, list)
            or len(shape) != 4
            or shape[0] != 1
            or shape[1] != 1
            or int(shape[2]) != int(normalized_contract["channel_count"])
            or int(shape[3]) != int(normalized_contract["epoch"]["n_times"])
        ):
            raise _error("MODEL_INPUT_MISMATCH", "contract model_input.shape 與通道數／視窗長度不一致")
        raw_class_names = body.get("classNames")
        if raw_class_names is None:
            raw_class_names = normalized_contract.get("model_input", {}).get("class_order") or ["T1", "T2"]
        if (
            not isinstance(raw_class_names, list)
            or not (2 <= len(raw_class_names) <= MAX_CLASSES)
            or any(not isinstance(item, str) or item.strip() == "" for item in raw_class_names)
        ):
            raise _error("INVALID_CLASS_NAMES", "classNames 必須是 2–32 個非空字串")
        class_names = [item.strip() for item in raw_class_names]
        label_source = str(body.get("labelSource") or "manual").strip().lower()
        if label_source not in {"manual", "simulated", "none"}:
            raise _error("INVALID_LABEL_SOURCE", "labelSource 必須是 manual、simulated 或 none")
        history_size = body.get("historySize", 64)
        if isinstance(history_size, bool) or not isinstance(history_size, int) or not (4 <= history_size <= MAX_HISTORY):
            raise _error("INVALID_HISTORY_SIZE", f"historySize 必須是 4–{MAX_HISTORY} 整數")
        try:
            import onnxruntime as ort
        except Exception as exc:
            raise _error("ONNX_RUNTIME_UNAVAILABLE", f"本機缺少 onnxruntime：{exc}", 503) from exc
        try:
            ort_session = ort.InferenceSession(model_bytes, providers=["CPUExecutionProvider"])
        except Exception as exc:
            raise _error("MODEL_BUNDLE_INVALID", f"ONNX 模型載入失敗：{exc}") from exc
        inputs = ort_session.get_inputs()
        if not inputs:
            raise _error("MODEL_BUNDLE_INVALID", "ONNX 模型沒有輸入")
        input_meta = inputs[0]
        input_shape = list(getattr(input_meta, "shape", []) or [])
        expected_shape = [int(value) for value in shape]
        if len(input_shape) == 4 and all(isinstance(item, int) for item in input_shape) and input_shape != expected_shape:
            raise _error("MODEL_INPUT_MISMATCH", f"ONNX 輸入形狀 {input_shape} 與 contract {expected_shape} 不符")
        causal_only = (
            not normalized_contract["resample"].get("enabled")
            and all(item["family"] == "iir" and item["phase"] == "causal" for item in normalized_contract["filters"])
        )
        processing_mode = "causal_iir"
        preprocessing_warning: str | None = None
        try:
            if causal_only:
                pipeline = RealtimeCausalPipeline(
                    normalized_contract,
                    normalization_stats=body.get("normalizationStats"),
                    ea_matrix=body.get("eaMatrix"),
                )
            else:
                pipeline = WindowOfflinePreprocessor(
                    normalized_contract,
                    normalization_stats=body.get("normalizationStats"),
                    ea_matrix=body.get("eaMatrix"),
                )
                processing_mode = "offline_window_emulation"
                preprocessing_warning = (
                    "模型契約含 zero-phase FIR／resample；即時推論以緩衝視窗的 zero-phase 濾波與重取樣模擬，"
                    "邊界與完整錄製 MNE 前處理可能略有差異，僅供研究流程驗證。"
                )
        except StreamError:
            raise
        except Exception as exc:
            raise _error("DSP_SESSION_INVALID", f"無法建立推論前處理 pipeline：{exc}") from exc
        from backend.preprocessing_contract import contract_sha256

        session_id = f"inf-{uuid.uuid4().hex[:16]}"
        sha = hashlib.sha256(model_bytes).hexdigest()
        session = InferenceSession(
            model_sha256=sha,
            contract=normalized_contract,
            contract_sha256=contract_sha256(normalized_contract),
            input_name=str(input_meta.name),
            class_names=class_names,
            label_source=label_source,
            history_size=history_size,
            pipeline=pipeline,
            session=ort_session,
            processing_mode=processing_mode,
            preprocessing_warning=preprocessing_warning,
            labels=deque(maxlen=history_size),
        )
        with self._lock:
            self._sessions[session_id] = session
        return session_id, {
            "dspSessionId": session_id,
            "inferenceSessionId": session_id,
            "modelSha256": sha,
            "contractSha256": session.contract_sha256,
            "modelInputShape": expected_shape,
            "classNames": class_names,
            "labelSource": label_source,
            "processingMode": processing_mode,
            "preprocessingWarning": preprocessing_warning,
            "windowCount": 0,
            "researchOnly": True,
            "note": RESEARCH_NOTE,
        }

    def get(self, session_id: str) -> InferenceSession:
        with self._lock:
            session = self._sessions.get(session_id)
        if session is None:
            raise _error("INFERENCE_SESSION_NOT_FOUND", "找不到推論工作階段", 404)
        return session

    def delete(self, session_id: str) -> bool:
        with self._lock:
            return self._sessions.pop(session_id, None) is not None

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()
