from __future__ import annotations

import hashlib
import math
import shutil
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest

from backend.streaming import (
    FIXTURE_CHANNELS,
    FIXTURE_SHA256,
)
from backend.streaming.errors import RingBufferReleased, SourceError, SpeedError
from backend.streaming.replay import (
    FixtureSource,
    build_chunk,
    chunk_interval_seconds,
    drain_ring,
    load_fixture,
    replay_into_ring,
    signal_timestamp_for,
    validate_speed,
)
from backend.streaming.ring import BoundedChunkRing

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "fixtures" / "eeg" / "fixture.edf"
BINDING = {
    "session_id": "11111111-1111-4111-8111-111111111111",
    "stream_id": "22222222-2222-4222-8222-222222222222",
    "request_id": "33333333-3333-4333-8333-333333333333",
}


def clock_iter():
    start = 1_767_000_000_000
    state = {"ms": start}

    def now_ms() -> int:
        state["ms"] += 1
        return state["ms"]

    return now_ms


def clock_dt(now_ms):
    return lambda: datetime.fromtimestamp(now_ms() / 1000.0, tz=timezone.utc)


@pytest.fixture(scope="module")
def fixture_source() -> FixtureSource:
    return load_fixture(FIXTURE)


# ---------------------------------------------------------------------------
# 1.1 Fixture source
# ---------------------------------------------------------------------------
def test_fixture_source_metadata_sha_and_microvolts(fixture_source: FixtureSource) -> None:
    assert fixture_source.sha256 == FIXTURE_SHA256
    assert fixture_source.channels == ("Fz", "Cz", "Pz", "Oz")
    assert fixture_source.sampling_rate == pytest.approx(256.0)
    assert fixture_source.sample_count == 2560
    assert fixture_source.duration_sec == pytest.approx(10.0)
    assert fixture_source.unit == "µV"
    assert fixture_source.samples_uv.shape == (4, 2560)
    assert fixture_source.samples_uv.dtype == np.float64
    assert not fixture_source.samples_uv.flags.writeable
    meta = fixture_source.metadata()
    assert meta["total_chunks"] == 80
    assert meta["total_samples"] == 2560
    assert meta["chunk_size"] == 32
    assert meta["sample_period_ns"] == 3_906_250
    assert meta["internal_fixture"] is True
    assert meta["has_external_manifest"] is False
    assert meta["remote_transfer_approved"] is False

    # Values equal MNE read × 1e6 µV and remain reproducible.
    import mne

    raw = mne.io.read_raw_edf(str(FIXTURE), preload=True, verbose="ERROR")
    expected = raw.get_data() * 1e6
    np.testing.assert_allclose(fixture_source.samples_uv, expected)
    raw.close()
    second = load_fixture(FIXTURE)
    np.testing.assert_array_equal(fixture_source.samples_uv, second.samples_uv)


def test_fixture_source_missing_file_has_readable_error_and_no_samples(tmp_path: Path) -> None:
    with pytest.raises(SourceError) as exc:
        load_fixture(tmp_path / "missing.edf")
    assert exc.value.code == "FIXTURE_MISSING"
    assert "找不到" in exc.value.message


def test_fixture_source_corrupt_or_checksum_mismatch_rejected(tmp_path: Path) -> None:
    # Checksum mismatch: same name but altered bytes.
    altered = tmp_path / "altered.edf"
    data = bytearray(FIXTURE.read_bytes())
    data[-1] ^= 0xFF
    altered.write_bytes(bytes(data))
    with pytest.raises(SourceError) as exc:
        load_fixture(altered)
    assert exc.value.code == "FIXTURE_CHECKSUM_MISMATCH"
    assert "SHA-256" in exc.value.message

    # Unreadable/corrupt content with matching custom checksum reaches MNE and
    # fails with a readable source error instead of leaking samples.
    corrupt = tmp_path / "corrupt.edf"
    corrupt.write_bytes(b"this is not an edf file")
    corrupt_sha = hashlib.sha256(corrupt.read_bytes()).hexdigest()
    with pytest.raises(SourceError) as exc2:
        load_fixture(corrupt, expected_sha256=corrupt_sha)
    assert exc2.value.code == "FIXTURE_INVALID"
    assert exc2.value.message

    empty = tmp_path / "empty.edf"
    empty.write_bytes(b"")
    with pytest.raises(SourceError) as exc3:
        load_fixture(empty)
    assert exc3.value.code == "FIXTURE_UNREADABLE"


