"""Real EEG dataset discovery and deterministic epoch extraction.

Only datasets located below the backend-managed data root are visible. Split
is subject-wise and deterministic: the last 20% of sorted subjects (at least
one subject) are reserved as the held-out acceptance split and are never
included in training jobs.
"""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

import numpy as np

from .errors import WorkbenchError

SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SUBJECT_RE = re.compile(r"(S\d{3})", re.IGNORECASE)
SUPPORTED_SUFFIXES = {".edf", ".fif", ".bdf"}
MAX_DISCOVERY_FILES = 20000


def safe_segment(value: str) -> bool:
    return isinstance(value, str) and bool(SAFE_SEGMENT_RE.match(value)) and value not in {".", ".."}


def raw_root(data_root: Path) -> Path:
    return (Path(data_root).expanduser().resolve() / "raw").resolve()


def _subject_for(relative: Path) -> str:
    for part in relative.parts[:-1]:
        match = SUBJECT_RE.search(part)
        if match:
            return match.group(1).upper()
    match = SUBJECT_RE.search(relative.stem)
    if match:
        return match.group(1).upper()
    parent = relative.parent.as_posix()
    return parent if parent not in {"", "."} else relative.stem


def compute_split(subjects: list[str]) -> dict[str, list[str]]:
    ordered = sorted(dict.fromkeys(subjects))
    if len(ordered) < 2:
        return {"train": list(ordered), "validation": [], "test": []}
    test_count = max(1, int(round(len(ordered) * 0.2)))
    if len(ordered) - test_count < 1:
        test_count = 1
    test = ordered[-test_count:]
    remaining = ordered[:-test_count]
    validation = remaining[-1:] if len(remaining) > 1 else list(remaining)
    train = remaining[:-1] if len(remaining) > 1 else list(remaining)
    if not train:
        train = list(remaining)
    return {"train": train, "validation": validation, "test": test}


def _dataset_name(dataset_id: str) -> str:
    if dataset_id.lower() == "eegmmidb":
        return "EEGMMIDB 運動想像 EEG"
    return dataset_id.replace("_", " ").replace("-", " ").title()


def discover_datasets(data_root: Path) -> list[dict[str, Any]]:
    root = raw_root(data_root)
    if not root.is_dir():
        return []
    results: list[dict[str, Any]] = []
    try:
        dataset_dirs = sorted(path for path in root.iterdir() if path.is_dir() and safe_segment(path.name) and not path.name.startswith("."))
    except OSError:
        return []
    for dataset_dir in dataset_dirs:
        try:
            version_dirs = sorted(
                path for path in dataset_dir.iterdir() if path.is_dir() and safe_segment(path.name) and not path.name.startswith(".")
            )
        except OSError:
            continue
        for version_dir in version_dirs:
            files: list[Path] = []
            try:
                for path in version_dir.rglob("*"):
                    if len(files) >= MAX_DISCOVERY_FILES:
                        break
                    if path.is_symlink():
                        continue
                    if path.is_file() and path.suffix.lower() in SUPPORTED_SUFFIXES:
                        files.append(path)
            except OSError:
                continue
            if not files:
                continue
            subjects: set[str] = set()
            formats: set[str] = set()
            for file_path in files:
                relative = file_path.relative_to(version_dir)
                subjects.add(_subject_for(relative))
                formats.add(file_path.suffix.lower().lstrip(".").upper())
            split = compute_split(sorted(subjects))
            if not split["test"]:
                # Acceptance requires at least one reserved held-out subject.
                continue
            results.append(
                {
                    "id": dataset_dir.name,
                    "version": version_dir.name,
                    "name": _dataset_name(dataset_dir.name),
                    "sourceLabel": f"raw/{dataset_dir.name}/{version_dir.name}",
                    "fileCount": len(files),
                    "subjects": sorted(subjects),
                    "testSubjects": split["test"],
                    "formats": sorted(formats),
                    "notes": "使用後端資料根目錄內的實際 EEG 檔案；依受試者切分，驗收只使用保留的 test 受試者，非臨床診斷用途。",
                }
            )
    return results


