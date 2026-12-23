# A1 Pre-Registered Experiment Report — EEGMMIDB Confound & Robustness Checks

Generated (UTC): 2026-12-23T13:42:34Z

> **Research/education only.** Not a clinical diagnostic device; not for emotion recognition; no clinical accuracy is claimed.

## 0. Decision-relevant summary

- **Risk-warning rule outcome:** TRIGGERED — possible ocular/gaze/EMG/cue-processing/non-motor confound warning required
- EEGNet Frontal 5: mean subject BA = 0.6579, subject-bootstrap 95% CI = [0.6177, 0.6986], triggered = True
- PSD+ML Frontal 5: mean subject BA = 0.5131, subject-bootstrap 95% CI = [0.4917, 0.5346], triggered = False
- Required wording: Possible ocular, gaze, blink, EMG, cue-processing, attention, or other non-motor confounds must be flagged in Model Card/README because a frontal arm crossed the pre-registered risk-warning threshold.
- S030 was excluded from all A1 data access, folds, training, evaluation, bootstrap, and decisions.
- Only the pre-registered frontal risk-warning rule is used for inference; all other contrasts are exploratory/descriptive.

## 1. Provenance & pre-registration adherence

- Base git commit: `bf6045afd5f2f536224e5450595bc687eb95886a` (worktree clean at run: True)
- A1 code file: `a1_experiments.py` SHA-256 `ae2b52112c8bdf04b1b71cf4a9977c699bfaba7a563e952ffdfe0ce581d94b88`
- Pre-registration: `/Users/leesolomon/projects/mia-a1/eeg_demo/A1_PREREGISTRATION.md` SHA-256 `ccad15962b2440ebe36d17b4974d6a73efe80f28f7264b4e6368eac8fce941ac`
- Dataset manifest SHA-256: `354ff5083ff12cbeb00c3d004a8ca2a96aa0187cf538a2a34091f7b6567dcd1c`; included files: 87 (S001-S029 runs 4/8/12 only); excluded manifest entries: 93
- Included files identity hash: `38726f2274ac37d3a13552505f2eac735f4d9a99cf562f21f06838abe2b385cb`
- Fold manifest SHA-256: `b75d9696017ba0864437b6800c7be2b1fbd6e10ec9ac63a57e30512a1057c2a6`; folds: 5, seed: 42
- Bootstrap: unit=subject, method=percentile, replicates=10000, seed=42, two-sided 2.5–97.5 percentiles; per-subject score = balanced accuracy over all out-of-fold trials for that subject
- Environment: Python 3.11.18, MNE 1.13.2, Torch 2.16.0, NumPy 2.4.6, device cpu
- Pre-registration compliance: fixed groups/hyperparameters/epochs/folds; raw-first group selection; within-group average reference; no ICA for primary ablation arms; separately trained mode-consistent ICA comparison; no post-hoc tuning; S030 untouched; no display artifacts updated.

## 2. Rank, EOG proxy and ICA diagnostics

Effective rank uses centered channel covariance eigenvalues and threshold `max_eigenvalue * 1e-9`; average-referenced C-channel data has expected rank C-1; no-reference data expected rank C. All 87 included files per config are summarized.

| Config | Channels | Reference | Band | Rank distribution (files) | Expected rank | Unexpected-rank files | Min above-threshold rel | Max below-threshold rel | EOG proxy | ICA components / excluded count |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| csp_8_30_all16 | Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4 | average | 8-30 Hz | 15:87 | 15 | 0 | 0.000056 | 0.000000 | Fp1, Fp2 | none (no ICA) |
| ica_flagged_all16 | Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4 | average | 1-40 Hz | 15:87 | 15 | 0 | 0.000010 | 0.000000 | Fp1, Fp2 | 15:87 components; excluded 1:28, 2:27, 3:18, 4:6, 5:5, 6:1, 7:2; mean RMS 24.318808→15.287784 µV |
| noref_all16 | Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4 | none | 1-40 Hz | 16:87 | 16 | 0 | 0.000003 | n/a | Fp1, Fp2 | none (no ICA) |
| noref_central11 | Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4 | none | 1-40 Hz | 11:87 | 11 | 0 | 0.000012 | n/a | none | none (no ICA) |
| noref_frontal5 | Fp1, Fp2, F3, Fz, F4 | none | 1-40 Hz | 5:87 | 5 | 0 | 0.000019 | n/a | Fp1, Fp2 | none (no ICA) |
| noref_pure_motor3 | C3, Cz, C4 | none | 1-40 Hz | 3:87 | 3 | 0 | 0.003529 | n/a | none | none (no ICA) |
| primary_all16 | Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4 | average | 1-40 Hz | 15:87 | 15 | 0 | 0.000010 | 0.000000 | Fp1, Fp2 | none (no ICA) |
| primary_central11 | Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4 | average | 1-40 Hz | 10:87 | 10 | 0 | 0.000138 | 0.000000 | none | none (no ICA) |
| primary_frontal5 | Fp1, Fp2, F3, Fz, F4 | average | 1-40 Hz | 4:87 | 4 | 0 | 0.000114 | 0.000000 | Fp1, Fp2 | none (no ICA) |
| primary_pure_motor3 | C3, Cz, C4 | average | 1-40 Hz | 2:87 | 2 | 0 | 0.130174 | 0.000000 | none | none (no ICA) |