def test_fixture_source_rejects_non_fixture_resource_paths() -> None:
    # Any arbitrary path is validated by SHA/content, not trusted by path.
    with pytest.raises(SourceError):
        load_fixture(ROOT / "README.md")


# ---------------------------------------------------------------------------
# 1.2 Chunking, timestamps, schema, speed
# ---------------------------------------------------------------------------
def test_chunk_fixture_cuts_80_chunks_of_32_with_indices(fixture_source: FixtureSource) -> None:
    assert fixture_source.chunk_size == 32
    assert fixture_source.total_chunks == 80
    for sequence in range(fixture_source.total_chunks):
        chunk = build_chunk(
            fixture_source,
            sequence,
            received_timestamp="2026-12-21T04:00:00.123456Z",
            binding=BINDING,
        )
        assert chunk["sequence"] == sequence
        assert chunk["first_sample_index"] == sequence * 32
        assert chunk["sample_count"] == 32
        assert chunk["channels"] == FIXTURE_CHANNELS
        assert chunk["sampling_rate"] == 256.0
        assert chunk["sample_period_ns"] == 3_906_250
        assert chunk["unit"] == "µV"
        assert chunk["source_node_id"] == "local-replay"
        assert chunk["quality_flags"] == (["ok", "end_of_stream"] if sequence == 79 else ["ok"])
        assert chunk["processing_version"]
        assert chunk["session_id"] == BINDING["session_id"]
        assert chunk["stream_id"] == BINDING["stream_id"]
        assert chunk["request_id"] == BINDING["request_id"]
        assert chunk["dataset_id"] == "mia-eeg-fixture"
        assert chunk["dataset_version"] == "1.0.0"
        assert len(chunk["samples"]) == 4
        assert all(len(row) == 32 for row in chunk["samples"])
        assert chunk["signal_timestamp"] == signal_timestamp_for(fixture_source, sequence * 32)


def test_chunk_tail_partial_and_exact_end_flags() -> None:
    meas = datetime(2026, 1, 15, 8, 30, 0, tzinfo=timezone.utc)
    # 65 samples => 32, 32, 1 (partial tail).
    base = np.arange(4 * 65, dtype=np.float64).reshape(4, 65) * 0.001
    partial_source = FixtureSource(
        path="synthetic",
        sha256=FIXTURE_SHA256,
        channels=tuple(FIXTURE_CHANNELS),
        sampling_rate=256.0,
        samples_uv=base,
        meas_date=meas,
    )
    assert partial_source.total_chunks == 3
    last = build_chunk(
        partial_source,
        2,
        received_timestamp="2026-12-21T04:00:00.000000Z",
        binding=BINDING,
    )
    assert last["sample_count"] == 1
    assert [len(row) for row in last["samples"]] == [1, 1, 1, 1]
    assert last["first_sample_index"] == 64
    assert "partial_chunk" in last["quality_flags"]
    assert "end_of_stream" in last["quality_flags"]
    assert last["quality_flags"][0] == "ok"

    # 64 samples => exact end without partial_chunk.
    exact_source = FixtureSource(
        path="synthetic-exact",
        sha256=FIXTURE_SHA256,
        channels=tuple(FIXTURE_CHANNELS),
        sampling_rate=256.0,
        samples_uv=base[:, :64],
        meas_date=meas,
    )
    end = build_chunk(
        exact_source,
        1,
        received_timestamp="2026-12-21T04:00:00.000000Z",
        binding=BINDING,
    )
    assert end["sample_count"] == 32
    assert end["quality_flags"] == ["ok", "end_of_stream"]
    with pytest.raises(ValueError):
        build_chunk(exact_source, 2, received_timestamp="x", binding=BINDING)


