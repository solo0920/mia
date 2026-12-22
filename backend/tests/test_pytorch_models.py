from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.pytorch_models.registry import (
    PyTorchModelError,
    get_source,
    main,
    overview,
    scaffold_model,
)
from backend.server.app import app

ROOT = Path(__file__).resolve().parents[2]
client = TestClient(app)


def _write_model(
    models_root: Path,
    model_id: str,
    manifest: dict,
    files: dict[str, str] | None = None,
) -> Path:
    model_dir = models_root / model_id
    model_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "id": model_id,
        "name": model_id,
        "framework": "pytorch",
        **manifest,
    }
    (model_dir / "model.json").write_text(json.dumps(payload), encoding="utf-8")
    for name, content in (files or {}).items():
        (model_dir / name).write_text(content, encoding="utf-8")
    return model_dir


def test_repository_eegnet_catalog_and_source() -> None:
    data = overview(ROOT, ROOT / "models")
    assert data["warnings"] == []
    assert [model["id"] for model in data["models"]] == ["eegnet"]
    model = data["models"][0]
    assert model["name"] == "EEGNet"
    assert model["framework"] == "pytorch"
    assert model["sourcePath"] == "backend/training/eegnet.py"
    assert model["entryClass"] == "EEGNet"
    assert model["latestRecordId"] == "baseline-v1"
    assert [record["id"] for record in model["records"]] == ["baseline-v1", "smoke-real"]
    assert model["records"][0]["metrics"][0]["name"] == "mean_validation_accuracy"

    source = get_source("eegnet", ROOT, ROOT / "models")
    assert source["path"] == "backend/training/eegnet.py"
    assert source["language"] == "python"
    assert "class EEGNet(nn.Module)" in source["content"]
    assert len(source["sha256"]) == 64
    assert source["sizeBytes"] == len(source["content"].encode("utf-8"))
    assert source["lineCount"] == source["content"].count("\n") + (
        0 if source["content"].endswith("\n") else 1
    )


def test_overview_sorts_records_normalizes_and_warns(tmp_path: Path) -> None:
    models_root = tmp_path / "models"
    _write_model(
        models_root,
        "alpha",
        {
            "name": "Alpha Net",
            "version": "1.2.0",
            "summary": "first model",
            "inputs": ["x", {"name": "mask", "shape": [1, 64]}],
            "recordsFile": "records.json",
        },
        {
            "model.py": "import torch\n",
            "records.json": json.dumps(
                {
                    "schemaVersion": 1,
                    "records": [
                        {"id": "r1", "title": "Old", "status": "completed", "createdAt": "2026-01-01T00:00:00Z"},
                        {"id": "r2", "title": "New", "status": "evaluated", "createdAt": "2026-02-01T00:00:00Z"},
                        {"id": "r3", "title": "Weird", "status": "bogus", "createdAt": "2026-03-01T00:00:00Z"},
                    ],
                }
            ),
        },
    )
    _write_model(models_root, "broken", {"framework": "tensorflow"})
    (models_root / ".hidden").mkdir()
    (models_root / "no-manifest").mkdir()

    data = overview(tmp_path, models_root)
    assert [model["id"] for model in data["models"]] == ["alpha"]
    assert any("broken" in warning and "framework" in warning for warning in data["warnings"])
    model = data["models"][0]
    assert model["inputs"] == [
        {"name": "x", "shape": ""},
        {"name": "mask", "shape": "[1, 64]"},
    ]
    assert [record["id"] for record in model["records"]] == ["r3", "r2", "r1"]
    assert model["records"][0]["status"] == "draft"
    assert any("bogus" in warning for warning in model["warnings"])
    assert model["latestRecordId"] == "r3"


