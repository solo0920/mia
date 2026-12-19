from __future__ import annotations

import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.server import __version__
from backend.server.app import app

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "eeg"
EDF = FIXTURES / "fixture.edf"
BRAINVISION_VHDR = FIXTURES / "fixture_brainvision.vhdr"
BRAINVISION_EEG = FIXTURES / "fixture_brainvision.eeg"
BRAINVISION_VMRK = FIXTURES / "fixture_brainvision.vmrk"

client = TestClient(app)


@pytest.fixture(autouse=True)
def clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "MIA_BACKEND_API_TOKEN",
        "MIA_BACKEND_MAX_UPLOAD_MB",
        "MIA_BACKEND_DEVICE",
        "MIA_BACKEND_MAX_ANALYZE_SECONDS",
        "MIA_BACKEND_MAX_CHANNELS",
    ):
        monkeypatch.delenv(key, raising=False)


def upload_edf(token: str | None = None):
    headers = {"Authorization": f"Bearer {token}"} if token is not None else {}
    with open(EDF, "rb") as handle:
        return client.post(
            "/api/v1/eeg/analyze",
            files={"file": ("fixture.edf", handle, "application/octet-stream")},
            headers=headers,
        )


def test_health_reports_service_and_runtime_info() -> None:
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["service"] == "mia-backend"
    assert body["version"] == __version__
    assert isinstance(body["pythonVersion"], str) and body["pythonVersion"]
    assert isinstance(body["mneVersion"], str) and body["mneVersion"]
    assert isinstance(body["torchVersion"], str) and body["torchVersion"]
    assert isinstance(body["cudaAvailable"], bool)
    assert isinstance(body["deviceName"], str) and body["deviceName"]
    assert body["device"] in ("cpu", "cuda:0")
    assert "time" in body


