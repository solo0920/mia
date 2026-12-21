from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.streaming import (
    FIXTURE_SHA256,
    WS_ORIGIN,
    WS_SUBPROTOCOL,
)
from backend.streaming.app import ControlOutbox, _send_json, create_stream_app
from backend.streaming.session import SessionConfig, SessionRegistry

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
TOKEN = base64.urlsafe_b64encode(bytes(range(32))).decode("ascii").rstrip("=")
BASE_MS = 1_767_000_000_000


class FakeClock:
    def __init__(self, start: int = BASE_MS) -> None:
        self.value = start

    def now_ms(self) -> int:
        return self.value

    def advance(self, delta: int) -> int:
        self.value += delta
        return self.value


def auth(token: str = TOKEN) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def make_app(
    *,
    clock: FakeClock | None = None,
    token: str = TOKEN,
    capacity: int = 32,
    ticket_ttl_ms: int = 15_000,
    disconnect_grace_ms: int = 30_000,
    send_timeout_ms: int = 5_000,
) -> Any:
    config = SessionConfig(
        fixture_path=str(FIXTURE),
        ring_capacity=capacity,
        ticket_ttl_ms=ticket_ttl_ms,
        disconnect_grace_ms=disconnect_grace_ms,
        send_timeout_ms=send_timeout_ms,
    )
    return create_stream_app(
        token=token,
        config=config,
        now_ms=clock.now_ms if clock else None,
        enable_ticker=False,
    )


def create_body(**overrides: object) -> dict[str, Any]:
    body: dict[str, Any] = {
        "request_id": str(uuid.uuid4()),
        "source_kind": "fixture",
        "dataset_id": "mia-eeg-fixture",
        "dataset_version": "1.0.0",
        "destination": "local",
    }
    body.update(overrides)
    return body


def create_session(client: TestClient, **overrides: object) -> dict[str, Any]:
    res = client.post("/api/v1/eeg/stream/sessions", headers=auth(), json=create_body(**overrides))
    assert res.status_code == 201, res.text
    return res.json()


def issue_ticket(client: TestClient, session_id: str) -> str:
    res = client.post(f"/api/v1/eeg/stream/sessions/{session_id}/ticket", headers=auth())
    assert res.status_code == 200, res.text
    return res.json()["ticket"]


def ws_headers(ticket: str, origin: str | None = WS_ORIGIN, extra_protocol: str | None = None) -> dict[str, str]:
    protocols = f"{WS_SUBPROTOCOL}, mia-ticket.{ticket}"
    if extra_protocol:
        protocols += f", {extra_protocol}"
    headers = {"sec-websocket-protocol": protocols}
    if origin is not None:
        headers["origin"] = origin
    return headers


def ws_url(session_id: str) -> str:
    return f"/api/v1/eeg/stream/sessions/{session_id}/ws"


def recv_until(ws, predicate, max_frames: int = 200):
    for _ in range(max_frames):
        frame = ws.receive_json()
        if predicate(frame):
            return frame
    raise AssertionError("expected frame not received")


def expect_ws_denied(client: TestClient, session_id: str, ticket: str, **header_kw: Any) -> None:
    headers = ws_headers(ticket, **header_kw)
    with pytest.raises((WebSocketDisconnect, Exception)) as exc:
        with client.websocket_connect(ws_url(session_id), headers=headers) as ws:
            ws.receive_text()
    assert exc.value is not None


# ---------------------------------------------------------------------------
# 3.1 Health, token auth, HTTP endpoints, loopback, stdin EOF
# ---------------------------------------------------------------------------
def test_health_is_public_and_reports_server_instance_without_token() -> None:
    app = make_app()
    with TestClient(app) as client:
        res = client.get("/health")
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "ok"
        assert body["service"] == "mia-eeg-stream"
        assert body["version"]
        assert uuid.UUID(body["server_instance_id"]) == uuid.UUID(app.state.registry.server_instance_id)
        assert TOKEN not in res.text
        assert "token" not in res.text.lower()


