"""Pre-registered A1 confound/robustness experiments for MIA EEG Research Demo.

This module implements only the experiments fixed in
``eeg_demo/A1_PREREGISTRATION.md``.  It is intentionally independent from the
display pipeline/artifacts and never reads subject S030.

Run phases:
    python -m eeg_demo.a1_experiments preprocess
    python -m eeg_demo.a1_experiments run
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

import mne
import numpy as np
import torch
import torch.nn as nn

from backend.denoising import apply_ica_clean, find_artifact_components, fit_ica
from backend.pytorch_workbench.automation.baselines import (
    _csp_features,
    _csp_filters,
    _train_zscore,
    _trial_covariances,
    evaluate_csp_lda,
)
from backend.pytorch_workbench.metrics import compute_classification_metrics
from backend.server.analysis import compute_band_features
from backend.training.preprocess import build_subject_splits
from eeg_demo.preprocessing import (
    BAND_NAMES,
    CLASS_CODES,
    effective_rank_from_covariance,
    resolve_eog_proxy_channels,
)
from eeg_demo.training import (
    _predict_eegnet_np,
    _predict_psd_np,
    _seed_everything,
    _train_eegnet_module,
    _train_psd_module,
)

mne.set_log_level("ERROR")

RUNS = (4, 8, 12)
EVAL_SUBJECTS = [f"S{i:03d}" for i in range(1, 30)]
EXCLUDED_SUBJECT = "S030"
SFREQ_HZ = 128.0
LOW_HZ = 1.0
HIGH_HZ = 40.0
TMIN_SEC = 0.5
TMAX_SEC = 3.5
EPOCH_SAMPLES = 385
K_FOLDS = 5
SEED = 42
BOOTSTRAP_REPLICATES = 10000
BOOTSTRAP_SEED = 42
BOOTSTRAP_LOWER_PERCENTILE = 2.5
BOOTSTRAP_UPPER_PERCENTILE = 97.5
RANK_TOLERANCE_RELATIVE = 1e-9
PREPROCESS_CACHE_VERSION = "a1-preprocess-v1"
EEGNET_CONFIG = {
    "n_classes": 2,
    "epochs": 12,
    "batch_size": 32,
    "learning_rate": 0.001,
    "F1": 8,
    "D": 2,
    "F2": 16,
    "kernel_length": 64,
    "dropout": 0.25,
}
PSD_CONFIG = {
    "n_classes": 2,
    "epochs": 200,
    "learning_rate": 0.01,
    "weight_decay": 1e-4,
}

GROUP_CHANNELS: dict[str, list[str]] = {
    "all16": [
        "Fp1", "Fp2", "F3", "Fz", "F4", "Fc3", "Fc1", "Fcz", "Fc2", "Fc4",
        "C3", "Cz", "C4", "Cp3", "Cpz", "Cp4",
    ],
    "frontal5": ["Fp1", "Fp2", "F3", "Fz", "F4"],
    "central11": ["Fc3", "Fc1", "Fcz", "Fc2", "Fc4", "C3", "Cz", "C4", "Cp3", "Cpz", "Cp4"],
    "pure_motor3": ["C3", "Cz", "C4"],
}
GROUP_ORDER = ["all16", "frontal5", "central11", "pure_motor3"]


@dataclass(frozen=True)
class ArmConfig:
    arm_id: str
    group: str
    reference: str  # "average" | "none"
    band_low_hz: float
    band_high_hz: float
    ica_mode: str  # "none" | "flagged"
    models: tuple[str, ...]
    role: str

    @property
    def channels(self) -> list[str]:
        return GROUP_CHANNELS[self.group]

    @property
    def need_features(self) -> bool:
        return "psd_ml" in self.models

    @property
    def band_key(self) -> str:
        return f"{int(self.band_low_hz)}-{int(self.band_high_hz)}"


def build_arm_configs() -> dict[str, ArmConfig]:
    configs: dict[str, ArmConfig] = {}
    roles = {
        "all16": "primary (reference group)",
        "frontal5": "primary (confound-check group)",
        "central11": "primary (region group)",
        "pure_motor3": "secondary/exploratory (pure motor)",
    }
    for group in GROUP_ORDER:
        models: tuple[str, ...] = ("eegnet", "psd_ml")
        role = roles[group]
        if group == "all16":
            models = ("eegnet", "psd_ml", "csp_lda")
        configs[f"primary_{group}"] = ArmConfig(
            arm_id=f"primary_{group}",
            group=group,
            reference="average",
            band_low_hz=LOW_HZ,
            band_high_hz=HIGH_HZ,
            ica_mode="none",
            models=models,
            role=role,
        )
        configs[f"noref_{group}"] = ArmConfig(
            arm_id=f"noref_{group}",
            group=group,
            reference="none",
            band_low_hz=LOW_HZ,
            band_high_hz=HIGH_HZ,
            ica_mode="none",
            models=("eegnet", "psd_ml"),
            role="exploratory (reference sensitivity)",
        )
    configs["ica_flagged_all16"] = ArmConfig(
        arm_id="ica_flagged_all16",
        group="all16",
        reference="average",
        band_low_hz=LOW_HZ,
        band_high_hz=HIGH_HZ,
        ica_mode="flagged",
        models=("eegnet", "psd_ml"),
        role="exploratory (ICA flagged vs no-ICA)",
    )
    configs["csp_8_30_all16"] = ArmConfig(
        arm_id="csp_8_30_all16",
        group="all16",
        reference="average",
        band_low_hz=8.0,
        band_high_hz=30.0,
        ica_mode="none",
        models=("csp_lda",),
        role="exploratory (CSP band comparison)",
    )
    return configs


ARM_CONFIGS = build_arm_configs()


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _canonical_hash(value: Any) -> str:
    return _sha256_bytes(_canonical_json(value).encode("utf-8"))


def _canonical_key(name: str) -> str:
    return name.strip().rstrip(".").strip().upper()


# ---------------------------------------------------------------------------
# Dataset loading: S001-S029 only; S030 is never opened, hashed or evaluated.
# ---------------------------------------------------------------------------

RUN_PATTERN = re.compile(r"^(S\d{3})/(S\d{3})R(\d{2})\.edf$")


@dataclass(frozen=True)
class A1Record:
    subject: str
    run: int
    relative_path: str
    path: Path
    sha256: str
    size_bytes: int


def load_a1_records(manifest_path: str | Path, data_root: str | Path) -> tuple[list[A1Record], str, list[dict[str, Any]]]:
    manifest_file = Path(manifest_path)
    raw_bytes = manifest_file.read_bytes()
    manifest_sha = _sha256_bytes(raw_bytes)
    manifest = json.loads(raw_bytes.decode("utf-8"))
    root = Path(data_root)
    records: list[A1Record] = []
    skipped: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in manifest.get("entries", []):
        relative = str(entry.get("path", ""))
        match = RUN_PATTERN.match(relative)
        if not match:
            continue
        subject = match.group(1)
        run = int(match.group(3))
        if run not in RUNS:
            skipped.append({"path": relative, "reason": "run_not_supported"})
            continue
        if subject == EXCLUDED_SUBJECT:
            # Hard governance rule: never open or hash S030 in A1.
            skipped.append({"path": relative, "reason": "S030_excluded"})
            continue
        if subject not in EVAL_SUBJECTS:
            skipped.append({"path": relative, "reason": "subject_not_in_A1"})
            continue
        if relative in seen:
            continue
        seen.add(relative)
        path = root / relative
        if not path.is_file():
            raise FileNotFoundError(f"A1 raw EDF missing: {relative}")
        actual = _sha256_file(path)
        expected = str(entry.get("source_sha256", ""))
        if not expected or actual != expected:
            raise ValueError(f"MANIFEST_SHA256_MISMATCH: {relative}")
        size_expected = entry.get("size_bytes")
        if isinstance(size_expected, int) and size_expected != path.stat().st_size:
            raise ValueError(f"MANIFEST_SIZE_MISMATCH: {relative}")
        records.append(
            A1Record(
                subject=subject,
                run=run,
                relative_path=relative,
                path=path,
                sha256=actual,
                size_bytes=int(path.stat().st_size),
            )
        )
    records.sort(key=lambda item: (item.subject, item.run, item.relative_path))
    subjects = sorted({item.subject for item in records})
    if subjects != EVAL_SUBJECTS:
        missing = sorted(set(EVAL_SUBJECTS) - set(subjects))
        raise ValueError(f"A1 subject set mismatch; missing={missing}")
    if len(records) != len(EVAL_SUBJECTS) * len(RUNS):
        raise ValueError(f"A1 record count {len(records)} != 87")
    if any(item.subject == EXCLUDED_SUBJECT for item in records):
        raise AssertionError("S030 must never be included in A1")
    return records, manifest_sha, skipped


def build_fold_manifest() -> tuple[list[dict[str, Any]], str]:
    metadata = [{"subject": subject} for subject in EVAL_SUBJECTS]
    splits = build_subject_splits(metadata, k_folds=K_FOLDS, seed=SEED)
    # Verify subject-disjoint folds and exact once coverage.
    seen_validation: list[str] = []
    for split in splits:
        train = set(split["train_subjects"])
        val = set(split["val_subjects"])
        if train & val:
            raise AssertionError("Fold leakage between train and validation subjects")
        if train | val != set(EVAL_SUBJECTS):
            raise AssertionError("Fold does not partition S001-S029")
        seen_validation.extend(split["val_subjects"])
    if sorted(seen_validation) != EVAL_SUBJECTS:
        raise AssertionError("Each subject must be validated exactly once")
    fold_manifest = {
        "protocol": "backend.training.preprocess.build_subject_splits(metadata, k_folds=5, seed=42)",
        "k_folds": K_FOLDS,
        "seed": SEED,
        "subjects": EVAL_SUBJECTS,
        "splits": splits,
        "S030_excluded": True,
    }
    return splits, _canonical_hash(fold_manifest)


# ---------------------------------------------------------------------------
# Raw-first group preprocessing (no channel subsetting after filtering/ICA).
# ---------------------------------------------------------------------------


def select_group_channels(raw: mne.io.BaseRaw, group: str) -> mne.io.BaseRaw:
    wanted = GROUP_CHANNELS[group]
    mapping: dict[str, str] = {}
    for raw_name in raw.ch_names:
        key = _canonical_key(raw_name)
        canonical = next((name for name in wanted if name.upper() == key), None)
        if canonical is not None and canonical not in mapping:
            mapping[canonical] = raw_name
    missing = [name for name in wanted if name not in mapping]
    if missing:
        raise ValueError(f"Missing channels for group {group}: {missing}")
    selected = raw.copy()
    original_names = [mapping[name] for name in wanted]
    selected.pick(original_names)
    selected.rename_channels({original: canonical for original, canonical in zip(original_names, wanted)})
    selected.reorder_channels(wanted)
    return selected


def psd_features_for_epochs(epochs_volts: np.ndarray, *, n_channels: int) -> np.ndarray:
    if epochs_volts.ndim != 3 or epochs_volts.shape[1] != n_channels:
        raise ValueError("epochs shape does not match group channels")
    rows: list[np.ndarray] = []
    device = torch.device("cpu")
    for epoch in epochs_volts:
        band_features = compute_band_features(np.asarray(epoch, dtype=np.float64), SFREQ_HZ, device)
        values: list[float] = []
        for channel_index in range(n_channels):
            for band in BAND_NAMES:
                absolute = max(float(band_features["abs"][band][channel_index]), 0.0)
                values.append(float(np.log10(absolute + 1e-6)))
                values.append(float(band_features["rel"][band][channel_index]))
        rows.append(np.asarray(values, dtype=np.float32))
    if not rows:
        return np.zeros((0, n_channels * len(BAND_NAMES) * 2), dtype=np.float32)
    return np.stack(rows, axis=0)


def _epochs_from_raw(raw: mne.io.BaseRaw, n_channels: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict[str, int]]:
    events, _ = mne.events_from_annotations(raw, event_id={"T1": 1, "T2": 2}, verbose="ERROR")
    if len(events) == 0:
        raise ValueError("No T1/T2 events")
    counts = {"T1": int(np.sum(events[:, 2] == 1)), "T2": int(np.sum(events[:, 2] == 2))}
    epochs = mne.Epochs(
        raw,
        events,
        event_id={"T1": 1, "T2": 2},
        tmin=TMIN_SEC,
        tmax=TMAX_SEC,
        baseline=None,
        reject_by_annotation=True,
        preload=True,
        verbose="ERROR",
    )
    if len(epochs) == 0:
        raise ValueError("No epochs after rejection")
    data = np.asarray(epochs.get_data(copy=True), dtype=np.float32)
    if data.shape[1:] != (n_channels, EPOCH_SAMPLES):
        raise ValueError(f"Unexpected epoch shape {data.shape}; expected (N,{n_channels},{EPOCH_SAMPLES})")
    labels = (np.asarray(epochs.events[:, 2]) == 2).astype(np.int64)
    onsets = (np.asarray(epochs.events[:, 0]) - float(raw.first_samp)) / SFREQ_HZ
    return data, labels, onsets.astype(np.float64), counts


def _rank_summary(rank_info: dict[str, Any], channels: list[str], reference: str) -> dict[str, Any]:
    evals = np.asarray(rank_info["relative_eigenvalues"], dtype=np.float64)
    rank = int(rank_info["effective_rank"])
    above = float(evals[rank - 1]) if rank > 0 else None
    below = float(evals[rank]) if rank < len(evals) else None
    expected = len(channels) - 1 if reference == "average" else len(channels)
    return {
        "effective_rank": rank,
        "expected_avg_reference_rank": expected,
        "matches_expected": rank == expected,
        "min_above_threshold_relative": above,
        "max_below_threshold_relative": below,
        "rank_tolerance_relative": RANK_TOLERANCE_RELATIVE,
        "eigenvalues_relative": [float(f"{float(v):.6g}") for v in evals],
    }


def preprocess_record(record: A1Record, config: ArmConfig) -> dict[str, Any]:
    """Raw-first group selection -> resample -> FIR -> optional reference/ICA -> epochs."""
    raw = mne.io.read_raw_edf(str(record.path), preload=True, verbose="ERROR")
    picked = select_group_channels(raw, config.group)
    if abs(float(picked.info["sfreq"]) - SFREQ_HZ) > 1e-6:
        picked.resample(SFREQ_HZ, verbose="ERROR")
    picked.filter(
        l_freq=float(config.band_low_hz),
        h_freq=float(config.band_high_hz),
        fir_design="firwin",
        verbose="ERROR",
    )
    if config.reference == "average":
        picked.set_eeg_reference("average", projection=False, verbose="ERROR")
    elif config.reference != "none":
        raise ValueError(f"Unknown reference {config.reference}")

    processed_uv = np.asarray(picked.get_data() * 1e6, dtype=np.float64)
    rank_info = effective_rank_from_covariance(
        processed_uv, tolerance_relative=RANK_TOLERANCE_RELATIVE
    )
    rank_summary = _rank_summary(rank_info, GROUP_CHANNELS[config.group], config.reference)
    proxy_indices, proxy_names = resolve_eog_proxy_channels(
        GROUP_CHANNELS[config.group], ["Fp1", "Fp2"]
    )
    ica_diag: dict[str, Any] | None = None
    raw_for_epochs: mne.io.BaseRaw = picked
    if config.ica_mode == "flagged":
        if not proxy_names:
            raise ValueError("ICA flagged arm requires configured EOG proxy; none present in group")
        n_components = int(rank_info["effective_rank"])
        model = fit_ica(
            processed_uv,
            channel_names=GROUP_CHANNELS[config.group],
            n_components=n_components,
            seed=SEED,
        )
        proxy_data = processed_uv[proxy_indices] if proxy_indices else None
        review = find_artifact_components(
            model,
            processed_uv,
            eog_data=proxy_data,
            correlation_threshold=0.8,
            kurtosis_threshold=8.0,
        )
        flagged = [int(i) for i in review["flagged_components"]]
        if flagged:
            cleaned = apply_ica_clean(model, processed_uv, exclude=flagged)
            cleaned_uv = np.asarray(cleaned["data"], dtype=np.float64)
            clean_sha = str(cleaned["clean_sha256"])
            after_rms = float(cleaned["after_rms"])
        else:
            cleaned_uv = processed_uv.copy()
            clean_sha = _canonical_hash(np.round(cleaned_uv, 12).tolist())
            after_rms = float(np.sqrt(np.mean(cleaned_uv**2)))
        raw_for_epochs = mne.io.RawArray(
            (cleaned_uv * 1e-6).astype(np.float64),
            picked.info.copy(),
            verbose="ERROR",
        )
        raw_for_epochs.set_annotations(picked.annotations.copy())
        ica_diag = {
            "method": "fastica",
            "seed": SEED,
            "n_components": int(model.n_components),
            "effective_rank": n_components,
            "component_policy": "effective_rank",
            "correlation_threshold": 0.8,
            "kurtosis_threshold": 8.0,
            "eog_proxy_channels": proxy_names,
            "eog_proxy_configured": ["Fp1", "Fp2"],
            "flagged_components": flagged,
            "excluded_components": flagged,
            "before_rms_uv": float(np.sqrt(np.mean(processed_uv**2))),
            "after_rms_uv": after_rms,
            "clean_sha256": clean_sha,
            "auto_exclusion_policy": "research_demo_rule_unreviewed",
        }

    # Descriptive ocular/proxy RMS from continuous processed data.
    processed_raw_uv = np.asarray(raw_for_epochs.get_data() * 1e6, dtype=np.float64)
    channel_rms = {
        channel: float(np.sqrt(np.mean(processed_raw_uv[index] ** 2)))
        for index, channel in enumerate(GROUP_CHANNELS[config.group])
    }

    data, labels, onsets, event_counts = _epochs_from_raw(
        raw_for_epochs, n_channels=len(GROUP_CHANNELS[config.group])
    )
    features = (
        psd_features_for_epochs(data, n_channels=len(GROUP_CHANNELS[config.group]))
        if config.need_features
        else None
    )
    if config.need_features:
        expected_dim = len(GROUP_CHANNELS[config.group]) * len(BAND_NAMES) * 2
        if features.shape[1] != expected_dim:
            raise AssertionError(f"PSD feature dim {features.shape[1]} != {expected_dim}")

    return {
        "epochs": data,
        "labels": labels,
        "onsets": onsets,
        "features": features,
        "event_counts": event_counts,
        "rank": rank_summary,
        "ica": ica_diag,
        "channel_rms_uv": channel_rms,
        "eog_proxy_channels": proxy_names,
    }


# ---------------------------------------------------------------------------
# Caching one config at a time
# ---------------------------------------------------------------------------


def config_key(config: ArmConfig) -> str:
    payload = {
        "version": PREPROCESS_CACHE_VERSION,
        "config": asdict(config),
        "sfreq": SFREQ_HZ,
        "epoch": [TMIN_SEC, TMAX_SEC, EPOCH_SAMPLES],
        "rank_tolerance_relative": RANK_TOLERANCE_RELATIVE,
    }
    return _canonical_hash(payload)[:16]


def cache_paths(cache_dir: str | Path, config: ArmConfig) -> tuple[Path, Path]:
    directory = Path(cache_dir)
    key = config_key(config)
    return directory / f"{key}.npz", directory / f"{key}.json"


def preprocess_config(
    records: list[A1Record],
    config: ArmConfig,
    cache_dir: str | Path,
    *,
    manifest_sha: str,
    force: bool = False,
    progress: bool = True,
) -> dict[str, Any]:
    npz_path, meta_path = cache_paths(cache_dir, config)
    included_identity = _canonical_hash(
        [{"path": item.relative_path, "sha256": item.sha256} for item in records]
    )
    if not force and npz_path.is_file() and meta_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if (
            meta.get("config_key") == config_key(config)
            and meta.get("manifest_sha256") == manifest_sha
            and meta.get("included_identity") == included_identity
            and meta.get("preprocess_version") == PREPROCESS_CACHE_VERSION
        ):
            if progress:
                print(f"[cache hit] {config.arm_id}", flush=True)
            return meta

    npz_path.parent.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    epochs_list: list[np.ndarray] = []
    labels_list: list[np.ndarray] = []
    onsets_list: list[np.ndarray] = []
    features_list: list[np.ndarray] = []
    subjects_trial: list[str] = []
    runs_trial: list[int] = []
    file_meta: list[dict[str, Any]] = []
    rank_counts: dict[str, int] = {}
    min_above: list[float] = []
    max_below: list[float] = []
    mismatch_files: list[str] = []
    channel_rms_values: dict[str, list[float]] = {ch: [] for ch in config.channels}
    ica_excluded_distribution: dict[str, int] = {}
    ica_n_components_distribution: dict[str, int] = {}
    ica_flagged_all: set[int] = set()
    ica_rms_before: list[float] = []
    ica_rms_after: list[float] = []

    for index, record in enumerate(records, start=1):
        try:
            prepared = preprocess_record(record, config)
        except Exception as exc:
            raise RuntimeError(f"Preprocess failed for {config.arm_id} {record.relative_path}: {exc}") from exc
        epochs = prepared["epochs"]
        labels = prepared["labels"]
        onsets = prepared["onsets"]
        n_trials = int(labels.shape[0])
        epochs_list.append(epochs)
        labels_list.append(labels)
        onsets_list.append(onsets)
        subjects_trial.extend([record.subject] * n_trials)
        runs_trial.extend([record.run] * n_trials)
        if prepared["features"] is not None:
            features_list.append(prepared["features"])
        rank = prepared["rank"]
        rank_key = str(rank["effective_rank"])
        rank_counts[rank_key] = rank_counts.get(rank_key, 0) + 1
        if rank["min_above_threshold_relative"] is not None:
            min_above.append(float(rank["min_above_threshold_relative"]))
        if rank["max_below_threshold_relative"] is not None:
            max_below.append(float(rank["max_below_threshold_relative"]))
        if not rank["matches_expected"]:
            mismatch_files.append(record.relative_path)
        for channel, value in prepared["channel_rms_uv"].items():
            channel_rms_values[channel].append(float(value))
        ica_meta = None
        if prepared["ica"] is not None:
            ica = prepared["ica"]
            ica_meta = {
                "n_components": ica["n_components"],
                "effective_rank": ica["effective_rank"],
                "flagged_components": ica["flagged_components"],
                "excluded_components": ica["excluded_components"],
                "before_rms_uv": ica["before_rms_uv"],
                "after_rms_uv": ica["after_rms_uv"],
                "eog_proxy_channels": ica["eog_proxy_channels"],
                "clean_sha256": ica["clean_sha256"],
            }
            key = str(ica["n_components"])
            ica_n_components_distribution[key] = ica_n_components_distribution.get(key, 0) + 1
            ex_key = str(len(ica["excluded_components"]))
            ica_excluded_distribution[ex_key] = ica_excluded_distribution.get(ex_key, 0) + 1
            ica_flagged_all.update(int(v) for v in ica["flagged_components"])
            ica_rms_before.append(float(ica["before_rms_uv"]))
            ica_rms_after.append(float(ica["after_rms_uv"]))
        file_meta.append(
            {
                "path": record.relative_path,
                "subject": record.subject,
                "run": record.run,
                "sha256": record.sha256,
                "epochs": n_trials,
                "event_counts": prepared["event_counts"],
                "rank": rank,
                "ica": ica_meta,
            }
        )
        if progress and (index % 10 == 0 or index == len(records)):
            print(
                f"[preprocess {config.arm_id}] {index}/{len(records)} files, "
                f"elapsed={time.perf_counter()-started:.1f}s",
                flush=True,
            )

    epochs_all = np.concatenate(epochs_list, axis=0).astype(np.float32)
    labels_all = np.concatenate(labels_list, axis=0).astype(np.int64)
    onsets_all = np.concatenate(onsets_list, axis=0).astype(np.float64)
    subjects_all = np.asarray(subjects_trial)
    runs_all = np.asarray(runs_trial, dtype=np.int64)
    if len(labels_all) != len(EVAL_SUBJECTS) * len(RUNS) * 15:
        raise AssertionError(f"Unexpected total trials {len(labels_all)} (expected 1305)")
    if set(subjects_all.tolist()) != set(EVAL_SUBJECTS):
        raise AssertionError("Trial subjects mismatch")
    if any(subject == EXCLUDED_SUBJECT for subject in subjects_all.tolist()):
        raise AssertionError("S030 leaked into A1 data")
    features_all = (
        np.concatenate(features_list, axis=0).astype(np.float32)
        if features_list
        else np.zeros((0, 0), dtype=np.float32)
    )
    if config.need_features and features_all.shape[0] != len(labels_all):
        raise AssertionError("Feature rows mismatch")
    np.savez(
        npz_path,
        epochs=epochs_all,
        labels=labels_all,
        onsets=onsets_all,
        subjects=subjects_all,
        runs=runs_all,
        features=features_all,
    )

    meta: dict[str, Any] = {
        "arm_id": config.arm_id,
        "config": asdict(config),
        "channels": config.channels,
        "config_key": config_key(config),
        "preprocess_version": PREPROCESS_CACHE_VERSION,
        "manifest_sha256": manifest_sha,
        "included_identity": included_identity,
        "created_at": _utc_now(),
        "preprocess_seconds": round(time.perf_counter() - started, 3),
        "n_files": len(records),
        "n_trials": int(len(labels_all)),
        "n_subjects": len(set(subjects_all.tolist())),
        "class_counts": {"T1": int(np.sum(labels_all == 0)), "T2": int(np.sum(labels_all == 1))},
        "epoch_shape": [int(dim) for dim in epochs_all.shape],
        "feature_shape": [int(dim) for dim in features_all.shape],
        "rank_diagnostics": {
            "rank_distribution": rank_counts,
            "expected_rank_avg_reference": len(config.channels) - 1 if config.reference == "average" else len(config.channels),
            "reference_rule": "C-1 for average reference; C for no re-reference",
            "rank_tolerance_relative": RANK_TOLERANCE_RELATIVE,
            "files_with_unexpected_rank": mismatch_files,
            "min_above_threshold_relative": float(min(min_above)) if min_above else None,
            "max_below_threshold_relative": float(max(max_below)) if max_below else None,
        },
        "eog_proxy_channels": resolve_eog_proxy_channels(config.channels, ["Fp1", "Fp2"])[1],
        "ica_diagnostics": (
            {
                "n_components_distribution": ica_n_components_distribution,
                "excluded_count_distribution": ica_excluded_distribution,
                "flagged_components_union": sorted(ica_flagged_all),
                "mean_before_rms_uv": round(float(np.mean(ica_rms_before)), 6),
                "mean_after_rms_uv": round(float(np.mean(ica_rms_after)), 6),
                "auto_exclusion_policy": "research_demo_rule_unreviewed",
            }
            if config.ica_mode == "flagged"
            else None
        ),
        "signal_rms_uv_summary": {
            channel: {
                "mean": round(float(np.mean(values)), 6),
                "min": round(float(np.min(values)), 6),
                "max": round(float(np.max(values)), 6),
            }
            for channel, values in channel_rms_values.items()
        },
        "files": file_meta,
    }
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    if progress:
        print(f"[preprocess done] {config.arm_id} {meta['preprocess_seconds']}s", flush=True)
    return meta


def load_config_data(meta: dict[str, Any], cache_dir: str | Path) -> dict[str, np.ndarray]:
    config = ArmConfig(**meta["config"])
    npz_path, _ = cache_paths(cache_dir, config)
    with np.load(npz_path) as data:
        return {
            "epochs": np.asarray(data["epochs"], dtype=np.float32),
            "labels": np.asarray(data["labels"], dtype=np.int64),
            "onsets": np.asarray(data["onsets"], dtype=np.float64),
            "subjects": np.asarray(data["subjects"]),
            "runs": np.asarray(data["runs"], dtype=np.int64),
            "features": np.asarray(data["features"], dtype=np.float32),
        }


# ---------------------------------------------------------------------------
# Metrics, CSP adapter, bootstrap
# ---------------------------------------------------------------------------


METRIC_KEYS = (
    "accuracy",
    "balancedAccuracy",
    "macroF1",
    "cohenKappa",
    "logLoss",
    "aurocMacro",
    "auprcMacro",
    "ece",
    "brierScore",
)


def metrics_summary(y_true: np.ndarray, probabilities: np.ndarray) -> dict[str, Any]:
    probs = np.asarray(probabilities, dtype=np.float64)
    truth = np.asarray(y_true, dtype=np.int64)
    pred = np.argmax(probs, axis=1).astype(np.int64)
    result = compute_classification_metrics(truth, pred, list(CLASS_CODES), probabilities=probs)
    summary = {key: result.get(key) for key in METRIC_KEYS}
    summary["confusionMatrix"] = result["confusionMatrix"]
    summary["perClass"] = result["perClass"]
    summary["epochCount"] = result["epochCount"]
    summary["classCounts"] = {"T1": int(np.sum(truth == 0)), "T2": int(np.sum(truth == 1))}
    return summary


def csp_lda_probabilities(
    train_epochs: np.ndarray,
    train_labels: np.ndarray,
    test_epochs: np.ndarray,
) -> np.ndarray:
    """Adapter reusing MIA CSP/LDA helpers, returning per-trial probabilities.

    Same mathematical steps as backend...baselines.evaluate_csp_lda; the A1
    wrapper adds probabilities/confusion/AUROC reporting without modifying the
    shared helper.
    """
    train_norm, test_norm = _train_zscore(
        np.asarray(train_epochs, dtype=np.float64),
        np.asarray(test_epochs, dtype=np.float64),
    )
    labels = np.asarray(train_labels, dtype=np.int64)
    covs = _trial_covariances(train_norm)
    cov0 = covs[labels == 0].mean(axis=0)
    cov1 = covs[labels == 1].mean(axis=0)
    filters = _csp_filters(cov0, cov1, n_components=2)
    if filters is None:
        raise RuntimeError("CSP filter failed")
    train_features = _csp_features(train_norm, filters)
    test_features = _csp_features(test_norm, filters)
    features0 = train_features[labels == 0]
    features1 = train_features[labels == 1]
    if len(features0) < 1 or len(features1) < 1:
        raise RuntimeError("CSP training requires both classes")
    mean0 = features0.mean(axis=0)
    mean1 = features1.mean(axis=0)
    cov_within = np.zeros((features0.shape[1], features0.shape[1]), dtype=np.float64)
    if len(features0) > 1:
        cov_within += (len(features0) - 1) * np.cov(features0, rowvar=False, ddof=1)
    if len(features1) > 1:
        cov_within += (len(features1) - 1) * np.cov(features1, rowvar=False, ddof=1)
    dof = max(1, len(features0) + len(features1) - 2)
    cov_within = np.atleast_2d(cov_within) / float(dof)
    cov_within += 1e-3 * np.eye(cov_within.shape[0])
    try:
        weights = np.linalg.solve(cov_within, mean1 - mean0)
    except np.linalg.LinAlgError:
        weights = np.linalg.pinv(cov_within) @ (mean1 - mean0)
    bias = -0.5 * float((mean1 + mean0) @ weights) + float(np.log(len(features1) / len(features0)))
    scores = test_features @ weights + bias
    prob1 = 1.0 / (1.0 + np.exp(-np.clip(scores, -50.0, 50.0)))
    return np.stack([1.0 - prob1, prob1], axis=1)


def subject_bootstrap_indices(n_subjects: int = len(EVAL_SUBJECTS)) -> np.ndarray:
    rng = np.random.default_rng(BOOTSTRAP_SEED)
    return rng.integers(0, n_subjects, size=(BOOTSTRAP_REPLICATES, n_subjects))


def _percentile_ci(values: np.ndarray) -> tuple[float, float]:
    lower, upper = np.percentile(
        values, [BOOTSTRAP_LOWER_PERCENTILE, BOOTSTRAP_UPPER_PERCENTILE], method="linear"
    )
    return float(lower), float(upper)


def bootstrap_mean_summary(
    subject_scores: Sequence[float],
    indices: np.ndarray,
    *,
    n_subjects: int = len(EVAL_SUBJECTS),
) -> dict[str, Any]:
    scores = np.asarray(subject_scores, dtype=np.float64)
    if scores.shape != (n_subjects,):
        raise ValueError("Expected one score per subject")
    if not np.all(np.isfinite(scores)):
        raise ValueError("Non-finite subject score; bootstrap requires defined scores")
    boot = scores[indices].mean(axis=1)
    lower, upper = _percentile_ci(boot)
    return {
        "n_subjects": int(n_subjects),
        "mean_subject_balancedAccuracy": float(scores.mean()),
        "std_subject_balancedAccuracy": float(scores.std(ddof=0)),
        "ci95_lower": lower,
        "ci95_upper": upper,
        "bootstrap_method": "percentile",
        "unit": "subject",
        "two_sided": True,
        "replicates": int(BOOTSTRAP_REPLICATES),
        "seed": int(BOOTSTRAP_SEED),
        "lower_percentile": BOOTSTRAP_LOWER_PERCENTILE,
        "upper_percentile": BOOTSTRAP_UPPER_PERCENTILE,
        "per_subject_score": "balanced accuracy over all out-of-fold trials for that subject",
    }


def bootstrap_paired_diff_summary(
    scores_a: Sequence[float],
    scores_b: Sequence[float],
    indices: np.ndarray,
) -> dict[str, Any]:
    a = np.asarray(scores_a, dtype=np.float64)
    b = np.asarray(scores_b, dtype=np.float64)
    if a.shape != b.shape or a.ndim != 1:
        raise ValueError("Paired bootstrap requires equal-length subject score arrays")
    if not (np.all(np.isfinite(a)) and np.all(np.isfinite(b))):
        raise ValueError("Non-finite paired scores")
    diff = a - b
    boot = diff[indices].mean(axis=1)
    lower, upper = _percentile_ci(boot)
    return {
        "mean_difference": float(diff.mean()),
        "ci95_lower": lower,
        "ci95_upper": upper,
        "bootstrap_method": "percentile",
        "unit": "subject",
        "paired": True,
        "two_sided": True,
        "replicates": int(BOOTSTRAP_REPLICATES),
        "seed": int(BOOTSTRAP_SEED),
        "lower_percentile": BOOTSTRAP_LOWER_PERCENTILE,
        "upper_percentile": BOOTSTRAP_UPPER_PERCENTILE,
    }


# ---------------------------------------------------------------------------
# Cross-validated arm evaluation
# ---------------------------------------------------------------------------


def _assert_no_s030(subjects: np.ndarray) -> None:
    if any(subject == EXCLUDED_SUBJECT for subject in subjects.tolist()):
        raise AssertionError("S030 must never enter A1 evaluation")


def evaluate_model_arm(
    config: ArmConfig,
    model_name: str,
    dataset: dict[str, np.ndarray],
    splits: list[dict[str, Any]],
    bootstrap_indices: np.ndarray,
) -> dict[str, Any]:
    epochs = np.asarray(dataset["epochs"], dtype=np.float32)
    labels = np.asarray(dataset["labels"], dtype=np.int64)
    features = np.asarray(dataset["features"], dtype=np.float32)
    subjects = np.asarray(dataset["subjects"])
    _assert_no_s030(subjects)
    if set(subjects.tolist()) != set(EVAL_SUBJECTS):
        raise AssertionError("A1 evaluation subject set mismatch")
    n_trials = len(labels)
    n_channels = epochs.shape[1]
    oof_probs = np.full((n_trials, 2), np.nan, dtype=np.float64)
    fold_results: list[dict[str, Any]] = []
    subject_scores: dict[str, float] = {}
    subject_metrics: dict[str, dict[str, Any]] = {}
    validation_coverage: list[str] = []

    for split in splits:
        fold_index = int(split["fold"])
        train_mask = np.isin(subjects, split["train_subjects"])
        val_mask = np.isin(subjects, split["val_subjects"])
        if np.any(train_mask & val_mask):
            raise AssertionError("Train/validation overlap")
        if not train_mask.any() or not val_mask.any():
            raise AssertionError("Empty split")
        val_subjects = sorted(set(subjects[val_mask].tolist()))
        if val_subjects != sorted(split["val_subjects"]):
            raise AssertionError("Validation subject mismatch")
        train_labels = labels[train_mask]
        val_labels = labels[val_mask]
        if set(train_labels.tolist()) != {0, 1}:
            raise AssertionError(f"Fold {fold_index} training class missing")
        if set(val_labels.tolist()) != {0, 1}:
            raise AssertionError(f"Fold {fold_index} validation class missing")

        if model_name == "eegnet":
            model = _train_eegnet_module(
                epochs[train_mask],
                train_labels,
                seed=SEED + fold_index,
                epochs=int(EEGNET_CONFIG["epochs"]),
                batch_size=int(EEGNET_CONFIG["batch_size"]),
                learning_rate=float(EEGNET_CONFIG["learning_rate"]),
                config={"channels": int(n_channels)},
            )
            probabilities = _predict_eegnet_np(model, epochs[val_mask])
            legacy_check = None
        elif model_name == "psd_ml":
            if features.shape[0] != n_trials:
                raise AssertionError("Missing PSD features")
            model, mean, std, _loss = _train_psd_module(
                features[train_mask],
                train_labels,
                seed=SEED + fold_index,
                epochs=int(PSD_CONFIG["epochs"]),
                learning_rate=float(PSD_CONFIG["learning_rate"]),
                weight_decay=float(PSD_CONFIG["weight_decay"]),
            )
            probabilities = _predict_psd_np(model, mean, std, features[val_mask])
            legacy_check = None
        elif model_name == "csp_lda":
            probabilities = csp_lda_probabilities(
                epochs[train_mask], train_labels, epochs[val_mask]
            )
            legacy = evaluate_csp_lda(
                np.asarray(epochs[train_mask], dtype=np.float64),
                train_labels,
                np.asarray(epochs[val_mask], dtype=np.float64),
                val_labels,
                list(CLASS_CODES),
            )
            detailed = metrics_summary(val_labels, probabilities)
            legacy_metrics = legacy.get("metrics") if legacy.get("available") else {}
            legacy_check = {
                "available": bool(legacy.get("available")),
                "legacy_balancedAccuracy": (legacy_metrics or {}).get("balancedAccuracy"),
                "adapter_balancedAccuracy": detailed["balancedAccuracy"],
                "matches_legacy_balancedAccuracy": (
                    legacy_metrics.get("balancedAccuracy") == detailed["balancedAccuracy"]
                    if legacy.get("available")
                    else False
                ),
                "legacy_accuracy": (legacy_metrics or {}).get("accuracy"),
                "adapter_accuracy": detailed["accuracy"],
                "matches_legacy_accuracy": (
                    legacy_metrics.get("accuracy") == detailed["accuracy"]
                    if legacy.get("available")
                    else False
                ),
            }
        else:
            raise ValueError(f"Unknown model {model_name}")

        probabilities = np.asarray(probabilities, dtype=np.float64)
        if probabilities.shape != (len(val_labels), 2) or not np.all(np.isfinite(probabilities)):
            raise AssertionError("Invalid probabilities")
        oof_probs[val_mask] = probabilities
        fold_metric_compact = metrics_summary(val_labels, probabilities)
        fold_entry: dict[str, Any] = {
            "fold": fold_index,
            "train_subjects": split["train_subjects"],
            "val_subjects": val_subjects,
            "train_epochs": int(train_mask.sum()),
            "val_epochs": int(val_mask.sum()),
            "subject_count": len(val_subjects),
            **fold_metric_compact,
            "class_counts": {
                "T1": int(np.sum(val_labels == 0)),
                "T2": int(np.sum(val_labels == 1)),
            },
            "csp_legacy_check": legacy_check,
        }
        fold_results.append(fold_entry)

        for subject in val_subjects:
            subject_mask = val_mask & (subjects == subject)
            subject_labels = labels[subject_mask]
            subject_probs = oof_probs[subject_mask]
            if len(subject_labels) == 0:
                raise AssertionError(f"No validation trials for {subject}")
            if set(subject_labels.tolist()) != {0, 1}:
                raise AssertionError(f"Subject {subject} missing class in out-of-fold trials")
            subject_metric = metrics_summary(subject_labels, subject_probs)
            subject_metrics[subject] = {
                **subject_metric,
                "n_trials": int(len(subject_labels)),
            }
            subject_scores[subject] = float(subject_metric["balancedAccuracy"])
            validation_coverage.append(subject)
    if sorted(validation_coverage) != EVAL_SUBJECTS or len(validation_coverage) != len(set(validation_coverage)):
        raise AssertionError("Each subject must be evaluated exactly once out-of-fold")
    if np.any(np.isnan(oof_probs)):
        raise AssertionError("Unfilled out-of-fold predictions")
    ordered_subjects = list(EVAL_SUBJECTS)
    ordered_scores = [subject_scores[s] for s in ordered_subjects]
    ordered_metrics = [subject_metrics[s] for s in ordered_subjects]
    bootstrap = bootstrap_mean_summary(ordered_scores, bootstrap_indices)
    pooled = metrics_summary(labels, oof_probs)
    fold_ba = [float(item["balancedAccuracy"]) for item in fold_results if item.get("balancedAccuracy") is not None]
    return {
        "arm_id": config.arm_id,
        "role": config.role,
        "model": model_name,
        "group": config.group,
        "channels": config.channels,
        "reference": config.reference,
        "band_hz": [config.band_low_hz, config.band_high_hz],
        "ica_mode": config.ica_mode,
        "n_trials": int(n_trials),
        "n_subjects": len(ordered_subjects),
        "n_folds": len(fold_results),
        "folds": fold_results,
        "fold_balancedAccuracy": fold_ba,
        "fold_balancedAccuracy_mean": float(np.mean(fold_ba)) if fold_ba else None,
        "fold_balancedAccuracy_std": float(np.std(fold_ba, ddof=0)) if fold_ba else None,
        "subjects": ordered_subjects,
        "subject_scores": {subject: score for subject, score in zip(ordered_subjects, ordered_scores)},
        "subject_metrics": {subject: metric for subject, metric in zip(ordered_subjects, ordered_metrics)},
        "bootstrap": bootstrap,
        "pooled_out_of_fold": pooled,
        "model_config": EEGNET_CONFIG if model_name == "eegnet" else (PSD_CONFIG if model_name == "psd_ml" else {"input": "all16_csp_lda", "csp_components": 2}),
    }


# ---------------------------------------------------------------------------
# Runner and report
# ---------------------------------------------------------------------------


def _arm_result_key(config: ArmConfig, model_name: str) -> str:
    return f"{config.arm_id}__{model_name}"


def _paired_comparison(
    left: dict[str, Any],
    right: dict[str, Any],
    indices: np.ndarray,
    *,
    name: str,
    description: str,
) -> dict[str, Any]:
    left_scores = [left["subject_scores"][s] for s in EVAL_SUBJECTS]
    right_scores = [right["subject_scores"][s] for s in EVAL_SUBJECTS]
    result = bootstrap_paired_diff_summary(left_scores, right_scores, indices)
    return {
        "name": name,
        "description": description,
        "left": _arm_result_key_from_result(left),
        "right": _arm_result_key_from_result(right),
        "role": "exploratory",
        **result,
    }


def _arm_result_key_from_result(result: dict[str, Any]) -> str:
    return f"{result['arm_id']}__{result['model']}"


def run_all_experiments(
    *,
    manifest_path: str | Path,
    data_root: str | Path,
    cache_dir: str | Path,
    out_dir: str | Path,
    phase: str = "all",
    progress: bool = True,
) -> dict[str, Any]:
    records, manifest_sha, skipped_manifest_entries = load_a1_records(manifest_path, data_root)
    splits, fold_manifest_sha = build_fold_manifest()
    fold_manifest = {
        "protocol": "backend.training.preprocess.build_subject_splits(metadata, k_folds=5, seed=42)",
        "k_folds": K_FOLDS,
        "seed": SEED,
        "subjects": EVAL_SUBJECTS,
        "splits": splits,
        "S030_excluded": True,
        "fold_manifest_sha256": fold_manifest_sha,
    }
    if phase in ("preprocess", "all"):
        for config in ARM_CONFIGS.values():
            preprocess_config(
                records,
                config,
                cache_dir,
                manifest_sha=manifest_sha,
                progress=progress,
            )
        if phase == "preprocess":
            return {"phase": "preprocess", "configs": list(ARM_CONFIGS), "n_files": len(records)}
    if phase not in ("run", "all"):
        raise ValueError(f"Unknown phase {phase}")

    manifest_metas = {}
    dataset_by_config: dict[str, dict[str, np.ndarray]] = {}
    for config in ARM_CONFIGS.values():
        _npz, meta_path = cache_paths(cache_dir, config)
        if not meta_path.is_file():
            raise FileNotFoundError(f"Missing cache metadata for {config.arm_id}; run preprocess phase first")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        manifest_metas[config.arm_id] = meta
        dataset_by_config[config.arm_id] = load_config_data(meta, cache_dir)

    bootstrap_indices = subject_bootstrap_indices()
    arm_results: dict[str, dict[str, Any]] = {}
    for config in ARM_CONFIGS.values():
        for model_name in config.models:
            key = _arm_result_key(config, model_name)
            if progress:
                print(f"[train] {key} ...", flush=True)
            started = time.perf_counter()
            result = evaluate_model_arm(
                config,
                model_name,
                dataset_by_config[config.arm_id],
                splits,
                bootstrap_indices,
            )
            result["train_eval_seconds"] = round(time.perf_counter() - started, 3)
            arm_results[key] = result
            if progress:
                print(
                    f"[train done] {key} subject_mean={result['bootstrap']['mean_subject_balancedAccuracy']:.4f} "
                    f"CI=({result['bootstrap']['ci95_lower']:.4f},{result['bootstrap']['ci95_upper']:.4f}) "
                    f"{result['train_eval_seconds']}s",
                    flush=True,
                )

    def get(key: str) -> dict[str, Any]:
        if key not in arm_results:
            raise KeyError(key)
        return arm_results[key]

    # Paired and descriptive comparisons (all exploratory; not decision rules).
    comparisons: list[dict[str, Any]] = []
    pairs = [
        ("primary_frontal5__eegnet", "primary_central11__eegnet", "frontal5_minus_central11_eegnet", "Pre-registered user-requested paired contrast: EEGNet Frontal 5 minus Central 11 (primary preprocessing, no ICA)"),
        ("primary_frontal5__psd_ml", "primary_central11__psd_ml", "frontal5_minus_central11_psd_ml", "Paired contrast: PSD+ML Frontal 5 minus Central 11"),
        ("primary_frontal5__eegnet", "primary_all16__eegnet", "frontal5_minus_all16_eegnet", "Paired contrast: EEGNet Frontal 5 minus All 16"),
        ("primary_central11__eegnet", "primary_all16__eegnet", "central11_minus_all16_eegnet", "Paired contrast: EEGNet Central 11 minus All 16"),
        ("primary_frontal5__psd_ml", "primary_all16__psd_ml", "frontal5_minus_all16_psd_ml", "Paired contrast: PSD+ML Frontal 5 minus All 16"),
        ("primary_central11__psd_ml", "primary_all16__psd_ml", "central11_minus_all16_psd_ml", "Paired contrast: PSD+ML Central 11 minus All 16"),
        ("primary_pure_motor3__eegnet", "primary_central11__eegnet", "pure_motor3_minus_central11_eegnet", "Exploratory contrast: EEGNet Pure motor 3 minus Central 11"),
        ("primary_pure_motor3__psd_ml", "primary_central11__psd_ml", "pure_motor3_minus_central11_psd_ml", "Exploratory contrast: PSD+ML Pure motor 3 minus Central 11"),
        ("ica_flagged_all16__eegnet", "primary_all16__eegnet", "ica_flagged_minus_no_ica_eegnet", "Exploratory ICA comparison: EEGNet flagged ICA minus no-ICA All 16 (separately trained)"),
        ("ica_flagged_all16__psd_ml", "primary_all16__psd_ml", "ica_flagged_minus_no_ica_psd_ml", "Exploratory ICA comparison: PSD+ML flagged ICA minus no-ICA All 16 (separately trained)"),
        ("csp_8_30_all16__csp_lda", "primary_all16__csp_lda", "csp_8_30_minus_1_40", "Exploratory CSP+LDA comparison: 8-30 Hz minus 1-40 Hz (All 16, average reference, no ICA)"),
    ]
    for group in GROUP_ORDER:
        for model_name in ("eegnet", "psd_ml"):
            pairs.append(
                (
                    f"primary_{group}__{model_name}",
                    f"noref_{group}__{model_name}",
                    f"avgref_minus_noref_{group}_{model_name}",
                    f"Exploratory reference sensitivity: {model_name} {group} average reference minus no re-reference",
                )
            )
    for left_key, right_key, name, description in pairs:
        comparisons.append(
            _paired_comparison(
                get(left_key),
                get(right_key),
                bootstrap_indices,
                name=name,
                description=description,
            )
        )
    if "primary_all16__csp_lda" in arm_results:
        comparator_left = get("primary_all16__csp_lda")
        # Alias for readability in report tables.
        arm_results["csp_1_40_all16__csp_lda"] = {
            **comparator_left,
            "arm_id": "csp_1_40_all16",
            "role": "exploratory (CSP band comparison)",
            "note": "Alias of primary_all16 csp_lda (same data, same folds, no duplicate training).",
        }

    # Pre-registered risk-warning rule (only decision rule in A1).
    frontal_eegnet = get("primary_frontal5__eegnet")
    frontal_psd = get("primary_frontal5__psd_ml")
    warning_eegnet = frontal_eegnet["bootstrap"]["ci95_lower"] > 0.50
    warning_psd = frontal_psd["bootstrap"]["ci95_lower"] > 0.50
    risk_warning = {
        "rule": "Frontal arm subject-level out-of-fold balanced accuracy mean; subject percentile bootstrap 95% CI lower bound > 0.50",
        "decision_role": "risk warning only, not proof of eye movement and not a claim of absence if not triggered",
        "eegnet_frontal5": {
            "mean_subject_balancedAccuracy": frontal_eegnet["bootstrap"]["mean_subject_balancedAccuracy"],
            "ci95_lower": frontal_eegnet["bootstrap"]["ci95_lower"],
            "ci95_upper": frontal_eegnet["bootstrap"]["ci95_upper"],
            "triggered": bool(warning_eegnet),
        },
        "psd_ml_frontal5": {
            "mean_subject_balancedAccuracy": frontal_psd["bootstrap"]["mean_subject_balancedAccuracy"],
            "ci95_lower": frontal_psd["bootstrap"]["ci95_lower"],
            "ci95_upper": frontal_psd["bootstrap"]["ci95_upper"],
            "triggered": bool(warning_psd),
        },
        "triggered": bool(warning_eegnet or warning_psd),
        "required_wording": (
            "Possible ocular, gaze, blink, EMG, cue-processing, attention, or other non-motor confounds "
            "must be flagged in Model Card/README because a frontal arm crossed the pre-registered risk-warning threshold."
            if (warning_eegnet or warning_psd)
            else "Risk rule not triggered: no clear above-chance frontal signal was detected under the pre-registered criterion. "
            "This means 'not detected', never 'eye influence excluded'; central performance cannot prove absence of eye influence."
        ),
    }

    # Rank / preprocessing / ICA diagnostics aggregated.
    rank_diagnostics = {}
    eog_proxy_by_config = {}
    signal_rms_uv_summary = {}
    for arm_id, meta in manifest_metas.items():
        rank_diagnostics[arm_id] = {
            "config": meta["config"],
            "channels": meta["channels"],
            "rank": meta["rank_diagnostics"],
            "eog_proxy_channels": meta["eog_proxy_channels"],
            "ica_diagnostics": meta["ica_diagnostics"],
        }
        eog_proxy_by_config[arm_id] = {
            "group": meta["config"]["group"],
            "channels": meta["channels"],
            "eog_proxy_channels": meta["eog_proxy_channels"],
            "configured_proxy": ["Fp1", "Fp2"],
        }
        signal_rms_uv_summary[arm_id] = meta["signal_rms_uv_summary"]

    try:
        import subprocess

        base_commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        git_status = subprocess.check_output(["git", "status", "--porcelain"], text=True)
    except Exception:
        base_commit = None
        git_status = ""
    code_path = Path(__file__).resolve()
    prereg_path = Path(__file__).resolve().parent / "A1_PREREGISTRATION.md"
    provenance = {
        "generated_at": _utc_now(),
        "base_git_commit": base_commit,
        "git_worktree_clean_at_run": git_status == "",
        "a1_code_file": str(code_path.name),
        "a1_code_sha256": _sha256_file(code_path),
        "preregistration_file": str(prereg_path),
        "preregistration_sha256": _sha256_file(prereg_path) if prereg_path.is_file() else None,
        "manifest_path": str(manifest_path),
        "manifest_sha256": manifest_sha,
        "included_file_count": len(records),
        "included_identity": _canonical_hash([{"path": r.relative_path, "sha256": r.sha256} for r in records]),
        "included_files": [
            {"path": r.relative_path, "subject": r.subject, "run": r.run, "sha256": r.sha256, "size_bytes": r.size_bytes}
            for r in records
        ],
        "excluded_manifest_entries_count": len(skipped_manifest_entries),
        "S030_excluded": True,
        "S030_note": "S030 EDF files were never opened, hashed, preprocessed, or evaluated in A1; only manifest entries for S001-S029 runs 4/8/12 were selected and SHA-256 verified.",
        "fold_manifest": fold_manifest,
        "bootstrap": {
            "unit": "subject",
            "method": "percentile",
            "replicates": BOOTSTRAP_REPLICATES,
            "seed": BOOTSTRAP_SEED,
            "two_sided": True,
            "lower_percentile": BOOTSTRAP_LOWER_PERCENTILE,
            "upper_percentile": BOOTSTRAP_UPPER_PERCENTILE,
            "per_subject_score": "balanced accuracy over all out-of-fold trials for that subject",
            "paired_difference": "same subject resample indices; mean difference over resampled subjects",
        },
        "environment": {
            "python": platform.python_version(),
            "platform": platform.platform(),
            "mne": mne.__version__,
            "torch": torch.__version__,
            "numpy": np.__version__,
            "device": "cpu",
        },
        "preprocessing_cache_version": PREPROCESS_CACHE_VERSION,
        "preprocessing_cache_keys": {config.arm_id: config_key(config) for config in ARM_CONFIGS.values()},
    }

    results = {
        "schema_version": 1,
        "status": "pre-registered A1 experimental results; not updated display models",
        "generated_at": _utc_now(),
        "provenance": provenance,
        "protocol": {
            "groups": GROUP_CHANNELS,
            "arms": {arm_id: asdict(config) for arm_id, config in ARM_CONFIGS.items()},
            "fixed_configs": {"eegnet": EEGNET_CONFIG, "psd_ml": PSD_CONFIG, "csp_lda": {"components": 2, "band_arms": ["1-40", "8-30"]}},
            "decision_rule": risk_warning["rule"],
            "S030_excluded": True,
        },
        "rank_diagnostics": rank_diagnostics,
        "eog_proxy_by_config": eog_proxy_by_config,
        "signal_rms_uv_summary": signal_rms_uv_summary,
        "risk_warning": risk_warning,
        "primary_results": {
            "eegnet": {
                group: arm_results[f"primary_{group}__eegnet"]
                for group in ("all16", "frontal5", "central11")
            },
            "psd_ml": {
                group: arm_results[f"primary_{group}__psd_ml"]
                for group in GROUP_ORDER
            },
            "pure_motor3_eegnet": arm_results["primary_pure_motor3__eegnet"],
        },
        "arm_results": arm_results,
        "paired_comparisons": comparisons,
        "audit_notes": {
            "primary_inference_rule_only": "Only the pre-registered frontal risk-warning rule is a decision rule; all other contrasts are descriptive/exploratory and no multiplicity-adjusted claims are made.",
            "S030": "Excluded from all A1 preprocessing, training, evaluation, bootstrap, thresholds and reporting metrics.",
            "no_hyperparameter_tuning": "Fixed hyperparameters/epochs/folds from A1_PREREGISTRATION.md; no post-hoc tuning to improve scores.",
            "undefined_metrics": "All required subject scores and fold metrics were defined; any None values in JSON are preserved rather than imputed.",
            "auto_exclusion": "ICA flagged arm uses the pre-registered un-reviewed research-demo auto-exclusion rule for both training and inference.",
        },
    }

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    (out_path / "fold_manifest.json").write_text(
        json.dumps(fold_manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    (out_path / "a1_results.json").write_text(
        json.dumps(results, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    (out_path / "subject_scores.csv").write_text(_subject_scores_csv(results), encoding="utf-8")
    (out_path / "A1_REPORT.md").write_text(build_markdown_report(results), encoding="utf-8")
    (out_path / "SHA256SUMS").write_text(_sha256sums(out_path), encoding="utf-8")
    return results


def _subject_scores_csv(results: dict[str, Any]) -> str:
    lines = ["arm_id,model,group,reference,band,ica_mode,subject,subject_balanced_accuracy"]
    for key, result in sorted(results["arm_results"].items()):
        for subject in EVAL_SUBJECTS:
            lines.append(
                ",".join(
                    [
                        result["arm_id"],
                        result["model"],
                        result["group"],
                        result["reference"],
                        result["band_hz"][0].__str__() + "-" + result["band_hz"][1].__str__(),
                        result["ica_mode"],
                        subject,
                        f"{result['subject_scores'][subject]:.6f}",
                    ]
                )
            )
    return "\n".join(lines) + "\n"


def _sha256sums(out_path: Path) -> str:
    lines = []
    for name in ("fold_manifest.json", "a1_results.json", "subject_scores.csv", "A1_REPORT.md"):
        lines.append(f"{_sha256_file(out_path / name)}  {name}")
    return "\n".join(lines) + "\n"


def _fmt(value: Any, digits: int = 4) -> str:
    if value is None:
        return "n/a"
    if isinstance(value, (int, float)):
        return f"{float(value):.{digits}f}"
    return str(value)


def _metric_row(result: dict[str, Any]) -> list[str]:
    boot = result["bootstrap"]
    fold_ba = ", ".join(_fmt(v, 3) for v in result["fold_balancedAccuracy"])
    pooled = result["pooled_out_of_fold"]
    return [
        result["arm_id"],
        result["model"],
        result["role"],
        str(result["n_trials"]),
        fold_ba,
        f"{_fmt(result['fold_balancedAccuracy_mean'])} ± {_fmt(result['fold_balancedAccuracy_std'])}",
        f"{_fmt(boot['mean_subject_balancedAccuracy'])} [{_fmt(boot['ci95_lower'])}, {_fmt(boot['ci95_upper'])}]",
        _fmt(pooled.get("aurocMacro")),
        _fmt(pooled.get("accuracy")),
    ]


def build_markdown_report(results: dict[str, Any]) -> str:
    prov = results["provenance"]
    risk = results["risk_warning"]
    arms = results["arm_results"]
    lines: list[str] = []
    lines += [
        "# A1 Pre-Registered Experiment Report — EEGMMIDB Confound & Robustness Checks",
        "",
        f"Generated (UTC): {results['generated_at']}",
        "",
        "> **Research/education only.** Not a clinical diagnostic device; not for emotion recognition; no clinical accuracy is claimed.",
        "",
        "## 0. Decision-relevant summary",
        "",
        f"- **Risk-warning rule outcome:** {'TRIGGERED — possible ocular/gaze/EMG/cue-processing/non-motor confound warning required' if risk['triggered'] else 'NOT TRIGGERED — no clear above-chance frontal signal detected under the pre-registered criterion (not detected ≠ eye influence excluded)'}",
        f"- EEGNet Frontal 5: mean subject BA = {_fmt(risk['eegnet_frontal5']['mean_subject_balancedAccuracy'])}, subject-bootstrap 95% CI = [{_fmt(risk['eegnet_frontal5']['ci95_lower'])}, {_fmt(risk['eegnet_frontal5']['ci95_upper'])}], triggered = {risk['eegnet_frontal5']['triggered']}",
        f"- PSD+ML Frontal 5: mean subject BA = {_fmt(risk['psd_ml_frontal5']['mean_subject_balancedAccuracy'])}, subject-bootstrap 95% CI = [{_fmt(risk['psd_ml_frontal5']['ci95_lower'])}, {_fmt(risk['psd_ml_frontal5']['ci95_upper'])}], triggered = {risk['psd_ml_frontal5']['triggered']}",
        f"- Required wording: {risk['required_wording']}",
        "- S030 was excluded from all A1 data access, folds, training, evaluation, bootstrap, and decisions.",
        "- Only the pre-registered frontal risk-warning rule is used for inference; all other contrasts are exploratory/descriptive.",
        "",
        "## 1. Provenance & pre-registration adherence",
        "",
        f"- Base git commit: `{prov['base_git_commit']}` (worktree clean at run: {prov['git_worktree_clean_at_run']})",
        f"- A1 code file: `{prov['a1_code_file']}` SHA-256 `{prov['a1_code_sha256']}`",
        f"- Pre-registration: `{prov['preregistration_file']}` SHA-256 `{prov['preregistration_sha256']}`",
        f"- Dataset manifest SHA-256: `{prov['manifest_sha256']}`; included files: {prov['included_file_count']} (S001-S029 runs 4/8/12 only); excluded manifest entries: {prov['excluded_manifest_entries_count']}",
        f"- Included files identity hash: `{prov['included_identity']}`",
        f"- Fold manifest SHA-256: `{prov['fold_manifest']['fold_manifest_sha256']}`; folds: {prov['fold_manifest']['k_folds']}, seed: {prov['fold_manifest']['seed']}",
        f"- Bootstrap: unit={prov['bootstrap']['unit']}, method={prov['bootstrap']['method']}, replicates={prov['bootstrap']['replicates']}, seed={prov['bootstrap']['seed']}, two-sided {prov['bootstrap']['lower_percentile']}–{prov['bootstrap']['upper_percentile']} percentiles; per-subject score = {prov['bootstrap']['per_subject_score']}",
        f"- Environment: Python {prov['environment']['python']}, MNE {prov['environment']['mne']}, Torch {prov['environment']['torch']}, NumPy {prov['environment']['numpy']}, device {prov['environment']['device']}",
        "- Pre-registration compliance: fixed groups/hyperparameters/epochs/folds; raw-first group selection; within-group average reference; no ICA for primary ablation arms; separately trained mode-consistent ICA comparison; no post-hoc tuning; S030 untouched; no display artifacts updated.",
        "",
        "## 2. Rank, EOG proxy and ICA diagnostics",
        "",
        "Effective rank uses centered channel covariance eigenvalues and threshold `max_eigenvalue * 1e-9`; average-referenced C-channel data has expected rank C-1; no-reference data expected rank C. All 87 included files per config are summarized.",
        "",
        "| Config | Channels | Reference | Band | Rank distribution (files) | Expected rank | Unexpected-rank files | Min above-threshold rel | Max below-threshold rel | EOG proxy | ICA components / excluded count |",
        "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |",
    ]
    for arm_id in sorted(results["rank_diagnostics"]):
        item = results["rank_diagnostics"][arm_id]
        rank = item["rank"]
        cfg = item["config"]
        channels = ", ".join(item["channels"])
        rank_dist = ", ".join(f"{k}:{v}" for k, v in sorted(rank["rank_distribution"].items(), key=lambda kv: int(kv[0])))
        ica = item.get("ica_diagnostics")
        ica_text = "none (no ICA)"
        if ica:
            ncomp = ", ".join(f"{k}:{v}" for k, v in sorted(ica["n_components_distribution"].items(), key=lambda kv: int(kv[0])))
            exc = ", ".join(f"{k}:{v}" for k, v in sorted(ica["excluded_count_distribution"].items(), key=lambda kv: int(kv[0])))
            ica_text = f"{ncomp} components; excluded {exc}; mean RMS {ica['mean_before_rms_uv']}→{ica['mean_after_rms_uv']} µV"
        lines.append(
            "| "
            + " | ".join(
                [
                    arm_id,
                    channels,
                    cfg["reference"],
                    f"{cfg['band_low_hz']:g}-{cfg['band_high_hz']:g} Hz",
                    rank_dist,
                    str(rank["expected_rank_avg_reference"]),
                    str(len(rank["files_with_unexpected_rank"])),
                    _fmt(rank["min_above_threshold_relative"], 6),
                    _fmt(rank["max_below_threshold_relative"], 6),
                    ", ".join(item["eog_proxy_channels"]) or "none",
                    ica_text,
                ]
            )
            + " |"
        )
    lines += [
        "",
        "Notes: pure-motor 3 channels after within-group average reference has expected rank 2; without re-reference expected rank 3. Central/pure-motor groups have no Fp1/Fp2 proxy (resolved by name, not positional slicing).",
        "",
        "## 3. Primary results (EEGNet, primary preprocessing: within-group average reference, no ICA)",
        "",
        "Subject-level out-of-fold balanced accuracy is calculated for each subject from all of that subject's out-of-fold trials (45 trials/subject), then averaged over the 29 subjects; 95% CI is subject-level percentile bootstrap (10,000 resamples, seed 42). Fold BA is per-fold validation balanced accuracy; fold4 high values should be checked against subject-level scores below.",
        "",
    ]
    primary_eegnet = results["primary_results"]["eegnet"]
    lines += [
        "| Arm | Model | Role | Trials | Per-fold BA (folds 0–4) | Fold BA mean ± std | Subject mean BA [95% CI] | Pooled AUROC | Pooled accuracy |",
        "| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: |",
    ]
    for group in ("all16", "frontal5", "central11"):
        lines.append("| " + " | ".join(_metric_row(primary_eegnet[group])) + " |")
    lines += [
        "",
        "### Frontal risk-warning rule (pre-registered, only inference rule)",
        "",
        f"- Rule: {risk['rule']}.",
        f"- EEGNet Frontal 5: mean subject BA **{_fmt(risk['eegnet_frontal5']['mean_subject_balancedAccuracy'])}**, 95% CI **[{_fmt(risk['eegnet_frontal5']['ci95_lower'])}, {_fmt(risk['eegnet_frontal5']['ci95_upper'])}]**, lower > 0.50: **{risk['eegnet_frontal5']['triggered']}**.",
        f"- PSD+ML Frontal 5 (secondary): mean subject BA **{_fmt(risk['psd_ml_frontal5']['mean_subject_balancedAccuracy'])}**, 95% CI **[{_fmt(risk['psd_ml_frontal5']['ci95_lower'])}, {_fmt(risk['psd_ml_frontal5']['ci95_upper'])}]**, lower > 0.50: **{risk['psd_ml_frontal5']['triggered']}**.",
        f"- Required conclusion: **{risk['required_wording']}**",
        "- A triggered threshold is a risk flag only, not proof of eye movement; failure to trigger is 'not detected', never 'eye movement excluded'. Central performance alone never proves absence of ocular/cue confounds. Fp1/Fp2 are only a frontal proxy, not EOG ground truth.",
        "",
        "## 4. Secondary / exploratory results (all groups, reference sensitivity, ICA, CSP bands)",
        "",
        "| Arm | Model | Role | Trials | Per-fold BA (folds 0–4) | Fold BA mean ± std | Subject mean BA [95% CI] | Pooled AUROC | Pooled accuracy |",
        "| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: |",
    ]
    ordered_arm_ids = [
        "primary_all16",
        "primary_frontal5",
        "primary_central11",
        "primary_pure_motor3",
        *[f"noref_{g}" for g in GROUP_ORDER],
        "ica_flagged_all16",
        "csp_8_30_all16",
    ]
    emitted: set[str] = set()
    for arm_id in ordered_arm_ids:
        for model_name in ("eegnet", "psd_ml", "csp_lda"):
            key = f"{arm_id}__{model_name}"
            if key in arms and key not in emitted:
                emitted.add(key)
                lines.append("| " + " | ".join(_metric_row(arms[key])) + " |")
    # CSP 1-40 is primary_all16__csp_lda; mention alias separately.
    lines += [
        "",
        "Note: CSP 1–40 Hz All-16 result is `primary_all16__csp_lda` (same data/folds; alias `csp_1_40_all16`); CSP 8–30 Hz is `csp_8_30_all16__csp_lda`. ICA flagged arm is trained/evaluated separately from no-ICA (`primary_all16`); no cross-mode inference comparison is used.",
        "",
        "### Paired subject-level bootstrap differences (exploratory)",
        "",
        "Paired differences use the same subject resample indices (10,000 resamples, seed 42, percentile two-sided 95% CI) on subject-level out-of-fold balanced accuracy. Positive = left minus right. These are descriptive/exploratory, not multiplicity-adjusted confirmatory tests.",
        "",
        "| Contrast | Left | Right | Mean ΔBA | 95% CI |",
        "| --- | --- | --- | ---: | --- |",
    ]
    for comp in results["paired_comparisons"]:
        lines.append(
            f"| {comp['name']} | {comp['left']} | {comp['right']} | {_fmt(comp['mean_difference'])} | [{_fmt(comp['ci95_lower'])}, {_fmt(comp['ci95_upper'])}] |"
        )
    lines += [
        "",
        "## 5. Subject-level results and outliers",
        "",
        "Full per-subject out-of-fold balanced accuracy for all arms is in `a1_results.json` and `subject_scores.csv`. Summary below for primary arms (subject-level scores, sorted range; full 29 values in CSV).",
        "",
        "| Arm | Model | min | Q1 | median | Q3 | max | Subject scores (S001→S029) |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    for group in ("all16", "frontal5", "central11", "pure_motor3"):
        for model_name in ("eegnet", "psd_ml"):
            key = f"primary_{group}__{model_name}"
            if key in arms:
                r = arms[key]
                scores = np.asarray([r["subject_scores"][s] for s in EVAL_SUBJECTS], dtype=np.float64)
                q1, median, q3 = np.percentile(scores, [25, 50, 75])
                joined = ", ".join(f"{s}:{r['subject_scores'][s]:.3f}" for s in EVAL_SUBJECTS)
                lines.append(
                    f"| {r['arm_id']} | {model_name} | {scores.min():.3f} | {q1:.3f} | {median:.3f} | {q3:.3f} | {scores.max():.3f} | {joined} |"
                )
    lines += [
        "",
        "## 6. Fold-level details and confusion matrices",
        "",
        "Every fold's full metrics (accuracy, balanced accuracy, macro F1, AUROC, log loss, ECE, Brier, confusion matrix, per-class metrics, class counts, train/validation subjects, CSP legacy-helper check) are recorded in `a1_results.json` under `arm_results[arm].folds`. Per-fold confusion matrices are included there.",
        "",
        "## 7. Descriptive proxy/signal summaries (descriptive only; no causal claim)",
        "",
        "| Arm config | Channel mean RMS µV (continuous processed signal) |",
        "| --- | --- |",
    ]
    for arm_id in sorted(results["signal_rms_uv_summary"]):
        summary = results["signal_rms_uv_summary"][arm_id]
        vals = ", ".join(f"{ch}:{v['mean']:.2f}" for ch, v in summary.items())
        lines.append(f"| {arm_id} | {vals} |")
    lines += [
        "",
        "Fp1/Fp2 are only frontal proxy references for rule-based ICA flagging, not EOG ground truth; these RMS summaries are descriptive and do not establish causality or rule out ocular/cue confounds.",
        "",
        "## 8. Deviations / failures / limitations",
        "",
        "- No pre-registered hyperparameter or experimental condition was changed after observing results.",
        "- No failed/undefined required subject score occurred; any `n/a` in tables represents an undefined optional metric (e.g., CSP AUROC not computed by helper) and is preserved in JSON.",
        "- A1 does not update the display model artifacts or retrain artifacts; these are analysis results only. Model Card/README risk-warning update is required if `risk_warning.triggered` is true (see section 0).",
        "- Small number of subjects (29) and trials; subject-level CI is wide and research-only.",
        "- Ocular/gaze/EMG/cue-processing confounds are not proven absent by any null/negative result; Fp1/Fp2 are proxy only.",
        "",
    ]
    return "\n".join(lines)


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="MIA A1 pre-registered EEG confound experiments")
    parser.add_argument("--manifest", default="/Users/leesolomon/projects/mia/datasets/manifests/eegmmidb/1.0.0.json")
    parser.add_argument("--data-root", default="/Users/leesolomon/projects/mia/var/mia-data/raw/eegmmidb/1.0.0")
    parser.add_argument("--cache-dir", default="var/eeg-demo/a1-cache")
    parser.add_argument("--out-dir", default="eeg_demo/a1_results")
    parser.add_argument("--phase", choices=("preprocess", "run", "all"), default="all")
    parser.add_argument("--force-preprocess", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.phase == "preprocess" and args.force_preprocess:
        # Force is intentionally explicit; pre-registered configs unchanged.
        records, manifest_sha, _ = load_a1_records(args.manifest, args.data_root)
        for config in ARM_CONFIGS.values():
            preprocess_config(records, config, args.cache_dir, manifest_sha=manifest_sha, force=True)
        return 0
    run_all_experiments(
        manifest_path=args.manifest,
        data_root=args.data_root,
        cache_dir=args.cache_dir,
        out_dir=args.out_dir,
        phase=args.phase,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
