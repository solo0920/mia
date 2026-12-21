from __future__ import annotations

import uuid
from pathlib import Path

import pytest

from backend.streaming.errors import ConflictError, NotFoundError, SessionError, SourceError, ValidationError
from backend.streaming.session import SessionConfig, SessionRegistry

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
BASE_MS = 1_767_000_000_000


class FakeClock:
    def __init__(self, start: int = BASE_MS) -> None:
        self.value = start

    def now_ms(self) -> int:
        return self.value

    def advance(self, delta: int) -> int:
        self.value += delta
        return self.value


def make_registry(
    clock: FakeClock,
    *,
    fixture_path: Path | str = FIXTURE,
    capacity: int = 32,
    ready_timeout_ms: int = 30_000,
    disconnect_grace_ms: int = 30_000,
    paused_idle_timeout_ms: int = 600_000,
    tombstone_ttl_ms: int = 30_000,
    ticket_ttl_ms: int = 15_000,
    server_instance_id: str | None = None,
) -> SessionRegistry:
    config = SessionConfig(
        ring_capacity=capacity,
        fixture_path=str(fixture_path),
        ready_timeout_ms=ready_timeout_ms,
        disconnect_grace_ms=disconnect_grace_ms,
        paused_idle_timeout_ms=paused_idle_timeout_ms,
        tombstone_ttl_ms=tombstone_ttl_ms,
        ticket_ttl_ms=ticket_ttl_ms,
    )
    return SessionRegistry(config, now_ms=clock.now_ms, server_instance_id=server_instance_id)


def create_body(request_id: str | None = None, **overrides: object) -> dict:
    body = {
        "request_id": request_id or str(uuid.uuid4()),
        "source_kind": "fixture",
        "dataset_id": "mia-eeg-fixture",
        "dataset_version": "1.0.0",
        "destination": "local",
    }
    body.update(overrides)
    return body


def start_session(reg: SessionRegistry, clock: FakeClock, *, capacity: int = 32):
    session = reg.create_session(create_body())
    conn = reg.next_connection_id()
    session.attach_connection(conn, clock.now_ms())
    ack = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "start"},
        clock.now_ms(),
    )
    assert ack and ack["type"] == "ack" and ack["state"] == "RUNNING"
    return session, conn


def send_n(session, clock: FakeClock, count: int, start: int = 0) -> list[int]:
    sent: list[int] = []
    while len(sent) < count:
        # Make sure the source has produced enough chunks.
        while session.next_produce_sequence < start + count:
            if session.produce_next(clock.now_ms()) is None:
                break
        chunk = session.take_next_chunk()
        if chunk is None:
            break
        assert chunk["sequence"] == start + len(sent)
        frames = session.complete_in_flight_send(clock.now_ms())
        if frames:
            session._last_frames = frames
        sent.append(chunk["sequence"])
    return sent


# ---------------------------------------------------------------------------
# 2.1 Registry, binding, strict create, idempotency
# ---------------------------------------------------------------------------
def test_session_create_binding_description_and_totals() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    req = str(uuid.uuid4())
    session = reg.create_session(create_body(req))
    assert session.state == "READY"
    assert session.request_binding == {
        "request_id": req,
        "source_kind": "fixture",
        "dataset_id": "mia-eeg-fixture",
        "dataset_version": "1.0.0",
        "destination": "local",
    }
    assert uuid.UUID(session.session_id)
    assert uuid.UUID(session.stream_id)
    assert session.session_id != session.stream_id
    desc = session.describe()
    assert desc["server_instance_id"] == reg.server_instance_id
    assert desc["total_chunks"] == 80
    assert desc["total_samples"] == 2560
    assert desc["source_sha256"] == "8536b48dcb7c5d2c5131b2e42a175a90f5760458d495f7db00e33306f124ceee"
    assert desc["channels"] == ["Fz", "Cz", "Pz", "Oz"]
    assert desc["sampling_rate"] == 256.0
    assert desc["sample_count"] == 2560
    assert desc["duration_sec"] == 10.0
    assert desc["unit"] == "µV"
    assert desc["source_kind"] == "fixture"
    assert desc["destination"] == "local"
    assert desc["source"]["internal_fixture"] is True
    assert desc["source"]["remote_transfer_approved"] is False
    assert "samples" not in desc
    assert reg.session_count == 1