Notes: pure-motor 3 channels after within-group average reference has expected rank 2; without re-reference expected rank 3. Central/pure-motor groups have no Fp1/Fp2 proxy (resolved by name, not positional slicing).

## 3. Primary results (EEGNet, primary preprocessing: within-group average reference, no ICA)

Subject-level out-of-fold balanced accuracy is calculated for each subject from all of that subject's out-of-fold trials (45 trials/subject), then averaged over the 29 subjects; 95% CI is subject-level percentile bootstrap (10,000 resamples, seed 42). Fold BA is per-fold validation balanced accuracy; fold4 high values should be checked against subject-level scores below.

| Arm | Model | Role | Trials | Per-fold BA (folds 0–4) | Fold BA mean ± std | Subject mean BA [95% CI] | Pooled AUROC | Pooled accuracy |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: |
| primary_all16 | eegnet | primary (reference group) | 1305 | 0.625, 0.674, 0.638, 0.707, 0.756 | 0.6801 ± 0.0474 | 0.6784 [0.6396, 0.7181] | 0.7471 | 0.6774 |
| primary_frontal5 | eegnet | primary (confound-check group) | 1305 | 0.599, 0.682, 0.644, 0.644, 0.734 | 0.6606 ± 0.0448 | 0.6579 [0.6177, 0.6986] | 0.7056 | 0.6582 |
| primary_central11 | eegnet | primary (region group) | 1305 | 0.629, 0.699, 0.646, 0.630, 0.769 | 0.6745 ± 0.0538 | 0.6719 [0.6356, 0.7091] | 0.7391 | 0.6713 |

### Frontal risk-warning rule (pre-registered, only inference rule)

- Rule: Frontal arm subject-level out-of-fold balanced accuracy mean; subject percentile bootstrap 95% CI lower bound > 0.50.
- EEGNet Frontal 5: mean subject BA **0.6579**, 95% CI **[0.6177, 0.6986]**, lower > 0.50: **True**.
- PSD+ML Frontal 5 (secondary): mean subject BA **0.5131**, 95% CI **[0.4917, 0.5346]**, lower > 0.50: **False**.
- Required conclusion: **Possible ocular, gaze, blink, EMG, cue-processing, attention, or other non-motor confounds must be flagged in Model Card/README because a frontal arm crossed the pre-registered risk-warning threshold.**
- A triggered threshold is a risk flag only, not proof of eye movement; failure to trigger is 'not detected', never 'eye movement excluded'. Central performance alone never proves absence of ocular/cue confounds. Fp1/Fp2 are only a frontal proxy, not EOG ground truth.

## 4. Secondary / exploratory results (all groups, reference sensitivity, ICA, CSP bands)

