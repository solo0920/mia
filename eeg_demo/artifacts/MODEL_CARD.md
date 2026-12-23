# Model Card — MIA EEG Research Demo

Generated: 2026-12-23T12:52:15Z
Artifact version: 0.2.0

> **Research and education demo only.** Not a clinical diagnostic device; not for emotion recognition; no clinical accuracy is claimed.

## Task and Data

- Dataset: EEG Motor Movement/Imagery Dataset (EEGMMIDB) 1.0.0, runs 4/8/12 only (T1 = left fist motor imagery, T2 = right fist motor imagery).
- Subjects: 30 total; final models trained on S001–S029; **S030 is held out** and used as the bundled demo sample (`S030R04.edf`).
- License: ODC-By 1.0. Attribution: Schalk et al., PhysioNet, DOI 10.13026/C28G6P.
- Dataset manifest SHA-256: `354ff5083ff12cbeb00c3d004a8ca2a96aa0187cf538a2a34091f7b6567dcd1c`.
- Training/evaluation manifest referenced 90 EDF files (87 training S001–S029 + 3 holdout evaluation S030); this repository commit bundles only the single public demo fixture `samples/S030R04.edf`. Full raw data is not included.
- Epochs: training 1305, holdout 45 (post-epoching counts). The single bundled R04 EDF has ~15 trials and is a demo fixture, not evidence of model generalisation.

## Preprocessing

- Fixed 16 channels: Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4.
- 1–40 Hz zero-phase FIR, average reference, resample 128 Hz.
- Rank-aware FastICA: component count = effective numerical rank after average reference (16 channels → 15 components; relative eigenvalue tolerance 1e-9), seed 42; never floors near-zero eigenvalues to fit extra components. The shared `backend/denoising/ica.py` module is not modified in this phase.
- Rule-based candidates: Fp1/Fp2 frontal proxy |correlation| ≥ 0.8 or kurtosis ≥ 8. **Auto-exclusion disclosure:** in `ica_mode=flagged` (training and default inference), rule-flagged candidates are automatically excluded as an un-reviewed research-demo rule. This differs from the shared backend module's manual-review contract and is used consistently in training/inference; it is not a clinical artifact classifier.
- `ica_mode=none` is review-only in this demo: it returns waveforms and ICA diagnostics but disables model predictions, confidence, PSD scoring and evaluation references. It cannot be used to compare ICA vs no-ICA; those comparisons require separately trained, mode-consistent models (see `A1_PREREGISTRATION.md`).
- Epochs: T1/T2 events, 0.5–3.5 s (385 samples at 128 Hz), baseline=None, reject_by_annotation=True.

## Evaluation Protocol

- 5-fold subject-wise cross-validation on subjects S001-S029; S030 held out from final training and evaluated once as demo subject.
- Same-subject data never appears in both train and validation folds.
- CSP+LDA baseline: MIA `evaluate_csp_lda` (research baseline, 1–40 Hz epochs).
- Hyperparameters (including EEGNet epochs=12, copied from the existing MIA default in `backend/training/train.py`) were fixed in code before this run and held fixed across folds/holdout; there is no independent pre-registration or tuning log proving initial WIP constants were chosen before seeing prior CV/holdout results. `A1_PREREGISTRATION.md` only constrains future experiments.

## Metrics (research only)

| Model | CV balanced accuracy (mean ± std) | CV AUROC (macro) | Holdout S030 balanced accuracy | Holdout accuracy |
| --- | --- | --- | --- | --- |
| PSD+ML (one-layer linear softmax on Welch band features; trained with Adam) | 0.555 ± 0.033 | 0.562 ± 0.024 | 0.530 | 0.533 |
| EEGNet (time-domain, 16×385) | 0.677 ± 0.050 | 0.732 ± 0.055 | 0.661 | 0.667 |
| CSP+LDA baseline | 0.561 ± 0.019 | n/a | 0.500 | 0.533 |

## Limitations and Confound Disclosure

- Small number of subjects/trials; single-subject holdout (S030, 45 trials; bundled R04 has ~15 trials) is high variance and is demo-only, not evidence of generalisation or clinical validity.
- **Possible non-motor confounds:** EEGMMIDB cues are lateralized visual targets; left/right motor-imagery scores may reflect ocular movements, gaze direction, blinks, EMG, cue-processing, attention or other non-motor sources. Fp1/Fp2 are only a frontal proxy, not EOG ground truth; central-channel performance alone cannot prove absence of eye influence.
- A1 pre-registered channel ablation and confound checks (raw-first per-group preprocessing; frontal/central/pure-motor groups; subject-level bootstrap risk-warning rule) are documented in `eeg_demo/A1_PREREGISTRATION.md`; results were executed post-v0.2.0 without changing model weights and the risk-warning rule **TRIGGERED** (see addendum below and `eeg_demo/a1_results/A1_REPORT.md`).
- Fixed channel set, fixed task (left/right fist motor imagery), EDF only; no other EEG tasks or clinical populations.
- ICA artifact flags are heuristic research candidates; auto-exclusion is an un-reviewed research-demo rule, not a clinical artifact classifier.
- No claims of generalisation to new subjects, devices, sessions, or clinical use. Research/education only.

## Reproducibility

```bash
python -m eeg_demo.training --manifest datasets/manifests/eegmmidb/1.0.0.json --data-root var/mia-data/raw/eegmmidb/1.0.0 --out eeg_demo/artifacts
```

- Demo fixture `samples/S030R04.edf` is a single held-out subject run 4 EDF for offline UI/Docker/tests; it is not clinical validation data.
- **A1 pre-registered confound check update (post-v0.2.0 analysis; model weights unchanged): RISK WARNING TRIGGERED.** EEGNet on Frontal-only 5 channels reached mean subject-level out-of-fold balanced accuracy **0.6579** (subject bootstrap 95% CI [0.6177, 0.6986], lower > 0.50 pre-registered threshold), while All 16 = 0.6784 [0.6396, 0.7181], Central/centroparietal 11 = 0.6719 [0.6356, 0.7091], Pure motor 3 = 0.6526 [0.6128, 0.6921] (5-fold subject-wise CV on S001–S029, S030 untouched). **Possible ocular, gaze, blink, EMG, cue-processing, attention, or other non-motor confounds must be flagged**; above-chance performance may reflect such non-motor signals and cannot be attributed solely to motor-imagery decoding. Central performance does not prove absence of eye influence; Fp1/Fp2 are proxy only, not EOG. PSD+ML Frontal-5 mean 0.5131 [0.4917, 0.5346] did not trigger. Full report: `eeg_demo/a1_results/A1_REPORT.md`; protocol: `eeg_demo/A1_PREREGISTRATION.md`. This addendum does not alter artifact v0.2.0 weights.