def test_session_create_idempotency_and_binding_conflict() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    req = str(uuid.uuid4())
    first = reg.create_session(create_body(req))
    again = reg.create_session(create_body(req))
    assert again is first
    assert reg.session_count == 1
    # Same request_id but different binding -> 409 conflict, original intact.
    for change in (
        {"dataset_version": "2.0.0"},
        {"dataset_id": "other"},
        {"source_kind": "upload"},
        {"destination": "x570"},
    ):
        with pytest.raises((ConflictError, ValidationError)) as exc:
            reg.create_session(create_body(req, **change))
        assert exc.value.status_code in (409, 422)
    assert reg.session_count == 1
    assert reg.get_session(first.session_id) is first


def test_session_create_rejects_unknown_fields_paths_and_non_local_destination() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    bad_bodies = [
        {**create_body(), "path": "/etc/passwd"},
        {**create_body(), "file": "fixture.edf"},
        {**create_body(), "destination": "remote"},
        {**create_body(), "destination": "x570"},
        {**create_body(), "destination": "http://example.invalid"},
        {**create_body(), "source_kind": "file"},
        {**create_body(), "dataset_id": "other-dataset"},
        {**create_body(), "dataset_version": "9.9.9"},
        {**create_body(), "request_id": "not-a-uuid"},
        {"request_id": str(uuid.uuid4()), "source_kind": "fixture"},
        "not-an-object",
    ]
    for body in bad_bodies:
        with pytest.raises(ValidationError) as exc:
            reg.create_session(body)
        assert exc.value.message
        assert exc.value.status_code == 422
    assert reg.session_count == 0
    # Destination rejection has an explicit code.
    with pytest.raises(ValidationError) as exc:
        reg.create_session(create_body(destination="x570"))
    assert exc.value.code == "UNSUPPORTED_DESTINATION"


def test_session_create_source_failure_leaves_no_partial_resource(tmp_path: Path) -> None:
    clock = FakeClock()
    missing = make_registry(clock, fixture_path=tmp_path / "missing.edf")
    with pytest.raises(SourceError) as exc:
        missing.create_session(create_body())
    assert exc.value.code == "FIXTURE_MISSING"
    assert missing.session_count == 0

    corrupt = tmp_path / "corrupt.edf"
    corrupt.write_bytes(b"not an edf")
    bad = make_registry(clock, fixture_path=corrupt)
    with pytest.raises(SourceError):
        bad.create_session(create_body())
    assert bad.session_count == 0