def test_health_works_without_gpu(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("torch.cuda.is_available", lambda: False)
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["cudaAvailable"] is False
    assert body["device"] == "cpu"
    assert body["status"] == "ok"


def test_health_respects_cpu_device_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MIA_BACKEND_DEVICE", "cpu")
    body = client.get("/health").json()
    assert body["device"] == "cpu"


def test_analyze_edf_returns_torch_band_features() -> None:
    res = upload_edf()
    assert res.status_code == 200, res.text
    body = res.json()

    assert body["file"]["name"] == "fixture.edf"
    assert body["file"]["format"] == "EDF"
    assert body["file"]["sfreq"] == pytest.approx(256.0)
    assert body["file"]["nChannels"] == 4
    assert body["file"]["analyzedChannels"] == 4
    assert body["file"]["durationSec"] == pytest.approx(10.0, abs=0.01)
    assert body["file"]["analyzedSeconds"] == pytest.approx(10.0, abs=0.01)

    engine = body["engine"]
    assert engine["name"] == "torch-welch-bandpower"
    assert engine["version"] == __version__
    assert engine["device"] in ("cpu", "cuda:0")
    assert engine["torchVersion"]
    assert engine["mneVersion"]
    assert engine["pythonVersion"]
    assert isinstance(engine["cudaAvailable"], bool)
    if engine["device"] == "cuda:0":
        assert engine["cudaAvailable"] is True

    channels = {ch["name"]: ch for ch in body["channels"]}
    assert list(channels.keys()) == ["Fz", "Cz", "Pz", "Oz"]
    for channel in channels.values():
        assert set(channel["bands"].keys()) == {"delta", "theta", "alpha", "beta", "gamma"}
        assert set(channel["relativeBands"].keys()) == {"delta", "theta", "alpha", "beta", "gamma"}
        assert all(value >= 0 for value in channel["bands"].values())
        assert all(0.0 <= value <= 1.0001 for value in channel["relativeBands"].values())
        assert sum(channel["relativeBands"].values()) == pytest.approx(1.0, abs=0.01)
        assert 0.5 <= channel["dominantFrequencyHz"] <= 45.0

    # Pz carries a 10 Hz oscillation in the fixture; Fz peaks around 6 Hz.
    assert 9.0 <= channels["Pz"]["dominantFrequencyHz"] <= 11.0
    assert 5.0 <= channels["Fz"]["dominantFrequencyHz"] <= 7.0
    assert channels["Pz"]["relativeBands"]["alpha"] > 0.5
    assert channels["Pz"]["bands"]["alpha"] > 0
    assert body["elapsedMs"] >= 0


def test_analyze_respects_cpu_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MIA_BACKEND_DEVICE", "cpu")
    res = upload_edf()
    assert res.status_code == 200, res.text
    engine = res.json()["engine"]
    assert engine["device"] == "cpu"


def test_analyze_brainvision_with_companion_files() -> None:
    with (
        open(BRAINVISION_VHDR, "rb") as vhdr,
        open(BRAINVISION_EEG, "rb") as eeg,
        open(BRAINVISION_VMRK, "rb") as vmrk,
    ):
        res = client.post(
            "/api/v1/eeg/analyze",
            files=[
                ("file", ("fixture_brainvision.vhdr", vhdr.read(), "application/octet-stream")),
                ("companions", ("fixture_brainvision.eeg", eeg.read(), "application/octet-stream")),
                ("companions", ("fixture_brainvision.vmrk", vmrk.read(), "application/octet-stream")),
            ],
        )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["file"]["format"] == "BrainVision"
    assert [ch["name"] for ch in body["channels"]] == ["Fz", "Cz", "Pz", "Oz"]
    assert all(ch["dominantFrequencyHz"] > 0 for ch in body["channels"])


def test_analyze_reports_readable_errors_for_broken_files() -> None:
    broken = client.post(
        "/api/v1/eeg/analyze",
        files={"file": ("broken.edf", b"this is not a valid edf file", "application/octet-stream")},
    )
    assert broken.status_code == 422
    assert "無法讀取" in broken.json()["detail"] or "不支援" in broken.json()["detail"]

    unsupported = client.post(
        "/api/v1/eeg/analyze",
        files={"file": ("notes.txt", b"hello world", "text/plain")},
    )
    assert unsupported.status_code == 422
    assert "不支援的 EEG 檔案格式" in unsupported.json()["detail"]

    empty = client.post(
        "/api/v1/eeg/analyze",
        files={"file": ("empty.edf", b"", "application/octet-stream")},
    )
    assert empty.status_code == 422
    assert "空" in empty.json()["detail"]

    # Service stays healthy after failed analyses.
    assert client.get("/health").status_code == 200


def test_analyze_requires_file_field() -> None:
    res = client.post("/api/v1/eeg/analyze")
    assert res.status_code == 422


def test_upload_limit_returns_413(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MIA_BACKEND_MAX_UPLOAD_MB", "0.001")
    res = upload_edf()
    assert res.status_code == 413
    assert "大小上限" in res.json()["detail"]
    assert client.get("/health").status_code == 200


def test_token_required_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    secret = "super-secret-token-value"
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", secret)

    # /health stays public and never leaks the token.
    health = client.get("/health")
    assert health.status_code == 200
    assert secret not in health.text

    missing = upload_edf()
    assert missing.status_code == 401
    assert secret not in missing.text
    assert "Bearer" in missing.headers.get("www-authenticate", "")

    wrong = upload_edf("wrong-token")
    assert wrong.status_code == 401
    assert secret not in wrong.text
    assert "Token" in wrong.json()["detail"]

    good = upload_edf(secret)
    assert good.status_code == 200, good.text
    assert secret not in good.text


def test_no_token_configured_allows_requests(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "   ")
    res = upload_edf()
    assert res.status_code == 200, res.text


def test_analyze_respects_channel_and_duration_caps(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MIA_BACKEND_MAX_CHANNELS", "2")
    monkeypatch.setenv("MIA_BACKEND_MAX_ANALYZE_SECONDS", "3")
    res = upload_edf()
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["file"]["nChannels"] == 4
    assert body["file"]["analyzedChannels"] == 2
    assert [ch["name"] for ch in body["channels"]] == ["Fz", "Cz"]
    assert body["file"]["analyzedSeconds"] == pytest.approx(3.0, abs=0.05)


def test_updates_files_are_public_safe_and_never_require_token(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    updates = tmp_path / "updates"
    updates.mkdir()
    yml = b"version: 0.2.0\nfiles:\n  - url: MIA-Workstation-0.2.0-arm64-mac.zip\n"
    payload = bytes(range(256)) * 8
    (updates / "latest-mac.yml").write_bytes(yml)
    (updates / "MIA-Workstation-0.2.0-arm64-mac.zip").write_bytes(payload)
    (tmp_path / "secret.txt").write_text("TOP SECRET", encoding="utf-8")
    try:
        (updates / "escape.yml").symlink_to(tmp_path / "secret.txt")
    except OSError:
        pass
    monkeypatch.setenv("MIA_BACKEND_UPDATES_DIR", str(updates))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "update-token-secret")

    meta = client.get("/updates/latest-mac.yml")
    assert meta.status_code == 200
    assert meta.content == yml
    assert meta.headers["content-type"].startswith("text/yaml")
    assert meta.headers.get("cache-control") == "no-cache"

    asset = client.get("/updates/MIA-Workstation-0.2.0-arm64-mac.zip")
    assert asset.status_code == 200
    assert asset.content == payload
    assert asset.headers["content-type"] == "application/octet-stream"

    # API token is still enforced on the analysis API but not on /updates.
    assert client.get("/health").status_code == 200
    assert upload_edf().status_code == 401

    for name in (
        "missing.yml",
        "bad%20name",
        ".hidden",
        "..%2Fsecret.txt",
        "escape.yml",
    ):
        res = client.get(f"/updates/{name}")
        assert res.status_code == 404, name
        assert "TOP SECRET" not in res.text