def test_token_missing_or_wrong_is_401_without_side_effects() -> None:
    app = make_app()
    with TestClient(app) as client:
        endpoints = [
            ("post", "/api/v1/eeg/stream/sessions", {"json": create_body()}),
            ("get", "/api/v1/eeg/stream/sessions/any", {}),
            ("post", "/api/v1/eeg/stream/sessions/any/ticket", {}),
            ("delete", "/api/v1/eeg/stream/sessions/any", {}),
        ]
        for method, path, kwargs in endpoints:
            for headers in ({}, {"Authorization": "Bearer"}, {"Authorization": "Bearer wrong-token-value"}):
                res = getattr(client, method)(path, headers=headers, **kwargs)
                assert res.status_code == 401, (method, path, headers, res.text)
                assert res.json()["code"] == "UNAUTHORIZED"
                returned = res.text
                assert TOKEN not in returned
                assert "wrong-token-value" not in returned
        assert app.state.registry.session_count == 0
        assert app.state.registry.tickets.count() == 0


def test_session_http_endpoints_create_summary_ticket_delete_and_validation() -> None:
    clock = FakeClock()
    app = make_app(clock=clock)
    with TestClient(app) as client:
        # Invalid create requests never create resources.
        for body in (
            {**create_body(), "path": "/etc/passwd"},
            {**create_body(), "destination": "remote"},
            {**create_body(), "destination": "x570"},
            {**create_body(), "dataset_version": "9.9.9"},
        ):
            res = client.post("/api/v1/eeg/stream/sessions", headers=auth(), json=body)
            assert res.status_code == 422
            assert res.json()["code"] in (
                "VALIDATION_ERROR",
                "UNSUPPORTED_DESTINATION",
                "UNSUPPORTED_VERSION",
            )
        bad_json = client.post(
            "/api/v1/eeg/stream/sessions",
            headers={**auth(), "content-type": "application/json"},
            content=b"{not json",
        )
        assert bad_json.status_code == 422
        assert app.state.registry.session_count == 0

        desc = create_session(client)
        sid = desc["session_id"]
        assert desc["state"] == "READY"
        assert desc["total_chunks"] == 80
        assert desc["total_samples"] == 2560
        assert desc["source_sha256"] == FIXTURE_SHA256
        assert desc["channels"] == ["Fz", "Cz", "Pz", "Oz"]
        assert desc["destination"] == "local"
        assert desc["source_kind"] == "fixture"
        assert desc["server_instance_id"] == app.state.registry.server_instance_id
        assert "samples" not in desc
        assert "data" not in desc

        summary = client.get(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth())
        assert summary.status_code == 200
        sbody = summary.json()
        for key in (
            "state",
            "reason",
            "total_chunks",
            "total_samples",
            "next_sequence",
            "last_emitted_sequence",
        ):
            assert key in sbody
        assert sbody["state"] == "READY"
        assert sbody["last_emitted_sequence"] is None
        assert "samples" not in sbody

        ticket_res = client.post(f"/api/v1/eeg/stream/sessions/{sid}/ticket", headers=auth())
        assert ticket_res.status_code == 200
        tbody = ticket_res.json()
        assert tbody["ticket"]
        assert tbody["expires_in_ms"] == 15_000
        assert "Cache-Control" in ticket_res.headers
        assert TOKEN not in ticket_res.text
        # Ticket store retains digests only, not plaintext.
        assert tbody["ticket"] not in json.dumps(list(app.state.registry.tickets._records.values()), default=str)

        deleted = client.delete(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth())
        assert deleted.status_code == 200
        assert deleted.json()["state"] == "STOPPED"
        assert deleted.json()["reason"] == "user"
        # Tombstone summary remains available.
        tomb = client.get(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth())
        assert tomb.status_code == 200
        assert tomb.json()["total_chunks"] == 80
        assert tomb.json()["total_samples"] == 2560
        # Repeated delete is idempotent.
        again = client.delete(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth())
        assert again.status_code == 200 and again.json()["state"] == "STOPPED"
        # Unknown session is stale/not found.
        missing = client.get(f"/api/v1/eeg/stream/sessions/{uuid.uuid4()}", headers=auth())
        assert missing.status_code == 404 and missing.json()["code"] == "STALE_SESSION"
        ticket_missing = client.post(
            f"/api/v1/eeg/stream/sessions/{uuid.uuid4()}/ticket", headers=auth()
        )
        assert ticket_missing.status_code == 404
        # Terminal session cannot issue ticket.
        ticket_stopped = client.post(f"/api/v1/eeg/stream/sessions/{sid}/ticket", headers=auth())
        assert ticket_stopped.status_code == 409
        assert ticket_stopped.json()["code"] == "SESSION_TERMINATED"