| Arm | Model | Role | Trials | Per-fold BA (folds 0–4) | Fold BA mean ± std | Subject mean BA [95% CI] | Pooled AUROC | Pooled accuracy |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: |
| primary_all16 | eegnet | primary (reference group) | 1305 | 0.625, 0.674, 0.638, 0.707, 0.756 | 0.6801 ± 0.0474 | 0.6784 [0.6396, 0.7181] | 0.7471 | 0.6774 |
| primary_all16 | psd_ml | primary (reference group) | 1305 | 0.643, 0.575, 0.541, 0.589, 0.538 | 0.5770 ± 0.0383 | 0.5781 [0.5418, 0.6174] | 0.6186 | 0.5793 |
| primary_all16 | csp_lda | primary (reference group) | 1305 | 0.533, 0.515, 0.527, 0.578, 0.479 | 0.5265 ± 0.0316 | 0.5292 [0.5085, 0.5509] | 0.5536 | 0.5287 |
| primary_frontal5 | eegnet | primary (confound-check group) | 1305 | 0.599, 0.682, 0.644, 0.644, 0.734 | 0.6606 ± 0.0448 | 0.6579 [0.6177, 0.6986] | 0.7056 | 0.6582 |
| primary_frontal5 | psd_ml | primary (confound-check group) | 1305 | 0.494, 0.537, 0.479, 0.500, 0.552 | 0.5122 ± 0.0274 | 0.5131 [0.4917, 0.5346] | 0.5196 | 0.5111 |
| primary_central11 | eegnet | primary (region group) | 1305 | 0.629, 0.699, 0.646, 0.630, 0.769 | 0.6745 ± 0.0538 | 0.6719 [0.6356, 0.7091] | 0.7391 | 0.6713 |
| primary_central11 | psd_ml | primary (region group) | 1305 | 0.592, 0.559, 0.591, 0.556, 0.541 | 0.5679 ± 0.0202 | 0.5697 [0.5372, 0.6036] | 0.5856 | 0.5693 |
| primary_pure_motor3 | eegnet | secondary/exploratory (pure motor) | 1305 | 0.592, 0.637, 0.660, 0.641, 0.746 | 0.6554 ± 0.0506 | 0.6526 [0.6128, 0.6921] | 0.7122 | 0.6521 |
| primary_pure_motor3 | psd_ml | secondary/exploratory (pure motor) | 1305 | 0.525, 0.525, 0.574, 0.563, 0.524 | 0.5423 ± 0.0218 | 0.5438 [0.5115, 0.5844] | 0.5561 | 0.5425 |
| noref_all16 | eegnet | exploratory (reference sensitivity) | 1305 | 0.647, 0.681, 0.653, 0.678, 0.746 | 0.6810 ± 0.0353 | 0.6791 [0.6415, 0.7177] | 0.7409 | 0.6789 |
| noref_all16 | psd_ml | exploratory (reference sensitivity) | 1305 | 0.513, 0.555, 0.511, 0.567, 0.476 | 0.5243 ± 0.0329 | 0.5252 [0.4986, 0.5514] | 0.5531 | 0.5264 |
| noref_frontal5 | eegnet | exploratory (reference sensitivity) | 1305 | 0.603, 0.648, 0.634, 0.659, 0.694 | 0.6475 ± 0.0297 | 0.6461 [0.6130, 0.6793] | 0.6892 | 0.6460 |
| noref_frontal5 | psd_ml | exploratory (reference sensitivity) | 1305 | 0.483, 0.510, 0.531, 0.522, 0.534 | 0.5159 ± 0.0182 | 0.5148 [0.4917, 0.5377] | 0.5196 | 0.5149 |
| noref_central11 | eegnet | exploratory (reference sensitivity) | 1305 | 0.655, 0.658, 0.653, 0.656, 0.742 | 0.6727 ± 0.0347 | 0.6717 [0.6340, 0.7083] | 0.7333 | 0.6705 |
| noref_central11 | psd_ml | exploratory (reference sensitivity) | 1305 | 0.563, 0.552, 0.533, 0.556, 0.502 | 0.5412 ± 0.0218 | 0.5400 [0.5100, 0.5736] | 0.5661 | 0.5433 |
| noref_pure_motor3 | eegnet | exploratory (reference sensitivity) | 1305 | 0.607, 0.619, 0.619, 0.663, 0.742 | 0.6499 ± 0.0499 | 0.6470 [0.6054, 0.6880] | 0.6988 | 0.6467 |
| noref_pure_motor3 | psd_ml | exploratory (reference sensitivity) | 1305 | 0.585, 0.551, 0.542, 0.622, 0.489 | 0.5579 ± 0.0445 | 0.5578 [0.5264, 0.5908] | 0.5802 | 0.5609 |
| ica_flagged_all16 | eegnet | exploratory (ICA flagged vs no-ICA) | 1305 | 0.629, 0.648, 0.653, 0.689, 0.769 | 0.6774 ± 0.0497 | 0.6756 [0.6414, 0.7095] | 0.7274 | 0.6743 |
| ica_flagged_all16 | psd_ml | exploratory (ICA flagged vs no-ICA) | 1305 | 0.573, 0.562, 0.525, 0.604, 0.511 | 0.5552 ± 0.0334 | 0.5590 [0.5314, 0.5897] | 0.5620 | 0.5571 |
| csp_8_30_all16 | csp_lda | exploratory (CSP band comparison) | 1305 | 0.606, 0.581, 0.604, 0.578, 0.551 | 0.5840 ± 0.0200 | 0.5836 [0.5484, 0.6218] | 0.6218 | 0.5854 |