# ---------------------------------------------------------------------------
# 2.2 State machine and idempotent commands
# ---------------------------------------------------------------------------
def test_state_machine_full_lifecycle_and_eof_terminal_status() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, conn = start_session(reg, clock)
    assert session.history == ["CREATED", "READY", "RUNNING"]
    # Produce and send all 80 chunks via ring.
    terminal_frames: list[dict] = []
    for expected in range(80):
        session.produce_next(clock.now_ms())
        chunk = session.take_next_chunk()
        assert chunk is not None and chunk["sequence"] == expected
        frames = session.complete_in_flight_send(clock.now_ms())
        terminal_frames.extend(frames)
    assert session.state == "STOPPED"
    assert session.reason == "end_of_file"
    assert session.last_emitted_sequence == 79
    assert session.ring.count == 0
    assert session.ring.released is True
    assert len(terminal_frames) == 1
    status = terminal_frames[0]
    assert status["type"] == "status"
    assert status["state"] == "STOPPED"
    assert status["reason"] == "end_of_file"
    assert status["total_chunks"] == 80
    assert status["total_samples"] == 2560
    assert status["last_emitted_sequence"] == 79
    assert status["next_sequence"] == 80
    assert status["dropped_chunks"] == 0
    assert "samples" not in status
    # Terminal state cannot restart.
    for action in ("start", "resume", "pause"):
        res = session.handle_command(
            {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": action},
            clock.now_ms(),
        )
        assert res and res["type"] == "error"
        assert res["code"] == "COMMAND_REJECTED"
        assert res["state"] == "STOPPED"
        assert res["total_chunks"] == 80 and res["total_samples"] == 2560
    # No new chunks after terminal.
    assert session.produce_next(clock.now_ms()) is None
    assert session.take_next_chunk() is None
    summary = session.summary()
    assert summary["state"] == "STOPPED"
    assert summary["reason"] == "end_of_file"
    assert summary["total_chunks"] == 80
    assert summary["total_samples"] == 2560
    assert summary["last_emitted_sequence"] == 79
    assert "samples" not in summary


def test_state_machine_rejects_invalid_transitions_and_reports_failure() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session = reg.create_session(create_body())
    # READY cannot pause/resume/stop? stop is legal, but pause/resume/start? start requires connection.
    for action in ("pause", "resume"):
        res = session.handle_command(
            {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": action},
            clock.now_ms(),
        )
        assert res and res["type"] == "error" and res["code"] == "COMMAND_REJECTED"
        assert session.state == "READY"
    conn = reg.next_connection_id()
    session.attach_connection(conn, clock.now_ms())
    assert session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "start"},
        clock.now_ms(),
    )["state"] == "RUNNING"
    assert session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "pause"},
        clock.now_ms(),
    )["state"] == "PAUSED"
    # PAUSED start rejected.
    res = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "start"},
        clock.now_ms(),
    )
    assert res["code"] == "COMMAND_REJECTED" and res["state"] == "PAUSED"
    # Resume then runtime failure -> FAILED cleanup.
    assert session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )["state"] == "RUNNING"
    fail_status = session.fail("source_error", message="模擬來源錯誤", now_ms=clock.now_ms())
    assert fail_status["state"] == "FAILED"
    assert fail_status["total_chunks"] == 80
    assert fail_status["total_samples"] == 2560
    assert fail_status["last_emitted_sequence"] is None
    assert session.ring.released is True
    assert session.ring.count == 0


def test_command_idempotency_cache_and_state_duplicates() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, _ = start_session(reg, clock)
    # Duplicate start on RUNNING is idempotent success.
    dup_start = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "start"},
        clock.now_ms(),
    )
    assert dup_start["type"] == "ack" and dup_start["state"] == "RUNNING"
    # Pause command cached: same command_id resubmitted returns identical frame.
    pause_id = str(uuid.uuid4())
    pause_cmd = {"type": "command", "command_id": pause_id, "session_id": session.session_id, "action": "pause"}
    first = session.handle_command(pause_cmd, clock.now_ms())
    assert first["type"] == "ack" and first["state"] == "PAUSED"
    second = session.handle_command(pause_cmd, clock.now_ms())
    assert second == first
    # Duplicate pause with different command_id also idempotent.
    third = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "pause"},
        clock.now_ms(),
    )
    assert third["type"] == "ack" and third["state"] == "PAUSED" and third["next_sequence"] == 0
    # Resume then idempotent resume on RUNNING.
    assert session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )["state"] == "RUNNING"
    assert session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )["state"] == "RUNNING"
    # set_speed same command_id returns original result without reapplying.
    speed_id = str(uuid.uuid4())
    speed_cmd = {
        "type": "command",
        "command_id": speed_id,
        "session_id": session.session_id,
        "action": "set_speed",
        "speed": 2.0,
    }
    first_speed = session.handle_command(speed_cmd, clock.now_ms())
    assert first_speed["speed"] == 2.0 and session.speed == 2.0
    other_speed = session.handle_command(
        {
            "type": "command",
            "command_id": str(uuid.uuid4()),
            "session_id": session.session_id,
            "action": "set_speed",
            "speed": 4.0,
        },
        clock.now_ms(),
    )
    assert other_speed["speed"] == 4.0 and session.speed == 4.0
    replayed = session.handle_command(speed_cmd, clock.now_ms())
    assert replayed == first_speed
    assert session.speed == 4.0  # not reapplied
    # Invalid speed rejected without changing state or speed.
    for bad in (0, -1, float("nan"), float("inf"), 8.5, "fast"):
        res = session.handle_command(
            {
                "type": "command",
                "command_id": str(uuid.uuid4()),
                "session_id": session.session_id,
                "action": "set_speed",
                "speed": bad,
            },
            clock.now_ms(),
        )
        assert res["type"] == "error" and res["code"] == "INVALID_SPEED"
        assert session.speed == 4.0 and session.state == "RUNNING"
    # Wrong session_id rejected and state unchanged.
    mismatched = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": "other", "action": "pause"},
        clock.now_ms(),
    )
    assert mismatched["type"] == "error" and mismatched["code"] == "SESSION_MISMATCH"
    assert session.state == "RUNNING"
    # Command cache TTL / bounded entries.
    session._prune_command_cache(clock.now_ms() + 6 * 60_000)
    assert len(session._command_cache) == 0
    assert len(session._command_cache) <= session.config.command_cache_max