def test_session_http_source_errors_are_readable_and_create_nothing(tmp_path: Path) -> None:
    missing = tmp_path / "missing.edf"
    config = SessionConfig(fixture_path=str(missing))
    app = create_stream_app(token=TOKEN, config=config, enable_ticker=False)
    with TestClient(app) as client:
        res = client.post("/api/v1/eeg/stream/sessions", headers=auth(), json=create_body())
        assert res.status_code == 422
        body = res.json()
        assert body["code"] == "FIXTURE_MISSING"
        assert body["message"]
        assert app.state.registry.session_count == 0


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def test_loopback_only_startup_and_stdin_eof_cleanup(tmp_path: Path) -> None:
    env = {
        **os.environ,
        "MIA_STREAM_FIXTURE_PATH": str(FIXTURE),
        "PYTHONUNBUFFERED": "1",
    }
    # Non-loopback host is rejected before binding or reading token.
    bad = subprocess.run(
        [sys.executable, "-u", "-m", "backend.streaming.server", "--host", "0.0.0.0", "--port", str(_free_port())],
        cwd=str(ROOT),
        env=env,
        input=(TOKEN + "\n").encode(),
        capture_output=True,
        timeout=10,
    )
    assert bad.returncode != 0
    assert b"127.0.0.1" in bad.stderr

    # Missing token / immediate EOF fails closed.
    missing = subprocess.run(
        [sys.executable, "-u", "-m", "backend.streaming.server", "--host", "127.0.0.1", "--port", str(_free_port())],
        cwd=str(ROOT),
        env=env,
        input=b"",
        capture_output=True,
        timeout=10,
    )
    assert missing.returncode != 0

    port = _free_port()
    proc = subprocess.Popen(
        [sys.executable, "-u", "-m", "backend.streaming.server", "--host", "127.0.0.1", "--port", str(port)],
        cwd=str(ROOT),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert proc.stdin is not None
        proc.stdin.write((TOKEN + "\n").encode("utf-8"))
        proc.stdin.flush()
        # Keep stdin pipe open while server is running.
        health: dict[str, Any] | None = None
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=0.5) as res:
                    health = json.loads(res.read().decode("utf-8"))
                    break
            except Exception:
                time.sleep(0.05)
        assert health is not None, proc.stderr.read().decode() if proc.stderr else ""
        assert health["status"] == "ok"
        assert health["server_instance_id"]
        assert TOKEN not in json.dumps(health)

        # Authorized request works; wrong token is 401 and token is never logged.
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/v1/eeg/stream/sessions",
            data=json.dumps(create_body()).encode("utf-8"),
            headers={"Content-Type": "application/json", **auth()},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2) as res:
            created = json.loads(res.read().decode("utf-8"))
            assert created["total_chunks"] == 80
            sid = created["session_id"]
        req2 = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/v1/eeg/stream/sessions/{sid}/ticket",
            headers=auth(),
            method="POST",
        )
        with urllib.request.urlopen(req2, timeout=2) as res:
            ticket = json.loads(res.read().decode("utf-8"))["ticket"]
        try:
            urllib.request.urlopen(
                urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/v1/eeg/stream/sessions/{sid}",
                    headers={"Authorization": "Bearer wrong"},
                ),
                timeout=2,
            )
            raise AssertionError("expected 401")
        except urllib.error.HTTPError as err:
            assert err.code == 401

        # Closing stdin (parent gone) makes the server clean up and exit < 1s.
        started = time.monotonic()
        proc.stdin.close()
        proc.wait(timeout=3)
        elapsed = time.monotonic() - started
        assert proc.returncode is not None
        assert elapsed < 1.0, f"server exit took {elapsed:.3f}s"
        # Listening port is released.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", port))
        stderr = proc.stderr.read().decode("utf-8") if proc.stderr else ""
        stdout = proc.stdout.read().decode("utf-8") if proc.stdout else ""
        combined = stderr + stdout
        assert TOKEN not in combined
        assert ticket not in combined
        # Access logs are disabled/redacted: no request line with Authorization.
        assert "Authorization" not in combined
        assert "Sec-WebSocket-Protocol" not in combined
        assert sid not in combined or "session_" in combined
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2)


