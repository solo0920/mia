from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from eeg_demo.models import load_model_bundle  # noqa: E402
from eeg_demo.pipeline import analyze_edf, clear_bundle_cache  # noqa: E402
from eeg_demo.server import create_app  # noqa: E402
from eeg_demo.tests.helpers import wait_for_empty_uploads, wait_for_job  # noqa: E402,F401

SAMPLE_PATH = ROOT / "eeg_demo" / "samples" / "S030R04.edf"
ARTIFACTS_DIR = ROOT / "eeg_demo" / "artifacts"


@pytest.fixture(scope="session")
def sample_path() -> Path:
    assert SAMPLE_PATH.is_file()
    return SAMPLE_PATH


@pytest.fixture(scope="session")
def bundle():
    clear_bundle_cache()
    return load_model_bundle(ARTIFACTS_DIR)


@pytest.fixture(scope="session")
def sample_result(sample_path: Path, bundle):
    return analyze_edf(sample_path, ica_mode="flagged", job_id="pytest-sample", bundle=bundle)


@pytest.fixture(scope="session")
def no_ica_result(sample_path: Path, bundle):
    return analyze_edf(sample_path, ica_mode="none", job_id="pytest-none", bundle=bundle)


@pytest.fixture
def app(tmp_path: Path):
    return create_app(data_root=tmp_path)


@pytest.fixture
def client(app):
    with TestClient(app) as test_client:
        yield test_client
