"""Materialize evaluation-only input directories (test split only)."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..canonical import sha256_file
from .errors import EvaluationError


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def materialize_evaluation_input(
    *,
    snapshot: Mapping[str, Any],
    label_spec: Mapping[str, Any],
    preprocessing_spec: Mapping[str, Any],
    source_data_root: Path | str,
    output_dir: Path | str,
    evaluation_manifest: Mapping[str, Any] | None = None,
    template_approval: Mapping[str, Any] | None = None,
    baseline_reference: Mapping[str, Any] | None = None,
    selected_subjects: Sequence[str] | None = None,
    split: str = "test",
) -> dict[str, Any]:
    """Copy only the selected split files and specs into ``output_dir``.

    The output never contains train/validation files, source paths pointing
    into governance storage, or the original Library path. By default the
    selected subjects are the snapshot ``test`` split.
    """
    source_root = Path(source_data_root).resolve()
    out = Path(output_dir)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)
    if selected_subjects is None:
        selected_subjects = snapshot["split_manifest"][split]
    allowed = set(str(item) for item in selected_subjects)
    test_subjects = set(str(item) for item in snapshot["split_manifest"][split])
    if not allowed or not allowed.issubset(test_subjects):
        raise EvaluationError("EVALUATION_INPUT_INVALID", f"選取 subject 必須屬於 snapshot {split} split")
    file_records: list[dict[str, Any]] = []
    for item in sorted(snapshot["file_manifest"], key=lambda row: row["path"]):
        if item["subject_id"] not in allowed:
            continue
        source_path = source_root / item["source_path"]
        if not source_path.is_file():
            raise EvaluationError("EVALUATION_INPUT_INVALID", f"找不到 snapshot 來源檔案：{item['path']}")
        actual_sha = sha256_file(source_path)
        if actual_sha != item["sha256"] or source_path.stat().st_size != int(item["size_bytes"]):
            raise EvaluationError("SNAPSHOT_FILE_HASH_MISMATCH", f"snapshot 檔案 hash/size 不符：{item['path']}")
        local_relative = Path("files") / item["path"]
        destination = out / local_relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source_path, destination)
        os.chmod(destination, 0o444)
        file_records.append(
            {
                "path": item["path"],
                "materialized_path": str(local_relative),
                "subject_id": item["subject_id"],
                "size_bytes": int(item["size_bytes"]),
                "sha256": item["sha256"],
            }
        )
    if not file_records:
        raise EvaluationError("EVALUATION_NO_EPOCHS", f"snapshot {split} split 沒有可評鑑檔案")
    payload: dict[str, Any] = {
        "schema_version": 1,
        "dataset_snapshot_id": snapshot["snapshot_id"],
        "test_split_hash": None,
        "selected_subjects": sorted(allowed),
        "files": file_records,
        "label_spec": label_spec,
        "preprocessing_spec": preprocessing_spec,
        "evaluation_manifest": evaluation_manifest,
        "template_approval": template_approval,
        "baseline_reference": baseline_reference,
    }
    if evaluation_manifest is not None:
        payload["test_split_hash"] = evaluation_manifest.get("test_split_hash")
    _write_json(out / "evaluation_input.json", payload)
    os.chmod(out / "evaluation_input.json", 0o444)
    return payload


def load_evaluation_input(input_dir: Path | str) -> dict[str, Any]:
    root = Path(input_dir)
    payload_path = root / "evaluation_input.json"
    if not payload_path.is_file():
        raise EvaluationError("EVALUATION_INPUT_INVALID", "找不到 evaluation_input.json")
    payload = json.loads(payload_path.read_text(encoding="utf-8"))
    files: list[dict[str, Any]] = []
    for record in payload.get("files", []):
        relative = record.get("materialized_path")
        if not isinstance(relative, str) or ".." in Path(relative).parts or Path(relative).is_absolute():
            raise EvaluationError("UNSAFE_PATH", "evaluation input 檔案路徑不安全")
        absolute = (root / relative).resolve()
        try:
            absolute.relative_to(root.resolve())
        except ValueError as exc:
            raise EvaluationError("UNSAFE_PATH", "evaluation input 檔案路徑越界") from exc
        if not absolute.is_file():
            raise EvaluationError("EVALUATION_INPUT_INVALID", f"缺少 evaluation input 檔案：{record.get('path')}")
        if sha256_file(absolute) != record.get("sha256"):
            raise EvaluationError("ARTIFACT_HASH_MISMATCH", f"evaluation input 檔案 hash 不符：{record.get('path')}")
        files.append({**record, "absolute_path": str(absolute)})
    payload["files"] = files
    # Clear evaluation_manifest/template_approval if not present.
    payload.setdefault("evaluation_manifest", None)
    payload.setdefault("template_approval", None)
    payload.setdefault("baseline_reference", None)
    return payload


__all__ = ["load_evaluation_input", "materialize_evaluation_input"]
