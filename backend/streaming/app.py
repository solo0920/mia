"""Loopback-only FastAPI application for local EEG fixture streaming."""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
from collections import deque
from contextlib import asynccontextmanager
from typing import Any, Callable

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response

from .dsp_api import DspSessionRegistry
from .inference import InferenceSessionRegistry
from .protocol import PacketError, encode_binary_packet

from . import (
    MAX_CONTROL_FRAME_BYTES,
    MAX_CONTROL_OUTBOUND_FRAMES,
    SERVICE_NAME,
    SERVICE_VERSION,
    TICKET_PROTOCOL_PREFIX,
    WS_ORIGIN,
    WS_SUBPROTOCOL,
)
from .errors import (
    ConflictError,
    NotFoundError,
    SessionError,
    SourceError,
    StreamError,
    ValidationError,
)
from .session import ALLOWED_ACTIONS, SessionConfig, SessionRegistry, StreamSession

logger = logging.getLogger("mia.streaming")

ALLOWED_COMMAND_FIELDS = {"type", "command_id", "session_id", "action", "speed"}
ALLOWED_HEARTBEAT_FIELDS = {"type", "session_id"}


def _json_response(status_code: int, payload: dict[str, Any]) -> JSONResponse:
    return JSONResponse(status_code=status_code, content=payload)


def _error(status_code: int, code: str, message: str) -> JSONResponse:
    return _json_response(status_code, {"code": code, "message": message})


class ControlOutbox:
    """Bounded outbound queue for control frames.

    `status` frames only retain the latest merged snapshot; non-status frames
    are capped at MAX_CONTROL_OUTBOUND_FRAMES. No unbounded queue exists.
    """

    def __init__(self, max_frames: int = MAX_CONTROL_OUTBOUND_FRAMES) -> None:
        self.max_frames = max_frames
        self._frames: deque[dict[str, Any]] = deque()
        self.drop_count = 0
        self.close_after = False

    def __len__(self) -> int:
        return len(self._frames)

    def push(self, frame: dict[str, Any]) -> None:
        if frame.get("type") == "status":
            for idx, existing in enumerate(self._frames):
                if existing.get("type") == "status":
                    self._frames[idx] = frame
                    return
        if len(self._frames) >= self.max_frames:
            self._frames.popleft()
            self.drop_count += 1
        self._frames.append(frame)

    def pop(self) -> dict[str, Any] | None:
        if not self._frames:
            return None
        return self._frames.popleft()

    def set_close_after(self) -> None:
        self.close_after = True


def _parse_subprotocols(websocket: WebSocket) -> list[str]:
    raw = websocket.scope.get("subprotocols")
    if isinstance(raw, (list, tuple)) and raw:
        return [str(p).strip() for p in raw if str(p).strip()]
    header = websocket.headers.get("sec-websocket-protocol", "")
    return [part.strip() for part in header.split(",") if part.strip()]


def _extract_ticket_and_protocols(protocols: list[str]) -> tuple[str | None, bool]:
    tickets = [p[len(TICKET_PROTOCOL_PREFIX) :] for p in protocols if p.startswith(TICKET_PROTOCOL_PREFIX)]
    allowed = [p for p in protocols if p == WS_SUBPROTOCOL or p.startswith(TICKET_PROTOCOL_PREFIX)]
    if len(allowed) != len(protocols):
        return None, False
    if len(tickets) != 1 or not tickets[0]:
        return None, False
    if protocols.count(WS_SUBPROTOCOL) != 1:
        return None, False
    return tickets[0], True