# ---------------------------------------------------------------------------
# 3.2 Tickets, Origin, subprotocol, ownership, single consumer
# ---------------------------------------------------------------------------
def test_ticket_handshake_origin_subprotocol_rejections_no_data() -> None:
    clock = FakeClock()
    app = make_app(clock=clock)
    with TestClient(app) as client:
        desc = create_session(client)
        sid = desc["session_id"]
        # Missing or wrong Origin is rejected and sends no chunks.
        ticket = issue_ticket(client, sid)
        expect_ws_denied(client, sid, ticket, origin=None)
        expect_ws_denied(client, sid, ticket, origin="https://evil.example")
        expect_ws_denied(client, sid, ticket, origin="mia-electron-main://evil")
        # Missing/invalid subprotocol ticket is rejected.
        no_ticket_headers = {"origin": WS_ORIGIN, "sec-websocket-protocol": WS_SUBPROTOCOL}
        with pytest.raises((WebSocketDisconnect, Exception)):
            with client.websocket_connect(ws_url(sid), headers=no_ticket_headers) as ws:
                ws.receive_text()
        with pytest.raises((WebSocketDisconnect, Exception)):
            with client.websocket_connect(
                ws_url(sid) + f"?ticket={ticket}",
                headers={"origin": WS_ORIGIN, "sec-websocket-protocol": WS_SUBPROTOCOL},
            ) as ws:
                ws.receive_text()
        with pytest.raises((WebSocketDisconnect, Exception)):
            with client.websocket_connect(
                ws_url(sid), headers=ws_headers(ticket, extra_protocol="mia.v2")
            ) as ws:
                ws.receive_text()
        # None of the rejected attempts delivered any chunk/status data.
        assert app.state.registry.get_session(sid).state == "READY"
        assert app.state.registry.get_session(sid).connected is False

        # Expired ticket (15s TTL via fake clock) rejected, no data.
        expired_ticket = issue_ticket(client, sid)
        clock.advance(15_001)
        expect_ws_denied(client, sid, expired_ticket)
        assert app.state.registry.get_session(sid).connected is False
        assert app.state.registry.get_session(sid).state == "READY"

        # Valid handshake negotiates only mia.v1 and never echoes the ticket.
        valid_ticket = issue_ticket(client, sid)
        with client.websocket_connect(ws_url(sid), headers=ws_headers(valid_ticket)) as ws:
            assert ws.accepted_subprotocol == "mia.v1"
            header_bytes = b""
            for name, value in (ws.extra_headers or []):
                header_bytes += name + b":" + value + b"\n"
            if header_bytes:
                assert b"mia-ticket." not in header_bytes
                assert b"mia.v1" in header_bytes.lower()
                assert valid_ticket.encode() not in header_bytes
            first = ws.receive_json()
            assert first["type"] == "status"
            assert first["total_chunks"] == 80 and first["total_samples"] == 2560
            # Repeated use of the same ticket is rejected after close.
        expect_ws_denied(client, sid, valid_ticket)
        assert app.state.registry.get_session(sid).state == "READY"
        assert app.state.registry.get_session(sid).connected is False


def test_cross_session_ticket_is_rejected_and_does_not_affect_sessions() -> None:
    app = make_app()
    with TestClient(app) as client:
        a = create_session(client)
        b = create_session(client)
        ticket_a = issue_ticket(client, a["session_id"])
        expect_ws_denied(client, b["session_id"], ticket_a)
        assert app.state.registry.get_session(a["session_id"]).state == "READY"
        assert app.state.registry.get_session(b["session_id"]).state == "READY"
        assert app.state.registry.get_session(a["session_id"]).connected is False
        assert app.state.registry.get_session(b["session_id"]).connected is False
        # A's ticket was not consumed by the wrong-session attempt and still works for A.
        with client.websocket_connect(ws_url(a["session_id"]), headers=ws_headers(ticket_a)) as ws:
            first = ws.receive_json()
            assert first["session_id"] == a["session_id"]
            assert first["type"] == "status"
        assert app.state.registry.get_session(b["session_id"]).state == "READY"