def test_chunk_timestamp_semantics_fixture(fixture_source: FixtureSource) -> None:
    chunk = build_chunk(
        fixture_source,
        1,
        received_timestamp="2026-12-21T04:00:00.500000Z",
        binding=BINDING,
    )
    assert chunk["first_sample_index"] == 32
    assert chunk["signal_timestamp"] == "2026-01-15T08:30:00.125000Z"
    assert chunk["received_timestamp"] == "2026-12-21T04:00:00.500000Z"
    assert chunk["sample_period_ns"] == 3_906_250
    last = build_chunk(
        fixture_source,
        79,
        received_timestamp="2026-12-21T04:00:00.000000Z",
        binding=BINDING,
    )
    assert last["signal_timestamp"] == "2026-01-15T08:30:09.875000Z"


def test_speed_validation_rejects_invalid_values() -> None:
    for value in (0.25, 0.5, 1.0, 2, 4.0, 8.0):
        assert validate_speed(value) == pytest.approx(float(value))
    for value in (0, -1, -0.25, 0.249, 8.01, 9, float("nan"), float("inf"), float("-inf"), "1", None, True, False):
        with pytest.raises(SpeedError):
            validate_speed(value)
    assert chunk_interval_seconds(1.0) == pytest.approx(0.125)
    assert chunk_interval_seconds(4.0) == pytest.approx(0.03125)
    assert chunk_interval_seconds(0.5) == pytest.approx(0.25)


def test_speed_does_not_change_signal_time_indexes_or_samples(fixture_source: FixtureSource) -> None:
    now = 1_767_000_000_000

    def at(seq: int, speed: float) -> dict:
        # Wall clock received time changes with speed/pace; source fields do not.
        received = datetime.fromtimestamp((now + int(seq * 125 / speed)) / 1000.0, tz=timezone.utc)
        return build_chunk(
            fixture_source,
            seq,
            received_timestamp=received.strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
            binding=BINDING,
        )

    for seq in (0, 10, 40, 79):
        slow = at(seq, 0.5)
        fast = at(seq, 4.0)
        assert slow["signal_timestamp"] == fast["signal_timestamp"]
        assert slow["first_sample_index"] == fast["first_sample_index"]
        assert slow["sample_count"] == fast["sample_count"]
        assert slow["sampling_rate"] == fast["sampling_rate"]
        assert slow["sample_period_ns"] == fast["sample_period_ns"]
        assert slow["samples"] == fast["samples"]
        assert slow["sequence"] == fast["sequence"]
    assert at(1, 1.0)["received_timestamp"] != at(1, 4.0)["received_timestamp"]

    # Pause gap in wall-clock only alters received_timestamp.
    paused = build_chunk(
        fixture_source,
        2,
        received_timestamp="2026-12-21T05:00:05.000000Z",
        binding=BINDING,
    )
    normal = build_chunk(
        fixture_source,
        2,
        received_timestamp="2026-12-21T04:00:00.000000Z",
        binding=BINDING,
    )
    for key in ("signal_timestamp", "first_sample_index", "samples", "sample_period_ns"):
        assert paused[key] == normal[key]


# ---------------------------------------------------------------------------
# 1.3 Bounded NumPy ring buffer
# ---------------------------------------------------------------------------
def make_chunk(sequence: int, sample_count: int = 32) -> dict:
    samples = [[float(sequence * 100 + ch) for _ in range(sample_count)] for ch in range(4)]
    return {
        "type": "chunk",
        "session_id": BINDING["session_id"],
        "stream_id": BINDING["stream_id"],
        "request_id": BINDING["request_id"],
        "dataset_id": "mia-eeg-fixture",
        "dataset_version": "1.0.0",
        "sequence": sequence,
        "first_sample_index": sequence * 32,
        "signal_timestamp": signal_timestamp_for(
            FixtureSource(
                path="",
                sha256="",
                channels=tuple(FIXTURE_CHANNELS),
                sampling_rate=256.0,
                samples_uv=np.zeros((4, 1)),
                meas_date=datetime(2026, 1, 15, 8, 30, tzinfo=timezone.utc),
            ),
            sequence * 32,
        ),
        "received_timestamp": "2026-12-21T04:00:00.000000Z",
        "sampling_rate": 256.0,
        "sample_period_ns": 3_906_250,
        "channels": list(FIXTURE_CHANNELS),
        "sample_count": sample_count,
        "unit": "µV",
        "source_node_id": "local-replay",
        "quality_flags": ["ok"],
        "processing_version": "v1",
        "samples": samples,
    }