def test_stop_is_idempotent_in_terminal_and_cleans_queue() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, _ = start_session(reg, clock)
    # Queue some chunks and send first 3.
    send_n(session, clock, 3)
    session.produce_next(clock.now_ms())
    session.produce_next(clock.now_ms())
    assert session.ring.count >= 2
    stop_id = str(uuid.uuid4())
    stop_cmd = {"type": "command", "command_id": stop_id, "session_id": session.session_id, "action": "stop"}
    ack = session.handle_command(stop_cmd, clock.now_ms())
    assert ack["type"] == "ack" and ack["state"] == "STOPPED" and ack["reason"] == "user"
    assert ack["last_emitted_sequence"] == 2
    assert ack["total_chunks"] == 80 and ack["total_samples"] == 2560
    assert session.ring.count == 0 and session.ring.released is True
    status = session.terminal_status_frame()
    assert status["last_emitted_sequence"] == 2
    assert status["total_chunks"] == 80 and status["total_samples"] == 2560
    # Repeated stop with same command_id and a new command_id is idempotent.
    assert session.handle_command(stop_cmd, clock.now_ms()) == ack
    again = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "stop"},
        clock.now_ms(),
    )
    assert again["type"] == "ack" and again["state"] == "STOPPED"
    assert session.ring.count == 0
    assert session.produce_next(clock.now_ms()) is None
    assert session.take_next_chunk() is None


# ---------------------------------------------------------------------------
# Pause/resume queue semantics
# ---------------------------------------------------------------------------
def test_pause_resume_preserves_unsent_queue_and_index_continuity() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, _ = start_session(reg, clock)
    # Produce 0..11 and send 0..9 leaving 10,11 buffered.
    for _ in range(12):
        assert session.produce_next(clock.now_ms()) is not None
    for seq in range(10):
        chunk = session.take_next_chunk()
        assert chunk["sequence"] == seq
        session.complete_in_flight_send(clock.now_ms())
    assert session.ring.peek_sequences() == [10, 11]
    pause = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "pause"},
        clock.now_ms(),
    )
    assert pause["type"] == "ack"
    assert pause["state"] == "PAUSED" and pause["reason"] == "user"
    assert pause["last_emitted_sequence"] == 9
    assert pause["next_sequence"] == 10
    assert session.ring.peek_sequences() == [10, 11]  # retained
    # No sends while paused.
    assert session.take_next_chunk() is None
    assert session.produce_next(clock.now_ms()) is None
    # Wait 10 seconds: no catch-up chunks produced/sent.
    clock.advance(10_000)
    resume = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )
    assert resume["type"] == "ack" and resume["state"] == "RUNNING"
    assert resume["next_sequence"] == 10
    # Buffered chunks resume first, in order with correct sample indices.
    chunk10 = session.take_next_chunk()
    assert chunk10["sequence"] == 10 and chunk10["first_sample_index"] == 320
    session.complete_in_flight_send(clock.now_ms())
    chunk11 = session.take_next_chunk()
    assert chunk11["sequence"] == 11 and chunk11["first_sample_index"] == 352
    session.complete_in_flight_send(clock.now_ms())
    # Next new production continues at 12 without replaying or skipping.
    assert session.produce_next(clock.now_ms())["sequence"] == 12
    chunk12 = session.take_next_chunk()
    assert chunk12["sequence"] == 12 and chunk12["first_sample_index"] == 384
    # No duplicate sequences in session history.
    assert [c["sequence"] for c in (chunk10, chunk11, chunk12)] == [10, 11, 12]


