"""Read-only B1/B2 research tools executed inside the analysis worker.

Every operation opens the source file read-only, converts EEG data to µV in a
working copy, and returns compact JSON summaries (never raw source paths or
full arrays). These tools are research observations, not clinical results.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import numpy as np

from .errors import EegAnalysisError
from .processing import _to_uv_copy, open_raw_readonly

FOUNDATION_TOOL_VERSION = "eeg-workbench-tools-2"
FOUNDATION_OPERATIONS = (
    "quality",
    "epochs",
    "ica",
    "asr",
    "emd",
    "montage",
    "erp",
    "tfr",
    "topomap",
    "ica_apply",
    "source_localization",
    "causal",
    "snirf",
    "fnirs",
)


def _number(value: Any, default: float, field: str, *, minimum: float | None = None, maximum: float | None = None) -> float:
    if value is None:
        return float(default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須是有限數字")
    number = float(value)
    if minimum is not None and number < minimum:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須大於等於 {minimum}")
    if maximum is not None and number > maximum:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須小於等於 {maximum}")
    return number


def _integer(value: Any, default: int, field: str, *, minimum: int = 1, maximum: int = 10000) -> int:
    if value is None:
        return int(default)
    if isinstance(value, bool) or not isinstance(value, int) or not (minimum <= value <= maximum):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"{field} 必須是 {minimum}–{maximum} 的整數")
    return int(value)


def _load_eeg(input_path: str | Path) -> tuple[np.ndarray, list[str], float, Any]:
    source = open_raw_readonly(Path(input_path))
    working = _to_uv_copy(source)
    names_all = list(working.ch_names)
    try:
        types = [str(value).lower() for value in working.get_channel_types()]
    except Exception:
        types = ["misc"] * len(names_all)
    indices = [index for index, kind in enumerate(types) if kind == "eeg"]
    if not indices:
        raise EegAnalysisError("NO_EEG_CHANNELS", "來源沒有 EEG 通道")
    names = [names_all[index] for index in indices]
    data = np.asarray(working.get_data(picks=indices), dtype=np.float64)
    if data.ndim != 2 or data.shape[1] < 2 or not np.all(np.isfinite(data)):
        raise EegAnalysisError("INVALID_SOURCE_DATA", "來源 EEG 資料形狀或數值無效")
    sfreq = float(working.info["sfreq"])
    if not math.isfinite(sfreq) or sfreq <= 0:
        raise EegAnalysisError("INVALID_SOURCE_DATA", "來源取樣率無效")
    return data, names, sfreq, working


def _call_tool_error(exc: Exception) -> EegAnalysisError:
    if isinstance(exc, EegAnalysisError):
        return exc
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None)
    if isinstance(code, str) and code and isinstance(message, str) and message:
        return EegAnalysisError(code, message)
    return EegAnalysisError("TOOL_FAILED", f"B1/B2 工具執行失敗：{exc}")


def _quality(data: np.ndarray, names: list[str], sfreq: float, params: dict[str, Any]) -> dict[str, Any]:
    if params:
        unknown = sorted(set(params) - set())
        if unknown:
            raise EegAnalysisError("INVALID_TOOL_PARAMS", f"quality 不支援參數：{unknown[0]}")
    from backend.eeg_offline_foundation import analyze_channel_quality

    return analyze_channel_quality(data, sfreq, channel_names=names)


def _epochs(
    data: np.ndarray,
    names: list[str],
    sfreq: float,
    working: Any,
    params: dict[str, Any],
) -> dict[str, Any]:
    allowed = {"tminSec", "tmaxSec", "baseline", "maxEvents"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"epochs 不支援參數：{unknown[0]}")
    tmin = _number(params.get("tminSec"), 0.0, "tminSec", minimum=0.0)
    tmax = _number(params.get("tmaxSec"), 4.0, "tmaxSec", minimum=0.001)
    if tmax <= tmin:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "tmaxSec 必須大於 tminSec")
    baseline_raw = params.get("baseline")
    baseline: tuple[float, float] | None = None
    if baseline_raw is not None:
        if (
            not isinstance(baseline_raw, (list, tuple))
            or len(baseline_raw) != 2
            or any(isinstance(item, bool) or not isinstance(item, (int, float)) for item in baseline_raw)
        ):
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "baseline 必須是兩個數字")
        baseline = (float(baseline_raw[0]), float(baseline_raw[1]))
    max_events = _integer(params.get("maxEvents"), 200, "maxEvents", minimum=1, maximum=500)

    annotations = getattr(working, "annotations", None)
    events: list[dict[str, int]] = []
    labels: dict[str, int] = {}
    if annotations is not None:
        for onset, description in zip(annotations.onset, annotations.description):
            label_text = str(description or "event")
            if label_text not in labels:
                labels[label_text] = len(labels) + 1
            sample = int(round(float(onset) * sfreq))
            events.append({"sample": sample, "label": labels[label_text]})
            if len(events) >= max_events:
                break
    if not events:
        raise EegAnalysisError("NO_EVENTS", "來源沒有可用的 annotation 事件可供 epoch 預覽")

    from backend.eeg_offline_foundation import extract_epochs_half_open

    result = extract_epochs_half_open(
        data,
        sfreq=sfreq,
        events=events,
        tmin_sec=tmin,
        tmax_sec=tmax,
        baseline=baseline,
    )
    label_counts: dict[str, int] = {}
    for label_index in result["labels"].tolist():
        name = next((key for key, value in labels.items() if value == label_index), str(label_index))
        label_counts[name] = label_counts.get(name, 0) + 1
    return {
        "event_count": int(result["event_count"]),
        "skipped_edges": int(result["skipped_edges"]),
        "n_times": int(result["n_times"]),
        "window": result["window_sec"],
        "baseline": list(baseline) if baseline is not None else None,
        "label_counts": label_counts,
        "epochs_shape": list(result["epochs"].shape),
        "epochs_sha256": result["epochs_sha256"],
    }


def _ica(data: np.ndarray, names: list[str], sfreq: float, params: dict[str, Any]) -> dict[str, Any]:
    allowed = {"maxSeconds", "nComponents", "seed"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"ica 不支援參數：{unknown[0]}")
    if data.shape[0] < 2:
        raise EegAnalysisError("INSUFFICIENT_CHANNELS", "ICA 需要至少 2 個 EEG 通道")
    max_seconds = _number(params.get("maxSeconds"), 30.0, "maxSeconds", minimum=1.0, maximum=120.0)
    n_components = _integer(
        params.get("nComponents"),
        min(8, data.shape[0]),
        "nComponents",
        minimum=1,
        maximum=min(16, data.shape[0]),
    )
    seed = _integer(params.get("seed"), 42, "seed", minimum=0, maximum=2**31 - 1)
    from backend.denoising import find_artifact_components, fit_ica

    segment = data[:, : max(2, min(data.shape[1], int(round(max_seconds * sfreq))))]
    model = fit_ica(segment, channel_names=names, n_components=n_components, seed=seed)
    review = find_artifact_components(model, segment)
    return {
        "n_components": int(model.n_components),
        "seed": int(seed),
        "segment_seconds": float(segment.shape[1] / sfreq),
        "review": review,
    }


def _montage(names: list[str], params: dict[str, Any]) -> dict[str, Any]:
    allowed = {"montage", "mode", "referenceChannels", "pairs"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"montage 不支援參數：{unknown[0]}")
    requested = params.get("montage")
    if requested is not None and (not isinstance(requested, str) or not requested.strip()):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "montage 必須是非空字串")
    from backend.interpretability.geometry import resolve_montage_positions_partial

    candidates = [requested.strip()] if isinstance(requested, str) else ["standard_1005", "standard_1020"]
    best: dict[str, Any] | None = None
    for montage_name in candidates:
        try:
            resolved = resolve_montage_positions_partial(names, montage_name=montage_name)
        except Exception:
            continue
        if best is None or len(resolved["available_channels"]) > len(best["available_channels"]):
            best = resolved
        if not resolved["missing_channels"]:
            best = resolved
            break
    if best is None:
        raise EegAnalysisError("MONTAGE_UNAVAILABLE", "無法解析標準 montage 電極座標")
    mode = params.get("mode", "bipolar" if params.get("pairs") else ("channels" if params.get("referenceChannels") else "average"))
    if mode not in {"average", "channels", "bipolar"}:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "mode 必須是 average、channels 或 bipolar")
    ref_raw = params.get("referenceChannels") or []
    if not isinstance(ref_raw, list) or any(not isinstance(item, str) or not item.strip() for item in ref_raw):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "referenceChannels 必須是通道名稱陣列")
    reference_channels = sorted(dict.fromkeys(item.strip() for item in ref_raw))
    unknown_refs = [name for name in reference_channels if name not in names]
    if unknown_refs:
        raise EegAnalysisError("UNKNOWN_CHANNEL", f"referenceChannels 含未知通道：{unknown_refs[0]}")
    pairs_raw = params.get("pairs") or []
    if not isinstance(pairs_raw, list):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "pairs 必須是兩個通道名稱的陣列")
    pairs: list[list[str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    for index, pair in enumerate(pairs_raw):
        if not isinstance(pair, (list, tuple)) or len(pair) != 2 or not all(isinstance(item, str) and item.strip() for item in pair):
            raise EegAnalysisError("INVALID_TOOL_PARAMS", f"pairs[{index}] 必須是兩個通道名稱")
        first, second = pair[0].strip(), pair[1].strip()
        if first not in names or second not in names:
            raise EegAnalysisError("UNKNOWN_CHANNEL", f"pairs[{index}] 含未知通道")
        if first == second:
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "bipolar pair 不可為同一通道")
        key = tuple(sorted((first, second)))
        if key in seen_pairs:
            raise EegAnalysisError("INVALID_TOOL_PARAMS", f"bipolar pair 重複：{first}–{second}")
        seen_pairs.add(key)
        pairs.append([first, second])
    if mode == "channels":
        if not reference_channels:
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "channels 模式需要 referenceChannels")
        if all(name in reference_channels for name in names):
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "channels 模式不可將所有通道都作為參考")
        params_out: dict[str, Any] = {"type": "channels", "channels": reference_channels, "pairs": []}
    elif mode == "bipolar":
        if not pairs:
            raise EegAnalysisError("INVALID_TOOL_PARAMS", "bipolar 模式需要至少一組 pairs")
        params_out = {"type": "bipolar", "channels": [], "pairs": pairs}
    else:
        params_out = {"type": "average", "channels": [], "pairs": []}
    from backend.preprocessing_contract import sha256_canonical

    return {
        **best,
        "available_channels": best["available_channels"],
        "missing_channels": best["missing_channels"],
        "reference_plan": {
            "id": "montage-reference",
            "op": "reference",
            "op_version": "1",
            "params": params_out,
        },
        "reference_plan_sha256": sha256_canonical(params_out),
        "selected_channels": reference_channels,
        "selected_pairs": pairs,
        "research_note": "標準 montage 座標僅供空間分組與研究顯示；缺通道不猜測、不自動映射。",
    }


def _asr(data: np.ndarray, names: list[str], sfreq: float, params: dict[str, Any]) -> dict[str, Any]:
    allowed = {"calibrationSeconds", "cutoff", "windowSec", "maxSeconds"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"asr 不支援參數：{unknown[0]}")
    calibration_seconds = _number(
        params.get("calibrationSeconds"), 10.0, "calibrationSeconds", minimum=0.5, maximum=120.0
    )
    cutoff = _number(params.get("cutoff"), 5.0, "cutoff", minimum=1.01, maximum=50.0)
    window_sec = _number(params.get("windowSec"), 0.5, "windowSec", minimum=0.05, maximum=2.0)
    max_seconds = _number(params.get("maxSeconds"), 60.0, "maxSeconds", minimum=1.0, maximum=300.0)
    from backend.denoising import ASRProcessor

    processor = ASRProcessor(sfreq=sfreq, cutoff=cutoff, window_sec=window_sec)
    cal_end = min(data.shape[1], int(round(calibration_seconds * sfreq)))
    min_eval = max(processor.window_samples, int(round(window_sec * sfreq)))
    if cal_end < 2 or data.shape[1] - cal_end < min_eval:
        raise EegAnalysisError(
            "INSUFFICIENT_DATA",
            "ASR 需要校準段與其後獨立的評估段；請使用較長來源或降低 calibrationSeconds",
        )
    processor.fit(data[:, :cal_end])
    eval_end = min(data.shape[1], cal_end + max(min_eval, int(round(max_seconds * sfreq))))
    result = processor.process(data[:, cal_end:eval_end])
    return {
        "calibration_samples": int(cal_end),
        "evaluation_samples": int(eval_end - cal_end),
        "cutoff": float(cutoff),
        "window_sec": float(window_sec),
        "rejected_component_samples": int(result["rejected_component_samples"]),
        "rejected_components": result["rejected_components"],
        "before_rms": float(result["before_rms"]),
        "after_rms": float(result["after_rms"]),
        "calibration_sha256": result["calibration_sha256"],
        "note": "ASR 是保守的研究型子空間抑制示範；以校準段之後的獨立段評估，不宣稱臨床效益。",
    }


def _emd(data: np.ndarray, names: list[str], sfreq: float, params: dict[str, Any]) -> dict[str, Any]:
    allowed = {"channel", "maxSamples", "maxImfs"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise EegAnalysisError("INVALID_TOOL_PARAMS", f"emd 不支援參數：{unknown[0]}")
    channel = params.get("channel")
    if channel is None:
        channel_index = 0
    elif isinstance(channel, str) and channel in names:
        channel_index = names.index(channel)
    else:
        raise EegAnalysisError("UNKNOWN_CHANNEL", "emd channel 必須是來源 EEG 通道名稱")
    max_samples = _integer(params.get("maxSamples"), 256, "maxSamples", minimum=8, maximum=4096)
    max_imfs = _integer(params.get("maxImfs"), 4, "maxImfs", minimum=1, maximum=8)
    from backend.denoising import empirical_mode_decomposition

    signal = data[channel_index, : min(data.shape[1], max_samples)]
    result = empirical_mode_decomposition(signal, max_imfs=max_imfs)
    imfs = result["imfs"]
    return {
        "channel": names[channel_index],
        "samples": int(signal.shape[0]),
        "sfreq": float(sfreq),
        "imf_count": int(result["imf_count"]),
        "imf_rms": [float(np.sqrt(np.mean(imf**2))) for imf in imfs],
        "residue_rms": float(np.sqrt(np.mean(result["residue"] ** 2))),
        "reconstruction_error": float(result["reconstruction_error"]),
        "input_mean": float(result["input_mean"]),
        "research_note": result["research_note"],
    }


def _advanced_error(exc: Exception) -> EegAnalysisError:
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None)
    if isinstance(code, str) and code and isinstance(message, str) and message:
        return EegAnalysisError(code, message)
    return EegAnalysisError("TOOL_FAILED", f"進階 EEG 工具執行失敗：{type(exc).__name__}: {exc}")


def execute_foundation_tool(input_path: str | Path, operation: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    if operation not in FOUNDATION_OPERATIONS:
        raise EegAnalysisError("UNSUPPORTED_TOOL", f"不支援的 EEG 工作台工具：{operation}")
    if params is None:
        params = {}
    if not isinstance(params, dict):
        raise EegAnalysisError("INVALID_TOOL_PARAMS", "params 必須是物件")
    if operation == "fnirs":
        from .advanced import run_fnirs

        try:
            result = run_fnirs(str(input_path), params)
            source = open_raw_readonly(Path(input_path))
            try:
                sfreq = float(source.info["sfreq"])
                channel_count = len(source.ch_names)
            finally:
                try:
                    source.close()
                except Exception:
                    pass
        except Exception as exc:
            raise _advanced_error(exc) from exc
        return {
            "tool_version": FOUNDATION_TOOL_VERSION,
            "operation": operation,
            "research_only": True,
            "disclaimer": "EEG 工作台進階工具僅供研究與分析流程檢視，非臨床診斷。",
            "sfreq": sfreq,
            "channel_count": channel_count,
            "result": result,
        }
    data, names, sfreq, working = _load_eeg(input_path)
    try:
        if operation == "quality":
            result = _quality(data, names, sfreq, params)
        elif operation == "epochs":
            result = _epochs(data, names, sfreq, working, params)
        elif operation == "ica":
            result = _ica(data, names, sfreq, params)
        elif operation == "asr":
            result = _asr(data, names, sfreq, params)
        elif operation == "montage":
            result = _montage(names, params)
        elif operation == "emd":
            result = _emd(data, names, sfreq, params)
        else:
            from . import advanced

            if operation == "erp":
                result = advanced.run_erp(data, names, sfreq, working, params)
            elif operation == "tfr":
                result = advanced.run_tfr(data, names, sfreq, params)
            elif operation == "topomap":
                result = advanced.run_topomap(data, names, sfreq, params)
            elif operation == "ica_apply":
                result = advanced.run_ica_apply(data, names, sfreq, params)
            elif operation == "source_localization":
                result = advanced.run_source_localization(data, names, sfreq, params)
            elif operation == "causal":
                result = advanced.run_causal(data, names, sfreq, params)
            elif operation == "snirf":
                result = advanced.run_snirf(data, names, sfreq, working, params)
            else:
                raise EegAnalysisError("UNSUPPORTED_TOOL", f"不支援的 EEG 工作台工具：{operation}")
    except EegAnalysisError:
        raise
    except Exception as exc:
        raise _advanced_error(exc) from exc
    return {
        "tool_version": FOUNDATION_TOOL_VERSION,
        "operation": operation,
        "research_only": True,
        "disclaimer": "EEG 工作台進階工具僅供研究與分析流程檢視，非臨床診斷。",
        "sfreq": sfreq,
        "channel_count": len(names),
        "result": result,
    }