def test_ring_buffer_overflow_drops_oldest_unsent_chunk() -> None:
    ring = BoundedChunkRing(capacity=4, chunk_size=32, channel_count=4)
    for seq in range(4):
        assert ring.push(make_chunk(seq)) is False
    assert ring.count == 4
    assert ring.is_full
    # Pushing sequence 4 drops oldest queued sequence 0.
    assert ring.push(make_chunk(4)) is True
    assert ring.count == 4
    assert ring.peek_sequences() == [1, 2, 3, 4]
    stats = ring.stats()
    assert stats["dropped_chunks"] == 1
    assert stats["dropped_samples"] == 32
    assert stats["last_dropped_first_sequence"] == 0
    assert stats["last_dropped_last_sequence"] == 0
    drained = [ring.pop_front() for _ in range(4)]
    assert [c["sequence"] for c in drained] == [1, 2, 3, 4]
    assert drained[0]["samples"][0][0] == 100.0  # never mixed with dropped chunk
    assert ring.count == 0
    assert ring.pop_front() is None


def test_ring_buffer_capacity_override_and_fixed_storage() -> None:
    ring = BoundedChunkRing(capacity=4, chunk_size=32, channel_count=4)
    initial = ring.storage
    assert initial["shape"] == (4, 4, 32)
    assert initial["dtype"] == "float64"
    samples_id = initial["samples_id"]
    seq_id = initial["sequences_id"]
    # Push and drain 80 chunks while capacity stays fixed at 4.
    for seq in range(80):
        ring.push(make_chunk(seq))
        assert ring.count <= 4
        assert ring.storage["samples_id"] == samples_id
        assert ring.storage["sequences_id"] == seq_id
        if seq % 2 == 0:
            ring.pop_front()
    assert ring.capacity == 4
    assert ring.count <= 4
    assert ring.storage["shape"] == (4, 4, 32)


def test_ring_buffer_does_not_overwrite_in_flight_or_sent_chunks() -> None:
    ring = BoundedChunkRing(capacity=3, chunk_size=32, channel_count=4)
    for seq in range(3):
        ring.push(make_chunk(seq))
    in_flight = ring.pop_front()
    assert in_flight is not None and in_flight["sequence"] == 0
    assert ring.peek_sequences() == [1, 2]
    # Refill remaining slot and overflow one: only unsent sequence 1 drops.
    assert ring.push(make_chunk(3)) is False
    assert ring.peek_sequences() == [1, 2, 3]
    assert ring.push(make_chunk(4)) is True
    assert ring.peek_sequences() == [2, 3, 4]
    assert ring.stats()["last_dropped_first_sequence"] == 1
    # The already-popped in-flight chunk is intact and never overwritten.
    assert in_flight["sequence"] == 0
    assert in_flight["samples"][0][0] == 0.0
    drained = drain_ring(ring)
    assert [c["sequence"] for c in drained] == [2, 3, 4]
    assert all(c["sequence"] != 0 for c in drained)


def test_ring_buffer_continuous_drop_range_and_no_overflow_contiguous() -> None:
    ring = BoundedChunkRing(capacity=3)
    for seq in range(10):
        ring.push(make_chunk(seq))
    stats = ring.stats()
    assert stats["dropped_chunks"] == 7
    assert stats["dropped_samples"] == 7 * 32
    assert stats["last_dropped_first_sequence"] == 0
    assert stats["last_dropped_last_sequence"] == 6
    assert [c["sequence"] for c in drain_ring(ring)] == [7, 8, 9]

    # Fast consumer: no drops and contiguous sequences.
    fast = BoundedChunkRing(capacity=3)
    sequences = []
    for seq in range(80):
        fast.push(make_chunk(seq))
        popped = fast.pop_front()
        assert popped is not None
        sequences.append(popped["sequence"])
    assert sequences == list(range(80))
    assert fast.stats()["dropped_chunks"] == 0
    assert fast.stats()["dropped_samples"] == 0


