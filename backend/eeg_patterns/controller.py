"""Formal per-job process detection controller (Phase 1A 2.2, backend-only)."""

from __future__ import annotations

import json
import multiprocessing
import threading
import time
import traceback
from typing import Any, Callable

from .contracts import (
    DEFAULT_TOP_N,
    MAX_BLOCK_CHANNELS,
    PATTERN_PROTOCOL_VERSION,
    PATTERN_RESPONSE_MAX_BYTES,
    PatternError,
    admission_check,
    available_memory_bytes,
    ensure_snapshot_fits,
    error_payload,
    estimate_loaded_cache_bytes,
    max_snapshot_bytes,
    memory_estimate,
    pattern_parameters,
    pattern_parameters_hash,
    plan_segmentation,
)
from . import profiles, pytorch_ranker
from .snapshot import ext_of_path, maxrss_bytes
from .worker import worker_entry


class _ActiveJob:
    def __init__(self, req_id: Any, spec: dict[str, Any]) -> None:
        self.req_id = req_id
        self.spec = spec
        self.search_id = spec["searchId"]
        self.created_perf = time.perf_counter()
        self.cancel_event = threading.Event()
        self.cancel_requested = False
        self.cancel_requested_perf: float | None = None
        self.cancel_stage: str | None = None
        self.current_stage = "queued"
        self.process: Any = None
        self.conn: Any = None
        self.death_send: Any = None
        self.monitor_thread: threading.Thread | None = None