def _validate_command_frame(raw: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(raw, dict):
        return None, "命令訊框必須是 JSON 物件"
    unknown = sorted(set(raw.keys()) - ALLOWED_COMMAND_FIELDS)
    if unknown:
        return None, f"命令包含未知欄位：{', '.join(unknown)}"
    if raw.get("type") != "command":
        return None, "type 必須是 command"
    command_id = raw.get("command_id")
    if not isinstance(command_id, str) or command_id.strip() == "" or len(command_id) > 128:
        return None, "command_id 必須是 1–128 字元的非空字串"
    session_id = raw.get("session_id")
    if not isinstance(session_id, str) or session_id.strip() == "":
        return None, "session_id 必須是非空字串"
    action = raw.get("action")
    if not isinstance(action, str) or action not in ALLOWED_ACTIONS:
        return None, "未知或不允許的 action"
    if action == "set_speed":
        if "speed" not in raw:
            return None, "set_speed 命令必須提供 speed"
    elif "speed" in raw:
        return None, "只有 set_speed 命令可提供 speed"
    return raw, None


def _error_frame(
    code: str,
    message: str,
    *,
    state: str | None = None,
    session_id: str | None = None,
    command_id: str | None = None,
) -> dict[str, Any]:
    frame: dict[str, Any] = {
        "type": "error",
        "code": code,
        "message": message,
    }
    if state is not None:
        frame["state"] = state
    if session_id is not None:
        frame["session_id"] = session_id
    if command_id is not None:
        frame["command_id"] = command_id
    return frame


async def _send_json(
    websocket: WebSocket,
    frame: dict[str, Any],
    timeout_sec: float,
) -> None:
    await asyncio.wait_for(websocket.send_text(json.dumps(frame, ensure_ascii=False)), timeout=timeout_sec)


async def _close_ws(websocket: WebSocket, code: int = 1000) -> None:
    try:
        await asyncio.wait_for(websocket.close(code=code), timeout=0.5)
    except Exception:
        pass


def create_stream_app(
    *,
    token: str,
    config: SessionConfig | None = None,
    registry: SessionRegistry | None = None,
    now_ms: Callable[[], int] | None = None,
    ticker_interval_sec: float = 0.05,
    enable_ticker: bool = True,
) -> FastAPI:
    if not isinstance(token, str) or len(token.strip()) < 16:
        raise ValueError("streaming API token must be a non-empty high-entropy string")
    token_bytes = token.encode("utf-8")
    app_registry = registry or SessionRegistry(config, now_ms=now_ms)
    session_config = app_registry.config
    expected_origin = WS_ORIGIN

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        ticker_task: asyncio.Task[None] | None = None

        async def ticker() -> None:
            try:
                while True:
                    try:
                        events = app_registry.tick()
                        for event in events:
                            logger.info(
                                "session_timeout session_id=%s state=%s reason=%s",
                                event.session_id,
                                event.session.state,
                                event.session.reason,
                            )
                    except Exception:
                        logger.warning("session_tick_failed")
                    await asyncio.sleep(ticker_interval_sec)
            except asyncio.CancelledError:
                return

        if enable_ticker and ticker_interval_sec > 0:
            ticker_task = asyncio.create_task(ticker())
        try:
            yield
        finally:
            if ticker_task is not None:
                ticker_task.cancel()
                try:
                    await ticker_task
                except (asyncio.CancelledError, Exception):
                    pass
            app_registry.shutdown_all()
            try:
                app.state.dsp_registry.clear()
            except Exception:
                pass
            try:
                app.state.inference_registry.clear()
            except Exception:
                pass
            websockets = app_registry.take_closing_websockets()
            for ws in websockets:
                try:
                    await asyncio.wait_for(ws.close(code=1001), timeout=0.5)
                except Exception:
                    pass

    app = FastAPI(
        title="MIA Local EEG Stream Service",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.token = token
    app.state.registry = app_registry
    app.state.dsp_registry = DspSessionRegistry()
    app.state.inference_registry = InferenceSessionRegistry()
    app.state.closed = False

    def check_auth(request: Request) -> JSONResponse | None:
        authorization = request.headers.get("authorization")
        if not authorization:
            return _error(401, "UNAUTHORIZED", "未授權：需要 Bearer API Token")
        scheme, _, provided = authorization.partition(" ")
        provided = provided.strip()
        if scheme.lower() != "bearer" or provided == "":
            return _error(401, "UNAUTHORIZED", "未授權：需要 Bearer API Token")
        if not hmac.compare_digest(provided.encode("utf-8"), token_bytes):
            return _error(401, "UNAUTHORIZED", "未授權：API Token 無效")
        return None

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": SERVICE_NAME,
            "version": SERVICE_VERSION,
            "server_instance_id": app_registry.server_instance_id,
        }

    @app.post("/api/v1/eeg/stream/sessions")
    async def create_session(request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            body = await request.json()
        except Exception:
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")
        try:
            session = app_registry.create_session(body)
        except ValidationError as exc:
            return _error(422, exc.code, exc.message)
        except ConflictError as exc:
            return _error(409, exc.code, exc.message)
        except SourceError as exc:
            return _error(422, exc.code, exc.message)
        except StreamError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        logger.info(
            "session_created session_id=%s request_id=%s stream_id=%s",
            session.session_id,
            session.request_id,
            session.stream_id,
        )
        return _json_response(201, session.describe())

    @app.get("/api/v1/eeg/stream/sessions/{session_id}")
    async def get_session_summary(session_id: str, request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            session = app_registry.get_session(session_id)
        except NotFoundError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        return _json_response(200, session.summary())

    @app.post("/api/v1/eeg/stream/sessions/{session_id}/ticket")
    async def issue_ticket(session_id: str, request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            ticket, info, session = app_registry.issue_ticket(session_id)
        except NotFoundError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        except SessionError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        logger.info("ticket_issued session_id=%s", session.session_id)
        response = _json_response(
            200,
            {
                "ticket": ticket,
                "session_id": session.session_id,
                "server_instance_id": app_registry.server_instance_id,
                **info,
            },
        )
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.delete("/api/v1/eeg/stream/sessions/{session_id}")
    async def delete_session(session_id: str, request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            session = app_registry.stop_session(session_id)
        except NotFoundError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        logger.info("session_deleted session_id=%s state=%s", session.session_id, session.state)
        return _json_response(200, session.summary())

    @app.post("/api/v1/eeg/stream/dsp/sessions")
    async def create_dsp_session(request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            body = await request.json()
        except Exception:
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")
        if not isinstance(body, dict) or "contract" not in body:
            return _error(422, "VALIDATION_ERROR", "需要 contract")
        try:
            session_id = app.state.dsp_registry.create(
                body.get("contract"),
                normalization_stats=body.get("normalization_stats"),
                ea_matrix=body.get("ea_matrix"),
            )
        except StreamError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        logger.info("dsp_session_created dsp_session_id=%s", session_id)
        return _json_response(201, {"dsp_session_id": session_id})

    @app.post("/api/v1/eeg/stream/dsp/sessions/{dsp_session_id}/chunks")
    async def process_dsp_chunk(dsp_session_id: str, request: Request) -> Any:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            body = await request.json()
        except Exception:
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")
        if not isinstance(body, dict) or "samples" not in body:
            return _error(422, "VALIDATION_ERROR", "需要 samples")
        try:
            pipeline = app.state.dsp_registry.get(dsp_session_id)
            result = pipeline.process_chunk(body.get("samples"), timestamp=body.get("timestamp"))
        except StreamError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        probs = body.get("probs")
        if probs is None:
            probs = [1.0]
        if result["window"] is not None:
            packet_wave = result["window"]
        else:
            packet_wave = result["data"]
        try:
            payload = encode_binary_packet(
                timestamp=float(body.get("timestamp", 0.0)),
                ready=bool(result["ready"]),
                probs=probs,
                wave=packet_wave,
            )
        except PacketError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        headers = {
            "X-DSP-Ready": "1" if result["ready"] else "0",
            "X-DSP-Total-Samples": str(result["total_samples"]),
            "X-DSP-Reset": "1" if result["reset_for_gap"] else "0",
        }
        return Response(content=payload, media_type="application/octet-stream", headers=headers)

    @app.post("/api/v1/eeg/stream/inference/sessions")
    async def create_inference_session(request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        try:
            body = await request.json()
        except Exception:
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")
        if not isinstance(body, dict):
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是 JSON 物件")
        try:
            session_id, info = app.state.inference_registry.create(body)
        except StreamError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        logger.info("inference_session_created inference_session_id=%s", session_id)
        return _json_response(201, {"inferenceSessionId": session_id, **info})

    @app.post("/api/v1/eeg/stream/inference/sessions/{session_id}/chunks")
    async def process_inference_chunk(session_id: str, request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        if not __import__("re").match(r"^inf-[a-f0-9]{1,32}$", session_id):
            return _error(400, "INVALID_SESSION_ID", "inference session id 無效")
        try:
            body = await request.json()
        except Exception:
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是有效的 JSON 物件")
        if not isinstance(body, dict):
            return _error(422, "VALIDATION_ERROR", "請求 body 必須是 JSON 物件")
        try:
            session = app.state.inference_registry.get(session_id)
            result = session.process_chunk(body)
        except StreamError as exc:
            return _error(exc.status_code, exc.code, exc.message)
        return _json_response(200, result)

    @app.delete("/api/v1/eeg/stream/inference/sessions/{session_id}")
    async def delete_inference_session(session_id: str, request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        if not __import__("re").match(r"^inf-[a-f0-9]{1,32}$", session_id):
            return _error(400, "INVALID_SESSION_ID", "inference session id 無效")
        removed = app.state.inference_registry.delete(session_id)
        if not removed:
            return _error(404, "INFERENCE_SESSION_NOT_FOUND", "找不到推論工作階段")
        return _json_response(200, {"deleted": True, "inferenceSessionId": session_id})

    @app.delete("/api/v1/eeg/stream/dsp/sessions/{dsp_session_id}")
    async def delete_dsp_session(dsp_session_id: str, request: Request) -> JSONResponse:
        denied = check_auth(request)
        if denied is not None:
            return denied
        removed = app.state.dsp_registry.delete(dsp_session_id)
        if not removed:
            return _error(404, "DSP_SESSION_NOT_FOUND", "找不到 DSP session")
        return _json_response(200, {"deleted": True, "dsp_session_id": dsp_session_id})

    @app.websocket("/api/v1/eeg/stream/sessions/{session_id}/ws")
    async def stream_websocket(websocket: WebSocket, session_id: str) -> None:
        origin = websocket.headers.get("origin")
        if origin != expected_origin:
            logger.info("ws_rejected reason=origin session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return
        protocols = _parse_subprotocols(websocket)
        ticket, protocols_ok = _extract_ticket_and_protocols(protocols)
        if not protocols_ok or ticket is None:
            logger.info("ws_rejected reason=subprotocol session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return
        try:
            session = app_registry.get_session(session_id)
        except NotFoundError:
            logger.info("ws_rejected reason=stale_session session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return
        if session.is_terminal:
            logger.info("ws_rejected reason=terminated session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return
        # Single active consumer ownership check happens before consuming the
        # ticket; no await between check and reservation below.
        if session.connected or session.websocket is not None:
            logger.info("ws_rejected reason=second_consumer session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return
        record = app_registry.tickets.consume(
            ticket,
            session_id,
            app_registry.server_instance_id,
            purpose="ws",
        )
        if record is None:
            logger.info("ws_rejected reason=invalid_ticket session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return

        epoch_ms = now_ms or app_registry.now_ms
        conn_id = app_registry.next_connection_id()
        try:
            session.attach_connection(conn_id, epoch_ms())
        except SessionError:
            logger.info("ws_rejected reason=ownership session_id=%s", session_id)
            await _close_ws(websocket, 1008)
            return

        await websocket.accept(subprotocol=WS_SUBPROTOCOL)
        session.bind_websocket(websocket, conn_id)
        logger.info(
            "ws_connected session_id=%s stream_id=%s state=%s",
            session.session_id,
            session.stream_id,
            session.state,
        )
        await _run_ws_connection(
            websocket=websocket,
            session=session,
            conn_id=conn_id,
            registry=app_registry,
            now_ms=epoch_ms,
            send_timeout_sec=max(0.01, session_config.send_timeout_ms / 1000.0),
            send_timeout_ms=session_config.send_timeout_ms,
        )
        logger.info("ws_closed session_id=%s state=%s", session.session_id, session.state)

    return app


async def _run_ws_connection(
    *,
    websocket: WebSocket,
    session: StreamSession,
    conn_id: int,
    registry: SessionRegistry,
    now_ms: Callable[[], int],
    send_timeout_sec: float,
    send_timeout_ms: int,
) -> None:
    outbox = ControlOutbox()
    wake = asyncio.Event()
    stop = asyncio.Event()
    config = session.config

    def listener(_session: StreamSession) -> None:
        wake.set()

    session.add_listener(listener)
    # Send an initial authoritative status snapshot.
    outbox.push(session.status_frame())

    async def send_frame(frame: dict[str, Any]) -> bool:
        try:
            await _send_json(websocket, frame, send_timeout_sec)
            return True
        except Exception:
            return False

    async def producer() -> None:
        try:
            next_due: float | None = None
            last_speed: float | None = None
            while not stop.is_set():
                if (
                    session.state == "RUNNING"
                    and not session.pause_requested
                    and session.connected
                    and session.next_produce_sequence < session.total_chunks
                ):
                    mono = time.monotonic()
                    if last_speed != session.speed:
                        last_speed = session.speed
                        next_due = mono  # first chunk after start/resume/speed change
                    if next_due is None:
                        next_due = mono
                    if mono >= next_due:
                        before = session.next_produce_sequence
                        chunk = session.produce_next(now_ms())
                        if chunk is not None:
                            next_due = mono + 0.125 / session.speed
                            wake.set()
                            _ = before
                        else:
                            next_due = mono + 0.05
                    else:
                        await asyncio.sleep(min(0.01, max(0.001, next_due - mono)))
                else:
                    next_due = None
                    last_speed = None
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=0.02)
                    except asyncio.TimeoutError:
                        pass
                    wake.clear()
        except asyncio.CancelledError:
            return

    async def sender() -> str:
        try:
            while not stop.is_set():
                frame = outbox.pop()
                if frame is not None:
                    ok = await send_frame(frame)
                    if not ok:
                        return "send_failed"
                    if outbox.close_after and len(outbox) == 0:
                        await _close_ws(websocket, 1000)
                        return "closed_by_us"
                    continue
                if session.is_terminal:
                    # Terminal status is always sent once before normal close.
                    await send_frame(session.terminal_status_frame())
                    await _close_ws(websocket, 1000)
                    return "terminal"
                if (
                    session.state == "RUNNING"
                    and not session.pause_requested
                    and session.connected
                ):
                    chunk = session.take_next_chunk()
                    if chunk is not None:
                        try:
                            await asyncio.wait_for(
                                websocket.send_text(json.dumps(chunk, ensure_ascii=False)),
                                timeout=max(0.01, send_timeout_ms / 1000.0),
                            )
                        except Exception:
                            logger.info("send_failed session_id=%s sequence=%s", session.session_id, chunk["sequence"])
                            return "send_failed"
                        frames = session.complete_in_flight_send(now_ms())
                        for fr in frames:
                            if fr.get("type") == "status" and fr.get("state") in ("STOPPED", "FAILED"):
                                continue  # sender emits terminal status exactly once
                            outbox.push(fr)
                        wake.set()
                        continue
                try:
                    await asyncio.wait_for(wake.wait(), timeout=0.02)
                except asyncio.TimeoutError:
                    pass
                wake.clear()
        except asyncio.CancelledError:
            return "cancelled"
        return "closed_by_us"

    async def receiver() -> str:
        try:
            while not stop.is_set():
                try:
                    message = await websocket.receive()
                except WebSocketDisconnect:
                    return "disconnect"
                except Exception:
                    return "disconnect"
                msg_type = message.get("type")
                if msg_type == "websocket.disconnect":
                    return "disconnect"
                if msg_type != "websocket.receive":
                    continue
                text = message.get("text")
                if not isinstance(text, str):
                    outbox.push(
                        _error_frame(
                            "UNSUPPORTED_FRAME",
                            "只接受 JSON text 控制訊框",
                            state=session.state,
                            session_id=session.session_id,
                        )
                    )
                    wake.set()
                    continue
                if len(text.encode("utf-8")) > MAX_CONTROL_FRAME_BYTES:
                    outbox.push(
                        _error_frame(
                            "FRAME_TOO_LARGE",
                            "控制訊框超過大小上限",
                            state=session.state,
                            session_id=session.session_id,
                        )
                    )
                    outbox.set_close_after()
                    wake.set()
                    return "protocol_close"
                try:
                    frame = json.loads(text)
                except Exception:
                    outbox.push(
                        _error_frame(
                            "MALFORMED_FRAME",
                            "無法解析 JSON 訊框",
                            state=session.state,
                            session_id=session.session_id,
                        )
                    )
                    wake.set()
                    continue
                if not isinstance(frame, dict):
                    outbox.push(
                        _error_frame(
                            "MALFORMED_FRAME",
                            "訊框必須是 JSON 物件",
                            state=session.state,
                            session_id=session.session_id,
                        )
                    )
                    wake.set()
                    continue
                frame_type = frame.get("type")
                if frame_type == "heartbeat":
                    if set(frame.keys()) - ALLOWED_HEARTBEAT_FIELDS:
                        outbox.push(
                            _error_frame(
                                "INVALID_FRAME",
                                "heartbeat 訊框包含未知欄位",
                                state=session.state,
                                session_id=session.session_id,
                            )
                        )
                        wake.set()
                        continue
                    if frame.get("session_id") != session.session_id:
                        outbox.push(
                            _error_frame(
                                "SESSION_MISMATCH",
                                "heartbeat 的 session_id 與目前連線不符",
                                state=session.state,
                                session_id=session.session_id,
                            )
                        )
                        wake.set()
                        continue
                    outbox.push(
                        {
                            "type": "heartbeat_ack",
                            "session_id": session.session_id,
                            "server_instance_id": registry.server_instance_id,
                        }
                    )
                    wake.set()
                    continue
                if frame_type == "command":
                    validated, error = _validate_command_frame(frame)
                    if validated is None:
                        outbox.push(
                            _error_frame(
                                "INVALID_COMMAND",
                                error or "命令格式無效",
                                state=session.state,
                                session_id=session.session_id,
                                command_id=frame.get("command_id")
                                if isinstance(frame.get("command_id"), str)
                                else None,
                            )
                        )
                        wake.set()
                        continue
                    response = session.handle_command(validated, now_ms())
                    if response is not None:
                        outbox.push(response)
                        wake.set()
                    continue
                outbox.push(
                    _error_frame(
                        "UNSUPPORTED_FRAME",
                        f"不支援的訊框類型：{frame_type!r}",
                        state=session.state,
                        session_id=session.session_id,
                    )
                )
                wake.set()
        except asyncio.CancelledError:
            return "cancelled"

    producer_task = asyncio.create_task(producer())
    sender_task = asyncio.create_task(sender())
    receiver_task = asyncio.create_task(receiver())
    outcome = "disconnect"
    try:
        done, _pending = await asyncio.wait(
            {sender_task, receiver_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        if sender_task in done:
            outcome = sender_task.result()
            if outcome in ("send_failed", "closed_by_us") and not session.is_terminal:
                # Send timeout/error is treated as a transport disconnect.
                session.disconnect(conn_id, now_ms())
        elif receiver_task in done:
            outcome = receiver_task.result()
            if outcome == "protocol_close":
                # Allow sender to send the error frame and close cleanly.
                try:
                    await asyncio.wait_for(asyncio.shield(sender_task), timeout=send_timeout_sec + 0.5)
                    outcome = sender_task.result()
                except Exception:
                    sender_task.cancel()
            elif outcome == "disconnect":
                if not session.is_terminal:
                    session.disconnect(conn_id, now_ms())
                await _close_ws(websocket, 1001)
        if session.is_terminal:
            # Wait for sender to finish closing normally.
            if not sender_task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(sender_task), timeout=send_timeout_sec)
                except Exception:
                    sender_task.cancel()
    finally:
        stop.set()
        wake.set()
        for task in (producer_task, sender_task, receiver_task):
            if not task.done():
                task.cancel()
        for task in (producer_task, sender_task, receiver_task):
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        session.remove_listener(listener)
        if not session.is_terminal and session.connection_id == conn_id and session.connected:
            session.disconnect(conn_id, now_ms())
