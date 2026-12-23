from __future__ import annotations

import pytest

from backend.streaming.errors import StreamError
from backend.streaming.lsl_source import LslSourceAdapter, lsl_availability


class _Channels:
    def __init__(self, labels):
        self._labels = labels

    def child(self, _name):
        return self

    def child_value(self, _name):
        return self._labels.pop(0) if self._labels else None

    def next_sibling(self):
        return self if self._labels else None


class _Info:
    def __init__(self, labels, rate=256.0):
        self._labels = list(labels)
        self._rate = rate

    def nominal_srate(self):
        return self._rate

    def desc(self):
        return _Channels(self._labels)

    def channel_count(self):
        return 3


class _Inlet:
    def __init__(self, samples=None, timestamps=None):
        self._info = _Info(["Fz", "Cz", "Pz"])
        self._samples = samples if samples is not None else [[1, 3, 5], [2, 4, 6]]
        self._timestamps = timestamps if timestamps is not None else [10.0, 10.00390625]
        self.closed = False

    def info(self):
        return self._info

    def pull_chunk(self, timeout=0.0, max_samples=256):
        return self._samples[:max_samples], self._timestamps[:max_samples]

    def close_stream(self):
        self.closed = True


def test_lsl_adapter_pulls_chunks_in_channel_major_and_closes():
    inlet = _Inlet()
    adapter = LslSourceAdapter(inlet)
    assert adapter.channel_names == ["Fz", "Cz", "Pz"]
    assert adapter.sampling_rate == 256.0
    chunk = adapter.pull_chunk(max_samples=2)
    assert chunk["sample_count"] == 2
    assert chunk["channels"] == ["Fz", "Cz", "Pz"]
    assert chunk["samples"] == [[1, 2], [3, 4], [5, 6]]
    assert chunk["timestamps"] == [10.0, 10.00390625]
    adapter.close()
    assert inlet.closed is True
    with pytest.raises(StreamError) as exc:
        adapter.pull_chunk()
    assert exc.value.code == "LSL_CLOSED"


def test_lsl_adapter_validates_empty_and_mismatched_data_and_optional_dependency():
    adapter = LslSourceAdapter(_Inlet(samples=[], timestamps=[]))
    empty = adapter.pull_chunk()
    assert empty["sample_count"] == 0 and empty["samples"] == []

    bad = LslSourceAdapter(_Inlet(samples=[[1, 2], [3, 4]], timestamps=[0.0, 0.1]))
    with pytest.raises(StreamError) as exc:
        bad.pull_chunk()
    assert exc.value.code == "LSL_CHANNEL_MISMATCH"

    invalid = LslSourceAdapter(_Inlet(samples=[[1, 2, float("nan")], [2, 3, 4]], timestamps=[0.0, 0.1]))
    with pytest.raises(StreamError) as exc:
        invalid.pull_chunk()
    assert exc.value.code == "LSL_INVALID_DATA"

    avail = lsl_availability()
    if not avail["available"]:
        assert avail["code"] == "PYLSL_UNAVAILABLE"
        with pytest.raises(StreamError) as exc:
            LslSourceAdapter.open(stream_name="missing")
        assert exc.value.code == "PYLSL_UNAVAILABLE"
