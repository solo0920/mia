# MIA — EEG Research Demo

Standalone, browser-accessible portfolio demo built as a **MIA research module** (independent from the Electron workstation). It demonstrates an end-to-end, reproducible EEG pipeline:

```
Raw EDF → MNE filter / average reference / resample → MIA FastICA + rule-based artifact review
        → T1/T2 epochs → PSD+ML (Welch band features) & EEGNet (time-domain) → Web UI + Pipeline Report
```

> **Research and education only.** Not a clinical diagnostic device; not for emotion recognition; no clinical or external accuracy is claimed.

## Quick start

### Docker (CPU, one command)

```bash
cd eeg_demo
docker compose up --build
# open http://127.0.0.1:8000
```

Or from the repository root:

```bash
docker compose -f eeg_demo/docker-compose.yml up --build
```

The container runs CPU-only PyTorch (no GPU/NVIDIA required), includes the model artifacts and held-out sample `S030R04.edf`, and stores compact report JSON under the `eeg-demo-data` volume (`/data`).

### Local development

```bash
# from repo root; use the existing .venv with MNE/PyTorch/FastAPI
.venv/bin/python -m uvicorn eeg_demo.server:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>.

### CLI (no server, useful for debugging)

```bash
.venv/bin/python -m eeg_demo.cli analyze eeg_demo/samples/S030R04.edf
.venv/bin/python -m eeg_demo.cli analyze eeg_demo/samples/S030R04.edf --ica-mode none --report-out /tmp/report.json
```

## Scope and data contract

- **Dataset**: EEGMMIDB 1.0.0, **runs 4/8/12 only** (T1 = left fist motor imagery, T2 = right fist motor imagery). Runs 6/10/14 (fists/feet) are intentionally excluded.
- **Format**: EDF only, fixed 16-channel montage: `Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4`.
- **Not supported in P0**: arbitrary EEG formats/montages, other datasets/tasks, real-time streaming, clinical use. Errors are structured (`UNSUPPORTED_FORMAT`, `MISSING_CHANNELS`, `MISSING_EVENTS`, `NO_EPOCHS`, `INVALID_ICA_MODE`, `MODEL_ARTIFACT_HASH_MISMATCH`, …).

## Pipeline details

| Stage | Implementation | Notes |
| --- | --- | --- |
| Read EDF + channel check | MNE `read_raw_edf` | canonicalizes `C3..` → `C3`; rejects missing channels |
| Filter / reference / resample | MNE FIR `firwin` 1–40 Hz, average reference, 128 Hz | zero-phase offline preprocessing |
| ICA artifact review | **reuses** `backend/denoising/ica.py` (`fit_ica`, `find_artifact_components`, `apply_ica_clean`) | symmetric FastICA, 16 components, seed 42; frontal proxy `Fp1/Fp2` correlation ≥ 0.8 or kurtosis ≥ 8 flags candidates; no `mne-icalabel` dependency so no 1–100 Hz/extended-infomax expectation conflict; `ica_mode=flagged` excludes candidates, `ica_mode=none` keeps all |
| Epochs | MNE `Epochs` | T1/T2 annotations, 0.5–3.5 s, baseline=None, reject_by_annotation=True → `N × 16 × 385` |
| Band features / PSD curve | **reuses** `backend/server/analysis.py` `compute_band_features`; MNE Welch curve for plotting | δ/θ/α/β/γ absolute + relative powers; PSD features = 16 channels × 5 bands × (log10 abs + relative) = 160-dim |
| PSD+ML | PyTorch linear softmax classifier | standardized with train-only mean/std; CV balanced accuracy ~0.547 (research baseline) |
| EEGNet | **reuses** `backend/training/eegnet.py` `build_eegnet` | 16×385 input, per-epoch/channel z-score, seed 42; CV balanced accuracy 0.676 ± 0.049, S030 holdout 0.655 |
| Baseline evaluation | **reuses** `backend/pytorch_workbench/automation/baselines.py` `evaluate_csp_lda` | CSP+LDA CV balanced accuracy ~0.558 |
| Metrics | **reuses** `backend/pytorch_workbench/metrics.py` | accuracy, balanced accuracy, macro F1, AUROC, ECE, confusion matrix |
| Report | `eeg_demo/pipeline.py` | input SHA-256, params, model manifest/artifact SHA-256, preprocessing/ICA details, predictions, environment, timing, deterministic `result_fingerprint` |

### ICA honesty notes

- EEGMMIDB has **no dedicated EOG channels**; `Fp1/Fp2` filtered signals are used as a *frontal blink proxy* for rule-based candidate flagging. Component diagnostics (variance, kurtosis, proxy correlation, mixing energy share, reasons, excluded status) are shown in the UI.
- Candidate flags are rule-assisted research markers, not a clinical artifact classifier and not automatic ground truth. The source EDF is never modified; only a derived cleaned signal is used for downstream output.

## Models and evaluation protocol

See [`artifacts/MODEL_CARD.md`](artifacts/MODEL_CARD.md) and [`artifacts/model_manifest.json`](artifacts/model_manifest.json).

- Training data: EEGMMIDB manifest `datasets/manifests/eegmmidb/1.0.0.json`, verified per-file SHA-256; 90 files (30 subjects × runs 4/8/12), 1350 epochs total.
- **Subject-wise 5-fold CV** on `S001–S029` (no subject appears in both train and validation; all 29 subjects validated exactly once per model).
- **S030 is held out from final training** and used for the bundled demo (`samples/S030R04.edf`) and holdout metrics.
- Hyperparameters fixed before holdout; single-subject holdout is high variance and not used for model selection.
- Reproduce artifacts:

```bash
.venv/bin/python -m eeg_demo.training \
  --manifest datasets/manifests/eegmmidb/1.0.0.json \
  --data-root var/mia-data/raw/eegmmidb/1.0.0 \
  --out eeg_demo/artifacts \
  --demo-subject S030
