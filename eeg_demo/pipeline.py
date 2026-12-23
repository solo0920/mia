"""End-to-end orchestration adapter for the standalone MIA EEG Research Demo."""

from __future__ import annotations

import hashlib
import json
import platform
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import mne
import numpy as np
import torch

from .errors import PipelineError
from .models import (
    ModelBundle,
    aggregate_predictions,
    load_model_bundle,
    predict_eegnet,
    predict_psd,
    psd_features_from_epochs,
)
from .preprocessing import (
    BAND_NAMES,
    CANONICAL_CHANNELS,
    EPOCH_SAMPLES,
    HIGH_HZ,
    ICA_CONFIG,
    ICA_MODE_NONE,
    LOW_HZ,
    SFREQ_HZ,
    TASK_CLASSES,
    TMAX_SEC,
    TMIN_SEC,
    VALID_ICA_MODES,
    extract_epochs,
    file_sha256,
    prepare_file,
    psd_payload,
    waveform_payload,
)

ProgressCallback = Callable[[str, int, str], None]
RESEARCH_NOTICE = (
    "Research and education demo only. Not a clinical diagnostic device; "
    "not for emotion recognition; no clinical or external accuracy is claimed."
)
REVIEW_ONLY_REASON = (
    "ica_mode=none is review-only: model predictions, confidence, PSD scoring and "
    "evaluation references are disabled because the shipped models were trained on "
    "ICA-cleaned data. To compare ICA vs no-ICA, evaluate separately trained, "
    "mode-consistent models as pre-registered in eeg_demo/A1_PREREGISTRATION.md."
)
ICA_DISCLOSURE = (
    "In flagged mode, rule-flagged ICA candidate components are automatically excluded "
    "as an un-reviewed research-demo rule and used consistently in training and "
    "inference; Fp1/Fp2 are only a frontal proxy, not EOG ground truth. Potential "
    "ocular/gaze/EMG/cue-processing non-motor confounds are not excluded; see "
    "eeg_demo/A1_PREREGISTRATION.md."
)
DEFAULT_RUN_ID_PREFIX = "demo"

_bundle_lock = threading.Lock()
_bundle_cache: ModelBundle | None = None


def get_default_bundle() -> ModelBundle:
    global _bundle_cache
    if _bundle_cache is None:
        with _bundle_lock:
            if _bundle_cache is None:
                _bundle_cache = load_model_bundle()
    return _bundle_cache


def clear_bundle_cache() -> None:
    global _bundle_cache
    with _bundle_lock:
        _bundle_cache = None


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _canonical_sha256(value: Any) -> str:
    payload = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _stage_timer() -> Callable[[], float]:
    started = time.perf_counter()

    def elapsed() -> float:
        return round((time.perf_counter() - started) * 1000.0, 1)

    return elapsed


def _emit(progress: ProgressCallback | None, stage: str, percent: int, detail: str = "") -> None:
    if progress is not None:
        progress(stage, int(percent), detail)


def _input_section(
    file_path: Path,
    *,
    display_filename: str | None,
    input_sha256: str,
    size_bytes: int,
    prepared: Any,
) -> dict[str, Any]:
    return {
        "filename": display_filename or file_path.name,
        "format": "EDF",
        "sha256": input_sha256,
        "size_bytes": size_bytes,
        "source_metadata": prepared.original,
        "selected_channels": list(CANONICAL_CHANNELS),
        "n_selected_channels": len(CANONICAL_CHANNELS),
    }


def _task_section() -> dict[str, Any]:
    return {
        "dataset": "eegmmidb",
        "dataset_version": "1.0.0",
        "runs": [4, 8, 12],
        "classes": TASK_CLASSES,
        "label_source": "EDF annotations: T1=left fist motor imagery, T2=right fist motor imagery",
    }


def _environment_section() -> dict[str, Any]:
    return {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "mne": mne.__version__,
        "torch": torch.__version__,
        "numpy": np.__version__,
        "device": "cpu",
    }