def test_single_active_consumer_ownership_rejects_second_connection() -> None:
    app = make_app()
    with TestClient(app) as client:
        desc = create_session(client)
        sid = desc["session_id"]
        ticket1 = issue_ticket(client, sid)
        with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket1)) as ws1:
            initial = ws1.receive_json()
            assert initial["type"] == "status"
            assert app.state.registry.get_session(sid).connected is True
            ticket2 = issue_ticket(client, sid)
            with pytest.raises((WebSocketDisconnect, Exception)):
                with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket2)) as ws2:
                    ws2.receive_json()
            # First consumer is unaffected and still owns the session.
            ws1.send_json({"type": "heartbeat", "session_id": sid})
            ack = recv_until(ws1, lambda f: f.get("type") == "heartbeat_ack")
            assert ack["session_id"] == sid
            assert app.state.registry.get_session(sid).connected is True
        # After first consumer leaves, a fresh ticket can reconnect (still PAUSED).
        ticket3 = issue_ticket(client, sid)
        with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket3)) as ws3:
            status = ws3.receive_json()
            assert status["type"] == "status"
            assert status["state"] == "READY"


# ---------------------------------------------------------------------------
# 3.3 Protocol frames, malformed validation, speed
# ---------------------------------------------------------------------------
def test_protocol_strict_validation_and_malformed_frames() -> None:
    clock = FakeClock()
    app = make_app(clock=clock)
    with TestClient(app) as client:
        desc = create_session(client)
        sid = desc["session_id"]
        ticket = issue_ticket(client, sid)
        with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket)) as ws:
            assert ws.receive_json()["state"] == "READY"
            # Invalid command before start is rejected without transition.
            ws.send_json(
                {
                    "type": "command",
                    "command_id": str(uuid.uuid4()),
                    "session_id": sid,
                    "action": "resume",
                }
            )
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "COMMAND_REJECTED"
            assert err["state"] == "READY"
            # Start succeeds.
            ws.send_json(
                {
                    "type": "command",
                    "command_id": str(uuid.uuid4()),
                    "session_id": sid,
                    "action": "start",
                }
            )
            ack = recv_until(ws, lambda f: f.get("type") == "ack")
            assert ack["state"] == "RUNNING"
            assert ack["total_chunks"] == 80 and ack["total_samples"] == 2560

            # Malformed JSON and non-object JSON.
            ws.send_text("{not json")
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "MALFORMED_FRAME"
            ws.send_text("[]")
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "MALFORMED_FRAME"

            # Unknown frame type, missing command_id, unknown field, wrong session.
            ws.send_json({"type": "bogus", "session_id": sid})
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "UNSUPPORTED_FRAME"
            ws.send_json({"type": "command", "session_id": sid, "action": "pause"})
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "INVALID_COMMAND"
            ws.send_json(
                {
                    "type": "command",
                    "command_id": "cmd-extra",
                    "session_id": sid,
                    "action": "pause",
                    "extra": 1,
                }
            )
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "INVALID_COMMAND"
            ws.send_json(
                {
                    "type": "command",
                    "command_id": "cmd-wrong-session",
                    "session_id": str(uuid.uuid4()),
                    "action": "pause",
                }
            )
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "SESSION_MISMATCH"

            # Invalid speed rejected and state/speed unchanged.
            for bad_speed in (0, -1, 8.5, "fast", None):
                ws.send_json(
                    {
                        "type": "command",
                        "command_id": str(uuid.uuid4()),
                        "session_id": sid,
                        "action": "set_speed",
                        "speed": bad_speed,
                    }
                )
                err = recv_until(ws, lambda f: f.get("type") == "error")
                assert err["code"] == "INVALID_SPEED"
                assert err["state"] == "RUNNING" and err["speed"] == 1.0
            heartbeat_session = app.state.registry.get_session(sid)
            assert heartbeat_session.state == "RUNNING"
            assert heartbeat_session.speed == 1.0

            # Session_id mismatch heartbeat rejected; valid heartbeat acked.
            ws.send_json({"type": "heartbeat", "session_id": "other"})
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "SESSION_MISMATCH"
            ws.send_json({"type": "heartbeat", "session_id": sid})
            ack_hb = recv_until(ws, lambda f: f.get("type") == "heartbeat_ack")
            assert ack_hb["session_id"] == sid
            assert ack_hb["server_instance_id"] == app.state.registry.server_instance_id
            for frame in (err, ack_hb):
                assert "samples" not in frame

            # Oversized control frame is rejected and connection closed.
            ws.send_text("x" * (16 * 1024 + 1))
            err = recv_until(ws, lambda f: f.get("type") == "error")
            assert err["code"] == "FRAME_TOO_LARGE"
            with pytest.raises(WebSocketDisconnect):
                ws.receive_json()