def test_pause_during_in_flight_completes_chunk_before_ack() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, _ = start_session(reg, clock)
    for _ in range(13):
        session.produce_next(clock.now_ms())
    for seq in range(10):
        assert session.take_next_chunk()["sequence"] == seq
        session.complete_in_flight_send(clock.now_ms())
    inflight = session.take_next_chunk()
    assert inflight["sequence"] == 10
    assert session.ring.peek_sequences() == [11, 12]
    pause_cmd = {
        "type": "command",
        "command_id": str(uuid.uuid4()),
        "session_id": session.session_id,
        "action": "pause",
    }
    # Ack deferred while chunk 10 is still in-flight.
    assert session.handle_command(pause_cmd, clock.now_ms()) is None
    assert session.state == "RUNNING"
    assert session.pause_requested is True
    # Sender cannot take chunk 11 while pause pending.
    assert session.take_next_chunk() is None
    frames = session.complete_in_flight_send(clock.now_ms())
    assert len(frames) == 1
    ack = frames[0]
    assert ack["type"] == "ack" and ack["action"] == "pause"
    assert ack["state"] == "PAUSED"
    assert ack["last_emitted_sequence"] == 10
    assert ack["next_sequence"] == 11
    assert session.state == "PAUSED"
    assert session.ring.peek_sequences() == [11, 12]
    # Duplicate of deferred command_id now returns cached ack.
    assert session.handle_command(pause_cmd, clock.now_ms()) == ack
    # Resume sends 11,12 then continues.
    session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )
    assert session.take_next_chunk()["sequence"] == 11


def test_pause_retains_queued_chunks_even_if_buffer_overflows_later() -> None:
    clock = FakeClock()
    reg = make_registry(clock, capacity=4)
    session, _ = start_session(reg, clock)
    for _ in range(4):
        session.produce_next(clock.now_ms())
    # Send 0 only, 1..3 queued.
    session.take_next_chunk()
    session.complete_in_flight_send(clock.now_ms())
    assert session.ring.peek_sequences() == [1, 2, 3]
    session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "pause"},
        clock.now_ms(),
    )
    # While paused, no production/overflow occurs.
    session.produce_next(clock.now_ms())
    assert session.ring.peek_sequences() == [1, 2, 3]
    assert session.ring.stats()["dropped_chunks"] == 0


