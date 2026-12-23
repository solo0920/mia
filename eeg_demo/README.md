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

The container runs CPU-only PyTorch (no GPU/NVIDIA required), includes the model artifacts and held-out sample `S030R04.edf`, and stores compact report JSON under the `eeg-demo-data` volume (`/data`). The Compose service uses the fixed container name `mia-eeg-demo` and labels `com.mia.service=eeg-demo` so MIA Workstation can detect and manage it.

### From MIA Workstation (one-click demo)

Open MIA Workstation and click the **Docker** whale icon in the left nav rail. The aside lists current containers plus an **EEG Demo 服務** card:

- Click **啟動 EEG Demo** to run `docker compose -f eeg_demo/docker-compose.yml -p mia-eeg-demo up -d` (uses `--build` only on first run when `mia-eeg-demo:local` is missing; falls back to `docker run` with the existing image when no compose file is found).
- Click **開啟 Demo** to open `http://127.0.0.1:8000` in the browser.
- Click **停止** to stop the container. The main area shows live container details, ports, mounts, redacted env, labels and auto-refreshing logs for any selected container.

Override compose discovery with `MIA_EEG_DEMO_COMPOSE=/path/to/docker-compose.yml` or `MIA_EEG_DEMO_DIR=/path/to/eeg_demo`; override the published port with `MIA_EEG_DEMO_PORT` (default `8000`).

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
| ICA artifact review | **reuses** `backend/denoising/ica.py` (`fit_ica`, `find_artifact_components`, `apply_ica_clean`) | symmetric FastICA seed 42; **rank-aware** components = effective rank after average reference (16 channels → 15; relative eigenvalue tolerance 1e-9); frontal proxy `Fp1/Fp2` (resolved by channel name, never positional slice) correlation ≥ 0.8 or kurtosis ≥ 8 flags candidates; no `mne-icalabel`; `ica_mode=flagged` auto-excludes candidate components (un-reviewed research-demo rule, consistent train/infer); `ica_mode=none` is **review-only**: waveforms + ICA components, no predictions/PSD/evaluation |
| Epochs | MNE `Epochs` | T1/T2 annotations, 0.5–3.5 s, baseline=None, reject_by_annotation=True → `N × 16 × 385` |
| Band features / PSD curve | **reuses** `backend/server/analysis.py` `compute_band_features`; MNE Welch curve for plotting | δ/θ/α/β/γ absolute + relative powers; PSD features = 16 channels × 5 bands × (log10 abs + relative) = 160-dim |
| PSD+ML | PyTorch one-layer linear softmax classifier (Adam; not logistic regression) | standardized with train-only mean/std; v0.2.0 rank-aware CV balanced accuracy 0.555 ± 0.033, S030 holdout 0.530 |
| EEGNet | **reuses** `backend/training/eegnet.py` `build_eegnet` | 16×385 input, per-epoch/channel z-score, seed 42; v0.2.0 rank-aware CV balanced accuracy 0.677 ± 0.050, S030 holdout 0.661 |
| Baseline evaluation | **reuses** `backend/pytorch_workbench/automation/baselines.py` `evaluate_csp_lda` | CSP+LDA v0.2.0 CV balanced accuracy 0.561 ± 0.019; S030 holdout 0.500 |
| Metrics | **reuses** `backend/pytorch_workbench/metrics.py` | accuracy, balanced accuracy, macro F1, AUROC, ECE, confusion matrix |
| Report | `eeg_demo/pipeline.py` | input SHA-256, params, model manifest/artifact SHA-256, preprocessing/ICA details, predictions, environment, timing, deterministic `result_fingerprint` |

### ICA honesty notes and current design rules