def test_ring_slow_consumer_injection_deterministic_full_fixture(
    fixture_source: FixtureSource,
) -> None:
    # A paused consumer during the 10-second fixture fills a capacity-4 ring;
    # no real waiting is needed because production is driven deterministically.
    ring = BoundedChunkRing(capacity=4)
    received = replay_into_ring(
        fixture_source,
        ring,
        binding=BINDING,
        clock=clock_dt(clock_iter()),
        consumer=None,  # injected paused/slow consumer
    )
    assert received == []
    stats = ring.stats()
    assert stats["dropped_chunks"] == 76
    assert stats["dropped_samples"] == 76 * 32
    assert stats["last_dropped_first_sequence"] == 0
    assert stats["last_dropped_last_sequence"] == 75
    # Oldest sequence dropped; newest retained; no reordering/mixing.
    remaining = drain_ring(ring)
    assert [c["sequence"] for c in remaining] == [76, 77, 78, 79]
    assert [c["first_sample_index"] for c in remaining] == [76 * 32, 77 * 32, 78 * 32, 79 * 32]
    last = remaining[-1]
    assert "end_of_stream" in last["quality_flags"]
    assert np.allclose(last["samples"], fixture_source.samples_uv[:, 79 * 32 : 80 * 32])


def test_ring_slow_consumer_recovers_with_contiguous_gap_window(
    fixture_source: FixtureSource,
) -> None:
    ring = BoundedChunkRing(capacity=4)
    received = replay_into_ring(
        fixture_source,
        ring,
        binding=BINDING,
        clock=clock_dt(clock_iter()),
        consumer=None,
        stop_sequence=10,
    )
    assert received == []
    # Slow consumer resumes: drains oldest surviving 4 then continues.
    resumed = drain_ring(ring)
    assert [c["sequence"] for c in resumed] == [6, 7, 8, 9]
    received2 = replay_into_ring(
        fixture_source,
        ring,
        binding=BINDING,
        clock=clock_dt(clock_iter()),
        start_sequence=10,
        stop_sequence=12,
        consumer=lambda r, _chunk: None,
    )
    assert [c["sequence"] for c in received2] == [10, 11]
    assert ring.peek_sequences() == []


def test_ring_cleanup_release_and_rejected_writes() -> None:
    ring = BoundedChunkRing(capacity=2)
    ring.push(make_chunk(0))
    ring.push(make_chunk(1))
    ring.clear()
    assert ring.count == 0
    assert ring.is_empty
    # clear scrubs sample storage but stays usable.
    assert ring.storage["shape"] == (2, 4, 32)
    ring.push(make_chunk(2))
    assert ring.pop_front()["sequence"] == 2
    ring.release()
    ring.release()  # idempotent
    assert ring.count == 0
    assert ring.released is True
    assert ring.storage["shape"] is None
    with pytest.raises(RingBufferReleased):
        ring.push(make_chunk(3))


def test_replay_into_ring_clock_received_timestamp_changes_only_receive_time(
    fixture_source: FixtureSource,
) -> None:
    ring1 = BoundedChunkRing(capacity=32)
    received1 = replay_into_ring(
        fixture_source,
        ring1,
        binding=BINDING,
        clock=clock_dt(clock_iter()),
        consumer=lambda r, _c: None,
    )
    ring2 = BoundedChunkRing(capacity=32)
    later_clock = lambda: datetime(2026, 12, 22, 0, 0, 0, tzinfo=timezone.utc)
    received2 = replay_into_ring(
        fixture_source,
        ring2,
        binding=BINDING,
        clock=lambda: later_clock(),
        consumer=lambda r, _c: None,
    )
    assert [c["sequence"] for c in received1] == list(range(80))
    assert received2[-1]["received_timestamp"].startswith("2026-12-22")
    assert received1[0]["signal_timestamp"] == received2[0]["signal_timestamp"]
    assert received1[-1]["samples"] == received2[-1]["samples"]