Note: CSP 1–40 Hz All-16 result is `primary_all16__csp_lda` (same data/folds; alias `csp_1_40_all16`); CSP 8–30 Hz is `csp_8_30_all16__csp_lda`. ICA flagged arm is trained/evaluated separately from no-ICA (`primary_all16`); no cross-mode inference comparison is used.

### Paired subject-level bootstrap differences (exploratory)

Paired differences use the same subject resample indices (10,000 resamples, seed 42, percentile two-sided 95% CI) on subject-level out-of-fold balanced accuracy. Positive = left minus right. These are descriptive/exploratory, not multiplicity-adjusted confirmatory tests.

| Contrast | Left | Right | Mean ΔBA | 95% CI |
| --- | --- | --- | ---: | --- |
| frontal5_minus_central11_eegnet | primary_frontal5__eegnet | primary_central11__eegnet | -0.0140 | [-0.0501, 0.0254] |
| frontal5_minus_central11_psd_ml | primary_frontal5__psd_ml | primary_central11__psd_ml | -0.0566 | [-0.1001, -0.0143] |
| frontal5_minus_all16_eegnet | primary_frontal5__eegnet | primary_all16__eegnet | -0.0205 | [-0.0480, 0.0082] |
| central11_minus_all16_eegnet | primary_central11__eegnet | primary_all16__eegnet | -0.0065 | [-0.0343, 0.0175] |
| frontal5_minus_all16_psd_ml | primary_frontal5__psd_ml | primary_all16__psd_ml | -0.0650 | [-0.1094, -0.0235] |
| central11_minus_all16_psd_ml | primary_central11__psd_ml | primary_all16__psd_ml | -0.0084 | [-0.0342, 0.0176] |
| pure_motor3_minus_central11_eegnet | primary_pure_motor3__eegnet | primary_central11__eegnet | -0.0193 | [-0.0442, 0.0052] |
| pure_motor3_minus_central11_psd_ml | primary_pure_motor3__psd_ml | primary_central11__psd_ml | -0.0259 | [-0.0557, 0.0043] |
| ica_flagged_minus_no_ica_eegnet | ica_flagged_all16__eegnet | primary_all16__eegnet | -0.0028 | [-0.0236, 0.0177] |
| ica_flagged_minus_no_ica_psd_ml | ica_flagged_all16__psd_ml | primary_all16__psd_ml | -0.0191 | [-0.0458, 0.0059] |
| csp_8_30_minus_1_40 | csp_8_30_all16__csp_lda | primary_all16__csp_lda | 0.0545 | [0.0226, 0.0854] |
| avgref_minus_noref_all16_eegnet | primary_all16__eegnet | noref_all16__eegnet | -0.0007 | [-0.0208, 0.0202] |
| avgref_minus_noref_all16_psd_ml | primary_all16__psd_ml | noref_all16__psd_ml | 0.0529 | [0.0162, 0.0895] |
| avgref_minus_noref_frontal5_eegnet | primary_frontal5__eegnet | noref_frontal5__eegnet | 0.0119 | [-0.0075, 0.0318] |
| avgref_minus_noref_frontal5_psd_ml | primary_frontal5__psd_ml | noref_frontal5__psd_ml | -0.0017 | [-0.0337, 0.0322] |
| avgref_minus_noref_central11_eegnet | primary_central11__eegnet | noref_central11__eegnet | 0.0003 | [-0.0198, 0.0204] |
| avgref_minus_noref_central11_psd_ml | primary_central11__psd_ml | noref_central11__psd_ml | 0.0297 | [0.0009, 0.0582] |
| avgref_minus_noref_pure_motor3_eegnet | primary_pure_motor3__eegnet | noref_pure_motor3__eegnet | 0.0057 | [-0.0175, 0.0272] |
| avgref_minus_noref_pure_motor3_psd_ml | primary_pure_motor3__psd_ml | noref_pure_motor3__psd_ml | -0.0140 | [-0.0484, 0.0211] |

## 5. Subject-level results and outliers

Full per-subject out-of-fold balanced accuracy for all arms is in `a1_results.json` and `subject_scores.csv`. Summary below for primary arms (subject-level scores, sorted range; full 29 values in CSV).

