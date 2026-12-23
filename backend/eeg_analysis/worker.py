"""Executable JSON Lines worker for MIA EEG Analysis Foundation.

Protocol (one request per worker invocation):

  stdin  <- {"kind": "preview"|"run", "operation_id": "...", ...}
  stdout -> {"type": "progress", ...}
            {"type": "result", ...} | {"type": "error", ...}
  stderr -> structured JSON logs (never samples, PHI, annotation text or secrets)

The worker only reads the authorized source input and only writes the
Main-provided per-run staging directory. It never opens network sockets or
writes the formal ``runs/`` store. An independent stdin reader thread detects
parent disappearance / stdin EOF and aborts the operation (and exits) within
one second.
"""

from __future__ import annotations

import json
import os
import queue
import sys
import threading
import time
from pathlib import Path
from typing import Any

# Reserve original stdout exclusively for protocol messages.
_PROTO_OUT = sys.stdout
sys.stdout = sys.stderr

if __package__ in (None, ""):
    _root = Path(__file__).resolve().parents[2]
    if str(_root) not in sys.path:
        sys.path.insert(0, str(_root))

from .errors import EegAnalysisError  # noqa: E402
from .manifest import sanitize_error, sanitize_text  # noqa: E402
from .recipe import canonical_dumps  # noqa: E402

PROTOCOL_VERSION = 1
MAX_REQUEST_BYTES = 1_000_000
MAX_RESPONSE_BYTES = 8_000_000
EOF_ABORT_GRACE_SEC = 0.5

_REQUEST_FIELDS = {
    "protocol_version",
    "kind",
    "operation_id",
    "job_id",
    "run_id",
    "input_path",
    "recipe",
    "target_range",
    "staging_dir",
    "app_version",
    "workspace_root",
    "data_root",
    "timeout_ms",
    "operation",
    "params",
    "approval_path",
    "tolerance_sec",
}


class ProtocolError(EegAnalysisError):
    pass