```

If local EEGMMIDB files are not materialized, run the MIA governance materialize command first (see root README) or point `--data-root` to your materialized `eegmmidb/1.0.0` directory.

## API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/` | Web UI |
| `GET` | `/health` | Service + verified model manifest info |
| `GET` | `/api/v1/demo/info` | Task, required channels, params, sample info, model metrics |
| `POST` | `/api/v1/demo/jobs` | multipart `file` (`.edf`, max 50 MB) + form `ica_mode` (`flagged`/`none`) → 202 job |
| `POST` | `/api/v1/demo/jobs/sample?ica_mode=flagged` | run bundled held-out `S030R04.edf` → 202 job |
| `GET` | `/api/v1/demo/jobs/{job_id}` | status/progress/stage/error/result (`visuals` + `report`) |
| `GET` | `/api/v1/demo/jobs/{job_id}/report` | download compact Pipeline Report JSON (completed jobs only) |

Uploaded temp files are deleted after analysis. Only compact report JSON is persisted (`var/eeg-demo/reports/<job_id>.json` locally or `/data/reports/` in Docker). Models are loaded after verifying SHA-256 against `artifacts/model_manifest.json`.

### Pipeline Report contents

`schema_version`, `run_id`, `created_at`, `input` (filename, SHA-256, size, source metadata, selected channels), `task`, `parameters`, `environment`, `models` (manifest hash, artifact hashes, versions, CV/holdout metrics), `preprocessing` (shapes, trial counts), `ica` (full component table, excluded/flagged, RMS before/after, clean hash), `psd` (band powers), `predictions` (PSD+ML & EEGNet probabilities, per-trial results), `evaluation_reference`, `stages`, `total_duration_ms`, deterministic `result_fingerprint`, `notices`.

## Web UI

Offline vanilla HTML/CSS/JS (`static/`), no CDN or build step. Shows:

- upload / run held-out sample / ICA mode toggle / re-run current source
- job progress and structured errors
- PSD+ML and EEGNet predictions, confidence, trial accuracy, per-trial table
- waveform viewer: Raw / Filtered / ICA cleaned / Filtered vs ICA cleaned, channel selector
- ICA component diagnostics, flagged candidates, excluded components, RMS before/after
- PSD curve with band shading + five-band relative/absolute powers
- Pipeline Report JSON viewer and download
- research-only disclaimer and ODC-By attribution

## Tests

```bash
.venv/bin/python -m pytest eeg_demo/tests -q
```

Tests cover direct pipeline, CLI, ICA mode differences, reproducibility/fingerprint, structured errors, input immutability, job API lifecycle/report download, UI static assets/no CDN, model artifact hash verification, subject-wise split invariants, S030 exclusion from final training, manifest hash validation, and Docker CPU config static checks.

## Reuse vs. new code

**Reused (not reimplemented):**

- ICA: `backend/denoising/ica.py`
- Welch band powers: `backend/server/analysis.py` (`compute_band_features`)
- EEGNet architecture: `backend/training/eegnet.py` (`build_eegnet`)
- CSP+LDA baseline: `backend/pytorch_workbench/automation/baselines.py` (`evaluate_csp_lda`)
- Classification metrics: `backend/pytorch_workbench/metrics.py`
- Canonical hashing: `backend/preprocessing_contract/sha256_canonical`

**New (this demo):** `eeg_demo/` orchestration adapter, preprocessing config adapter (MNE), PSD logistic model, training/eval CLI, Job API, Web UI, Docker Compose, artifacts, tests, docs. Existing Electron workstation (`src/`, MIA backend endpoints) is untouched.

## Known limitations

- Only EEGMMIDB EDF, fixed 16 channels, runs 4/8/12 T1/T2; no other EEG tasks/datasets/formats.
- No real-time streaming; ICA is offline batch (non-causal).
- No artifact component topomaps in P0.
- Small research dataset; single-subject holdout; not clinical; no external validation.
- Docker image uses CPU PyTorch (large image, no GPU path); first build downloads CPU torch + MNE.

## Attribution, license scope and bundled sample disclaimer

- **Dataset**: EEG Motor Movement/Imagery Dataset (EEGMMIDB) 1.0.0, Schalk, G. (2009), PhysioNet, DOI [10.13026/C28G6P](https://doi.org/10.13026/C28G6P), source <https://physionet.org/content/eegmmidb/1.0.0/>.
- **License**: Open Data Commons Attribution License v1.0 (ODC-By 1.0), as published on PhysioNet for EEGMMIDB 1.0.0; license snapshot and attribution are included in [`samples/LICENSE-ODC-By-1.0.txt`](samples/LICENSE-ODC-By-1.0.txt) and [`samples/ATTRIBUTION.md`](samples/ATTRIBUTION.md). The bundled sample is redistributed under ODC-By 1.0 with attribution.
- **Bundled sample (`samples/S030R04.edf`)**: a single held-out subject S030 run 4 EDF used only as a **demo fixture** so the UI/Docker sample button and end-to-end tests work offline. Subject S030 is excluded from final model training, and this single file (15 trials) / single subject is **not evidence of model generalisation, external validity, or clinical performance**. It is not clinical validation data. Report generalisation claims only from cross-subject evaluation, and even then as research baselines.
