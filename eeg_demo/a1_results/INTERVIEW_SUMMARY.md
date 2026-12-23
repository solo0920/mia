# A1 Interview Summary (one page)

## What this project is

A standalone MIA EEG research demo: raw EEGMMIDB EDF → raw-first group/filter/reference/ICA preprocessing → T1/T2 motor-imagery epochs → PSD+ML / EEGNet / CSP+LDA → browser visualization + reproducible SHA-256 report. Docker CPU deployment and subject-wise evaluation are included.

## Most important A1 finding (be honest and specific)

- Pre-registered question: could the classifier be reading ocular/gaze/cue-related signals rather than motor imagery?
- Fixed protocol, folds, hyperparameters, subject-wise 5-fold CV on S001–S029; S030 untouched; no post-hoc tuning.
- **Risk rule triggered**: EEGNet using only the 5 frontal channels (`Fp1,Fp2,F3,Fz,F4`, within-group average reference, no ICA) reached subject-mean out-of-fold balanced accuracy **0.658** (subject bootstrap 95% CI 0.618–0.699), vs all 16 channels 0.678, central/centroparietal 11 0.672, pure motor 3 0.653.
- PSD+ML frontal-5 was 0.513 (CI 0.492–0.535, not triggered).
- Interpretation: frontal channels alone carry above-chance cue/non-motor information (possible eye movements, gaze, blink, EMG, cue processing, attention). We cannot claim the full-channel result is pure motor-imagery decoding. Central being slightly higher does not prove eye influence is absent. Fp1/Fp2 are only a proxy, not EOG ground truth.
- Also reported: subject-level scores (not just fold averages), confusion matrices per fold, subject bootstrap CIs, paired Frontal−Central ΔBA (−0.014, 95% CI −0.050–0.025), reference sensitivity, consistent-mode ICA comparison, CSP 1–40 vs 8–30 Hz (8–30 higher: 0.584 vs 0.529, exploratory).

## How to talk about it in an interview

1. "I suspected leakage from lateralized visual cues/eye movements, so I pre-registered a channel ablation before seeing results."
2. "I fixed subject-wise folds, preprocessing, hyperparameters and the decision rule in advance and reported every arm even when it weakened the claim."
3. "Frontal-only EEGNet was above chance, so I added an explicit confound warning to the model card rather than selling a motor-imagery decoder."
4. "I can explain the remaining engineering checks: rank-aware ICA after average reference, separate train/inference modes for ICA comparisons, subject-level bootstrap (not epoch bootstrap), immutable artifacts with SHA-256 provenance, and CPU Docker validation."

## Engineering highlights

- MNE FIR / average reference / resampling; rank-aware FastICA (16 ch → 15 components; pure-motor avg-ref rank 2 verified) without modifying shared backend module; clear issue tracking (#1).
- Subject-wise CV, S030 held-out demo-only; train-fold-only scaling; PSD+ML linear softmax; EEGNet PyTorch; CSP+LDA baseline with helper parity check.
- Reproducible report + Docker CPU; review-only `ica_mode=none` never loads/returns model predictions.
- Artifacts/results: `eeg_demo/a1_results/A1_REPORT.md`, `a1_results.json`, `subject_scores.csv`, `fold_manifest.json`.

## Limitations to state

- 29 subjects / 1,305 trials; research/education only; not clinical; no external validation.
- Frontal proxy is not EOG; eye influence not proven or disproven mechanistically.
- Model weights v0.2.0 are unchanged by A1; A1 issues a required confound warning, not a new model.