def _parameters_section(ica_mode: str, prepared: Any) -> dict[str, Any]:
    return {
        "filter": {
            "type": "fir",
            "high_pass_hz": LOW_HZ,
            "low_pass_hz": HIGH_HZ,
            "phase": "zero",
            "fir_design": "firwin",
        },
        "average_reference": True,
        "resample_hz": SFREQ_HZ,
        "channels": list(CANONICAL_CHANNELS),
        "ica": {
            "mode": ica_mode,
            "method": ICA_CONFIG["method"],
            "component_policy": ICA_CONFIG["component_policy"],
            "n_components": int(prepared.ica["n_components"]),
            "effective_rank": int(prepared.ica["effective_rank"]),
            "rank_tolerance_relative": ICA_CONFIG["rank_tolerance_relative"],
            "seed": ICA_CONFIG["seed"],
            "correlation_threshold": ICA_CONFIG["correlation_threshold"],
            "kurtosis_threshold": ICA_CONFIG["kurtosis_threshold"],
            "eog_proxy_channels": list(prepared.ica["eog_proxy_channels"]),
            "auto_exclusion_policy": ICA_CONFIG["auto_exclusion_policy"],
        },
        "epoch": {
            "tmin_sec": TMIN_SEC,
            "tmax_sec": TMAX_SEC,
            "samples": EPOCH_SAMPLES,
            "baseline": None,
            "event_map": {"T1": "left_fist_motor_imagery", "T2": "right_fist_motor_imagery"},
            "reject_by_annotation": True,
        },
    }