def resolve_dataset_files(data_root: Path, dataset_id: str, version: str) -> tuple[Path, list[dict[str, Any]]]:
    if not safe_segment(dataset_id) or not safe_segment(version):
        raise WorkbenchError("INVALID_DATASET", "資料集 id 或版本格式無效")
    root = raw_root(data_root)
    try:
        base = (root / dataset_id / version).resolve(strict=True)
        base.relative_to(root)
    except (OSError, ValueError) as exc:
        raise WorkbenchError("DATASET_NOT_FOUND", f"找不到後端 EEG 資料集：{dataset_id}@{version}", 404) from exc
    if not base.is_dir() or base.is_symlink():
        raise WorkbenchError("DATASET_NOT_FOUND", f"找不到後端 EEG 資料集：{dataset_id}@{version}", 404)
    entries: list[dict[str, Any]] = []
    for path in sorted(base.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        if path.suffix.lower() not in SUPPORTED_SUFFIXES:
            continue
        try:
            resolved = path.resolve(strict=True)
            resolved.relative_to(base)
        except (OSError, ValueError):
            continue
        relative = path.relative_to(base)
        entries.append(
            {
                "path": relative.as_posix(),
                "absolute_path": resolved,
                "subject": _subject_for(relative),
                "suffix": path.suffix.lower(),
                "size_bytes": resolved.stat().st_size,
            }
        )
    if not entries:
        raise WorkbenchError("DATASET_EMPTY", f"資料集沒有可用 EEG 檔案：{dataset_id}@{version}", 404)
    return base, entries


def select_subject_files(
    entries: list[dict[str, Any]],
    subjects: list[str],
    *,
    max_files_per_subject: int = 6,
) -> list[dict[str, Any]]:
    wanted = set(subjects)
    grouped: dict[str, list[dict[str, Any]]] = {}
    for entry in sorted(entries, key=lambda item: (item["subject"], item["path"])):
        if entry["subject"] in wanted:
            grouped.setdefault(entry["subject"], []).append(entry)
    selected: list[dict[str, Any]] = []
    for subject in sorted(grouped):
        selected.extend(grouped[subject][: max(1, int(max_files_per_subject))])
    return selected


def _read_raw(path: Path) -> Any:
    import mne

    mne.set_log_level("ERROR")
    suffix = path.suffix.lower()
    if suffix == ".edf":
        return mne.io.read_raw_edf(str(path), preload=True, verbose="ERROR")
    if suffix == ".bdf":
        return mne.io.read_raw_bdf(str(path), preload=True, verbose="ERROR")
    if suffix == ".fif":
        return mne.io.read_raw_fif(str(path), preload=True, verbose="ERROR")
    raise WorkbenchError("UNSUPPORTED_FORMAT", f"不支援的 EEG 格式：{suffix}")


def extract_epochs(
    files: list[dict[str, Any]],
    *,
    max_epochs_per_recording: int = 8,
    l_freq: float = 1.0,
    h_freq: float = 40.0,
    resample: float = 128.0,
    tmin: float = 0.5,
    tmax: float = 3.5,
    max_channels: int = 64,
) -> dict[str, Any]:
    """Extract 2-class (T1/T2) EEG epochs from real EDF/FIF/BDF recordings.

    Returns epochs in microvolts (not yet z-scored), labels (0=T1, 1=T2),
    channel names, metadata and non-fatal warnings. Normalization statistics
    are fit only by the training worker on the train split.
    """
    import mne

    mne.set_log_level("ERROR")
    if not files:
        raise WorkbenchError("EEG_EXTRACTION_FAILED", "沒有可用的 EEG 檔案")
    all_epochs: list[np.ndarray] = []
    all_labels: list[int] = []
    metadata: list[dict[str, Any]] = []
    warnings: list[str] = []
    channel_names: list[str] | None = None
    max_epochs = max(1, int(max_epochs_per_recording))
    for entry in files:
        path = Path(entry["absolute_path"])
        try:
            raw = _read_raw(path)
            drop_names = [ch for ch in raw.ch_names if ch.upper().startswith("EOG") or ch in {"STI 014", "STI014"}]
            if drop_names:
                raw.drop_channels(drop_names)
            eeg_picks = mne.pick_types(raw.info, eeg=True, exclude=[])
            if len(eeg_picks) == 0:
                eeg_picks = np.arange(len(raw.ch_names))
            raw.pick([raw.ch_names[i] for i in eeg_picks[:max_channels]])
            if channel_names is None:
                channel_names = list(raw.ch_names)
            elif list(raw.ch_names) != channel_names:
                common = [name for name in channel_names if name in raw.ch_names]
                if len(common) < 2:
                    warnings.append(f"{entry['path']}：通道名稱與其他檔案不一致，已略過")
                    continue
                if common != channel_names:
                    raw.pick(common)
                    channel_names = common
                else:
                    raw.reorder_channels(channel_names)
            raw.filter(l_freq=l_freq, h_freq=h_freq, verbose="ERROR")
            if abs(float(raw.info["sfreq"]) - resample) > 1e-3:
                raw.resample(resample, verbose="ERROR")
            descriptions = {str(desc).strip() for desc in raw.annotations.description}
            present = {key: code for key, code in (("T1", 1), ("T2", 2)) if key in descriptions}
            if len(present) < 2:
                warnings.append(f"{entry['path']}：缺少 T1/T2 事件註記，已略過")
                continue
            events, _ = mne.events_from_annotations(raw, event_id=present, verbose="ERROR")
            if len(events) == 0:
                warnings.append(f"{entry['path']}：沒有可用事件")
                continue
            epochs = mne.Epochs(
                raw,
                events,
                event_id=present,
                tmin=tmin,
                tmax=tmax,
                baseline=None,
                picks="all",
                preload=True,
                reject_by_annotation=True,
                verbose="ERROR",
            )
            if len(epochs) == 0:
                warnings.append(f"{entry['path']}：事件區段內沒有有效 epochs")
                continue
            data = np.asarray(epochs.get_data(copy=True), dtype=np.float32) * 1e6
            labels = (np.asarray(epochs.events[:, 2], dtype=np.int64) - 1).astype(np.int64)
            for index in range(min(len(data), max_epochs)):
                all_epochs.append(data[index])
                all_labels.append(int(labels[index]))
                metadata.append(
                    {
                        "subject": entry["subject"],
                        "path": entry["path"],
                        "label": int(labels[index]),
                        "class_name": "T1" if int(labels[index]) == 0 else "T2",
                        "sfreq": float(raw.info["sfreq"]),
                    }
                )
        except Exception as exc:  # keep a readable warning per unreadable file
            warnings.append(f"{entry['path']}：{type(exc).__name__}: {exc}")
    if not all_epochs:
        raise WorkbenchError("EEG_EXTRACTION_FAILED", "無法從實際 EEG 檔案擷取任何 T1/T2 epochs")
    shapes = {epoch.shape for epoch in all_epochs}
    if len(shapes) > 1:
        min_channels = min(shape[0] for shape in shapes)
        min_samples = min(shape[1] for shape in shapes)
        all_epochs = [epoch[:min_channels, :min_samples] for epoch in all_epochs]
        if channel_names:
            channel_names = channel_names[:min_channels]
        warnings.append(f"不同檔案的 epoch shape 不一致，已裁切為 {min_channels}×{min_samples}")
    tensor = np.stack(all_epochs, axis=0).astype(np.float32)
    return {
        "epochs": tensor,
        "labels": np.asarray(all_labels, dtype=np.int64),
        "metadata": metadata,
        "channel_names": channel_names or [],
        "class_names": ["T1", "T2"],
        "warnings": warnings,
    }