def test_protocol_full_stream_80_chunks_speed_and_terminal_totals() -> None:
    app = make_app()
    with TestClient(app) as client:
        desc = create_session(client)
        sid = desc["session_id"]
        ticket = issue_ticket(client, sid)
        chunks: list[dict[str, Any]] = []
        with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket)) as ws:
            assert ws.receive_json()["state"] == "READY"
            ws.send_json(
                {
                    "type": "command",
                    "command_id": str(uuid.uuid4()),
                    "session_id": sid,
                    "action": "start",
                }
            )
            ws.send_json(
                {
                    "type": "command",
                    "command_id": str(uuid.uuid4()),
                    "session_id": sid,
                    "action": "set_speed",
                    "speed": 8.0,
                }
            )
            terminal: dict[str, Any] | None = None
            while terminal is None:
                frame = ws.receive_json()
                if frame["type"] == "chunk":
                    chunks.append(frame)
                elif frame["type"] == "ack" and frame["action"] == "set_speed":
                    assert frame["speed"] == 8.0
                elif frame["type"] == "status" and frame["state"] in ("STOPPED", "FAILED"):
                    terminal = frame
        assert len(chunks) == 80
        assert [c["sequence"] for c in chunks] == list(range(80))
        assert len({c["sequence"] for c in chunks}) == 80
        for seq, chunk in enumerate(chunks):
            assert chunk["first_sample_index"] == seq * 32
            assert chunk["sample_count"] == 32
            assert chunk["sampling_rate"] == 256.0
            assert chunk["sample_period_ns"] == 3_906_250
            assert chunk["channels"] == ["Fz", "Cz", "Pz", "Oz"]
            assert chunk["session_id"] == sid
            assert chunk["stream_id"] == desc["stream_id"]
            assert chunk["unit"] == "µV"
            assert len(chunk["samples"]) == 4
            assert all(len(row) == 32 for row in chunk["samples"])
            expected_flags = ["ok", "end_of_stream"] if seq == 79 else ["ok"]
            assert chunk["quality_flags"] == expected_flags
            # Signal time is derived from sample index, independent of 8x speed.
            assert chunk["signal_timestamp"] == _signal_ts(seq)
            assert "request_id" in chunk and chunk["dataset_version"] == "1.0.0"
        assert terminal is not None
        assert terminal["state"] == "STOPPED"
        assert terminal["reason"] == "end_of_file"
        assert terminal["total_chunks"] == 80
        assert terminal["total_samples"] == 2560
        assert terminal["last_emitted_sequence"] == 79
        assert terminal["next_sequence"] == 80
        assert terminal["dropped_chunks"] == 0
        assert terminal["dropped_samples"] == 0
        assert "samples" not in terminal
        # No chunks after terminal: any further chunk would be a protocol violation.
        summary = client.get(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth()).json()
        assert summary["state"] == "STOPPED"
        assert summary["total_chunks"] == 80 and summary["total_samples"] == 2560
        assert summary["last_emitted_sequence"] == 79
        assert "samples" not in summary


