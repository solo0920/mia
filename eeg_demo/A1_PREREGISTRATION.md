# A1 Pre-Registration — EEGMMIDB Motor-Imagery Confound and Robustness Checks

- **Status:** pre-registered before any A1 experiment code or training run
- **Date (UTC):** 2026-12-23
- **Base WIP commit:** `19a2fedecfbe0162c93da97d5b05aa47d3064f58`
- **Scope:** `eeg_demo/` standalone MIA EEG Research Demo only; the shared module `backend/denoising/ica.py` is not modified in this phase.

## 1. Provenance disclosure (non-retroactive)

- The initial WIP artifacts (pre-rank-fix) used fixed settings in `eeg_demo/training.py`: PSD linear softmax (200 epochs, Adam lr 0.01, weight decay 1e-4), EEGNet (12 epochs, batch 32, Adam lr 0.001, F1=8, D=2, F2=16, kernel length 64, dropout 0.25), seed 42, and ICA thresholds 0.8/8.0.
- `epochs=12` for EEGNet was copied from the existing MIA default in `backend/training/train.py` (`DEFAULT_CONFIG["epochs"] = 12`), not obtained by tuning this demo. However, there is **no independent pre-registration, tuning log, or historical experiment record** proving that every initial setting was fixed before seeing CV or holdout results.
- This document only constrains future A1 experiments. It does **not** retroactively prove how the initial WIP settings were chosen.
- The A0 audit found the initial ICA component count (16) exceeded the numerical rank after average referencing (15). Current artifacts are therefore superseded; after the rank-aware fix all artifacts are retrained from scratch. No hyperparameters are changed to chase or reproduce prior metrics.

## 2. Dataset and fixed evaluation population

- Dataset: EEGMMIDB 1.0.0 (ODC-By 1.0), runs 4/8/12 only, T1 = left fist motor imagery, T2 = right fist motor imagery.
- Training/evaluation subjects for all A1 experiments: **S001–S029 only** (29 subjects; 3 runs × 15 trials = 45 trials/subject under no-epoch-rejection with the fixed settings).
- **S030 is excluded from every A1 experiment, fold, standardization fit, threshold decision, model selection, calibration, and reporting metric.** It remains a demo-only fixture and may only be used after all A1 decisions are fixed, clearly labelled post-hoc demo output.
- Manifest: `datasets/manifests/eegmmidb/1.0.0.json` with per-file SHA-256 verification before loading (existing `training.py` behavior). Record the manifest SHA-256 and included file hashes in every artifact manifest.
- Fixed folds: `backend.training.preprocess.build_subject_splits(metadata, k_folds=5, seed=42)` on S001–S029. The same five subject-wise folds (disjoint train/validation subjects, every subject validated exactly once) are used for every arm and model. Record the exact fold manifest and its SHA-256.

## 3. Channel groups and raw-first preprocessing

All channel selection happens on the raw recording **before** resampling, filtering, reference calculation, epoching, or ICA. No arm may derive its channels by subsetting data that was already average-referenced or ICA-cleaned across 16 channels.

| Arm | Channels | Role |
|---|---|---|
| All 16 | `Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4` | Primary reference group |
| Frontal 5 | `Fp1, Fp2, F3, Fz, F4` | Primary confound-check group |
| Central/centroparietal 11 | `Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4` | Primary region group |
| Pure motor 3 | `C3, Cz, C4` | Secondary/exploratory only |

All three channel groups partition the 16 channels; every listed channel exists in the original 16-channel set.

### Primary preprocessing for channel ablation (no ICA)

1. Select the group's channels from raw EDF.
2. Resample to 128 Hz (MNE).
3. Zero-phase FIR band-pass 1–40 Hz (`fir_design="firwin"`).
4. **Within-group average reference** computed only from that group's channels (e.g., Frontal 5 references five channels, Central 11 references eleven channels, Pure motor 3 references three channels).
5. **No ICA** is fitted or applied in any primary ablation arm.
6. Epochs from T1/T2 annotations: 0.5–3.5 s, baseline=None, reject_by_annotation=True → expected 385 samples at 128 Hz.

