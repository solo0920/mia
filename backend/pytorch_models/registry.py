"""PyTorch model workbench registry.

A backend model lives in ``<models-root>/<model-id>/`` and contains:

* ``model.json``   — manifest describing the model and source file.
* ``model.py``     — PyTorch source (or ``source`` in the manifest).
* ``records.json`` — production/training records for the model.

The same contract is read by the Electron app's ``PyTorchService`` so backend
developers can add, validate and document PyTorch models without touching the
renderer.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
SUPPORTED_FRAMEWORKS = {"pytorch", "torch"}
RECORD_STATUSES = {"draft", "training", "completed", "evaluated", "failed"}
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_SOURCE_BYTES = 2 * 1024 * 1024
MAX_RECORDS_BYTES = 2 * 1024 * 1024
SOURCE_LANGUAGES = {
    ".py": "python",
    ".json": "json",
    ".jsonc": "json",
    ".md": "markdown",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
}


class PyTorchModelError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def to_dict(self) -> dict[str, Any]:
        return {"ok": False, "code": self.code, "message": self.message}


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _clean_str(value: Any, default: str | None = None) -> str | None:
    if isinstance(value, str):
        trimmed = value.strip()
        if trimmed:
            return trimmed
    return default


def _get(mapping: dict[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return default


def _safe_segment(value: str) -> bool:
    return bool(MODEL_ID_RE.match(value)) and value not in (".", "..")


def _read_json(path: Path, *, code: str, max_bytes: int) -> Any:
    try:
        stat = path.stat()
    except OSError as exc:
        raise PyTorchModelError(code, f"無法讀取檔案：{path.name}") from exc
    if stat.st_size > max_bytes:
        raise PyTorchModelError(code, f"檔案過大（上限 {max_bytes} bytes）：{path.name}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise PyTorchModelError(code, f"JSON 格式無效：{path.name}") from exc


def resolve_models_root(
    workspace_root: Path | str | None = None,
    models_root: Path | str | None = None,
) -> Path:
    """Resolve the PyTorch models directory.

    Order: explicit ``models_root`` → ``MIA_PYTORCH_MODELS_ROOT`` →
    ``<workspace_root>/models`` if it exists → project ``models/`` directory →
    ``<workspace_root>/models``.
    """
    if models_root:
        return Path(models_root).expanduser().resolve()
    configured = os.environ.get("MIA_PYTORCH_MODELS_ROOT", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    if workspace_root:
        root = Path(workspace_root).expanduser().resolve()
        candidate = root / "models"
        if candidate.is_dir():
            return candidate
    project_root = Path(__file__).resolve().parents[2]
    project_models = project_root / "models"
    if project_models.is_dir():
        return project_models
    if workspace_root:
        return (Path(workspace_root).expanduser().resolve() / "models").resolve()
    return (project_root / "models").resolve()


def _normalize_io(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    result: list[dict[str, Any]] = []
    for index, item in enumerate(raw):
        if isinstance(item, str):
            result.append({"name": item, "shape": ""})
            continue
        if not isinstance(item, dict):
            continue
        shape = _get(item, "shape", "dims", default="")
        if isinstance(shape, list):
            shape_text = "[" + ", ".join(str(part) for part in shape) + "]"
        elif shape is None:
            shape_text = ""
        else:
            shape_text = str(shape)
        entry: dict[str, Any] = {
            "name": _clean_str(_get(item, "name", "label"), f"input-{index + 1}") or f"input-{index + 1}",
            "shape": shape_text,
        }
        dtype = _clean_str(_get(item, "dtype", "type"))
        if dtype:
            entry["dtype"] = dtype
        description = _clean_str(_get(item, "description", "desc"))
        if description:
            entry["description"] = description
        result.append(entry)
    return result


def _normalize_scalar(value: Any) -> str | int | float | bool | None:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, (list, tuple)):
        return ", ".join(str(part) for part in value)
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    return str(value)


def _normalize_metrics(raw: Any) -> list[dict[str, Any]]:
    metrics: list[dict[str, Any]] = []
    if isinstance(raw, dict):
        for key, value in raw.items():
            if isinstance(value, (int, float, str)) and not isinstance(value, bool):
                metrics.append({"name": str(key), "value": value})
        return metrics
    if not isinstance(raw, list):
        return []
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = _clean_str(_get(item, "name", "key", "id"))
        value = _get(item, "value", "score")
        if not name or not isinstance(value, (int, float, str)) or isinstance(value, bool):
            continue
        metric: dict[str, Any] = {"name": name, "value": value}
        label = _clean_str(item.get("label"))
        if label:
            metric["label"] = label
        split = _clean_str(item.get("split"))
        if split:
            metric["split"] = split
        if isinstance(item.get("higherIsBetter"), bool):
            metric["higherIsBetter"] = item["higherIsBetter"]
        elif isinstance(item.get("higher_is_better"), bool):
            metric["higherIsBetter"] = item["higher_is_better"]
        metrics.append(metric)
    return metrics


def _normalize_environment(raw: Any) -> dict[str, str | int | float | bool | None]:
    if not isinstance(raw, dict):
        return {}
    result: dict[str, str | int | float | bool | None] = {}
    for key, value in raw.items():
        result[str(key)] = _normalize_scalar(value)
    return result


def _normalize_artifacts(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    artifacts: list[dict[str, Any]] = []
    for item in raw:
        if isinstance(item, str):
            artifacts.append({"name": item})
            continue
        if not isinstance(item, dict):
            continue
        name = _clean_str(_get(item, "name", "path", "file"))
        if not name:
            continue
        artifact: dict[str, Any] = {"name": name}
        path_value = _clean_str(item.get("path"))
        if path_value:
            artifact["path"] = path_value
        sha = _clean_str(_get(item, "sha256", "sha"))
        if sha:
            artifact["sha256"] = sha.lower()
        size = _get(item, "sizeBytes", "size_bytes", "size")
        if isinstance(size, (int, float)) and not isinstance(size, bool) and size >= 0:
            artifact["sizeBytes"] = int(size)
        artifacts.append(artifact)
    return artifacts


def _normalize_record(raw: Any, index: int, model_version: str, warnings: list[str]) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    record_id = _clean_str(_get(raw, "id", "recordId", "record_id"), f"record-{index + 1}") or f"record-{index + 1}"
    if not _safe_segment(record_id):
        warnings.append(f"記錄 id 不安全，已略過：{record_id}")
        return None
    status_raw = _clean_str(raw.get("status"), "completed") or "completed"
    status = status_raw.lower()
    if status not in RECORD_STATUSES:
        warnings.append(f"記錄 {record_id} 狀態無效（{status_raw}），以 draft 表示")
        status = "draft"
    created = _clean_str(_get(raw, "createdAt", "created_at", "timestamp", "finishedAt", "finished_at"), "")
    started = _clean_str(_get(raw, "startedAt", "started_at"))
    finished = _clean_str(_get(raw, "finishedAt", "finished_at"))
    seed = _get(raw, "seed")
    if not isinstance(seed, int) or isinstance(seed, bool):
        seed = None
    tags_raw = raw.get("tags")
    tags = [str(tag).strip() for tag in tags_raw if str(tag).strip()] if isinstance(tags_raw, list) else []
    return {
        "id": record_id,
        "title": _clean_str(_get(raw, "title", "name"), record_id) or record_id,
        "version": _clean_str(raw.get("version"), model_version) or model_version,
        "status": status,
        "createdAt": created or started or finished or "",
        "startedAt": started,
        "finishedAt": finished,
        "dataset": _clean_str(_get(raw, "dataset", "datasetId", "dataset_id")),
        "seed": seed,
        "notes": _clean_str(_get(raw, "notes", "note", "description")),
        "tags": tags,
        "metrics": _normalize_metrics(raw.get("metrics")),
        "environment": _normalize_environment(_get(raw, "environment", "env")),
        "artifacts": _normalize_artifacts(raw.get("artifacts")),
    }


def _safe_source_path(
    raw_source: str,
    model_dir: Path,
    workspace_root: Path,
) -> Path:
    if raw_source.startswith("/") or raw_source.startswith("\\") or re.match(r"^[A-Za-z]:[\\/]", raw_source):
        raise PyTorchModelError("UNSAFE_SOURCE_PATH", f"模型來源不可為絕對路徑：{raw_source}")
    workspace_resolved = workspace_root.resolve()
    candidates = [(workspace_resolved / raw_source).resolve(), (model_dir / raw_source).resolve()]
    for candidate in candidates:
        try:
            candidate.relative_to(workspace_resolved)
        except ValueError:
            continue
        if candidate.is_file():
            return candidate
    # Prefer reporting the workspace-relative file missing path.
    primary = candidates[0]
    try:
        primary.relative_to(workspace_resolved)
    except ValueError as exc:
        raise PyTorchModelError("UNSAFE_SOURCE_PATH", f"模型來源超出工作區：{raw_source}") from exc
    raise PyTorchModelError("SOURCE_NOT_FOUND", f"找不到模型原始碼：{raw_source}")


def _display_path(path: Path, workspace_root: Path, models_root: Path) -> str:
    workspace_resolved = workspace_root.resolve()
    try:
        return path.resolve().relative_to(workspace_resolved).as_posix()
    except ValueError:
        try:
            return path.resolve().relative_to(models_root.resolve()).as_posix()
        except ValueError:
            return path.name


def load_model(
    model_dir: Path,
    *,
    workspace_root: Path,
    models_root: Path,
) -> tuple[dict[str, Any], Path]:
    """Load and validate one model directory. Returns (summary, source_path)."""
    manifest_path = model_dir / "model.json"
    raw = _read_json(
        manifest_path,
        code="MANIFEST_INVALID",
        max_bytes=MAX_MANIFEST_BYTES,
    )
    if not isinstance(raw, dict):
        raise PyTorchModelError("MANIFEST_INVALID", "model.json 必須是 JSON 物件")
    schema_version = _get(raw, "schemaVersion", "schema_version", default=SCHEMA_VERSION)
    if schema_version != SCHEMA_VERSION:
        raise PyTorchModelError("MANIFEST_INVALID", f"不支援的 model.json schemaVersion：{schema_version}")
    warnings: list[str] = []
    model_id = _clean_str(raw.get("id"), model_dir.name) or model_dir.name
    if not _safe_segment(model_id):
        raise PyTorchModelError("MANIFEST_INVALID", f"不合法的模型 id：{model_id}")
    if model_id != model_dir.name:
        warnings.append(f"model.json 的 id（{model_id}）與資料夾名稱（{model_dir.name}）不同")
    framework = (_clean_str(raw.get("framework"), "pytorch") or "pytorch").lower()
    if framework not in SUPPORTED_FRAMEWORKS:
        raise PyTorchModelError("MANIFEST_INVALID", f"framework 必須是 pytorch（目前為 {framework}）")
    name = _clean_str(_get(raw, "name", "displayName", "display_name"), model_id) or model_id
    version = _clean_str(raw.get("version"), "0.1.0") or "0.1.0"
    source_raw = _clean_str(_get(raw, "source", "sourceFile", "source_file", "entryFile", "entry_file"), "model.py") or "model.py"
    source_path = _safe_source_path(source_raw, model_dir, workspace_root)
    source_rel = _display_path(source_path, workspace_root, models_root)
    language = (_clean_str(raw.get("language"), "") or SOURCE_LANGUAGES.get(source_path.suffix.lower(), "text")).lower()
    architecture_raw = _get(raw, "architecture", "params", "config")
    architecture: dict[str, str | int | float | bool | None] = {}
    if isinstance(architecture_raw, dict):
        for key, value in architecture_raw.items():
            architecture[str(key)] = _normalize_scalar(value)
    parameter_count = _get(raw, "parameterCount", "parameter_count")
    if not isinstance(parameter_count, int) or isinstance(parameter_count, bool) or parameter_count < 0:
        parameter_count = None
    tags_raw = raw.get("tags")
    tags = [str(tag).strip() for tag in tags_raw if str(tag).strip()] if isinstance(tags_raw, list) else []

    raw_records: list[Any] = []
    records_file = _get(raw, "recordsFile", "records_file")
    if isinstance(records_file, str) and records_file.strip():
        records_path = (model_dir / records_file.strip()).resolve()
        try:
            records_path.relative_to(model_dir.resolve())
        except ValueError as exc:
            raise PyTorchModelError("UNSAFE_RECORDS_PATH", "recordsFile 不可超出模型目錄") from exc
        if records_path.is_file():
            records_payload = _read_json(
                records_path,
                code="RECORDS_INVALID",
                max_bytes=MAX_RECORDS_BYTES,
            )
            if isinstance(records_payload, list):
                raw_records.extend(records_payload)
            elif isinstance(records_payload, dict) and isinstance(records_payload.get("records"), list):
                raw_records.extend(records_payload["records"])
            else:
                warnings.append(f"recordsFile 格式無效：{records_file}")
        else:
            warnings.append(f"找不到 recordsFile：{records_file}")
    elif (model_dir / "records.json").is_file():
        records_payload = _read_json(
            model_dir / "records.json",
            code="RECORDS_INVALID",
            max_bytes=MAX_RECORDS_BYTES,
        )
        if isinstance(records_payload, dict) and isinstance(records_payload.get("records"), list):
            raw_records.extend(records_payload["records"])
        elif isinstance(records_payload, list):
            raw_records.extend(records_payload)
        else:
            warnings.append("records.json 格式無效")
    if isinstance(raw.get("records"), list):
        raw_records.extend(raw["records"])

    records: list[dict[str, Any]] = []
    seen_record_ids: set[str] = set()
    for index, item in enumerate(raw_records):
        record = _normalize_record(item, index, version, warnings)
        if record is None or record["id"] in seen_record_ids:
            continue
        seen_record_ids.add(record["id"])
        records.append(record)
    records.sort(key=lambda record: record.get("createdAt") or "", reverse=True)
    latest_record_id = records[0]["id"] if records else None
    updated_at = (
        _clean_str(_get(raw, "updatedAt", "updated_at"))
        or (records[0].get("finishedAt") or records[0].get("createdAt") if records else None)
        or None
    )
    summary: dict[str, Any] = {
        "id": model_id,
        "name": name,
        "version": version,
        "framework": "pytorch",
        "task": _clean_str(_get(raw, "task", "category")),
        "summary": _clean_str(_get(raw, "summary", "description"), "") or "",
        "description": _clean_str(raw.get("description")),
        "entryClass": _clean_str(_get(raw, "entryClass", "entry_class", "className", "class_name")),
        "sourcePath": source_rel,
        "sourceName": source_path.name,
        "language": language,
        "tags": tags,
        "parameterCount": parameter_count,
        "inputs": _normalize_io(raw.get("inputs")),
        "outputs": _normalize_io(raw.get("outputs")),
        "architecture": architecture,
        "metrics": _normalize_metrics(raw.get("metrics")),
        "records": records,
        "latestRecordId": latest_record_id,
        "updatedAt": updated_at,
        "warnings": warnings,
    }
    return summary, source_path


def _resolve_workspace(workspace_root: Path | str | None, models_root: Path) -> Path:
    if workspace_root:
        return Path(workspace_root).expanduser().resolve()
    if models_root.name == "models":
        return models_root.parent
    return models_root.parent


def overview(
    workspace_root: Path | str | None = None,
    models_root: Path | str | None = None,
) -> dict[str, Any]:
    root = resolve_models_root(workspace_root, models_root)
    workspace = _resolve_workspace(workspace_root, root)
    generated_at = _now()
    warnings: list[str] = []
    models: list[dict[str, Any]] = []
    if not root.is_dir():
        warnings.append(f"找不到模型目錄：{root}")
        return {"modelsRoot": str(root), "models": models, "generatedAt": generated_at, "warnings": warnings}
    try:
        entries = sorted(root.iterdir(), key=lambda item: item.name)
    except OSError:
        warnings.append(f"無法讀取模型目錄：{root}")
        return {"modelsRoot": str(root), "models": models, "generatedAt": generated_at, "warnings": warnings}
    seen_ids: set[str] = set()
    for entry in entries:
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        if not (entry / "model.json").is_file():
            continue
        try:
            model, _source_path = load_model(entry, workspace_root=workspace, models_root=root)
        except PyTorchModelError as exc:
            warnings.append(f"{entry.name}: {exc.message}")
            continue
        if model["id"] in seen_ids:
            warnings.append(f"{entry.name}: 重複的模型 id {model['id']}")
            continue
        seen_ids.add(model["id"])
        for warning in model.get("warnings", []):
            warnings.append(f"{model['id']}: {warning}")
        models.append(model)
    return {
        "modelsRoot": str(root),
        "models": models,
        "generatedAt": generated_at,
        "warnings": warnings,
    }


def get_model(
    model_id: str,
    workspace_root: Path | str | None = None,
    models_root: Path | str | None = None,
) -> dict[str, Any] | None:
    if not _safe_segment(model_id):
        raise PyTorchModelError("INVALID_MODEL_ID", f"不合法的模型 id：{model_id}")
    root = resolve_models_root(workspace_root, models_root)
    workspace = _resolve_workspace(workspace_root, root)
    model_dir = root / model_id
    if not (model_dir / "model.json").is_file():
        return None
    model, _ = load_model(model_dir, workspace_root=workspace, models_root=root)
    return model


def get_source(
    model_id: str,
    workspace_root: Path | str | None = None,
    models_root: Path | str | None = None,
) -> dict[str, Any]:
    if not _safe_segment(model_id):
        raise PyTorchModelError("INVALID_MODEL_ID", f"不合法的模型 id：{model_id}")
    root = resolve_models_root(workspace_root, models_root)
    workspace = _resolve_workspace(workspace_root, root)
    model_dir = root / model_id
    if not (model_dir / "model.json").is_file():
        raise PyTorchModelError("MODEL_NOT_FOUND", f"找不到模型：{model_id}")
    model, source_path = load_model(model_dir, workspace_root=workspace, models_root=root)
    try:
        stat = source_path.stat()
    except OSError as exc:
        raise PyTorchModelError("SOURCE_NOT_FOUND", f"找不到模型原始碼：{model['sourcePath']}") from exc
    if stat.st_size > MAX_SOURCE_BYTES:
        raise PyTorchModelError("SOURCE_TOO_LARGE", f"模型原始碼超過 {MAX_SOURCE_BYTES} bytes 上限")
    data = source_path.read_bytes()
    try:
        content = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PyTorchModelError("SOURCE_NOT_UTF8", "模型原始碼必須是 UTF-8 文字") from exc
    return {
        "modelId": model["id"],
        "path": model["sourcePath"],
        "name": source_path.name,
        "language": model["language"],
        "content": content,
        "lineCount": content.count("\n") + (0 if content.endswith("\n") and content else 1) if content else 0,
        "sizeBytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "truncated": False,
    }


def _pascal_case(value: str) -> str:
    parts = [part for part in re.split(r"[^A-Za-z0-9]+", value) if part]
    if not parts:
        return "Model"
    return "".join(part[:1].upper() + part[1:] for part in parts)


def scaffold_model(
    models_root: Path | str,
    model_id: str,
    *,
    name: str | None = None,
    version: str = "0.1.0",
    task: str | None = None,
    summary: str | None = None,
    entry_class: str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Create a ready-to-develop PyTorch model folder under ``models_root``."""
    if not _safe_segment(model_id):
        raise PyTorchModelError("INVALID_MODEL_ID", f"不合法的模型 id：{model_id}")
    root = Path(models_root).expanduser().resolve()
    model_dir = root / model_id
    manifest_path = model_dir / "model.json"
    if manifest_path.exists() and not force:
        raise PyTorchModelError("MODEL_ALREADY_EXISTS", f"模型已存在：{model_id}（使用 --force 覆寫）")
    model_dir.mkdir(parents=True, exist_ok=True)
    class_name = entry_class or _pascal_case(model_id)
    display_name = name or model_id
    summary_text = summary or f"{display_name} PyTorch 模型；待補充模型概要與製作記錄。"
    now = _now()
    source = f'''"""PyTorch model for {display_name}."""

from __future__ import annotations

import torch
import torch.nn as nn


class {class_name}(nn.Module):
    """{summary_text}"""

    def __init__(self, *, in_features: int = 64, num_classes: int = 2) -> None:
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(in_features, 64),
            nn.ReLU(),
            nn.Linear(64, num_classes),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


def build_model(**config: object) -> {class_name}:
    return {class_name}(**config)
'''
    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "id": model_id,
        "name": display_name,
        "version": version,
        "framework": "pytorch",
        "task": task or "待定義任務",
        "summary": summary_text,
        "entryClass": class_name,
        "source": "model.py",
        "language": "python",
        "tags": [],
        "inputs": [{"name": "x", "shape": "[batch, in_features]", "dtype": "float32"}],
        "outputs": [{"name": "logits", "shape": "[batch, num_classes]", "dtype": "float32"}],
        "architecture": {"in_features": 64, "num_classes": 2},
        "recordsFile": "records.json",
    }
    records = {
        "schemaVersion": SCHEMA_VERSION,
        "records": [
            {
                "id": "scaffold-v1",
                "title": "建立模型骨架",
                "version": version,
                "status": "draft",
                "createdAt": now,
                "notes": "由 `python -m backend.pytorch_models scaffold` 產生，實作完成後請新增正式製作記錄。",
                "metrics": [],
                "environment": {},
                "artifacts": [],
            }
        ],
    }
    (model_dir / "model.py").write_text(source, encoding="utf-8")
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (model_dir / "records.json").write_text(
        json.dumps(records, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return {"ok": True, "modelDir": str(model_dir), "manifest": str(manifest_path)}


def _add_root_options(parser: argparse.ArgumentParser, *, suppress_defaults: bool = False) -> None:
    default = argparse.SUPPRESS if suppress_defaults else None
    parser.add_argument("--workspace-root", default=default)
    parser.add_argument("--models-root", default=default)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m backend.pytorch_models", description="MIA PyTorch 模型目錄工具")
    _add_root_options(parser)
    sub = parser.add_subparsers(dest="command", required=True)
    list_parser = sub.add_parser("list", help="列出模型與製作記錄")
    validate_parser = sub.add_parser("validate", help="驗證模型目錄與 manifest")
    source_parser = sub.add_parser("source", help="輸出模型原始碼")
    source_parser.add_argument("model_id")
    scaffold = sub.add_parser("scaffold", help="建立新的 PyTorch 模型骨架")
    scaffold.add_argument("model_id")
    scaffold.add_argument("--name")
    scaffold.add_argument("--version", default="0.1.0")
    scaffold.add_argument("--task")
    scaffold.add_argument("--summary")
    scaffold.add_argument("--entry-class")
    scaffold.add_argument("--force", action="store_true")
    for child in (list_parser, validate_parser, source_parser, scaffold):
        _add_root_options(child, suppress_defaults=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    workspace_root = args.workspace_root
    models_root = args.models_root
    try:
        if args.command == "list":
            data = overview(workspace_root, models_root)
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0
        if args.command == "validate":
            data = overview(workspace_root, models_root)
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0 if not data["warnings"] and data["models"] else 1
        if args.command == "source":
            data = get_source(args.model_id, workspace_root, models_root)
            print(data["content"], end="")
            return 0
        if args.command == "scaffold":
            root = resolve_models_root(workspace_root, models_root)
            result = scaffold_model(
                root,
                args.model_id,
                name=args.name,
                version=args.version,
                task=args.task,
                summary=args.summary,
                entry_class=args.entry_class,
                force=args.force,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
    except PyTorchModelError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