def _signal_ts(sequence: int) -> str:
    from datetime import datetime, timedelta, timezone

    base = datetime(2026, 1, 15, 8, 30, 0, tzinfo=timezone.utc)
    return (base + timedelta(seconds=sequence * 0.125)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


# ---------------------------------------------------------------------------
# 3.4 Bounded outbound queues, slow consumer overflow, send timeout
# ---------------------------------------------------------------------------
def test_control_outbox_and_sender_timeout_are_bounded() -> None:
    outbox = ControlOutbox(max_frames=2)
    for i in range(5):
        outbox.push({"type": "status", "state": "RUNNING", "dropped_chunks": i})
    assert len(outbox) == 1
    assert outbox.pop()["dropped_chunks"] == 4
    outbox.push({"type": "ack", "command_id": "1"})
    outbox.push({"type": "ack", "command_id": "2"})
    outbox.push({"type": "ack", "command_id": "3"})
    assert len(outbox) == 2
    assert outbox.drop_count == 1
    assert [outbox.pop()["command_id"], outbox.pop()["command_id"]] == ["2", "3"]

    class SlowWebSocket:
        async def send_text(self, _text: str) -> None:
            await asyncio.sleep(1.0)

    async def probe() -> None:
        await _send_json(SlowWebSocket(), {"type": "status"}, timeout_sec=0.02)

    with pytest.raises(asyncio.TimeoutError):
        asyncio.run(probe())


def test_slow_consumer_overflow_sequence_gap_and_dropped_stats_within_fixture() -> None:
    clock = FakeClock()
    app = make_app(clock=clock, capacity=4)
    with TestClient(app) as client:
        desc = create_session(client)
        sid = desc["session_id"]
        registry: SessionRegistry = app.state.registry
        session = registry.get_session(sid)
        conn = registry.next_connection_id()
        session.attach_connection(conn, clock.now_ms())
        session.handle_command(
            {"type": "command", "command_id": str(uuid.uuid4()), "session_id": sid, "action": "start"},
            clock.now_ms(),
        )
        # Deterministically simulate a paused/slow consumer across all 80 fixture chunks.
        for _ in range(80):
            assert session.produce_next(clock.now_ms()) is not None
        stats = session.ring.stats()
        assert stats["dropped_chunks"] == 76
        assert stats["dropped_samples"] == 76 * 32
        assert stats["last_dropped_first_sequence"] == 0
        assert stats["last_dropped_last_sequence"] == 75
        assert session.ring.count == 4
        assert session.ring.capacity == 4
        summary = client.get(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth()).json()
        assert summary["dropped_chunks"] == 76
        assert summary["dropped_samples"] == 2432
        assert summary["buffered_chunks"] == 4
        assert "samples" not in summary
        # Disconnect preserves buffered 76..79 on the same session.
        session.disconnect(conn, clock.now_ms())
        assert session.state == "PAUSED" and session.ring.count == 4
        ticket = issue_ticket(client, sid)
        chunks: list[dict[str, Any]] = []
        terminal = None
        with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket)) as ws:
            status = ws.receive_json()
            assert status["type"] == "status" and status["state"] == "PAUSED"
            assert status["dropped_chunks"] == 76
            ws.send_json(
                {"type": "command", "command_id": str(uuid.uuid4()), "session_id": sid, "action": "resume"}
            )
            while terminal is None:
                frame = ws.receive_json()
                if frame["type"] == "chunk":
                    chunks.append(frame)
                elif frame["type"] == "status" and frame["state"] in ("STOPPED", "FAILED"):
                    terminal = frame
        assert [c["sequence"] for c in chunks] == [76, 77, 78, 79]
        assert [c["first_sample_index"] for c in chunks] == [76 * 32, 77 * 32, 78 * 32, 79 * 32]
        assert terminal is not None
        assert terminal["state"] == "STOPPED" and terminal["reason"] == "end_of_file"
        assert terminal["total_chunks"] == 80
        assert terminal["dropped_chunks"] == 76
        assert terminal["dropped_samples"] == 2432
        assert terminal["last_emitted_sequence"] == 79


def test_stop_clears_queued_chunks_and_no_chunks_after_stop() -> None:
    clock = FakeClock()
    app = make_app(clock=clock)
    with TestClient(app) as client:
        desc = create_session(client)
        sid = desc["session_id"]
        registry = app.state.registry
        session = registry.get_session(sid)
        conn = registry.next_connection_id()
        session.attach_connection(conn, clock.now_ms())
        session.handle_command(
            {"type": "command", "command_id": str(uuid.uuid4()), "session_id": sid, "action": "start"},
            clock.now_ms(),
        )
        for _ in range(5):
            session.produce_next(clock.now_ms())
        assert session.ring.count == 5
        session.disconnect(conn, clock.now_ms())
        assert session.state == "PAUSED" and session.ring.count == 5
        ticket = issue_ticket(client, sid)
        received_chunks = 0
        terminal = None
        with client.websocket_connect(ws_url(sid), headers=ws_headers(ticket)) as ws:
            assert ws.receive_json()["state"] == "PAUSED"
            ws.send_json(
                {"type": "command", "command_id": str(uuid.uuid4()), "session_id": sid, "action": "stop"}
            )
            while True:
                try:
                    frame = ws.receive_json()
                except WebSocketDisconnect:
                    break
                if frame["type"] == "chunk":
                    received_chunks += 1
                elif frame["type"] == "status" and frame["state"] == "STOPPED":
                    terminal = frame
        assert received_chunks == 0
        assert terminal is not None
        assert terminal["reason"] == "user"
        assert terminal["total_chunks"] == 80 and terminal["total_samples"] == 2560
        assert session.ring.count == 0 and session.ring.released is True
        assert session.terminal_status_frame()["last_emitted_sequence"] is None


