from __future__ import annotations

import numpy as np
import pytest

from backend.preprocessing_contract import (
    default_contract,
    design_causal_sos,
    filter_full_stream_causal,
    validate_contract,
)
from backend.streaming.dsp import RealtimeCausalPipeline
from backend.streaming.errors import StreamError
from backend.streaming.markers import (
    MockLSLClock,
    align_markers_to_samples,
    correct_remote_timestamps,
)
from backend.streaming.protocol import PacketError, decode_binary_packet, encode_binary_packet


def _causal_contract(n_times: int = 640, reference: str = "none"):
    contract = default_contract(channel_names=["E1", "E2", "E3", "E4"], sampling_rate_hz=160.0)
    contract["reference"] = {"type": reference, "channels": []}
    contract["filters"] = [
        {
            "kind": "bandpass",
            "family": "iir",
            "phase": "causal",
            "low_hz": 1.0,
            "high_hz": 40.0,
            "order": 4,
        }
    ]
    contract["epoch"] = {
        "tmin_sec": 0.0,
        "tmax_sec": n_times / 160.0,
        "n_times": n_times,
        "endpoint_inclusive": False,
        "stride_sec": 0.0,
        "baseline": None,
    }
    contract["model_input"]["shape"] = [1, 1, 4, n_times]
    contract["pipeline_steps"] = [
        {"id": "step-filter", "op": "filter", "op_version": "1"},
        {"id": "step-epoch", "op": "epoch", "op_version": "1"},
        {"id": "step-normalization", "op": "normalization", "op_version": "1"},
    ]
    return validate_contract(contract)


def test_realtime_causal_pipeline_matches_full_stream_and_emits_model_windows():
    contract = _causal_contract(n_times=160)
    rng = np.random.default_rng(21)
    data = rng.normal(0.0, 50.0, size=(4, 600))
    sos = design_causal_sos(160.0, low_hz=1.0, high_hz=40.0, order=4)
    expected = filter_full_stream_causal(sos, data)

    pipeline = RealtimeCausalPipeline(contract)
    outputs = []
    windows = []
    for start in range(0, data.shape[1], 70):
        result = pipeline.process_chunk(data[:, start : start + 70], timestamp=start / 160.0)
        outputs.append(result["data"])
        if result["model_input"] is not None:
            windows.append(result["model_input"])
    actual = np.concatenate(outputs, axis=1)
    np.testing.assert_allclose(actual, expected, rtol=0.0, atol=1e-8)
    assert windows
    assert windows[-1].shape == (1, 1, 4, 160)
    np.testing.assert_allclose(windows[-1][0, 0], actual[:, -160:], rtol=0.0, atol=1e-12)

    with pytest.raises(StreamError) as exc:
        pipeline.process_chunk(np.zeros((3, 10)))
    assert exc.value.code == "INVALID_SIGNAL_SHAPE"


def test_realtime_pipeline_gap_reset_and_reference_normalization():
    contract = _causal_contract(n_times=80, reference="average_reference")
    stats = {"channel_means": [0.0, 0.0, 0.0, 0.0], "channel_stds": [10.0, 10.0, 10.0, 10.0]}
    changed = dict(contract)
    changed["normalization"] = {
        "profile": "frozen_train_zscore",
        "fit_scope": "train_only",
        "stats_sha256": "a" * 64,
    }
    changed = validate_contract(changed)
    pipeline = RealtimeCausalPipeline(changed, normalization_stats=stats)
    first = pipeline.process_chunk(np.ones((4, 40)) * 5.0, timestamp=0.0)
    assert first["reset_for_gap"] is False
    # Average reference removes common mode; frozen stats then scale.
    np.testing.assert_allclose(first["data"].mean(axis=0), 0.0, atol=1e-12)
    second = pipeline.process_chunk(np.ones((4, 40)) * 5.0, timestamp=2.0)
    assert second["reset_for_gap"] is True
    assert pipeline.reset_count == 1
    assert second["window"] is None  # ring was cleared on gap
    with pytest.raises(StreamError) as exc:
        RealtimeCausalPipeline(changed, normalization_stats=None)
    assert exc.value.code == "STATS_REQUIRED"