# ---------------------------------------------------------------------------
# 2.3 Disconnect/reconnect, timeouts, tombstones, summaries
# ---------------------------------------------------------------------------
def test_disconnect_auto_pause_inflight_at_most_once_and_reconnect_gap() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, conn = start_session(reg, clock)
    for _ in range(13):
        session.produce_next(clock.now_ms())
    for seq in range(10):
        chunk = session.take_next_chunk()
        assert chunk["sequence"] == seq
        session.complete_in_flight_send(clock.now_ms())
    # Sequence 10 handed to transport (in-flight), 11/12 remain in ring.
    assert session.take_next_chunk()["sequence"] == 10
    assert session.ring.peek_sequences() == [11, 12]
    session.disconnect(conn, clock.now_ms())
    assert session.state == "PAUSED"
    assert session.reason == "disconnected"
    # In-flight is considered emitted at-most-once; never resent.
    assert session.last_emitted_sequence == 10
    assert session.in_flight_sequence is None
    assert session.ring.peek_sequences() == [11, 12]
    summary = session.summary()
    assert summary["state"] == "PAUSED"
    assert summary["reason"] == "disconnected"
    assert summary["next_sequence"] == 11
    assert summary["last_emitted_sequence"] == 10
    assert summary["total_chunks"] == 80 and summary["total_samples"] == 2560
    assert "samples" not in summary
    # Reconnect within 30s with a new ticket keeps same session/stream, stays PAUSED.
    clock.advance(10_000)
    ticket, info, sess = reg.issue_ticket(session.session_id)
    assert sess is session
    assert reg.consume_ticket(ticket, session.session_id) is True
    conn2 = reg.next_connection_id()
    session.attach_connection(conn2, clock.now_ms())
    assert session.state == "PAUSED" and session.session_id == sess.session_id
    assert session.stream_id == sess.stream_id
    # Still no automatic send; explicit resume sends only 11/12.
    assert session.take_next_chunk() is None
    resume = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )
    assert resume["state"] == "RUNNING" and resume["next_sequence"] == 11
    c11 = session.take_next_chunk()
    assert c11["sequence"] == 11 and c11["first_sample_index"] == 352
    session.complete_in_flight_send(clock.now_ms())
    c12 = session.take_next_chunk()
    assert c12["sequence"] == 12 and c12["first_sample_index"] == 384
    # Sequence 10 is not resent (main observes gap from 10 to 11 -> missed).
    assert c11["sequence"] - 10 == 1


def test_disconnect_while_user_paused_stays_paused_after_reconnect() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, conn = start_session(reg, clock)
    send_n(session, clock, 3)
    session.produce_next(clock.now_ms())
    session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "pause"},
        clock.now_ms(),
    )
    assert session.state == "PAUSED" and session.reason == "user"
    clock.advance(1_000)
    session.disconnect(conn, clock.now_ms())
    assert session.state == "PAUSED" and session.reason == "user"
    ticket, _, _ = reg.issue_ticket(session.session_id)
    assert reg.consume_ticket(ticket, session.session_id) is True
    conn2 = reg.next_connection_id()
    session.attach_connection(conn2, clock.now_ms())
    assert session.state == "PAUSED"
    assert session.take_next_chunk() is None
    resume = session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "resume"},
        clock.now_ms(),
    )
    assert resume["state"] == "RUNNING"
    next_chunk = session.take_next_chunk()
    assert next_chunk is not None and next_chunk["sequence"] == 3