- EEGMMIDB has **no dedicated EOG channels**; `Fp1/Fp2` filtered signals are used only as a *frontal blink proxy* for rule-based candidate flagging. This is not EOG ground truth. Proxy indices are resolved by channel name, never by slicing `[:2]`; channel groups without `Fp1/Fp2` have no proxy and use kurtosis-only rules if ICA is run.
- **Rank-aware component count:** after average referencing 16 channels have rank 15. `eeg_demo` computes the effective covariance rank (relative eigenvalue tolerance 1e-9) and passes 15 to shared `fit_ica` instead of asking for 16 components. Eigenvalues/rank are recorded in the report. The shared `backend/denoising/ica.py` module is intentionally not modified; upstream issue: <https://github.com/solo0920/mia/issues/1> (also in [`KNOWN_ISSUES.md`](KNOWN_ISSUES.md)).
- **Auto-exclusion disclosure:** in `ica_mode=flagged` (default and training mode), rule-flagged candidate components are **automatically excluded** as an **un-reviewed research-demo rule** and used consistently in training and inference. This differs from the shared backend module's manual-review contract; it is not a clinical artifact classifier and the source EDF is never modified.
- **`ica_mode=none` is review-only:** it returns waveforms and ICA component diagnostics only; **model predictions, confidence, PSD scoring and evaluation references are disabled** and the UI hides the prediction/PSD panels. Do not compare `flagged` and `none` prediction scores from the shipped model; ICA vs no-ICA comparisons must use separately trained, mode-consistent models (pre-registered in [`A1_PREREGISTRATION.md`](A1_PREREGISTRATION.md)).
- **Possible non-motor confounds:** EEGMMIDB cues are lateralized visual targets; left/right motor-imagery scores may reflect ocular movements, gaze direction, blinks, EMG, cue-processing, attention or other non-motor sources. Central-channel performance alone cannot rule out eye influence; `Fp1/Fp2` are only a proxy. Pre-registered A1 channel ablation/confound checks were executed as a post-v0.2.0 analysis (see [A1 results](#a1-pre-registered-confound-check-results-post-v020-analysis-display-model-weights-unchanged)); the risk-warning rule **TRIGGERED** for EEGNet Frontal-5.

## Models and evaluation protocol

See [`artifacts/MODEL_CARD.md`](artifacts/MODEL_CARD.md) and [`artifacts/model_manifest.json`](artifacts/model_manifest.json).

- Training data: EEGMMIDB manifest `datasets/manifests/eegmmidb/1.0.0.json`, verified per-file SHA-256; 90 files referenced (30 subjects × runs 4/8/12), 1350 epochs total. **Artifacts v0.2.0** were retrained from scratch after the rank-aware ICA fix (16 channels → 15 components); hyperparameters were not changed to match old v0.1.0 metrics. Old v0.1.0 metrics are superseded and not shown here.
- **Subject-wise 5-fold CV** on `S001–S029` (no subject appears in both train and validation; all 29 subjects validated exactly once per model).
- **S030 is held out from final training** and used for the bundled demo (`samples/S030R04.edf`) and a single-subject holdout evaluation. It is a **demo fixture only** (45 trials across three runs; the bundled R04 file has ~15 trials), not evidence of model generalisation, external validity or clinical performance.
- **Hyperparameter provenance:** settings in `training.py` were held fixed across all folds and holdout in this run, with no early stopping or per-fold selection. EEGNet `epochs=12` was copied from the existing MIA default in `backend/training/train.py`, not tuned for this demo. However, there is no independent pre-registration or tuning log proving the initial WIP constants were chosen before seeing prior CV/holdout results; [`A1_PREREGISTRATION.md`](A1_PREREGISTRATION.md) only constrains future experiments. Initial pre-rank-fix artifacts are superseded; all artifacts were retrained after the rank-aware ICA fix without tuning to match old metrics.
- **Confound limitations:** do not interpret scores as proof that eye movements or other non-motor cues are absent. See model card and A1 pre-registration.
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
| `POST` | `/api/v1/demo/jobs` | multipart `file` (`.edf`, max 50 MB default) + form `ica_mode` (`flagged` default; `none` review-only, no predictions/PSD) → 202 job |
| `POST` | `/api/v1/demo/jobs/sample?ica_mode=flagged` | run bundled held-out `S030R04.edf` → 202 job |
| `GET` | `/api/v1/demo/jobs/{job_id}` | status/progress/stage/error/result (`visuals` + `report`) |
| `GET` | `/api/v1/demo/jobs/{job_id}/report` | download compact Pipeline Report JSON (completed jobs only) |

Uploaded temp files are deleted after analysis. Only compact report JSON is persisted (`var/eeg-demo/reports/<job_id>.json` locally or `/data/reports/` in Docker) and pruned to a bounded count. Model artifacts are loaded after verifying SHA-256 against `artifacts/model_manifest.json`.

**Local demo limits (not a production service):**

- Environment limits: `MIA_EEG_DEMO_MAX_UPLOAD_MB` (default 50), `MIA_EEG_DEMO_MAX_ACTIVE_JOBS` (default 4), `MIA_EEG_DEMO_MAX_JOBS` (default 32 in-memory jobs, oldest terminal jobs evicted), `MIA_EEG_DEMO_MAX_REPORTS` (default 100 report files on disk).
- Requests with an oversized `Content-Length` are rejected before multipart parsing; body size is also checked while streaming to disk.
- **Authentication / rate limiting: none.** Intended for local loopback demo only (`docker-compose.yml` binds `127.0.0.1`). If exposed beyond localhost, put it behind an authenticated reverse proxy; do not expose Uvicorn directly.
- The model manifest hash is reported/verified against its artifacts, but is not externally signed/pinned; this is a known limitation.
- Single-worker serialized job queue; results/reports are bounded by count/TTL-less eviction (no time-based TTL).

### Pipeline Report contents

`schema_version`, `run_id`, `created_at`, `input` (filename, SHA-256, size, source metadata, selected channels), `task`, `parameters`, `environment`, `review_only` + `review_only_reason`, `models` (manifest hash, artifact hashes, versions, CV/holdout metrics; `null` in review-only mode), `preprocessing` (shapes, trial counts; epoch fields `null` in review-only mode), `ica` (rank/eigenvalues, full component table, excluded/flagged, RMS before/after, clean hash, auto-exclusion disclosure, proxy channels), `psd` (`null` in review-only mode), `predictions` (PSD+ML & EEGNet probabilities, per-trial results; `null` in review-only mode), `evaluation_reference` (`null` in review-only mode), `stages`, `total_duration_ms`, deterministic `result_fingerprint`, `notices`.

## Web UI

Offline vanilla HTML/CSS/JS (`static/`), no CDN or build step. Shows:

- upload / run held-out sample / ICA mode toggle / re-run current source
- `ica_mode=flagged`: PSD+ML and EEGNet predictions, confidence, trial accuracy, per-trial table; waveform viewer Raw / Filtered / ICA cleaned / Filtered vs ICA cleaned; PSD curve + five-band powers; Pipeline Report JSON viewer/download
- `ica_mode=none` (review-only): review banner + waveforms + ICA component diagnostics only; summary/prediction/PSD panels hidden; no model predictions or evaluation metrics returned
- job progress and structured errors
- ICA component diagnostics, flagged candidates, excluded components, RMS before/after, effective rank, auto-exclusion/proxy disclosure
- research-only disclaimer, confound wording, and ODC-By attribution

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

**New (this demo):** `eeg_demo/` orchestration adapter, preprocessing config adapter (MNE), rank-aware ICA adapter (without modifying shared module), PSD linear-softmax model, training/eval CLI, Job API, Web UI, Docker Compose, artifacts, tests, docs, A1 pre-registration. Existing Electron workstation (`src/`, MIA backend endpoints) is untouched.

## A1 pre-registered confound check results (post-v0.2.0 analysis; display model weights unchanged)

Full results: [`a1_results/A1_REPORT.md`](a1_results/A1_REPORT.md), [`a1_results/a1_results.json`](a1_results/a1_results.json), [`a1_results/subject_scores.csv`](a1_results/subject_scores.csv), [`a1_results/fold_manifest.json`](a1_results/fold_manifest.json), and [`a1_results/SHA256SUMS`](a1_results/SHA256SUMS). Protocol: [`A1_PREREGISTRATION.md`](A1_PREREGISTRATION.md). S030 was never opened, hashed, trained, evaluated, or used in A1; all numbers are subject-wise 5-fold CV on S001–S029 (87 EDF files × runs 4/8/12, 29 subjects, 45 out-of-fold trials/subject).

**Risk-warning rule (pre-registered): TRIGGERED.** Subject-level out-of-fold balanced accuracy (BA), subject percentile bootstrap 95% CI (10,000 resamples, seed 42, 2.5–97.5 percentiles):

| Arm (primary preprocessing: within-group average reference, no ICA) | Model | Subject mean BA | 95% CI | Risk rule (CI lower > 0.50) |
| --- | --- | ---: | --- | --- |
| All 16 channels | EEGNet | 0.6784 | [0.6396, 0.7181] | (reference) |
| Frontal 5 (`Fp1,Fp2,F3,Fz,F4`) | EEGNet | **0.6579** | **[0.6177, 0.6986]** | **TRIGGERED** |
| Central/centroparietal 11 | EEGNet | 0.6719 | [0.6356, 0.7091] | (region comparison) |
| Pure motor 3 (`C3,Cz,C4`, exploratory) | EEGNet | 0.6526 | [0.6128, 0.6921] | (exploratory) |
| Frontal 5 | PSD+ML | 0.5131 | [0.4917, 0.5346] | not triggered |

**Required disclosure:** because the EEGNet Frontal-5 arm is above chance with CI lower bound > 0.50, the model card and README explicitly flag **possible ocular, gaze, blink, EMG, cue-processing, attention, or other non-motor confounds**. Frontal-electrode-only performance shows that non-motor/cue-related signal carries above-chance information in this dataset/task; the All-16/Central-11 results cannot be attributed solely to motor-imagery decoding. Central 11 performing slightly higher (paired Frontal−Central ΔBA −0.014, 95% CI [−0.050, 0.025]) does **not** prove absence of eye influence. Fp1/Fp2 are only a frontal proxy, not EOG ground truth. A triggered threshold is a risk flag, not proof of a specific mechanism.

Other exploratory A1 findings (not primary claims): no-reference sensitivity was similar for EEGNet (All-16 0.6791 vs 0.6784; Frontal-5 0.6461 vs 0.6579; Central-11 0.6717 vs 0.6719); ICA flagged vs no-ICA separately trained EEGNet was 0.6756 vs 0.6784 (paired Δ −0.003, 95% CI [−0.024, 0.018]); CSP+LDA 8–30 Hz was 0.5836 vs 1–40 Hz 0.5292 (exploratory paired Δ +0.055, 95% CI [0.023, 0.085]). Rank diagnostics were stable across all 87 files (All16 avg-ref rank 15, Frontal5 rank 4, Central11 rank 10, Pure motor3 rank 2; no-ref ranks 16/5/11/3; ICA flagged 15 components; excluded counts varied 1–7 per file). Subject-level scores show fold 4's higher BA is driven by several subjects (e.g., S009, S018, S022) rather than one single subject; full 29-subject scores are in `subject_scores.csv`.

**Scope:** A1 did not modify model weights or artifact v0.2.0; these are analysis results only. Risk-warning disclosure is required for future portfolio/model-card use.

## Known limitations

- Only EEGMMIDB EDF, fixed 16 channels, runs 4/8/12 T1/T2; no other EEG tasks/datasets/formats.
- No real-time streaming; ICA is offline batch (non-causal).
- No artifact component topomaps in P0.
- Small research dataset; single-subject holdout is a demo fixture; not clinical; no external validation.
- **Possible ocular/gaze/EMG/cue-processing/non-motor confounds are not ruled out**; Fp1/Fp2 are only a frontal proxy, not EOG ground truth. A1 pre-registered channel ablation/confound experiments were executed post-v0.2.0 and the risk-warning rule **TRIGGERED** (EEGNet Frontal-5 0.6579, CI [0.6177, 0.6986]); see [`a1_results/A1_REPORT.md`](a1_results/A1_REPORT.md).
- **Initial hyperparameter provenance limitation:** `A1_PREREGISTRATION.md` was committed after the initial WIP artifacts; it constrains future A1 experiments only and cannot retroactively prove how initial constants (including EEGNet epochs=12) were chosen. For A1 runs, fixed config and pre-registration commit precede experiments.
- Shared `backend/denoising/ica.py` rank issue is tracked upstream at <https://github.com/solo0920/mia/issues/1>; demo passes rank-aware component count as a workaround and does not modify the shared module.
- Docker image uses CPU PyTorch (large image, no GPU path); first build downloads CPU torch + MNE.
- Local demo only: no authentication/rate limiting; bounded in-memory job store/report files; not a production service (see API limits above).

## Attribution, license scope and bundled sample disclaimer

- **Dataset**: EEG Motor Movement/Imagery Dataset (EEGMMIDB) 1.0.0, Schalk, G. (2009), PhysioNet, DOI [10.13026/C28G6P](https://doi.org/10.13026/C28G6P), source <https://physionet.org/content/eegmmidb/1.0.0/>.
- **License**: Open Data Commons Attribution License v1.0 (ODC-By 1.0), as published on PhysioNet for EEGMMIDB 1.0.0; license snapshot and attribution are included in [`samples/LICENSE-ODC-By-1.0.txt`](samples/LICENSE-ODC-By-1.0.txt) and [`samples/ATTRIBUTION.md`](samples/ATTRIBUTION.md). The bundled sample is redistributed under ODC-By 1.0 with attribution.
- **Bundled sample (`samples/S030R04.edf`)**: a single held-out subject S030 run 4 EDF used only as a **demo fixture** so the UI/Docker sample button and end-to-end tests work offline. Subject S030 is excluded from final model training, and this single file (15 trials) / single subject is **not evidence of model generalisation, external validity, or clinical performance**. It is not clinical validation data. Report generalisation claims only from cross-subject evaluation, and even then as research baselines.