| Arm | Model | min | Q1 | median | Q3 | max | Subject scores (S001→S029) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| primary_all16 | eegnet | 0.510 | 0.578 | 0.688 | 0.762 | 0.887 | S001:0.688, S002:0.822, S003:0.825, S004:0.688, S005:0.580, S006:0.670, S007:0.558, S008:0.711, S009:0.848, S010:0.682, S011:0.689, S012:0.762, S013:0.514, S014:0.510, S015:0.779, S016:0.558, S017:0.667, S018:0.823, S019:0.645, S020:0.800, S021:0.729, S022:0.887, S023:0.531, S024:0.578, S025:0.513, S026:0.634, S027:0.575, S028:0.714, S029:0.694 |
| primary_all16 | psd_ml | 0.425 | 0.497 | 0.551 | 0.623 | 0.869 | S001:0.688, S002:0.738, S003:0.425, S004:0.486, S005:0.440, S006:0.485, S007:0.869, S008:0.486, S009:0.521, S010:0.604, S011:0.574, S012:0.652, S013:0.623, S014:0.515, S015:0.585, S016:0.484, S017:0.546, S018:0.483, S019:0.595, S020:0.548, S021:0.551, S022:0.618, S023:0.626, S024:0.694, S025:0.512, S026:0.497, S027:0.584, S028:0.517, S029:0.819 |
| primary_frontal5 | eegnet | 0.466 | 0.557 | 0.664 | 0.752 | 0.888 | S001:0.778, S002:0.713, S003:0.888, S004:0.668, S005:0.631, S006:0.673, S007:0.531, S008:0.621, S009:0.756, S010:0.524, S011:0.731, S012:0.664, S013:0.557, S014:0.556, S015:0.757, S016:0.488, S017:0.693, S018:0.888, S019:0.625, S020:0.754, S021:0.682, S022:0.845, S023:0.466, S024:0.578, S025:0.557, S026:0.595, S027:0.752, S028:0.576, S029:0.534 |
| primary_frontal5 | psd_ml | 0.399 | 0.482 | 0.503 | 0.545 | 0.648 | S001:0.548, S002:0.648, S003:0.446, S004:0.570, S005:0.545, S006:0.542, S007:0.474, S008:0.515, S009:0.515, S010:0.518, S011:0.486, S012:0.488, S013:0.445, S014:0.399, S015:0.428, S016:0.501, S017:0.641, S018:0.541, S019:0.426, S020:0.482, S021:0.500, S022:0.570, S023:0.605, S024:0.503, S025:0.543, S026:0.488, S027:0.466, S028:0.558, S029:0.489 |
| primary_central11 | eegnet | 0.489 | 0.603 | 0.669 | 0.741 | 0.888 | S001:0.732, S002:0.845, S003:0.603, S004:0.686, S005:0.607, S006:0.705, S007:0.689, S008:0.624, S009:0.824, S010:0.685, S011:0.644, S012:0.741, S013:0.605, S014:0.532, S015:0.800, S016:0.579, S017:0.756, S018:0.799, S019:0.643, S020:0.758, S021:0.554, S022:0.888, S023:0.530, S024:0.489, S025:0.516, S026:0.649, S027:0.599, S028:0.669, S029:0.736 |
| primary_central11 | psd_ml | 0.330 | 0.520 | 0.557 | 0.625 | 0.797 | S001:0.639, S002:0.669, S003:0.488, S004:0.537, S005:0.330, S006:0.488, S007:0.797, S008:0.551, S009:0.506, S010:0.557, S011:0.558, S012:0.506, S013:0.575, S014:0.670, S015:0.650, S016:0.537, S017:0.527, S018:0.520, S019:0.625, S020:0.638, S021:0.494, S022:0.624, S023:0.533, S024:0.563, S025:0.580, S026:0.571, S027:0.520, S028:0.490, S029:0.778 |
| primary_pure_motor3 | eegnet | 0.422 | 0.580 | 0.647 | 0.692 | 0.868 | S001:0.577, S002:0.868, S003:0.623, S004:0.754, S005:0.494, S006:0.571, S007:0.646, S008:0.691, S009:0.821, S010:0.568, S011:0.668, S012:0.714, S013:0.669, S014:0.422, S015:0.692, S016:0.580, S017:0.683, S018:0.782, S019:0.644, S020:0.802, S021:0.580, S022:0.866, S023:0.600, S024:0.446, S025:0.622, S026:0.652, S027:0.556, S028:0.689, S029:0.647 |
| primary_pure_motor3 | psd_ml | 0.405 | 0.494 | 0.516 | 0.582 | 0.957 | S001:0.619, S002:0.593, S003:0.462, S004:0.563, S005:0.405, S006:0.423, S007:0.542, S008:0.493, S009:0.542, S010:0.467, S011:0.471, S012:0.509, S013:0.601, S014:0.503, S015:0.516, S016:0.539, S017:0.504, S018:0.500, S019:0.618, S020:0.689, S021:0.500, S022:0.557, S023:0.507, S024:0.448, S025:0.562, S026:0.607, S027:0.494, S028:0.582, S029:0.957 |