def test_disconnect_grace_timeout_cleans_everything_and_tombstone() -> None:
    clock = FakeClock()
    reg = make_registry(clock, capacity=4)
    session, conn = start_session(reg, clock)
    send_n(session, clock, 2)
    session.produce_next(clock.now_ms())
    session.produce_next(clock.now_ms())
    # Issue a ticket before disconnect; both ticket and session must be cleared.
    ticket, _, _ = reg.issue_ticket(session.session_id)
    assert reg.tickets.count() == 1
    fake_ws = object()
    session.bind_websocket(fake_ws, conn)
    assert session.websocket is fake_ws
    session.disconnect(conn, clock.now_ms())
    assert session.ring.count >= 2
    # Just before grace expiry: still PAUSED.
    assert reg.tick(clock.now_ms() + 29_999) == []
    assert session.state == "PAUSED"
    # Grace expiry: STOPPED disconnect_timeout, all resources cleaned.
    events = reg.tick(clock.now_ms() + 30_000)
    assert len(events) == 1
    ev = events[0]
    assert ev.session_id == session.session_id
    # WebSocket reference was already removed on disconnect and stays removed.
    assert ev.websocket is None
    assert len(ev.frames) == 1
    status = ev.frames[0]
    assert status["type"] == "status"
    assert status["state"] == "STOPPED"
    assert status["reason"] == "disconnect_timeout"
    assert status["total_chunks"] == 80 and status["total_samples"] == 2560
    assert status["last_emitted_sequence"] == 1
    assert status["next_sequence"] == 2
    assert session.ring.count == 0 and session.ring.released is True
    assert session.websocket is None
    assert session.connected is False
    assert reg.tickets.count() == 0
    assert reg.consume_ticket(ticket, session.session_id) is False
    # Tombstone remains queryable for 30s, summary has totals and no samples.
    summary = reg.get_session(session.session_id).summary()
    assert summary["state"] == "STOPPED"
    assert summary["total_chunks"] == 80 and summary["total_samples"] == 2560
    assert summary["last_emitted_sequence"] == 1
    assert "samples" not in summary
    # Before tombstone expiry still present.
    reg.tick(clock.now_ms() + 59_999)
    assert reg.session_count == 1
    reg.tick(clock.now_ms() + 60_000)
    assert reg.session_count == 0
    with pytest.raises(NotFoundError):
        reg.get_session(session.session_id)
    # Cleanup is repeatable/idempotent.
    session.cleanup()
    session.cleanup()
    assert session.ring.count == 0


def test_disconnect_grace_timeout_uses_configured_fake_clock_only() -> None:
    clock = FakeClock()
    reg = make_registry(clock, disconnect_grace_ms=5_000, tombstone_ttl_ms=1_000)
    session, conn = start_session(reg, clock)
    session.disconnect(conn, clock.now_ms())
    # No real waiting occurred; fake clock controls timeout deterministically.
    assert reg.tick(clock.now_ms() + 4_999) == []
    events = reg.tick(clock.now_ms() + 5_000)
    assert events and events[0].frames[0]["reason"] == "disconnect_timeout"
    assert reg.session_count == 1
    reg.tick(clock.now_ms() + 5_000 + 1_000)
    assert reg.session_count == 0


def test_ready_timeout_and_paused_idle_timeout_and_stop_cleanup() -> None:
    clock = FakeClock()
    reg = make_registry(clock, ready_timeout_ms=30_000, paused_idle_timeout_ms=600_000)
    session = reg.create_session(create_body())
    ticket, _, _ = reg.issue_ticket(session.session_id)
    assert session.ready_deadline_ms == clock.now_ms() + 30_000
    assert reg.tick(clock.now_ms() + 29_999) == []
    events = reg.tick(clock.now_ms() + 30_000)
    assert len(events) == 1
    st = events[0].frames[0]
    assert st["state"] == "STOPPED" and st["reason"] == "ready_timeout"
    assert st["total_chunks"] == 80 and st["total_samples"] == 2560
    assert st["last_emitted_sequence"] is None
    assert st["next_sequence"] == 0
    assert session.ring.released is True
    assert reg.consume_ticket(ticket, session.session_id) is False
    assert session.ready_deadline_ms is None

    # Paused connected idle timeout.
    clock2 = FakeClock()
    reg2 = make_registry(clock2, paused_idle_timeout_ms=600_000)
    paused, _conn = start_session(reg2, clock2)
    paused.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": paused.session_id, "action": "pause"},
        clock2.now_ms(),
    )
    assert paused.state == "PAUSED" and paused.connected is True
    assert reg2.tick(clock2.now_ms() + 599_999) == []
    ev2 = reg2.tick(clock2.now_ms() + 600_000)
    assert ev2 and ev2[0].frames[0]["state"] == "STOPPED"
    assert ev2[0].frames[0]["reason"] == "paused_timeout"
    assert paused.ring.released is True
    assert paused.connected is False and paused.websocket is None

    # Stop cleans ring/timer state immediately and is idempotent.
    clock3 = FakeClock()
    reg3 = make_registry(clock3)
    running, conn = start_session(reg3, clock3)
    send_n(running, clock3, 2)
    running.produce_next(clock3.now_ms())
    ticket3, _, _ = reg3.issue_ticket(running.session_id)
    running.bind_websocket(object(), conn)
    ack = running.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": running.session_id, "action": "stop"},
        clock3.now_ms(),
    )
    assert ack["state"] == "STOPPED" and ack["reason"] == "user"
    assert running.ring.count == 0 and running.ring.released is True
    assert running.connected is False and running.websocket is None
    assert running.disconnect_deadline_ms is None and running.paused_idle_deadline_ms is None
    assert reg3.consume_ticket(ticket3, running.session_id) is False
    # No background timeout fires after stop.
    assert reg3.tick(clock3.now_ms() + 30_000) == []


