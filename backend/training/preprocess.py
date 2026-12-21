"""MNE preprocessing for EEGMMIDB-style event annotation recordings."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import numpy as np


def subject_id_from_path(relative_path: str) -> str:
    match = re.match(r"^(S\d{3})[\\/]", relative_path)
    if match:
        return match.group(1)
    stem = Path(relative_path).stem
    match = re.match(r"^(S\d{3})", stem, re.IGNORECASE)
    return match.group(1).upper() if match else stem.split("R")[0].split("_")[0]


def _load_raw(path: Path, preload: bool = True) -> Any:
    import mne

    mne.set_log_level("ERROR")
    suffix = path.suffix.lower()
    if suffix == ".edf":
        return mne.io.read_raw_edf(str(path), preload=preload, verbose="ERROR")
    if suffix == ".fif":
        return mne.io.read_raw_fif(str(path), preload=preload, verbose="ERROR")
    if suffix == ".bdf":
        return mne.io.read_raw_bdf(str(path), preload=preload, verbose="ERROR")
    return mne.io.read_raw(str(path), preload=preload, verbose="ERROR")


def extract_epochs(paths: list[dict[str, Any]], config: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, list[dict[str, Any]]]:
    """Return epochs x channels x times, labels, and metadata.

    Files are only read after GovernanceService.read_for_use() has verified
    manifest/approval and actual file hashes.
    """
    import mne

    mne.set_log_level("ERROR")
    epochs_data: list[np.ndarray] = []
    labels: list[int] = []
    metadata: list[dict[str, Any]] = []
    event_map = config.get("event_id", {"T1": 0, "T2": 1})
    l_freq = float(config.get("l_freq", 1.0))
    h_freq = float(config.get("h_freq", 40.0))
    resample = float(config.get("resample", 128.0))
    tmin = float(config.get("tmin", 0.5))
    tmax = float(config.get("tmax", 3.5))
    max_epochs = config.get("max_epochs_per_recording")
    exclude_channels = set(config.get("exclude_channels", ["EOG", "VEOG", "HEOG", "STI 014"]))
    max_channels = config.get("max_channels")

    for item in paths:
        path = Path(item["absolute_path"])
        relative = item["path"]
        subject = subject_id_from_path(relative)
        raw = _load_raw(path, preload=True)
        if exclude_channels:
            drop_names = [ch for ch in raw.ch_names if ch in exclude_channels or ch.upper().startswith("EOG")]
            if drop_names:
                raw.drop_channels(drop_names)
        if max_channels and len(raw.ch_names) > int(max_channels):
            raw.pick(raw.ch_names[: int(max_channels)])
        raw = raw.filter(l_freq=l_freq, h_freq=h_freq, verbose="ERROR")
        if resample and abs(raw.info["sfreq"] - resample) > 1e-3:
            raw.resample(resample, verbose="ERROR")
        annotations = raw.annotations
        if len(annotations) == 0:
            raise ValueError(f"檔案沒有事件註記，無法建立 epochs：{relative}")
        renamed = []
        for desc in annotations.description:
            text = str(desc).strip()
            renamed.append(text)
        annotations.description = np.array(renamed)
        wanted_labels = [key for key in event_map if key in set(renamed)]
        if len(wanted_labels) < 2:
            raise ValueError(f"檔案缺少可用事件標籤（需要 {sorted(event_map)}）：{relative}")
        mne_event_ids = {key: index + 1 for index, key in enumerate(wanted_labels)}
        events, _ = mne.events_from_annotations(raw, event_id=mne_event_ids, verbose="ERROR")
        if len(events) == 0:
            continue
        picks = mne.pick_types(raw.info, eeg=True, exclude=[])
        if len(picks) == 0:
            picks = np.arange(len(raw.ch_names))
        epochs = mne.Epochs(
            raw,
            events,
            event_id=mne_event_ids,
            tmin=tmin,
            tmax=tmax,
            baseline=None,
            picks=picks,
            preload=True,
            reject_by_annotation=True,
            verbose="ERROR",
        )
        data = epochs.get_data(copy=True)  # epochs x channels x times
        data = np.asarray(data, dtype=np.float32)
        # MNE returns Volts; scale to microvolts and normalize per epoch/channel.
        data = data * 1e6
        scale = np.std(data, axis=2, keepdims=True)
        scale[scale < 1e-6] = 1.0
        data = (data - np.mean(data, axis=2, keepdims=True)) / scale
        code_to_label = {
            mne_event_ids[key]: int(event_map[key])
            for key in wanted_labels
        }
        file_count = 0
        for index, event in enumerate(epochs.events):
            if max_epochs and file_count >= int(max_epochs):
                break
            code = int(event[2])
            if code not in code_to_label:
                continue
            label = code_to_label[code]
            epochs_data.append(data[index])
            labels.append(label)
            metadata.append(
                {
                    "subject": subject,
                    "path": relative,
                    "label": label,
                    "sfreq": float(raw.info["sfreq"]),
                }
            )
            file_count += 1
    if not epochs_data:
        raise ValueError("沒有可用的 EEG epochs")
    tensor = np.stack(epochs_data, axis=0)
    # Ensure consistent channel count across recordings.
    min_channels = min(item.shape[1] for item in epochs_data)
    if any(item.shape[1] != min_channels for item in epochs_data):
        tensor = np.stack([item[:min_channels, :] for item in epochs_data], axis=0)
    return tensor, np.asarray(labels, dtype=np.int64), metadata


def build_subject_splits(metadata: list[dict[str, Any]], *, k_folds: int, seed: int) -> list[dict[str, Any]]:
    """Deterministic subject-wise k-fold splits (no subject leakage)."""
    subjects = sorted({item["subject"] for item in metadata})
    if len(subjects) < 2:
        raise ValueError("至少需要 2 位受試者才能做 subject-wise 評估")
    import random

    rng = random.Random(seed)
    shuffled = list(subjects)
    rng.shuffle(shuffled)
    folds = max(2, min(int(k_folds), len(shuffled)))
    buckets: list[list[str]] = [[] for _ in range(folds)]
    for index, subject in enumerate(shuffled):
        buckets[index % folds].append(subject)
    splits: list[dict[str, Any]] = []
    for fold_index, val_subjects in enumerate(buckets):
        val_set = set(val_subjects)
        train_subjects = sorted(subject for subject in subjects if subject not in val_set)
        splits.append(
            {
                "fold": fold_index,
                "train_subjects": train_subjects,
                "val_subjects": sorted(val_set),
            }
        )
    return splits