## 6. Fold-level details and confusion matrices

Every fold's full metrics (accuracy, balanced accuracy, macro F1, AUROC, log loss, ECE, Brier, confusion matrix, per-class metrics, class counts, train/validation subjects, CSP legacy-helper check) are recorded in `a1_results.json` under `arm_results[arm].folds`. Per-fold confusion matrices are included there.

## 7. Descriptive proxy/signal summaries (descriptive only; no causal claim)

| Arm config | Channel mean RMS µV (continuous processed signal) |
| --- | --- |
| csp_8_30_all16 | C3:7.54, C4:7.59, Cp3:9.03, Cp4:9.53, Cpz:7.20, Cz:5.06, F3:8.82, F4:9.66, Fc1:5.46, Fc2:5.69, Fc3:8.06, Fc4:8.47, Fcz:5.00, Fp1:18.25, Fp2:17.34, Fz:6.34 |
| ica_flagged_all16 | C3:10.94, C4:11.44, Cp3:13.22, Cp4:13.67, Cpz:11.47, Cz:8.82, F3:13.22, F4:13.34, Fc1:9.39, Fc2:8.91, Fc3:11.62, Fc4:12.76, Fcz:8.24, Fp1:28.31, Fp2:26.23, Fz:9.39 |
| noref_all16 | C3:30.48, C4:28.05, Cp3:28.52, Cp4:26.14, Cpz:28.58, Cz:30.29, F3:43.15, F4:42.67, Fc1:35.00, Fc2:33.86, Fc3:35.60, Fc4:34.64, Fcz:34.53, Fp1:78.54, Fp2:76.02, Fz:39.98 |
| noref_central11 | C3:30.48, C4:28.05, Cp3:28.52, Cp4:26.14, Cpz:28.58, Cz:30.29, Fc1:35.00, Fc2:33.86, Fc3:35.60, Fc4:34.64, Fcz:34.53 |
| noref_frontal5 | F3:43.15, F4:42.67, Fp1:78.54, Fp2:76.02, Fz:39.98 |
| noref_pure_motor3 | C3:30.48, C4:28.05, Cz:30.29 |
| primary_all16 | C3:16.28, C4:16.77, Cp3:20.41, Cp4:20.97, Cpz:19.01, Cz:14.63, F3:16.18, F4:16.61, Fc1:11.45, Fc2:11.08, Fc3:13.81, Fc4:14.79, Fcz:10.36, Fp1:54.60, Fp2:52.57, Fz:11.32 |
| primary_central11 | C3:10.49, C4:10.81, Cp3:13.45, Cp4:14.04, Cpz:11.08, Cz:7.18, Fc1:10.58, Fc2:9.70, Fc3:13.15, Fc4:14.18, Fcz:9.58 |
| primary_frontal5 | F3:21.54, F4:23.15, Fp1:33.46, Fp2:31.61, Fz:21.75 |
| primary_pure_motor3 | C3:9.66, C4:9.63, Cz:6.46 |

Fp1/Fp2 are only frontal proxy references for rule-based ICA flagging, not EOG ground truth; these RMS summaries are descriptive and do not establish causality or rule out ocular/cue confounds.

## 8. Deviations / failures / limitations

- No pre-registered hyperparameter or experimental condition was changed after observing results.
- No failed/undefined required subject score occurred; any `n/a` in tables represents an undefined optional metric (e.g., CSP AUROC not computed by helper) and is preserved in JSON.
- A1 does not update the display model artifacts or retrain artifacts; these are analysis results only. Model Card/README risk-warning update is required if `risk_warning.triggered` is true (see section 0).
- Small number of subjects (29) and trials; subject-level CI is wide and research-only.
- Ocular/gaze/EMG/cue-processing confounds are not proven absent by any null/negative result; Fp1/Fp2 are proxy only.