# ---------------------------------------------------------------------------
# 3.5 Security logging and governance boundary
# ---------------------------------------------------------------------------
def test_security_logs_and_error_responses_never_leak_secrets_or_samples(
    caplog: pytest.LogCaptureFixture,
) -> None:
    fake_token = "super-secret-stream-token-" + "A" * 24
    app = make_app(token=fake_token)
    caplog.set_level(logging.DEBUG)
    with TestClient(app) as client:
        # Wrong token logs no token/header; response contains no secret.
        bad = client.post(
            "/api/v1/eeg/stream/sessions",
            headers={"Authorization": f"Bearer {fake_token}-wrong"},
            json=create_body(),
        )
        assert bad.status_code == 401
        assert fake_token not in bad.text
        assert "Authorization" not in bad.text
    app2 = make_app(token=fake_token)
    with TestClient(app2) as client2:
        res = client2.post("/api/v1/eeg/stream/sessions", headers=auth(fake_token), json=create_body())
        assert res.status_code == 201
        sid = res.json()["session_id"]
        ticket_res = client2.post(f"/api/v1/eeg/stream/sessions/{sid}/ticket", headers=auth(fake_token))
        ticket = ticket_res.json()["ticket"]
        # Wrong Origin is rejected; no ticket value is logged.
        with pytest.raises((WebSocketDisconnect, Exception)):
            with client2.websocket_connect(
                ws_url(sid), headers=ws_headers(ticket, origin="https://evil.example")
            ) as ws:
                ws.receive_text()
        with client2.websocket_connect(ws_url(sid), headers=ws_headers(ticket)) as ws:
            ws.receive_json()
            ws.send_json(
                {
                    "type": "command",
                    "command_id": str(uuid.uuid4()),
                    "session_id": sid,
                    "action": "start",
                }
            )
            ws.send_json(
                {
                    "type": "command",
                    "command_id": str(uuid.uuid4()),
                    "session_id": sid,
                    "action": "set_speed",
                    "speed": 8.0,
                }
            )
            terminal = None
            while terminal is None:
                frame = ws.receive_json()
                if frame["type"] == "status" and frame["state"] in ("STOPPED", "FAILED"):
                    terminal = frame
        assert terminal is not None and terminal["total_chunks"] == 80
        assert fake_token not in json.dumps(terminal)
        summary = client2.get(f"/api/v1/eeg/stream/sessions/{sid}", headers=auth(fake_token))
        assert fake_token not in summary.text and '"samples"' not in summary.text
    captured = caplog.text
    assert fake_token not in captured
    assert ticket not in captured
    assert WS_ORIGIN not in captured
    assert "Authorization" not in captured
    assert "Sec-WebSocket-Protocol" not in captured
    assert "samples" not in captured
    assert "session_created" in captured or "session_" in captured


def test_remote_gate_regression_under_require_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    from backend.server.app import app as remote_app

    monkeypatch.setenv("MIA_REQUIRE_REMOTE_TRANSFER_GATE", "1")
    monkeypatch.delenv("MIA_BACKEND_API_TOKEN", raising=False)
    with TestClient(remote_app) as client:
        with open(FIXTURE, "rb") as handle:
            res = client.post(
                "/api/v1/eeg/analyze",
                files={"file": ("fixture.edf", handle, "application/octet-stream")},
            )
        assert res.status_code == 403
        assert "拒絕" in res.text


def test_remote_and_x570_destination_rejected_by_api() -> None:
    app = make_app()
    with TestClient(app) as client:
        for destination in ("remote", "x570", "https://x570.example"):
            res = client.post(
                "/api/v1/eeg/stream/sessions",
                headers=auth(),
                json=create_body(destination=destination),
            )
            assert res.status_code == 422
            assert res.json()["code"] == "UNSUPPORTED_DESTINATION"
        assert app.state.registry.session_count == 0
