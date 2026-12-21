"""Runtime storage layout, atomic writes and lockfiles."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

from .errors import GovernanceError
from .manifest import is_safe_relative_path, is_safe_segment


class StorageLayout:
    def __init__(self, data_root: Path) -> None:
        self.root = Path(data_root).resolve()

    def _segment(self, dataset_id: str, version: str) -> tuple[str, str]:
        if not is_safe_segment(dataset_id) or not is_safe_segment(version):
            raise GovernanceError("INVALID_DATASET", "無效的 dataset_id 或 version")
        return dataset_id, version

    def quarantine_dir(self, dataset_id: str, version: str) -> Path:
        dataset_id, version = self._segment(dataset_id, version)
        return self.root / "quarantine" / dataset_id / version

    def downloads_dir(self, dataset_id: str, version: str) -> Path:
        dataset_id, version = self._segment(dataset_id, version)
        return self.root / "downloads" / dataset_id / version

    def derived_dir(self, dataset_id: str, version: str) -> Path:
        dataset_id, version = self._segment(dataset_id, version)
        return self.root / "derived" / dataset_id / version

    def models_dir(self) -> Path:
        return self.root / "models"

    def raw_dir(self, dataset_id: str, version: str) -> Path:
        dataset_id, version = self._segment(dataset_id, version)
        return self.root / "raw" / dataset_id / version

    def lockfile_path(self, dataset_id: str, version: str) -> Path:
        dataset_id, version = self._segment(dataset_id, version)
        return self.root / "lockfiles" / dataset_id / f"{version}.json"

    def audit_dir(self) -> Path:
        return self.root / "audit"

    def safe_under(self, base: Path, relative_path: str) -> Path:
        if not is_safe_relative_path(relative_path):
            raise GovernanceError("INVALID_PATH", f"無效的相對路徑：{relative_path}")
        base_resolved = base.resolve()
        candidate = (base_resolved / relative_path).resolve()
        try:
            candidate.relative_to(base_resolved)
        except ValueError as exc:
            raise GovernanceError("INVALID_PATH", f"路徑超出允許目錄：{relative_path}") from exc
        return candidate

    def write_json_atomic(self, path: Path, payload: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        os.replace(tmp, path)

    def read_json(self, path: Path) -> Any:
        return json.loads(path.read_text(encoding="utf-8"))

    def move_dir_atomic(self, source: Path, target: Path) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            raise GovernanceError("ALREADY_MATERIALIZED", f"目標資料目錄已存在：{target}")
        source_resolved = source.resolve()
        try:
            os.replace(source_resolved, target)
        except OSError as exc:
            raise GovernanceError("STORAGE_MOVE_FAILED", f"無法移動資料目錄：{exc}") from exc

    def remove_dir(self, path: Path) -> None:
        if path.exists():
            shutil.rmtree(path, ignore_errors=True)