def analyze_edf(
    path: str | Path,
    *,
    ica_mode: str = "flagged",
    job_id: str | None = None,
    progress: ProgressCallback | None = None,
    bundle: ModelBundle | None = None,
    display_filename: str | None = None,
) -> dict[str, Any]:
    """Run raw EDF -> filter/reference/resample -> ICA -> epochs -> PSD+ML / EEGNet.

    ``ica_mode="none"`` is review-only: it returns waveforms and ICA diagnostics but
    no model predictions, PSD scoring, or evaluation references. The source file is
    opened read-only and is never modified.
    """
    if ica_mode not in VALID_ICA_MODES:
        raise PipelineError("INVALID_ICA_MODE", "ica_mode 必須是 flagged 或 none")
    file_path = Path(path)
    started_at = _utc_now()
    total_started = time.perf_counter()
    stages: list[dict[str, Any]] = []

    _emit(progress, "validating", 3, "檢查檔案格式與 SHA-256")
    timer = _stage_timer()
    if file_path.suffix.lower() != ".edf":
        raise PipelineError(
            "UNSUPPORTED_FORMAT",
            "本 Demo 第一版僅支援 EEGMMIDB 的 .edf 檔案",
            details={"received_extension": file_path.suffix or "(none)"},
        )
    if not file_path.is_file():
        raise PipelineError("FILE_NOT_FOUND", "找不到指定的 EEG 檔案", status_code=404)
    input_sha256 = file_sha256(file_path)
    size_bytes = int(file_path.stat().st_size)
    stages.append({"name": "validating", "duration_ms": timer()})

    _emit(progress, "loading", 8, "MNE 讀取 EDF")
    active_bundle: ModelBundle | None = None
    if ica_mode != ICA_MODE_NONE:
        active_bundle = bundle or get_default_bundle()

    _emit(progress, "filtering", 22, "1–40 Hz FIR、平均參考、重採樣 128 Hz")
    timer = _stage_timer()
    prepared = prepare_file(file_path, ica_mode=ica_mode)
    stages.append(
        {
            "name": "preprocess_ica",
            "duration_ms": timer(),
            "detail": "MNE filter/reference/resample + rank-aware MIA FastICA",
        }
    )
    _emit(progress, "ica", 55, "ICA 偽跡候選與清理")

    run_id = job_id or (
        f"{DEFAULT_RUN_ID_PREFIX}-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{input_sha256[:8]}"
    )
    parameters = _parameters_section(ica_mode, prepared)
    input_section = _input_section(
        file_path,
        display_filename=display_filename,
        input_sha256=input_sha256,
        size_bytes=size_bytes,
        prepared=prepared,
    )
    task_section = _task_section()
    environment = _environment_section()

    if ica_mode == ICA_MODE_NONE:
        _emit(progress, "reporting", 75, "整理 review-only 波形與 ICA 成分")
        timer = _stage_timer()
        waveforms = waveform_payload(prepared)
        stages.append({"name": "reporting", "duration_ms": timer()})
        report: dict[str, Any] = {
            "schema_version": 1,
            "run_id": run_id,
            "created_at": started_at,
            "input": input_section,
            "task": task_section,
            "parameters": parameters,
            "environment": environment,
            "review_only": True,
            "review_only_reason": REVIEW_ONLY_REASON,
            "models": None,
            "preprocessing": {
                "raw_shape": [len(CANONICAL_CHANNELS), int(prepared.raw_uv.shape[1])],
                "filtered_shape": [len(CANONICAL_CHANNELS), int(prepared.filtered_uv.shape[1])],
                "cleaned_shape": [len(CANONICAL_CHANNELS), int(prepared.cleaned_uv.shape[1])],
                "epoch_count": None,
                "epoch_shape": None,
                "trial_counts": None,
                "sfreq_hz": prepared.sfreq,
            },
            "ica": prepared.ica,
            "psd": None,
            "predictions": None,
            "evaluation_reference": None,
            "stages": stages,
            "total_duration_ms": round((time.perf_counter() - total_started) * 1000.0, 1),
            "result_fingerprint": "",
            "notices": [
                RESEARCH_NOTICE,
                REVIEW_ONLY_REASON,
                ICA_DISCLOSURE,
                "EEGMMIDB is licensed ODC-By 1.0; attribution: Schalk et al., PhysioNet, DOI 10.13026/C28G6P.",
            ],
        }
        fingerprint_core = {
            "input_sha256": input_sha256,
            "parameters": parameters,
            "review_only": True,
            "ica": {
                "n_components": prepared.ica["n_components"],
                "effective_rank": prepared.ica["effective_rank"],
                "flagged_components": prepared.ica["flagged_components"],
                "excluded_components": prepared.ica["excluded_components"],
                "clean_sha256": prepared.ica["clean_sha256"],
            },
        }
        report["result_fingerprint"] = _canonical_sha256(fingerprint_core)
        _emit(progress, "completed", 100, "Review-only 分析完成（未輸出模型預測）")
        return {
            "run_id": run_id,
            "visuals": {
                "review_only": True,
                "waveforms": waveforms,
                "ica": prepared.ica,
                "psd": None,
                "predictions": None,
            },
            "report": report,
        }

    assert active_bundle is not None
    bundle_used = active_bundle
    _emit(progress, "epoching", 62, "擷取 T1／T2 epochs (0.5–3.5 s)")
    timer = _stage_timer()
    epoch_data = extract_epochs(prepared)
    stages.append({"name": "epoching", "duration_ms": timer()})

    _emit(progress, "features", 72, "Welch PSD 頻帶特徵")
    timer = _stage_timer()
    features = psd_features_from_epochs(epoch_data.data_volts, SFREQ_HZ)
    psd_visual = psd_payload(prepared)
    stages.append({"name": "features_psd", "duration_ms": timer()})

    _emit(progress, "predicting", 86, "PSD+ML 與 EEGNet 雙分支推論")
    timer = _stage_timer()
    psd_probabilities = predict_psd(bundle_used, features)
    eegnet_probabilities = predict_eegnet(bundle_used, epoch_data.data_volts)
    psd_prediction = aggregate_predictions(
        psd_probabilities, epoch_data.labels, epoch_data.onsets_sec, epoch_data.codes
    )
    eegnet_prediction = aggregate_predictions(
        eegnet_probabilities, epoch_data.labels, epoch_data.onsets_sec, epoch_data.codes
    )
    stages.append({"name": "prediction", "duration_ms": timer()})

    _emit(progress, "reporting", 95, "整理波形、報告與 fingerprint")
    timer = _stage_timer()
    waveforms = waveform_payload(prepared)
    trial_counts = {
        "T1": int(np.sum(epoch_data.labels == 0)),
        "T2": int(np.sum(epoch_data.labels == 1)),
    }
    model_info = {
        "manifest_sha256": bundle_used.manifest_sha256,
        "psd_ml": {
            "model_id": bundle_used.psd_model.model_id,
            "version": bundle_used.psd_model.version,
            "artifact_sha256": bundle_used.psd_model.artifact_sha256,
            "metrics": bundle_used.psd_model.metrics,
        },
        "eegnet": {
            "model_id": bundle_used.eegnet_model.model_id,
            "version": bundle_used.eegnet_model.version,
            "artifact_sha256": bundle_used.eegnet_model.artifact_sha256,
            "metrics": bundle_used.eegnet_model.metrics,
        },
    }
    predictions = {
        "psd_ml": {
            **psd_prediction,
            "model_version": bundle_used.psd_model.version,
            "artifact_sha256": bundle_used.psd_model.artifact_sha256,
        },
        "eegnet": {
            **eegnet_prediction,
            "model_version": bundle_used.eegnet_model.version,
            "artifact_sha256": bundle_used.eegnet_model.artifact_sha256,
        },
    }
    evaluation_summary = bundle_used.manifest.get("evaluation") or {}
    report = {
        "schema_version": 1,
        "run_id": run_id,
        "created_at": started_at,
        "input": input_section,
        "task": task_section,
        "parameters": parameters,
        "environment": environment,
        "review_only": False,
        "review_only_reason": None,
        "models": model_info,
        "preprocessing": {
            "raw_shape": [len(CANONICAL_CHANNELS), int(prepared.raw_uv.shape[1])],
            "filtered_shape": [len(CANONICAL_CHANNELS), int(prepared.filtered_uv.shape[1])],
            "cleaned_shape": [len(CANONICAL_CHANNELS), int(prepared.cleaned_uv.shape[1])],
            "epoch_count": int(epoch_data.data_volts.shape[0]),
            "epoch_shape": [int(dim) for dim in epoch_data.data_volts.shape],
            "trial_counts": trial_counts,
            "sfreq_hz": prepared.sfreq,
        },
        "ica": prepared.ica,
        "psd": {
            "band_power_mean": psd_visual["band_power_mean"],
            "bands": list(BAND_NAMES),
            "source": psd_visual["source"],
        },
        "predictions": predictions,
        "evaluation_reference": {
            "protocol": evaluation_summary.get("protocol"),
            "models": evaluation_summary.get("models"),
            "baseline_csp_lda": evaluation_summary.get("baseline_csp_lda"),
            "note": "Metrics are research baselines from subject-wise training evaluation; not clinical accuracy.",
        },
        "stages": stages,
        "total_duration_ms": round((time.perf_counter() - total_started) * 1000.0, 1),
        "result_fingerprint": "",
        "notices": [
            RESEARCH_NOTICE,
            ICA_DISCLOSURE,
            "Uploaded/sample EDF files are never modified; uploaded temp files are deleted after analysis.",
            "EEGMMIDB is licensed ODC-By 1.0; attribution: Schalk et al., PhysioNet, DOI 10.13026/C28G6P.",
        ],
    }

    fingerprint_core = {
        "input_sha256": input_sha256,
        "parameters": parameters,
        "models": {
            "manifest_sha256": bundle_used.manifest_sha256,
            "psd": bundle_used.psd_model.artifact_sha256,
            "eegnet": bundle_used.eegnet_model.artifact_sha256,
        },
        "ica": {
            "n_components": prepared.ica["n_components"],
            "effective_rank": prepared.ica["effective_rank"],
            "excluded_components": prepared.ica["excluded_components"],
            "flagged_components": prepared.ica["flagged_components"],
            "clean_sha256": prepared.ica["clean_sha256"],
        },
        "predictions": {
            "psd_ml": {
                "mean_probabilities": psd_prediction["mean_probabilities"],
                "per_trial": psd_prediction["per_trial"],
            },
            "eegnet": {
                "mean_probabilities": eegnet_prediction["mean_probabilities"],
                "per_trial": eegnet_prediction["per_trial"],
            },
        },
        "band_power_mean": psd_visual["band_power_mean"],
    }
    report["result_fingerprint"] = _canonical_sha256(fingerprint_core)
    report["stages"].append({"name": "reporting", "duration_ms": timer()})
    report["total_duration_ms"] = round((time.perf_counter() - total_started) * 1000.0, 1)

    visuals = {
        "review_only": False,
        "waveforms": waveforms,
        "ica": prepared.ica,
        "psd": psd_visual,
        "predictions": predictions,
    }
    _emit(progress, "completed", 100, "分析完成")
    return {
        "run_id": run_id,
        "visuals": visuals,
        "report": report,
    }