class DetectionController:
    """Coordinates at most one per-job detection process per sidecar."""

    def __init__(
        self,
        send_callback: Callable[[dict[str, Any]], None],
        service: Any | None = None,
    ) -> None:
        self._send = send_callback
        self._service = service
        self._lock = threading.Lock()
        self._active: _ActiveJob | None = None
        self._shutdown = False

    def start(self, req_id: Any, spec: dict[str, Any]) -> None:
        with self._lock:
            if self._shutdown:
                raise PatternError("ENGINE_SHUTDOWN", "EEG 引擎正在關閉")
            if self._active is not None:
                raise PatternError(
                    "PATTERN_SEARCH_BUSY",
                    f"已有 pattern 搜尋進行中：{self._active.search_id}",
                )
            job = _ActiveJob(req_id, spec)
            self._active = job
            try:
                self._start_process_job_locked(job)
            except Exception:
                if self._active is job:
                    self._active = None
                raise

    def _start_process_job_locked(self, job: _ActiveJob) -> None:
        ctx = multiprocessing.get_context("spawn")
        result_recv, result_send = ctx.Pipe(duplex=False)
        death_recv, death_send = ctx.Pipe(duplex=False)
        process = ctx.Process(
            target=worker_entry,
            args=(result_send, death_recv, job.spec),
            name=f"pattern-detect-{job.search_id}",
            daemon=True,
        )
        process.start()
        for conn in (result_send, death_recv):
            try:
                conn.close()
            except Exception:
                pass
        job.process = process
        job.conn = result_recv
        job.death_send = death_send
        job.monitor_thread = threading.Thread(
            target=self._monitor_process_job,
            args=(job,),
            name=f"pattern-detect-monitor-{job.search_id}",
            daemon=True,
        )
        job.monitor_thread.start()

    def _set_stage(self, job: _ActiveJob, stage: str) -> None:
        with self._lock:
            if self._active is job:
                job.current_stage = stage

    def _finish_job(self, job: _ActiveJob, response: dict[str, Any]) -> None:
        if response.get("ok") is True and isinstance(response.get("result"), dict):
            result = response["result"]
            service = self._service
            if service is not None and result.get("status") == "completed":
                current = service.current_result_fingerprint(job.spec)
                if current is None:
                    service.invalidate_job_file(
                        job.spec, "fingerprint-changed-during-search"
                    )
                    response = {
                        "id": job.req_id,
                        "ok": False,
                        "error": error_payload(
                            "PATTERN_FILE_CHANGED",
                            "搜尋期間檔案已變更，搜尋結果已作廢",
                            details={
                                "fileId": job.spec.get("fileId"),
                                "path": job.spec.get("path"),
                            },
                        ),
                    }
                else:
                    result["dataFingerprint"] = current["dataFingerprint"]
                    result["loadGeneration"] = current["loadGeneration"]
                    result["cacheHit"] = False
                    service.cache_pattern_result(job.spec, result)
        if response.get("ok") is True and isinstance(response.get("result"), dict):
            memory = response["result"].setdefault("memory", {})
            parent_rss = maxrss_bytes()
            memory["parentMaxRssBytes"] = parent_rss
            worker_rss = int(
                memory.get("workerMaxRssBytes") or memory.get("maxRssBytes") or 0
            )
            if worker_rss <= 0:
                worker_rss = parent_rss
            memory["workerMaxRssBytes"] = worker_rss
            memory["maxRssBytes"] = worker_rss
            if "memoryAdmission" in job.spec:
                memory["admission"] = job.spec["memoryAdmission"]
            if "memoryEstimate" in job.spec:
                memory["estimate"] = job.spec["memoryEstimate"]
        with self._lock:
            if self._active is job:
                self._active = None
        try:
            self._send(response)
        except Exception:
            import sys

            traceback.print_exc(file=sys.stderr)

    def _terminate_process(self, process: Any, timeout: float = 2.0) -> None:
        if process is None:
            return
        try:
            if process.is_alive():
                process.terminate()
            process.join(timeout=timeout)
            if process.is_alive():
                process.kill()
                process.join(timeout=1.0)
        except Exception:
            pass

    def _monitor_process_job(self, job: _ActiveJob) -> None:
        conn = job.conn
        process = job.process
        result: dict[str, Any] | None = None
        error: dict[str, Any] | None = None
        try:
            while True:
                if self._service is not None and not self._service.is_job_file_current(job.spec):
                    job.cancel_stage = job.current_stage
                    self._terminate_process(process)
                    self._service.invalidate_job_file(
                        job.spec, "fingerprint-changed-during-search"
                    )
                    error = error_payload(
                        "PATTERN_FILE_CHANGED",
                        "搜尋期間檔案已變更，搜尋結果已作廢",
                        details={
                            "fileId": job.spec.get("fileId"),
                            "path": job.spec.get("path"),
                        },
                    )
                    break
                if conn is not None and conn.poll(0.02):
                    try:
                        raw = conn.recv_bytes(PATTERN_RESPONSE_MAX_BYTES + 4096)
                        message = json.loads(raw.decode("utf-8"))
                    except EOFError:
                        break
                    except Exception:
                        error = {
                            "code": "PATTERN_RESPONSE_TOO_LARGE",
                            "message": "worker 訊息無法解析或超過 payload 上限",
                        }
                        break
                    if not isinstance(message, dict):
                        error = {
                            "code": "PATTERN_RESPONSE_TOO_LARGE",
                            "message": "worker 訊息格式無效",
                        }
                        break
                    if message.get("type") == "stage":
                        self._set_stage(job, str(message.get("stage") or "unknown"))
                        continue
                    if message.get("type") == "result":
                        result = message.get("result")
                        break
                    if message.get("type") == "error":
                        error = error_payload(
                            str(message.get("code") or "INTERNAL_ERROR"),
                            str(message.get("message") or "pattern worker 失敗"),
                            details=message.get("details")
                            if isinstance(message.get("details"), dict)
                            else None,
                        )
                        break
                if job.cancel_event.is_set() and result is None:
                    job.cancel_stage = job.current_stage
                    stop_start = job.cancel_requested_perf or time.perf_counter()
                    self._terminate_process(process)
                    stop_ms = (time.perf_counter() - stop_start) * 1000.0
                    from .worker import build_empty_result

                    result = build_empty_result(
                        job.spec,
                        status="cancelled",
                        timing={"totalMs": 0.0, "snapshotAcquireMs": 0.0, "workloadMs": 0.0},
                        snapshot_info={
                            "channels": job.spec.get("nChannels"),
                            "samples": job.spec.get("nTimes"),
                            "bytes": 0,
                            "maxBytes": job.spec.get("maxSnapshotBytes"),
                            "blockChannels": job.spec.get("blockChannels"),
                            "blockChannelsRequested": job.spec.get("blockChannelsRequested"),
                            "estimatedTransientBytes": job.spec.get("estimatedTransientBytes"),
                            "transientBudgetBytes": job.spec.get("transientBudgetBytes"),
                        },
                        memory={"maxRssBytes": 0, "workerMaxRssBytes": 0},
                    )
                    result["cancel"] = {
                        "requested": True,
                        "observedStage": job.cancel_stage,
                        "stopMs": round(stop_ms, 3),
                    }
                    break
                if process is not None and not process.is_alive() and (conn is None or not conn.poll(0.0)):
                    break
            if result is None and error is None:
                if process is not None and process.exitcode not in (None, 0):
                    error = error_payload(
                        "PATTERN_WORKER_CRASHED",
                        f"pattern worker process 異常結束（exit={process.exitcode}）",
                    )
                else:
                    error = error_payload(
                        "PATTERN_WORKER_CRASHED",
                        "pattern worker process 未回傳結果",
                    )
            if error is not None:
                self._finish_job(job, {"id": job.req_id, "ok": False, "error": error})
            elif result is not None:
                if process is not None:
                    try:
                        process.join(timeout=1.0)
                    except Exception:
                        pass
                self._finish_job(job, {"id": job.req_id, "ok": True, "result": result})
        except Exception as exc:  # pragma: no cover - defensive
            self._terminate_process(process)
            self._finish_job(
                job,
                {
                    "id": job.req_id,
                    "ok": False,
                    "error": error_payload(
                        "INTERNAL_ERROR",
                        f"pattern monitor 錯誤：{str(exc)[:300]}",
                    ),
                },
            )
        finally:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            try:
                if job.death_send is not None:
                    job.death_send.close()
                    job.death_send = None
            except Exception:
                pass
            self._terminate_process(process)

    def cancel(self, search_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._active
            if job is None or job.search_id != search_id:
                return {"searchId": search_id, "accepted": False, "reason": "not_found"}
            already = job.cancel_requested
            if not already:
                job.cancel_requested = True
                job.cancel_requested_perf = time.perf_counter()
                job.cancel_event.set()
            else:
                job.cancel_event.set()
            return {"searchId": search_id, "accepted": True, "alreadyRequested": already}

    def shutdown(self) -> None:
        with self._lock:
            self._shutdown = True
            job = self._active
            if job is not None and not job.cancel_requested:
                job.cancel_requested = True
                job.cancel_requested_perf = time.perf_counter()
                job.cancel_event.set()
        if job is not None:
            if job.process is not None:
                self._terminate_process(job.process)
            if job.monitor_thread is not None and job.monitor_thread.is_alive():
                job.monitor_thread.join(timeout=2.0)


def _parse_int(value: Any, name: str, minimum: int, maximum: int, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise PatternError("BAD_REQUEST", f"{name} 必須是整數")
    parsed = int(value)
    if parsed != value or parsed < minimum or parsed > maximum:
        raise PatternError("BAD_REQUEST", f"{name} 必須介於 {minimum}–{maximum}")
    return parsed


def _loaded_sfreq(loaded: Any) -> float:
    meta = getattr(loaded, "meta", None)
    if isinstance(meta, dict):
        value = meta.get("sfreq")
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return float(value)
    info = getattr(getattr(loaded, "raw", None), "info", None)
    try:
        value = info.get("sfreq") if isinstance(info, dict) else getattr(info, "sfreq", None)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return float(value)
    except Exception:
        pass
    return 0.0


def _build_job_spec(service: Any, params: dict[str, Any]) -> dict[str, Any]:
    search_id = params.get("searchId")
    if not isinstance(search_id, str) or search_id.strip() == "" or len(search_id) > 128:
        raise PatternError("BAD_REQUEST", "searchId 必須是 1–128 字元的字串")
    file_id = params.get("fileId")
    if not isinstance(file_id, str) or file_id == "":
        raise PatternError("BAD_REQUEST", "缺少 fileId")
    top_n = _parse_int(params.get("topN"), "topN", 1, 1000, DEFAULT_TOP_N)
    block_requested = _parse_int(
        params.get("blockChannels"), "blockChannels", 1, MAX_BLOCK_CHANNELS, 2
    )
    try:
        profile = profiles.normalize_profile(params.get("profile"))
        sensitivity = profiles.normalize_sensitivity(params.get("sensitivity"))
        engine = pytorch_ranker.normalize_engine(params.get("engine"))
    except ValueError as exc:
        raise PatternError("BAD_REQUEST", str(exc)) from exc
    loaded = (
        service.get_loaded_file(file_id)
        if hasattr(service, "get_loaded_file")
        else service._get_loaded(file_id)  # noqa: SLF001 - unit-test fake service
    )
    if hasattr(service, "verify_loaded_fresh"):
        service.verify_loaded_fresh(loaded)
    n_channels = len(loaded.meta.get("channels", [])) or len(getattr(loaded.raw, "ch_names", []))
    n_times = int(getattr(loaded.raw, "n_times", 0))
    snapshot_limit = max_snapshot_bytes()
    segmentation = plan_segmentation(
        n_channels,
        n_times,
        _loaded_sfreq(loaded),
        max_snapshot_bytes_value=snapshot_limit,
    )
    segment_samples = min(n_times, int(segmentation["segmentSamples"]))
    fit = ensure_snapshot_fits(
        n_channels,
        segment_samples,
        snapshot_limit,
        requested_block_channels=block_requested,
    )
    loaded_cache_bytes = estimate_loaded_cache_bytes(service.cache.values())
    estimate = memory_estimate(
        snapshot_bytes=fit["snapshotBytes"],
        transient_bytes=fit["estimatedTransientBytes"],
        loaded_cache_bytes=loaded_cache_bytes,
    )
    admission = admission_check(estimate, available_bytes=available_memory_bytes())
    spec_base = {
        "topN": top_n,
        "blockChannels": fit["blockChannels"],
        "transientBudgetBytes": fit["transientBudgetBytes"],
        "profile": profile,
        "sensitivity": sensitivity,
        "engine": engine,
        "segmentation": segmentation,
    }
    parameters = pattern_parameters(spec_base)
    fingerprint = dict(getattr(loaded, "fingerprint", {}) or {})
    return {
        "protocol": PATTERN_PROTOCOL_VERSION,
        "searchId": search_id.strip(),
        "fileId": loaded.file_id,
        "path": loaded.path,
        "ext": ext_of_path(loaded.path),
        "scales": [float(v) for v in loaded.scales],
        "nChannels": n_channels,
        "nTimes": n_times,
        "topN": top_n,
        "profile": profile,
        "sensitivity": sensitivity,
        "engine": engine,
        "segmentation": segmentation,
        "blockChannels": fit["blockChannels"],
        "blockChannelsRequested": fit["blockChannelsRequested"],
        "snapshotBytes": fit["snapshotBytes"],
        "maxSnapshotBytes": snapshot_limit,
        "estimatedTransientBytes": fit["estimatedTransientBytes"],
        "transientBudgetBytes": fit["transientBudgetBytes"],
        "loadedCacheEstimateBytes": loaded_cache_bytes,
        "memoryEstimate": estimate,
        "memoryAdmission": admission,
        "dataFingerprint": fingerprint,
        "loadGeneration": int(getattr(loaded, "load_generation", 0)),
        "parameters": parameters,
        "parametersHash": pattern_parameters_hash(parameters),
    }


def dispatch_pattern_message(
    service: Any,
    controller: DetectionController,
    message: Any,
) -> tuple[dict[str, Any] | None, bool]:
    if not isinstance(message, dict):
        return None, False
    req_id = message.get("id")
    command = message.get("command")
    params = message.get("params", {})
    if not isinstance(params, dict):
        params = {}
    if command == "cancel_search":
        search_id = params.get("searchId")
        if not isinstance(search_id, str) or search_id.strip() == "":
            return (
                {
                    "id": req_id,
                    "ok": False,
                    "error": error_payload("BAD_REQUEST", "缺少 searchId"),
                },
                False,
            )
        return (
            {"id": req_id, "ok": True, "result": controller.cancel(search_id.strip())},
            False,
        )
    if command == "detect_patterns":
        try:
            spec = _build_job_spec(service, params)
            if hasattr(service, "get_cached_pattern_result"):
                cached = service.get_cached_pattern_result(spec)
                if cached is not None:
                    original_search_id = cached.get("searchId")
                    cached["searchId"] = spec["searchId"]
                    cached["cacheHit"] = True
                    cached["cachedSearchId"] = original_search_id
                    return {"id": req_id, "ok": True, "result": cached}, False
            controller.start(req_id, spec)
            return None, False
        except PatternError as exc:
            return (
                {
                    "id": req_id,
                    "ok": False,
                    "error": error_payload(exc.code, exc.message, details=exc.details),
                },
                False,
            )
        except Exception as exc:
            traceback.print_exc()
            return (
                {
                    "id": req_id,
                    "ok": False,
                    "error": error_payload(
                        "INTERNAL_ERROR",
                        f"pattern 請求錯誤：{str(exc)[:300]}",
                    ),
                },
                False,
            )
    return None, False