def test_streaming_app_dsp_session_and_binary_chunk_endpoint():
    from fastapi.testclient import TestClient

    from backend.streaming.app import create_stream_app

    app = create_stream_app(token="stream-secret-token-123456", enable_ticker=False)
    client = TestClient(app)
    headers = {"Authorization": "Bearer stream-secret-token-123456"}
    contract = _causal_contract(n_times=160)
    assert client.post("/api/v1/eeg/stream/dsp/sessions", json={"contract": contract}).status_code == 401
    created = client.post("/api/v1/eeg/stream/dsp/sessions", headers=headers, json={"contract": contract})
    assert created.status_code == 201, created.text
    session_id = created.json()["dsp_session_id"]
    rng = np.random.default_rng(99)
    data = rng.normal(0.0, 20.0, size=(4, 320))
    for start in range(0, 320, 80):
        response = client.post(
            f"/api/v1/eeg/stream/dsp/sessions/{session_id}/chunks",
            headers=headers,
            json={"samples": data[:, start : start + 80].tolist(), "timestamp": start / 160.0, "probs": [0.4, 0.6]},
        )
        assert response.status_code == 200, response.text
        assert response.headers["content-type"].startswith("application/octet-stream")
        packet = decode_binary_packet(response.content)
        assert packet["num_channels"] == 4
        assert packet["num_classes"] == 2
        np.testing.assert_allclose(packet["probs"], [0.4, 0.6], atol=1e-6)
    assert response.headers["X-DSP-Ready"] == "1"
    assert response.headers["X-DSP-Total-Samples"] == "320"
    packet_last = decode_binary_packet(response.content)
    assert packet_last["n_samples"] == 160

    deleted = client.delete(f"/api/v1/eeg/stream/dsp/sessions/{session_id}", headers=headers)
    assert deleted.status_code == 200
    missing = client.post(
        f"/api/v1/eeg/stream/dsp/sessions/{session_id}/chunks",
        headers=headers,
        json={"samples": data[:, :10].tolist(), "timestamp": 0.0},
    )
    assert missing.status_code == 404


def test_binary_packet_roundtrip_and_validation():
    probs = np.array([0.35, 0.65], dtype=np.float32)
    wave = np.arange(4 * 8, dtype=np.float32).reshape(4, 8) / 10.0
    payload = encode_binary_packet(timestamp=1700000000.5, ready=True, probs=probs, wave=wave)
    decoded = decode_binary_packet(payload)
    assert decoded["timestamp"] == 1700000000.5
    assert decoded["ready"] is True
    assert decoded["num_channels"] == 4
    assert decoded["n_samples"] == 8
    assert decoded["num_classes"] == 2
    np.testing.assert_allclose(decoded["probs"], probs)
    np.testing.assert_allclose(decoded["wave"], wave)

    with pytest.raises(PacketError) as exc:
        encode_binary_packet(timestamp=1.0, ready=True, probs=[0.5], wave=np.zeros((4, 0)))
    assert exc.value.code == "INVALID_WAVE"
    with pytest.raises(PacketError) as exc:
        decode_binary_packet(payload[:-1])
    assert exc.value.code == "PACKET_LENGTH_MISMATCH"
    with pytest.raises(PacketError) as exc:
        decode_binary_packet(b"short")
    assert exc.value.code == "PACKET_TOO_SHORT"


def test_clock_correction_and_marker_alignment_late_multi_events():
    clock = MockLSLClock(offset_sec=12.5)
    assert clock.remote_to_local(112.5) == 100.0
    assert clock.local_to_remote(100.0) == 112.5
    assert correct_remote_timestamps([112.5, 113.5], time_correction_sec=12.5) == [100.0, 101.0]

    sample_ts = np.arange(10) * 0.01
    markers = [
        {"timestamp": sample_ts[3] + 0.002, "event_id": 1, "label": "T1"},
        {"timestamp": sample_ts[3] + 0.003, "event_id": 2, "label": "T2"},
        {"timestamp": sample_ts[-1] + 0.5, "event_id": 1, "label": "T1"},
    ]
    result = align_markers_to_samples(sample_ts, markers, policy="pending_next_flush")
    assert result["marker_array"][3] == 1
    assert len(result["events"]) == 2
    assert result["collision_count"] == 1
    assert result["unmatched_marker_count"] == 1
    assert len(result["pending_markers"]) == 1

    late = [{"timestamp": sample_ts[0] - 0.5, "event_id": 1, "label": "T1"}]
    tabled = align_markers_to_samples(sample_ts, late, policy="late_event_table")
    assert tabled["late_marker_count"] == 1
    assert len(tabled["late_events"]) == 1
    assert tabled["events"] == []
    with pytest.raises(StreamError) as exc:
        align_markers_to_samples(sample_ts, late, policy="reject_with_error")
    assert exc.value.code == "LATE_MARKER"

    # Pending markers from a prior flush are carried into the next call.
    next_ts = np.arange(10) * 0.01 + 0.5
    carry = align_markers_to_samples(
        next_ts,
        [{"timestamp": next_ts[2] + 0.001, "event_id": 1, "label": "T1"}],
        pending_markers=result["pending_markers"],
        policy="pending_next_flush",
    )
    assert carry["events"]
    assert carry["pending_markers"] == []
