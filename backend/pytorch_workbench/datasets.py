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
from typing import Any, Mapping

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


def compute_split(subjects: list[str], golden_holdout: list[str] | None = None) -> dict[str, list[str]]:
    ordered = sorted(dict.fromkeys(subjects))
    if golden_holdout is not None:
        locked = set(golden_holdout)
        test = sorted(subject for subject in ordered if subject in locked)
        remaining = [subject for subject in ordered if subject not in locked]
        if not test:
            return {"train": list(ordered), "validation": [], "test": []}
        if not remaining:
            return {"train": [], "validation": [], "test": test}
        validation = remaining[-1:] if len(remaining) > 1 else list(remaining)
        train = remaining[:-1] if len(remaining) > 1 else list(remaining)
        return {"train": train, "validation": validation, "test": test}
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


def build_split_plan(
    subjects: list[str],
    *,
    protocol: str = "subject_holdout",
    golden_holdout: list[str] | None = None,
) -> dict[str, Any]:
    """Plan leakage-checked splits (subject holdout, grouped subject, or LOSO folds)."""
    if protocol not in {"subject_holdout", "grouped_subject", "loso"}:
        raise WorkbenchError("SPLIT_PROTOCOL_INVALID", f"不支援的切分協定：{protocol}")
    ordered = sorted(dict.fromkeys(str(item) for item in subjects if str(item).strip()))
    holdout = (
        sorted(set(str(item) for item in golden_holdout) & set(ordered))
        if golden_holdout is not None
        else list(compute_split(ordered)["test"])
    )
    split = compute_split(ordered, golden_holdout=holdout if golden_holdout is not None else None)
    folds: list[dict[str, Any]] = []
    if protocol == "loso":
        development = [subject for subject in ordered if subject not in set(holdout)]
        for index, held in enumerate(development, start=1):
            train = [subject for subject in development if subject != held]
            if not train:
                continue
            folds.append(
                {
                    "fold": index,
                    "heldOutSubjects": [held],
                    "train": train,
                    "validation": [held],
                    "holdout": [],
                }
            )
    leakage_checks = {
        "subjectDisjoint": not (set(split["train"]) & set(split["validation"]))
        and not (set(split["train"]) & set(split["test"]))
        and not (set(split["validation"]) & set(split["test"])),
        "holdoutExcludedFromDevelopment": not (
            set(holdout) & (set(split["train"]) | set(split["validation"]))
        ),
        "foldsExcludeHoldout": all(
            not (set(fold["train"]) & set(fold["validation"]))
            and not (set(holdout) & (set(fold["train"]) | set(fold["validation"])))
            for fold in folds
        ),
    }
    return {
        "protocol": protocol,
        "subjects": ordered,
        "goldenHoldout": holdout,
        "split": split,
        "folds": folds,
        "leakageChecks": leakage_checks,
    }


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
    l_freq: float | None = 1.0,
    h_freq: float | None = 40.0,
    resample: float | None = 128.0,
    tmin: float = 0.5,
    tmax: float = 3.5,
    max_channels: int = 64,
    contract: Mapping[str, Any] | None = None,
    drop_endpoint: bool = False,
) -> dict[str, Any]:
    """Extract 2-class (T1/T2) EEG epochs from real EDF/FIF/BDF recordings.

    Returns epochs in microvolts (not yet z-scored), labels (0=T1, 1=T2),
    channel names, metadata and non-fatal warnings. Normalization statistics
    are fit only by the training worker on the train split.

    When a validated ``PreprocessingContract`` is provided, only the
    contract-supported subset of the pipeline is executed (zero-phase FIR
    bandpass, resample, half-open epoch window); otherwise the legacy MNE
    inclusive endpoint behavior is preserved for historical records.
    """
    import mne

    mne.set_log_level("ERROR")
    contract_norm: dict[str, Any] | None = None
    filter_family: str | None = None
    reference_type = "none"
    if contract is not None:
        from backend.preprocessing_contract import (
            PreprocessingContractError,
            apply_reference,
            design_causal_sos,
            filter_full_stream_causal,
            mne_epoch_to_half_open,
            validate_contract,
        )

        try:
            contract_norm = validate_contract(contract)
        except PreprocessingContractError as exc:
            raise WorkbenchError("CONTRACT_MISMATCH", f"PreprocessingContract 無效：{exc.message}") from exc
        reference_type = contract_norm["reference"]["type"]
        if reference_type not in {"none", "raw", "average_reference"}:
            raise WorkbenchError("CONTRACT_MISMATCH", "PyTorch worker 尚未支援含此 reference 的契約")
        if contract_norm["spatial_alignment"]["enabled"]:
            # Frozen EA is applied by the worker after epoch extraction (train-only calibration).
            if contract_norm["spatial_alignment"]["order"] == "ea_before_reference_experimental":
                raise WorkbenchError("CONTRACT_MISMATCH", "PyTorch worker 僅支援 reference_before_ea 的 EA 契約")
        filters = contract_norm["filters"]
        if len(filters) > 1:
            raise WorkbenchError("CONTRACT_MISMATCH", "PyTorch worker 僅支援單一 bandpass filter 契約")
        if filters:
            only = filters[0]
            if only["kind"] != "bandpass":
                raise WorkbenchError("CONTRACT_MISMATCH", "PyTorch worker 僅支援 bandpass filter 契約")
            if only["family"] == "fir" and only["phase"] == "zero_phase":
                filter_family = "fir_zero_phase"
            elif only["family"] == "iir" and only["phase"] == "causal":
                filter_family = "iir_causal"
            else:
                raise WorkbenchError("CONTRACT_MISMATCH", "PyTorch worker 僅支援 zero-phase FIR 或 causal IIR bandpass 契約")
            l_freq = float(only["low_hz"])
            h_freq = float(only["high_hz"])
        else:
            l_freq = None
            h_freq = None
            filter_family = None
        if contract_norm["resample"]["enabled"]:
            resample = float(contract_norm["resample"]["target_hz"])
        else:
            resample = None
        tmin = float(contract_norm["epoch"]["tmin_sec"])
        tmax = float(contract_norm["epoch"]["tmax_sec"])
        drop_endpoint = True
        expected_n_times = int(contract_norm["epoch"]["n_times"])
    else:
        expected_n_times = None
        mne_epoch_to_half_open = None  # type: ignore[assignment]
        apply_reference = None  # type: ignore[assignment]
        design_causal_sos = None  # type: ignore[assignment]
        filter_full_stream_causal = None  # type: ignore[assignment]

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
            if contract_norm is not None and len(raw.ch_names) != int(contract_norm["channel_count"]):
                warnings.append(
                    f"{entry['path']}：通道數 {len(raw.ch_names)} 與契約 {contract_norm['channel_count']} 不符，已略過"
                )
                continue
            if contract_norm is not None and reference_type not in {"none", "raw"}:
                assert apply_reference is not None
                try:
                    referenced = apply_reference(raw.get_data(), contract_norm)
                except Exception as exc:  # noqa: BLE001 - surface as contract mismatch
                    raise WorkbenchError("CONTRACT_MISMATCH", f"無法套用 reference：{exc}") from exc
                raw._data[:] = np.asarray(referenced, dtype=raw._data.dtype)
            if filter_family == "iir_causal":
                assert design_causal_sos is not None and filter_full_stream_causal is not None
                try:
                    sos = design_causal_sos(
                        float(raw.info["sfreq"]),
                        low_hz=l_freq,
                        high_hz=h_freq,
                        order=4,
                    )
                    filtered = filter_full_stream_causal(sos, raw.get_data())
                except Exception as exc:  # noqa: BLE001
                    raise WorkbenchError("CONTRACT_MISMATCH", f"無法套用 causal IIR 濾波：{exc}") from exc
                raw._data[:] = np.asarray(filtered, dtype=raw._data.dtype)
            elif l_freq is not None or h_freq is not None:
                raw.filter(l_freq=l_freq, h_freq=h_freq, verbose="ERROR")
            if resample is not None and abs(float(raw.info["sfreq"]) - float(resample)) > 1e-3:
                raw.resample(float(resample), verbose="ERROR")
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
            if contract_norm is not None and drop_endpoint:
                assert mne_epoch_to_half_open is not None
                try:
                    data = mne_epoch_to_half_open(data, contract_norm)
                except PreprocessingContractError as exc:
                    raise WorkbenchError("MODEL_INPUT_MISMATCH", f"epoch 視窗長度與契約不符：{exc.message}") from exc
                if expected_n_times is not None and int(data.shape[-1]) != expected_n_times:
                    raise WorkbenchError("MODEL_INPUT_MISMATCH", "epoch 長度與契約 n_times 不符")
                if int(data.shape[1]) != int(contract_norm["channel_count"]):
                    raise WorkbenchError(
                        "MODEL_INPUT_MISMATCH",
                        f"EEG 通道數 {data.shape[1]} 與契約 {contract_norm['channel_count']} 不符",
                    )
            elif drop_endpoint and data.shape[-1] > 1:
                # Legacy training default: explicit half-open tail drop for new jobs.
                data = data[..., :-1]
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