All-channel group uses the exact same settings, including no ICA, for fair comparison.

### Reference sensitivity (exploratory)

- Repeat channel arms with **no re-referencing** (keep original EDF reference): same raw-first channel selection, resample, 1–40 Hz FIR, no ICA.
- Primary comparisons use within-group average reference + no ICA; no-re-reference results are reported as sensitivity only.

### EOG-proxy handling

- `Fp1/Fp2` are resolved by channel name, never by positional slicing (`[:2]`).
- Only groups containing `Fp1` and `Fp2` (All 16 and Frontal 5) may use them as a frontal blink proxy for rule-based artifact flagging; groups without them record no EOG proxy and use kurtosis-only rules if ICA is ever run. Fp1/Fp2 are not EOG ground truth.

### Rank-aware ICA (only for the flagged/no-ICA comparison arm)

- The primary ablation arms and reference sensitivity arms have no ICA.
- For the separate all-16 ICA comparison arm, select channels from raw, resample 128 Hz, FIR 1–40 Hz, average reference within the 16 channels, then compute the centered channel covariance eigenvalues.
- Effective rank = number of eigenvalues strictly greater than `max_eigenvalue * 1e-9` (record the full eigenvalue spectrum and effective rank). FastICA components = effective rank (15 for the 16-channel average-referenced all-16 arm; any future average-referenced group would use C−1). Never floor zero/near-zero eigenvalues to fit extra components.
- FastICA seed 42, MIA `fit_ica`/`find_artifact_components`/`apply_ica_clean` reused; candidate rule: frontal proxy |correlation| ≥ 0.8 or kurtosis ≥ 8.0.
- **Research-demo auto-exclusion rule:** candidate components are automatically excluded when `ica_mode="flagged"` for both training and inference (consistent mode), with explicit disclosure that this is an un-reviewed research-demo rule and differs from the shared backend module's manual-review contract. The shared module is not modified.
- ICA flagged-vs-no-ICA comparison uses separately trained, mode-consistent models (training and inference preprocessing must match); never evaluate a flagged-trained model on no-ICA inputs as a comparison arm.
- `ica_mode="none"` is review-only in the product demo: it produces no model predictions and no PSD scoring; only waveforms and ICA diagnostics are shown.

## 4. Fixed model hyperparameters

All arms use the following fixed settings; no early stopping, no per-fold hyperparameter search, no class weighting, no test/holdout selection.

### EEGNet (primary model for channel ablation)

- Input: `[N, 1, C, 385]` epochs (C = channel group size), per-epoch/channel z-score normalization using that epoch's own mean/std (+1e-6 guard).
- Architecture/config: `F1=8`, `D=2`, `F2=16`, `kernel_length=64`, `dropout=0.25`, `n_classes=2`.
- Training: Adam `lr=0.001`, batch size 32, cross-entropy, **12 epochs**, seed `42 + fold_index`, deterministic permutation per epoch; final epoch state used.
- Reuses `backend/training/eegnet.py` `build_eegnet`.

### PSD + linear softmax (secondary/exploratory ablation model)

- Per epoch, uses MIA `backend/server/analysis.py` `compute_band_features` (Welch band powers for delta/theta/alpha/beta/gamma) to build a feature vector per channel/band:
  `log10(absolute_uv2 + 1e-6)` followed by relative band power → `C × 5 × 2` features (All 16 = 160; Frontal 5 = 50; Central 11 = 110; Pure motor 3 = 30).
- Model: one-layer linear softmax (`nn.Linear(input_dim, 2)`), not logistic regression. Adam `lr=0.01`, weight decay `1e-4`, full-batch, **200 epochs**, seed `42 + fold_index`.
- Standardization mean/std fit only on the training fold and frozen for validation predictions.

### CSP + LDA baseline (exploratory band comparison)