def _log(event: str, **fields: Any) -> None:
    payload = {"level": "info", "event": event}
    for key, value in fields.items():
        if isinstance(value, (str, int, float, bool)) or value is None:
            payload[key] = value
    try:
        sys.stderr.write(json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def _emit(payload: dict[str, Any]) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(text.encode("utf-8")) > MAX_RESPONSE_BYTES:
        fallback = {
            "type": "error",
            "operation_id": payload.get("operation_id"),
            "kind": payload.get("kind"),
            "error": {
                "code": "RESPONSE_TOO_LARGE",
                "message": "worker 回應超過訊息長度上限",
            },
        }
        _PROTO_OUT.write(json.dumps(fallback, ensure_ascii=False, separators=(",", ":")) + "\n")
        _PROTO_OUT.flush()
        return
    _PROTO_OUT.write(text + "\n")
    _PROTO_OUT.flush()


def _is_safe_abs_path(value: Any) -> bool:
    if not isinstance(value, str) or value.strip() == "":
        return False
    if "\x00" in value:
        return False
    parts = Path(value).parts
    if ".." in parts:
        return False
    return True


def validate_request(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ProtocolError("INVALID_REQUEST", "worker 請求必須是 JSON 物件")
    unknown = sorted(set(raw.keys()) - _REQUEST_FIELDS)
    if unknown:
        raise ProtocolError("UNKNOWN_FIELD", f"worker 請求含未知欄位：{unknown[0]}")
    protocol_version = raw.get("protocol_version", PROTOCOL_VERSION)
    if protocol_version != PROTOCOL_VERSION:
        raise ProtocolError("UNSUPPORTED_PROTOCOL_VERSION", "不支援的 worker 協定版本")
    kind = raw.get("kind")
    if kind not in ("preview", "run", "foundation", "external_validation"):
        raise ProtocolError("INVALID_REQUEST", "kind 必須是 preview、run、foundation 或 external_validation")
    operation_id = raw.get("operation_id")
    if not isinstance(operation_id, str) or operation_id.strip() == "" or len(operation_id) > 256:
        raise ProtocolError("INVALID_REQUEST", "operation_id 必須是非空字串")
    input_path = raw.get("input_path")
    if not _is_safe_abs_path(input_path):
        raise ProtocolError("INVALID_PATH", "input_path 無效")
    request: dict[str, Any] = {
        "protocol_version": protocol_version,
        "kind": kind,
        "operation_id": operation_id,
        "input_path": input_path,
    }
    if kind == "foundation":
        operation = raw.get("operation")
        from .tools import FOUNDATION_OPERATIONS

        if operation not in FOUNDATION_OPERATIONS:
            raise ProtocolError("UNSUPPORTED_TOOL", "foundation operation 無效")
        params = raw.get("params", {})
        if params is None:
            params = {}
        if not isinstance(params, dict):
            raise ProtocolError("INVALID_TOOL_PARAMS", "params 必須是物件")
        if len(json.dumps(params, ensure_ascii=False).encode("utf-8")) > 64_000:
            raise ProtocolError("MESSAGE_TOO_LARGE", "params 超過長度上限")
        request["operation"] = operation
        request["params"] = params
    elif kind == "external_validation":
        approval_path = raw.get("approval_path")
        if not _is_safe_abs_path(approval_path):
            raise ProtocolError("INVALID_PATH", "approval_path 無效")
        tolerance = raw.get("tolerance_sec", 0.5)
        if (
            isinstance(tolerance, bool)
            or not isinstance(tolerance, (int, float))
            or not (0.01 <= float(tolerance) <= 60.0)
        ):
            raise ProtocolError("INVALID_REQUEST", "tolerance_sec 必須介於 0.01–60")
        request["approval_path"] = approval_path
        request["tolerance_sec"] = float(tolerance)
    else:
        recipe = raw.get("recipe")
        if not isinstance(recipe, (dict, str)):
            raise ProtocolError("INVALID_REQUEST", "recipe 必須是物件或 JSON 字串")
        if "recipe" in raw and isinstance(raw["recipe"], str) and len(raw["recipe"].encode("utf-8")) > MAX_REQUEST_BYTES:
            raise ProtocolError("MESSAGE_TOO_LARGE", "recipe 超過長度上限")
        request["recipe"] = recipe
    for key in ("workspace_root", "data_root", "app_version"):
        if key in raw and raw[key] is not None:
            value = raw[key]
            if not isinstance(value, str) or len(value) > 4096:
                raise ProtocolError("INVALID_REQUEST", f"{key} 必須是字串")
            if key in ("workspace_root", "data_root") and not _is_safe_abs_path(value):
                raise ProtocolError("INVALID_PATH", f"{key} 無效")
            request[key] = value
    if kind == "foundation":
        pass
    elif kind == "external_validation":
        pass
    elif kind == "run":
        job_id = raw.get("job_id")
        if not isinstance(job_id, str) or job_id.strip() == "" or len(job_id) > 256:
            raise ProtocolError("INVALID_REQUEST", "run 需要 job_id")
        run_id = raw.get("run_id")
        if not isinstance(run_id, str) or run_id.strip() == "" or len(run_id) > 256:
            raise ProtocolError("INVALID_REQUEST", "run 需要 run_id")
        staging_dir = raw.get("staging_dir")
        if not _is_safe_abs_path(staging_dir):
            raise ProtocolError("INVALID_PATH", "run 需要有效的 staging_dir")
        staging_path = Path(staging_dir)
        if any(part.lower() == "runs" for part in staging_path.parts):
            raise ProtocolError("INVALID_PATH", "worker 不可寫入正式 runs 目錄")
        if staging_path.resolve() == Path(input_path).resolve():
            raise ProtocolError("INVALID_PATH", "staging_dir 不可與來源相同")
        request["job_id"] = job_id
        request["run_id"] = run_id
        request["staging_dir"] = staging_dir
    else:
        target_range = raw.get("target_range")
        if target_range is None:
            raise ProtocolError("INVALID_REQUEST", "preview 需要 target_range")
        if isinstance(target_range, dict):
            t0 = target_range.get("t0", target_range.get("start_sec"))
            t1 = target_range.get("t1", target_range.get("end_sec"))
        elif isinstance(target_range, (list, tuple)) and len(target_range) == 2:
            t0, t1 = target_range[0], target_range[1]
        else:
            raise ProtocolError("INVALID_REQUEST", "target_range 格式無效")
        if (
            isinstance(t0, bool)
            or isinstance(t1, bool)
            or not isinstance(t0, (int, float))
            or not isinstance(t1, (int, float))
        ):
            raise ProtocolError("INVALID_REQUEST", "target_range 必須是數值")
        request["target_range"] = {"t0": float(t0), "t1": float(t1)}
        if "job_id" in raw and raw["job_id"] is not None:
            if not isinstance(raw["job_id"], str) or len(raw["job_id"]) > 256:
                raise ProtocolError("INVALID_REQUEST", "job_id 無效")
            request["job_id"] = raw["job_id"]
    if "timeout_ms" in raw and raw["timeout_ms"] is not None:
        timeout_ms = raw["timeout_ms"]
        if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, (int, float)) or timeout_ms <= 0:
            raise ProtocolError("INVALID_REQUEST", "timeout_ms 無效")
        request["timeout_ms"] = timeout_ms
    return request


class StdinMonitor:
    """Reads the single request line and continuously monitors stdin EOF."""

    def __init__(self) -> None:
        self.events: "queue.Queue[tuple[str, Any]]" = queue.Queue()
        self.eof = threading.Event()
        self.finished = threading.Event()
        self._thread = threading.Thread(target=self._run, name="stdin-monitor", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def _run(self) -> None:
        try:
            try:
                fd = sys.stdin.fileno()
            except Exception:
                fd = None
            if fd is not None:
                buffer = b""
                first_handled = False
                while True:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        break
                    if not first_handled:
                        buffer += chunk
                        if b"\n" in buffer:
                            line, buffer = buffer.split(b"\n", 1)
                            first_handled = True
                            if len(line) > MAX_REQUEST_BYTES:
                                self.events.put(("error", ProtocolError("MESSAGE_TOO_LARGE", "請求訊息超過長度上限")))
                                self.eof.set()
                                self.events.put(("eof", None))
                                return
                            self.events.put(("request", line))
                        elif len(buffer) > MAX_REQUEST_BYTES:
                            self.events.put(("error", ProtocolError("MESSAGE_TOO_LARGE", "請求訊息超過長度上限")))
                            self.eof.set()
                            self.events.put(("eof", None))
                            return
                    # Any bytes after the request are ignored for protocol safety.
                if not first_handled and buffer:
                    if len(buffer) > MAX_REQUEST_BYTES:
                        self.events.put(("error", ProtocolError("MESSAGE_TOO_LARGE", "請求訊息超過長度上限")))
                    else:
                        self.events.put(("request", buffer))
                self.eof.set()
                self.events.put(("eof", None))
                return
            # Fallback for environments without a file descriptor.
            buffer_io = getattr(sys.stdin, "buffer", sys.stdin)
            chunk = buffer_io.readline(MAX_REQUEST_BYTES + 2)
            raw_bytes = chunk if isinstance(chunk, bytes) else str(chunk).encode("utf-8")
            if raw_bytes == b"":
                self.eof.set()
                self.events.put(("eof", None))
                return
            if len(raw_bytes) > MAX_REQUEST_BYTES:
                self.events.put(("error", ProtocolError("MESSAGE_TOO_LARGE", "請求訊息超過長度上限")))
                self.eof.set()
                self.events.put(("eof", None))
                return
            self.events.put(("request", raw_bytes.rstrip(b"\r\n")))
            while True:
                more = buffer_io.readline(64)
                if more == b"" or more == "":
                    break
            self.eof.set()
            self.events.put(("eof", None))
        except Exception:
            self.eof.set()
            self.events.put(("eof", None))


def _write_json_file_atomic(path: Path, payload: Any) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(canonical_dumps(payload), encoding="utf-8")
    os.replace(tmp, path)


def run_worker(
    *,
    spawn_monitor: bool = True,
) -> int:
    """Run the worker loop once (single request per process)."""
    monitor = StdinMonitor()
    monitor.start()
    state: dict[str, Any] = {"request": None, "staging_dir": None, "operation_id": None, "kind": None}

    def abort_on_eof() -> None:
        # Give the main thread a brief chance to fail gracefully (checking the
        # abort flag at step boundaries), then force exit well under 1 second.
        deadline = time.monotonic() + EOF_ABORT_GRACE_SEC
        while time.monotonic() < deadline:
            if monitor.finished.is_set():
                return
            time.sleep(0.02)
        if monitor.finished.is_set():
            return
        _log("worker_aborted_stdin_eof", operation_id=state.get("operation_id"))
        staging = state.get("staging_dir")
        if staging:
            try:
                staging_path = Path(staging)
                if staging_path.exists():
                    import shutil

                    shutil.rmtree(staging_path, ignore_errors=True)
            except Exception:
                pass
        os._exit(2)

    try:
        event_type, payload = monitor.events.get(timeout=30)
    except queue.Empty:
        _log("worker_request_timeout")
        _emit(
            {
                "type": "error",
                "operation_id": None,
                "error": {"code": "REQUEST_TIMEOUT", "message": "等待 worker 請求逾時"},
            }
        )
        return 2

    if event_type == "eof":
        _log("worker_stdin_eof_before_request")
        return 0
    if event_type == "error":
        error = payload
        _emit(
            {
                "type": "error",
                "operation_id": None,
                "error": sanitize_error(error),
            }
        )
        return 1
    raw_bytes: bytes = payload
    try:
        try:
            text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ProtocolError("INVALID_JSON", "worker 請求不是有效 UTF-8") from exc
        from .recipe import parse_json_strict

        parsed = parse_json_strict(text)
        request = validate_request(parsed)
    except EegAnalysisError as exc:
        _log("worker_request_rejected", code=exc.code)
        _emit({"type": "error", "operation_id": None, "error": sanitize_error(exc)})
        return 1
    except Exception as exc:
        _log("worker_request_rejected", code="INVALID_REQUEST")
        _emit(
            {
                "type": "error",
                "operation_id": None,
                "error": {"code": "INVALID_REQUEST", "message": sanitize_text(str(exc))},
            }
        )
        return 1

    state["request"] = request
    state["operation_id"] = request["operation_id"]
    state["kind"] = request["kind"]
    if request["kind"] == "run":
        state["staging_dir"] = request.get("staging_dir")

    abort_event = monitor.eof

    def handle_eof_thread() -> None:
        aborted = abort_event.wait()
        if aborted and not monitor.finished.is_set():
            abort_on_eof()

    if spawn_monitor:
        threading.Thread(target=handle_eof_thread, name="eof-watchdog", daemon=True).start()

    operation_id = request["operation_id"]
    kind = request["kind"]
    try:
        if kind == "preview":
            from .processing import execute_preview

            def progress(phase: str, percent: int) -> None:
                if abort_event.is_set():
                    raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
                _emit(
                    {
                        "type": "progress",
                        "operation_id": operation_id,
                        "kind": "preview",
                        "phase": phase,
                        "percent": percent,
                    }
                )

            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            progress("starting", 0)
            result = execute_preview(
                request["input_path"],
                request["recipe"],
                target_range=request["target_range"],
                workspace_root=request.get("workspace_root"),
                data_root=request.get("data_root"),
            )
            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            progress("completed", 100)
            monitor.finished.set()
            _emit(
                {
                    "type": "result",
                    "kind": "preview",
                    "operation_id": operation_id,
                    "result": result,
                }
            )
            _log(
                "worker_preview_completed",
                operation_id=operation_id,
                recipe_sha256=result.get("recipe_sha256"),
                input_sha256=result.get("input_sha256"),
            )
            return 0

        if kind == "foundation":
            from .tools import execute_foundation_tool

            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            result = execute_foundation_tool(
                request["input_path"],
                request["operation"],
                request.get("params") or {},
            )
            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            monitor.finished.set()
            _emit(
                {
                    "type": "result",
                    "kind": "foundation",
                    "operation_id": operation_id,
                    "result": result,
                }
            )
            _log(
                "worker_foundation_completed",
                operation_id=operation_id,
                operation=request.get("operation"),
            )
            return 0

        if kind == "external_validation":
            from backend.eeg_patterns.external_validation import evaluate_validation_files

            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            try:
                report = evaluate_validation_files(
                    request["input_path"],
                    request["approval_path"],
                    tolerance_sec=request["tolerance_sec"],
                )
            except ValueError as exc:
                raise EegAnalysisError("EXTERNAL_VALIDATION_REJECTED", str(exc)) from exc
            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            monitor.finished.set()
            _emit(
                {
                    "type": "result",
                    "kind": "external_validation",
                    "operation_id": operation_id,
                    "result": report,
                }
            )
            _log(
                "worker_external_validation_completed",
                operation_id=operation_id,
                report_sha256=report.get("report_sha256"),
            )
            return 0

        from .manifest import collect_environment, validate_environment
        from .processing import execute_run

        run_id = request["run_id"]
        job_id = request["job_id"]
        staging_dir = request["staging_dir"]
        app_version = request.get("app_version") or os.environ.get("MIA_APP_VERSION") or "0.0.0"

        def progress(phase: str, percent: int) -> None:
            if abort_event.is_set():
                raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            _emit(
                {
                    "type": "progress",
                    "operation_id": operation_id,
                    "job_id": job_id,
                    "run_id": run_id,
                    "phase": phase,
                    "percent": percent,
                }
            )

        if abort_event.is_set():
            raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
        progress("starting", 0)
        environment = collect_environment(app_version)
        environment = validate_environment(environment)
        result = execute_run(
            request["input_path"],
            request["recipe"],
            run_id=run_id,
            job_id=job_id,
            staging_dir=staging_dir,
            app_version=app_version,
            workspace_root=request.get("workspace_root"),
            data_root=request.get("data_root"),
            environment=environment,
            progress_callback=progress,
            before_final_hash=lambda: (_ for _ in ()).throw(
                EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
            )
            if abort_event.is_set()
            else None,
        )
        if abort_event.is_set():
            raise EegAnalysisError("ABORTED_BY_PARENT", "父程序已關閉 stdin")
        monitor.finished.set()
        _emit(
            {
                "type": "result",
                "kind": "run",
                "operation_id": operation_id,
                "job_id": job_id,
                "run_id": run_id,
                "result": result,
            }
        )
        _log(
            "worker_run_completed",
            operation_id=operation_id,
            job_id=job_id,
            run_id=run_id,
            recipe_sha256=result["manifest"].get("recipe_sha256"),
            input_sha256=result["manifest"].get("input", {}).get("sha256"),
            manifest_sha256=result.get("manifest_sha256"),
        )
        return 0
    except EegAnalysisError as exc:
        monitor.finished.set()
        _emit(
            {
                "type": "error",
                "operation_id": operation_id,
                "kind": kind,
                **({"job_id": request.get("job_id")} if request.get("job_id") else {}),
                "error": sanitize_error(exc),
            }
        )
        _log("worker_failed", operation_id=operation_id, code=exc.code)
        return 1
    except Exception as exc:
        monitor.finished.set()
        error = {"code": "ANALYSIS_ERROR", "message": sanitize_text(str(exc))}
        _emit(
            {
                "type": "error",
                "operation_id": operation_id,
                "kind": kind,
                **({"job_id": request.get("job_id")} if request.get("job_id") else {}),
                "error": error,
            }
        )
        _log("worker_failed", operation_id=operation_id, code="ANALYSIS_ERROR")
        return 1


def main() -> int:
    from .manifest import collect_environment, validate_environment

    try:
        env = collect_environment("probe")
        validate_environment(env)
    except EegAnalysisError as exc:
        _emit(
            {
                "type": "error",
                "operation_id": None,
                "error": sanitize_error(exc),
            }
        )
        _log("worker_runtime_unavailable", code=exc.code)
        return 1
    except Exception as exc:  # pragma: no cover
        _emit(
            {
                "type": "error",
                "operation_id": None,
                "error": {"code": "RUNTIME_UNAVAILABLE", "message": sanitize_text(str(exc))},
            }
        )
        return 1
    return run_worker()


if __name__ == "__main__":
    raise SystemExit(main())