def test_all_status_and_tombstone_summaries_carry_totals_without_samples() -> None:
    clock = FakeClock()
    reg = make_registry(clock)
    session, conn = start_session(reg, clock)
    status_ready = session.status_frame()
    assert status_ready["total_chunks"] == 80 and status_ready["total_samples"] == 2560
    assert "samples" not in status_ready
    # New READY session status carries totals too.
    ready_session = reg.create_session(create_body())
    assert ready_session.status_frame()["total_chunks"] == 80
    assert ready_session.status_frame()["total_samples"] == 2560
    assert "samples" not in ready_session.status_frame()
    # Paused summary/status.
    session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "pause"},
        clock.now_ms(),
    )
    paused_status = session.status_frame()
    assert paused_status["total_chunks"] == 80 and paused_status["total_samples"] == 2560
    assert paused_status["last_emitted_sequence"] is None
    assert "samples" not in paused_status
    # Terminal tombstone summary.
    session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": session.session_id, "action": "stop"},
        clock.now_ms(),
    )
    tomb = session.summary()
    assert tomb["total_chunks"] == 80 and tomb["total_samples"] == 2560
    assert tomb["last_emitted_sequence"] is None
    assert tomb["next_sequence"] == 0
    assert "samples" not in tomb


# ---------------------------------------------------------------------------
# 2.4 Restart / server instance stale
# ---------------------------------------------------------------------------
def test_restart_new_server_instance_invalidates_old_sessions_and_tickets() -> None:
    clock = FakeClock()
    reg1 = make_registry(clock)
    session = reg1.create_session(create_body())
    ticket, _, _ = reg1.issue_ticket(session.session_id)
    old_session_id = session.session_id
    old_stream_id = session.stream_id
    # Restart: brand-new in-memory registry, new server_instance_id and token.
    reg2 = make_registry(clock)
    assert reg2.server_instance_id != reg1.server_instance_id
    assert reg2.session_count == 0
    with pytest.raises(NotFoundError) as exc:
        reg2.get_session(old_session_id)
    assert exc.value.code == "STALE_SESSION"
    with pytest.raises(NotFoundError):
        reg2.issue_ticket(old_session_id)
    # Old ticket cannot handshake against new server instance.
    assert reg2.consume_ticket(ticket, old_session_id) is False
    assert reg2.tickets.count() == 0
    assert reg2.session_count == 0
    # Explicit new start on restarted server creates entirely new identifiers.
    new_session = reg2.create_session(create_body())
    assert new_session.session_id != old_session_id
    assert new_session.stream_id != old_stream_id
    assert new_session.describe()["server_instance_id"] == reg2.server_instance_id
    assert new_session.total_chunks == 80
    # New session streams sequence 0 normally.
    conn = reg2.next_connection_id()
    new_session.attach_connection(conn, clock.now_ms())
    new_session.handle_command(
        {"type": "command", "command_id": str(uuid.uuid4()), "session_id": new_session.session_id, "action": "start"},
        clock.now_ms(),
    )
    new_session.produce_next(clock.now_ms())
    assert new_session.take_next_chunk()["sequence"] == 0