- Reuses MIA `evaluate_csp_lda`; All 16 channels; raw-first channel selection; within-group average reference; no ICA.
- Compare two independent raw-first band settings: **1–40 Hz vs 8–30 Hz** zero-phase FIR (re-filter from raw; never filter already filtered data). Same folds, seed 42; train-only fitting and standardization; report per-fold confusion matrix, balanced accuracy, accuracy, macro F1, log loss, and AUROC where defined. The existing baseline helper's lack of confusion matrix/AUROC must be supplemented in the A1 evaluation adapter.

## 5. Primary and exploratory comparisons

### Primary

1. **Channel ablation with EEGNet** under primary preprocessing (within-group average reference, no ICA), same folds:
   - All 16 channels
   - Frontal 5 channels
   - Central/centroparietal 11 channels
2. **Frontal confound risk-warning rule** (EEGNet Frontal 5 primary arm):
   - For each subject `s`, compute out-of-fold balanced accuracy `b_s` using all of that subject's out-of-fold trials.
   - Mean subject score = arithmetic mean of `b_s` over S001–S029.
   - Subject-level percentile bootstrap: resample the 29 subjects with replacement 10,000 times, RNG seed 42, compute the mean of resampled `b_s`, and take the 2.5th and 97.5th percentiles as the two-sided 95% CI.
   - If **CI lower bound > 0.50**, Model Card/README must explicitly flag possible ocular, gaze, blink, EMG, cue-processing, or other non-motor confounds.
   - Mean and per-fold metrics are reported but are **not** decision conditions.
   - Passing/failing this rule is a risk flag only: failure means "not detected", never "eye influence excluded". Central performing well never proves absence of eye influence.
   - Apply the same disclosed rule to the secondary PSD+ML frontal arm; if either frontal arm triggers, disclose the warning.

### Secondary / exploratory (reported, not primary claims)

- PSD+ML linear softmax across the same four channel groups.
- Pure motor `C3/Cz/C4` as a secondary exploratory group (never replaces Central 11 as primary).
- Reference sensitivity: within-group average reference vs no re-reference under the primary no-ICA settings.
- ICA flagged vs no-ICA on All 16 with separately trained, mode-consistent EEGNet and PSD+ML models.
- CSP+LDA 1–40 Hz vs 8–30 Hz (All 16, average reference, no ICA).
- Paired subject-level bootstrap differences (same 10,000 resamples, seed 42, percentile 95% CI) for exploratory contrasts; reported descriptively.
- Descriptive ocular/proxy signal summaries (e.g., Fp1/Fp2 amplitude) and per-fold confusion matrices; no causal claims.

Multiple exploratory comparisons may be reported; primary inference is limited to the pre-specified frontal risk-warning rule. No post-hoc selection of one favourable score or subgroup.

## 6. Reporting and safeguards

- Report per-fold metrics (balanced accuracy, accuracy, macro F1, AUROC where defined, confusion matrices), subject-level out-of-fold scores, class counts, mean subject score, and bootstrap 95% CI for every arm/model; do not pool epochs as independent samples for CI.
- If any required metric is undefined (e.g., missing class in a fold), report it explicitly and do not impute or drop the fold silently.
- All results (including lower or null findings) are recorded in the A1 report; artifacts/version hashes and code state are reported.
- No A1 model or preprocessing parameter changes after observing results; no changing epochs, learning rate, threshold, channel definitions, or folds to improve numbers.
- S030 remains untouched throughout A1; any later demo on `S030R04.edf` is labelled post-hoc demo-only and is not used for model selection, threshold decisions, or generalisation claims.

## 7. A1 acceptance outputs

- A1 implementation/adapter commits and full test results (including rank-aware ICA, review-only `none`, EOG proxy resolution, bounds).
- Fold manifest with hash, model artifact manifest(s) with SHA-256/version/config/cache-key provenance, per-fold and per-subject metrics, bootstrap results for the pre-registered rule and exploratory contrasts.
- Updated `MODEL_CARD.md`, README and research limitations stating explicitly that frontal-channel performance may reflect non-motor ocular/cue confounds and that Fp1/Fp2 are only a proxy, not EOG evidence.
- Separate A1 report comparing old WIP artifacts vs new rank-aware artifacts, without tuning to match old metrics.
