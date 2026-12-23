# Model Card — MIA EEG Research Demo

Generated: 2026-12-23T11:22:01Z

> **Research and education demo only.** Not a clinical diagnostic device; not for emotion recognition; no clinical accuracy is claimed.

## Task and Data

- Dataset: EEG Motor Movement/Imagery Dataset (EEGMMIDB) 1.0.0, runs 4/8/12 only (T1 = left fist motor imagery, T2 = right fist motor imagery).
- Subjects: 30 total; final models trained on S001–S029; **S030 is held out** and used as the bundled demo sample (`S030R04.edf`).
- License: ODC-By 1.0. Attribution: Schalk et al., PhysioNet, DOI 10.13026/C28G6P.
- Dataset manifest SHA-256: `354ff5083ff12cbeb00c3d004a8ca2a96aa0187cf538a2a34091f7b6567dcd1c`.
- Files included: 90 EDF files; training epochs 1305, holdout epochs 45.

## Preprocessing

- Fixed 16 channels: Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4.
- 1–40 Hz zero-phase FIR, average reference, resample 128 Hz, FastICA (16 components, seed 42) with rule-based artifact candidates (Fp1/Fp2 frontal proxy correlation ≥ 0.8 or kurtosis ≥ 8); flagged components excluded in training and default demo mode.
- Epochs: T1/T2 events, 0.5–3.5 s (385 samples at 128 Hz), baseline=None, reject_by_annotation=True.

## Evaluation Protocol

- 5-fold subject-wise cross-validation on subjects S001-S029; S030 held out from final training and evaluated once as demo subject.
- Same-subject data never appears in both train and validation folds.
- CSP+LDA baseline: MIA `evaluate_csp_lda` (research baseline).

## Metrics (research only)

| Model | CV balanced accuracy (mean ± std) | CV AUROC (macro) | Holdout S030 balanced accuracy | Holdout accuracy |
| --- | --- | --- | --- | --- |
| PSD+ML (logistic regression on Welch band features) | 0.547 ± 0.024 | 0.559 ± 0.029 | 0.562 | 0.578 |
| EEGNet (time-domain, 16×385) | 0.676 ± 0.049 | 0.732 ± 0.054 | 0.655 | 0.667 |
| CSP+LDA baseline | 0.558 ± 0.013 | n/a | 0.500 | 0.533 |

## Limitations

- Small number of subjects/trials; single-subject holdout is high variance.
- Fixed channel set, fixed task (left/right fist motor imagery), EDF only; no other EEG tasks or clinical populations.
- ICA artifact flags are heuristic research candidates using Fp1/Fp2 as a frontal proxy (EEGMMIDB has no EOG channels); not a clinical artifact classifier.
- No claims of generalisation to new subjects, devices, sessions, or clinical use.

## Reproducibility

```bash
python -m eeg_demo.training --manifest datasets/manifests/eegmmidb/1.0.0.json --data-root var/mia-data/raw/eegmmidb/1.0.0 --out eeg_demo/artifacts
```