def test_unsafe_and_missing_sources_are_rejected(tmp_path: Path) -> None:
    models_root = tmp_path / "models"
    _write_model(models_root, "escape", {"source": "/etc/passwd"})
    _write_model(models_root, "missing", {"source": "missing.py"})
    data = overview(tmp_path, models_root)
    assert data["models"] == []
    assert any("絕對路徑" in warning for warning in data["warnings"])
    assert any("找不到模型原始碼" in warning for warning in data["warnings"])
    with pytest.raises(PyTorchModelError) as excinfo:
        get_source("../escape", tmp_path, models_root)
    assert excinfo.value.code == "INVALID_MODEL_ID"
    with pytest.raises(PyTorchModelError) as excinfo:
        get_source("missing", tmp_path, models_root)
    assert excinfo.value.code == "SOURCE_NOT_FOUND"


def test_scaffold_creates_valid_pytorch_model(tmp_path: Path) -> None:
    models_root = tmp_path / "models"
    result = scaffold_model(
        models_root,
        "my_model",
        name="My Model",
        version="0.3.0",
        task="EEG classification",
    )
    model_dir = Path(result["modelDir"])
    assert (model_dir / "model.json").is_file()
    assert (model_dir / "records.json").is_file()
    source = (model_dir / "model.py").read_text(encoding="utf-8")
    assert "class MyModel(nn.Module):" in source
    assert "import torch.nn as nn" in source

    data = overview(tmp_path, models_root)
    assert data["warnings"] == []
    model = data["models"][0]
    assert model["id"] == "my_model"
    assert model["name"] == "My Model"
    assert model["version"] == "0.3.0"
    assert model["task"] == "EEG classification"
    assert model["entryClass"] == "MyModel"
    assert model["records"][0]["status"] == "draft"

    with pytest.raises(PyTorchModelError) as excinfo:
        scaffold_model(models_root, "my_model")
    assert excinfo.value.code == "MODEL_ALREADY_EXISTS"
    scaffold_model(models_root, "my_model", name="Replaced", force=True)
    assert overview(tmp_path, models_root)["models"][0]["name"] == "Replaced"


def test_cli_validate_and_list(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    models_root = tmp_path / "models"
    scaffold_model(models_root, "cli_model")
    assert main(["--workspace-root", str(tmp_path), "--models-root", str(models_root), "validate"]) == 0
    capsys.readouterr()
    assert main(["list", "--workspace-root", str(tmp_path), "--models-root", str(models_root)]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["models"][0]["id"] == "cli_model"
    assert main(["source", "cli_model", "--workspace-root", str(tmp_path), "--models-root", str(models_root)]) == 0
    assert "class CliModel" in capsys.readouterr().out
    assert main(["validate", "--workspace-root", str(tmp_path), "--models-root", str(tmp_path / "missing")]) == 1


def test_fastapi_pytorch_model_endpoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    models_root = tmp_path / "models"
    scaffold_model(models_root, "api_model", name="API Model")
    monkeypatch.setenv("MIA_PYTORCH_MODELS_ROOT", str(models_root))
    monkeypatch.setenv("MIA_WORKSPACE_ROOT", str(tmp_path))
    monkeypatch.setenv("MIA_BACKEND_API_TOKEN", "secret-token")

    assert client.get("/api/v1/pytorch/models").status_code == 401
    headers = {"Authorization": "Bearer secret-token"}
    res = client.get("/api/v1/pytorch/models", headers=headers)
    assert res.status_code == 200
    body = res.json()
    assert body["modelsRoot"] == str(models_root)
    assert [model["id"] for model in body["models"]] == ["api_model"]

    detail = client.get("/api/v1/pytorch/models/api_model", headers=headers)
    assert detail.status_code == 200
    assert detail.json()["model"]["name"] == "API Model"

    source = client.get("/api/v1/pytorch/models/api_model/source", headers=headers)
    assert source.status_code == 200
    assert "class ApiModel" in source.json()["source"]["content"]

    assert client.get("/api/v1/pytorch/models/nope", headers=headers).status_code == 404
    assert client.get("/api/v1/pytorch/models/nope/source", headers=headers).status_code == 404
    assert client.get("/api/v1/pytorch/models/api_model/source").status_code == 401
    monkeypatch.delenv("MIA_BACKEND_API_TOKEN", raising=False)
    assert client.get("/api/v1/pytorch/models").status_code == 200
