"""Fixed-capacity NumPy ring buffer for unsent streaming chunks.

Only chunks waiting to be sent live in the ring. A chunk handed to the
transport is popped first (it is then the single in-flight chunk), so an
overflow can never overwrite an already sent or in-flight chunk.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from . import (
    DEFAULT_RING_CAPACITY,
    FIXTURE_CHANNELS,
    FIXTURE_UNIT,
)
from .errors import RingBufferReleased

_TS_LEN = 40
_FLAGS_LEN = 64


class BoundedChunkRing:
    """Preallocated, fixed-capacity ring buffer (drop-oldest on overflow)."""

    def __init__(
        self,
        capacity: int = DEFAULT_RING_CAPACITY,
        *,
        chunk_size: int = 32,
        channel_count: int = len(FIXTURE_CHANNELS),
    ) -> None:
        if not isinstance(capacity, int) or capacity < 1:
            raise ValueError("ring buffer capacity must be a positive integer")
        if not isinstance(chunk_size, int) or chunk_size < 1:
            raise ValueError("chunk_size must be a positive integer")
        self.capacity = capacity
        self.chunk_size = chunk_size
        self.channel_count = channel_count
        # Preallocated fixed-shape sample storage and metadata arrays.
        self._samples = np.zeros((capacity, channel_count, chunk_size), dtype=np.float64)
        self._sequences = np.full(capacity, -1, dtype=np.int64)
        self._first_sample_indexes = np.full(capacity, -1, dtype=np.int64)
        self._sample_counts = np.zeros(capacity, dtype=np.int64)
        self._signal_timestamps = np.full(capacity, "", dtype=f"<U{_TS_LEN}")
        self._received_timestamps = np.full(capacity, "", dtype=f"<U{_TS_LEN}")
        self._quality_flags = np.full(capacity, "", dtype=f"<U{_FLAGS_LEN}")
        self._template: dict[str, Any] | None = None
        self._head = 0
        self._count = 0

        self.released = False
        self.dropped_chunks = 0
        self.dropped_samples = 0
        self.last_dropped_first_sequence: int | None = None
        self.last_dropped_last_sequence: int | None = None

    # ------------------------------------------------------------------
    # Basic state
    # ------------------------------------------------------------------
    @property
    def count(self) -> int:
        return self._count

    @property
    def is_empty(self) -> bool:
        return self._count == 0

    @property
    def is_full(self) -> bool:
        return self._count >= self.capacity

    @property
    def buffered_chunks(self) -> int:
        return self._count

    @property
    def storage(self) -> dict[str, Any]:
        """Describe the fixed preallocated storage (for invariant tests)."""
        samples = self._samples
        return {
            "capacity": self.capacity,
            "shape": None if samples is None else tuple(samples.shape),
            "dtype": None if samples is None else str(samples.dtype),
            "samples_id": None if samples is None else id(samples),
            "sequences_id": None if self._sequences is None else id(self._sequences),
            "released": self.released,
        }

    def stats(self) -> dict[str, Any]:
        return {
            "buffered_chunks": self._count,
            "capacity": self.capacity,
            "dropped_chunks": self.dropped_chunks,
            "dropped_samples": self.dropped_samples,
            "last_dropped_first_sequence": self.last_dropped_first_sequence,
            "last_dropped_last_sequence": self.last_dropped_last_sequence,
        }

    # ------------------------------------------------------------------
    # Pushing / popping
    # ------------------------------------------------------------------
    def _require_live(self) -> None:
        if self.released:
            raise RingBufferReleased("ring buffer has been released")

    def _slot(self, offset: int) -> int:
        return (self._head + offset) % self.capacity

    def push(self, chunk: dict[str, Any]) -> bool:
        """Append a chunk, dropping the oldest queued chunk when full.

        Returns True when an overflow drop occurred.
        """
        self._require_live()
        samples = np.asarray(chunk["samples"], dtype=np.float64)
        channels = chunk.get("channels", FIXTURE_CHANNELS)
        sample_count = int(chunk["sample_count"])
        if samples.ndim != 2:
            raise ValueError("samples must be a 2-D array")
        if samples.shape[0] != len(channels):
            raise ValueError("samples channel axis must match channels")
        if samples.shape[1] != sample_count:
            raise ValueError("samples length must match sample_count")
        if sample_count < 1 or sample_count > self.chunk_size:
            raise ValueError("sample_count out of configured chunk size")
        if self._template is None:
            self._template = {
                "type": chunk.get("type", "chunk"),
                "session_id": chunk.get("session_id"),
                "stream_id": chunk.get("stream_id"),
                "request_id": chunk.get("request_id"),
                "dataset_id": chunk.get("dataset_id"),
                "dataset_version": chunk.get("dataset_version"),
                "sampling_rate": chunk.get("sampling_rate"),
                "sample_period_ns": chunk.get("sample_period_ns"),
                "channels": list(channels),
                "unit": chunk.get("unit", FIXTURE_UNIT),
                "source_node_id": chunk.get("source_node_id"),
                "processing_version": chunk.get("processing_version"),
            }
            if samples.shape[0] > self.channel_count:
                # Only happens if a caller passes a wider channel set than
                # configured; reject before writing to fixed storage.
                raise ValueError("channel count exceeds ring configuration")

        dropped = False
        if self._count >= self.capacity:
            self._drop_oldest()
            dropped = True
        slot = self._slot(self._count)
        self._sequences[slot] = int(chunk["sequence"])
        self._first_sample_indexes[slot] = int(chunk["first_sample_index"])
        self._sample_counts[slot] = sample_count
        self._signal_timestamps[slot] = str(chunk.get("signal_timestamp", ""))[:_TS_LEN]
        self._received_timestamps[slot] = str(chunk.get("received_timestamp", ""))[:_TS_LEN]
        self._quality_flags[slot] = "|".join(str(f) for f in chunk.get("quality_flags", []))[:_FLAGS_LEN]
        self._samples[slot, :, :] = 0.0
        self._samples[slot, : samples.shape[0], :sample_count] = samples
        self._count += 1
        return dropped

    def _drop_oldest(self) -> None:
        if self._count <= 0:
            return
        slot = self._slot(0)
        seq = int(self._sequences[slot])
        sample_count = int(self._sample_counts[slot])
        self.dropped_chunks += 1
        self.dropped_samples += sample_count
        if (
            self.last_dropped_last_sequence is not None
            and seq == self.last_dropped_last_sequence + 1
        ):
            self.last_dropped_last_sequence = seq
        else:
            self.last_dropped_first_sequence = seq
            self.last_dropped_last_sequence = seq
        self._zero_slot(slot)
        self._head = (self._head + 1) % self.capacity
        self._count -= 1

    def _zero_slot(self, slot: int) -> None:
        self._samples[slot, :, :] = 0.0
        self._sequences[slot] = -1
        self._first_sample_indexes[slot] = -1
        self._sample_counts[slot] = 0
        self._signal_timestamps[slot] = ""
        self._received_timestamps[slot] = ""
        self._quality_flags[slot] = ""

    def peek_front_sequence(self) -> int | None:
        self._require_live()
        if self._count == 0:
            return None
        return int(self._sequences[self._slot(0)])

    def peek_sequences(self) -> list[int]:
        self._require_live()
        return [int(self._sequences[self._slot(i)]) for i in range(self._count)]

    def pop_front(self) -> dict[str, Any] | None:
        """Remove and return the oldest queued chunk (becomes in-flight)."""
        self._require_live()
        if self._count == 0:
            return None
        slot = self._slot(0)
        sample_count = int(self._sample_counts[slot])
        flags_raw = str(self._quality_flags[slot])
        flags = [f for f in flags_raw.split("|") if f] if flags_raw else []
        template = self._template or {}
        chunk: dict[str, Any] = dict(template)
        chunk["channels"] = list(template.get("channels", FIXTURE_CHANNELS))
        chunk["samples"] = self._samples[slot, :, :sample_count].copy().tolist()
        chunk["sequence"] = int(self._sequences[slot])
        chunk["first_sample_index"] = int(self._first_sample_indexes[slot])
        chunk["sample_count"] = sample_count
        chunk["signal_timestamp"] = str(self._signal_timestamps[slot])
        chunk["received_timestamp"] = str(self._received_timestamps[slot])
        chunk["quality_flags"] = flags
        self._zero_slot(slot)
        self._head = (self._head + 1) % self.capacity
        self._count -= 1
        return chunk

    # ------------------------------------------------------------------
    # Cleanup
    # ------------------------------------------------------------------
    def clear(self) -> None:
        """Clear occupancy and scrub stored samples; stats are retained."""
        if self._samples is None:
            self._head = 0
            self._count = 0
            self._template = None
            return
        self._samples[:, :, :] = 0.0
        self._sequences[:] = -1
        self._first_sample_indexes[:] = -1
        self._sample_counts[:] = 0
        self._signal_timestamps[:] = ""
        self._received_timestamps[:] = ""
        self._quality_flags[:] = ""
        self._head = 0
        self._count = 0
        self._template = None

    def release(self) -> None:
        """Clear and release all NumPy buffer references (idempotent)."""
        if self.released and self._samples is None:
            self._count = 0
            self._head = 0
            return
        self.clear()
        self._samples = None  # type: ignore[assignment]
        self._sequences = None  # type: ignore[assignment]
        self._first_sample_indexes = None  # type: ignore[assignment]
        self._sample_counts = None  # type: ignore[assignment]
        self._signal_timestamps = None  # type: ignore[assignment]
        self._received_timestamps = None  # type: ignore[assignment]
        self._quality_flags = None  # type: ignore[assignment]
        self.released = True
