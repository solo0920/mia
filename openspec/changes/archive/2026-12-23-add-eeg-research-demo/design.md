# Design

## Architecture

```text
Browser (vanilla HTML/CSS/JS + Canvas, offline, no CDN)
  │  upload EDF / run bundled sample / ICA toggle
  ▼
FastAPI app (eeg_demo/server.py)
  ├─ POST /api/v1/demo/jobs          (multipart upload, job_id)
  ├─ POST /api/v1/demo/jobs/sample   (bundled S030R04.edf)
  ├─ GET  /api/v1/demo/jobs/{id}     (status/progress/result)
  ├─ GET  /api/v1/demo/jobs/{id}/report
  └─ GET  /, /health, /api/v1/demo/info
  ▼
JobManager (single-worker ThreadPoolExecutor, JSON report persistence)
  ▼
eeg_demo/pipeline.py (orchestration adapter)
  ├─ MNE Raw EDF read + fixed 16 channel canonicalization
  ├─ MNE FIR 1–40 Hz + average reference + resample 128 Hz
  ├─ backend.denoising.ica: fit_ica / find_artifact_components / apply_ica_clean
  ├─ MNE Epochs (T1=0 left fist, T2=1 right fist, 0.5–3.5 s)
  ├─ backend.server.analysis.compute_band_features (Welch PSD bands)
  ├─ PSD+ML logistic model (PyTorch)   ──┐  dual-branch probabilities
  └─ backend.training.eegnet.build_eegnet (PyTorch) ──┘
  ▼
Visual payload (decimated waveforms, PSD curve/bands, ICA table, per-trial probs)
+ Pipeline Report (hashes, params, model versions, metrics, environment, notice)
```

## Reuse Map (不複製既有演算法)

| 能力 | 重用位置 | Demo 角色 |
| --- | --- | --- |
| ICA 分解、偽跡規則、清理重建 | `backend/denoising/ica.py` (`fit_ica`, `find_artifact_components`, `apply_ica_clean`) | 直接呼叫；不重寫 FastICA |
| Welch 頻帶功率 | `backend/server/analysis.py` (`compute_band_features`) | 直接呼叫計算 δ/θ/α/β/γ 絕對／相對功率 |
| EEGNet 架構 | `backend/training/eegnet.py` (`build_eegnet`) | 直接呼叫建立模型 |
| CSP+LDA baseline | `backend/pytorch_workbench/automation/baselines.py` (`evaluate_csp_lda`) | 訓練腳本評估管線正確性 |
| 分類指標 | `backend/pytorch_workbench/metrics.py` (`compute_classification_metrics`) | 訓練評估與模型卡指標 |
| 前處理引擎 | MNE (`read_raw_edf`, `filter`, `set_eeg_reference`, `resample`, `Epochs`) | 與 MIA 相同的 MNE 引擎；演示不另建 Recipe 系統 |

新程式碼只新增 adapter、訓練腳本、API／Job、UI、Docker 與測試；不修改 Electron、`src/` 或既有 backend 模組行為。

## Scope and Data Contract

- 支援格式：僅 EEGMMIDB `.edf`（160 Hz、64 通道），固定挑選 16 通道（正規化名稱去除結尾 `.`，大小寫正規化）：
  `Fp1, Fp2, F3, Fz, F4, Fc3, Fc1, Fcz, Fc2, Fc4, C3, Cz, C4, Cp3, Cpz, Cp4`。
- Task：EEGMMIDB runs `04/08/12`；`T1` = left fist imagery (label 0)、`T2` = right fist imagery (label 1)。`T0` 不作為類別。其他 run／缺少 T1/T2／缺少必要通道／非 EDF 回 422 結構化錯誤。
- 原始檔唯讀；上傳使用暫存檔，分析後刪除上傳，只保存 report JSON（`<data_root>/reports/`）。輸入 SHA-256 與 report hash 記錄。
- 示範受試者：`S030`（最終模型訓練排除 S001–S029）；內建 `eeg_demo/samples/S030R04.edf` 取自 `eegmmidb@1.0.0`，附 ODC-By 1.0 attribution 與 license snapshot。

## Preprocessing Configuration (fixed P0)

1. Read EDF with MNE; verify 16 canonical channels; keep original for waveform overlay.
2. Resample to 128 Hz; zero-phase FIR bandpass 1–40 Hz (`fir_design="firwin"`); average reference (no projection).
3. ICA: MIA `fit_ica` on filtered continuous data, `n_components=16`, `seed=42`, FastICA symmetric; `find_artifact_components` with frontal proxy `Fp1/Fp2` as `eog_data` (EEGMMIDB has no EOG channels; explicitly documented as proxy), `correlation_threshold=0.8`, `kurtosis_threshold=8.0`.
   - `ica_mode="flagged"` (default): exclude `flagged_components`; `ica_mode="none"`: exclude none.
   - Apply with `apply_ica_clean`; report before/after RMS + component diagnostics. Note: not `mne-icalabel`, so no external 1–100 Hz/extended-infomax convention conflict; config is internally consistent and documented.
4. Epochs: from cleaned (or filtered for `none`; cleaned is construction with empty exclude identical numerically) continuous data using MNE annotations; `event_id={"T1":1,"T2":2}`, `tmin=0.5`, `tmax=3.5`, `baseline=None`, `reject_by_annotation=True`. Expected shape (N, 16, 385).
5. PSD features per epoch: call MIA `compute_band_features(epoch_volts, 128.0, cpu)`; flatten per-channel `log10(abs_uv2 + 1e-6)` (16×5) and relative band powers (16×5) → 160-dim vector.
6. Predictive models consume 16×385 epochs; PSD+ML standardizes with train-only mean/std and applies linear softmax classifier. EEGNet uses per-epoch/channel z-score normalization identical to training; runs on CPU.

## Models and Training Protocol

- PSD+ML: `nn.Linear(160, 2)` trained with Adam (`lr=0.01`, weight decay `1e-4`, 200 epochs, full batch deterministic, seed 42); saved with train-only normalization stats.
- EEGNet: `build_eegnet(n_classes=2, channels=16, samples=385, config={"F1":8,"D":2,"F2":16,"kernel_length":64,"dropout":0.25})`; Adam `lr=1e-3`, batch 32, 12 epochs, cross-entropy, seed 42. Per-epoch/channel z-score input.
- CSP+LDA baseline: MIA `evaluate_csp_lda` per fold; CPU deterministic.
- Data: `datasets/manifests/eegmmidb/1.0.0.json` filtered to `S*/S*R04.edf`, `R08`, `R12` (90 files, 30 subjects, 1350 epochs before rejection). Verify every file SHA-256 against manifest entries before MNE; read from `var/mia-data/raw/eegmmidb/1.0.0` or `--data-root`.
- Preprocess each file once (including ICA flagged exclusion) and cache in-memory/`--cache-dir` during training.
- Evaluation:
  - 5-fold subject-wise CV on S001–S029 using MIA `build_subject_splits` (no subject overlap; all 29 subjects validated exactly once per model).
  - Final artifacts trained on all S001–S029; S030 evaluated once as held-out demo subject (3 runs, 45 trials) and clearly labelled.
  - Report balanced accuracy, accuracy, macro F1, AUROC (mean over folds) with per-fold details; fix hyperparameters before holdout evaluation; no tuning on S030.
- Artifacts: `eeg_demo/artifacts/model_manifest.json`, `psd_classifier.pt`, `eegnet.pt`, `MODEL_CARD.md`; manifest includes dataset manifest SHA-256, included files summary, subjects, splits, metrics, environment, attribution/license, artifact SHA-256/size. Pipeline verifies artifact SHA-256 on load.

## API and Job State Machine

- States: `queued → running → completed | failed`; stages: `validating`, `loading`, `filtering`, `ica`, `epoching`, `features`, `predicting`, `reporting`. Progress integer 0–100 persisted with job.
- `POST /api/v1/demo/jobs`: multipart `file` (`.edf`, ≤50 MB configurable `MIA_EEG_DEMO_MAX_UPLOAD_MB`), form fields `ica_mode` (`flagged|none`); returns 202 with job summary.
- `POST /api/v1/demo/jobs/sample`: query/form `ica_mode`; uses bundled sample path; returns 202.
- `GET /api/v1/demo/jobs/{job_id}`: returns status/progress/stage/error/result; result contains `visuals` and `report`.
- `GET /api/v1/demo/jobs/{job_id}/report`: completed job only; returns compact report JSON with `Content-Disposition`.
- `GET /health`: `{ok, service, version, models}`. `GET /api/v1/demo/info`: task/classes/channels/model metadata/metrics/sample filename.
- Errors: structured `{"detail": {"code": "...", "message": "..."}}`; known codes include `UNSUPPORTED_FORMAT`, `MISSING_CHANNELS`, `MISSING_EVENTS`, `NO_EPOCHS`, `INVALID_ICA_MODE`, `MODEL_ARTIFACT_HASH_MISMATCH`, `FILE_TOO_LARGE`, `JOB_NOT_FOUND`, `JOB_NOT_COMPLETE`, `ANALYSIS_FAILED`.
- Concurrency: `ThreadPoolExecutor(max_workers=1)`; job records in memory protected by lock; compact report persisted atomically to data root; uploads deleted in worker `finally`. Server startup loads/verifies model artifacts.

## Visual Payload

- `waveforms`: channels `[Fp1, C3, Cz, C4]`; `times_sec` decimated to ≤1200 points; `raw_uv`, `filtered_uv`, `ica_cleaned_uv` arrays in µV; `downsampled` metadata.
- `psd`: frequency grid 0.5–45 Hz and mean PSD across 16 channels (µV²/Hz) computed with MNE Welch (`n_fft` equivalent), `band_power_mean` (absolute/relative per band from MIA `compute_band_features`), `channel_bands` per channel.
- `ica`: components list (index, variance, kurtosis, max_eog_correlation, flagged, reasons), flagged/excluded lists, before/after RMS, `topomap` not included in P0.
- `predictions`: for each of `psd_ml`, `eegnet`: `mean_probabilities`, `predicted_code`, `predicted_index`, `confidence`, `per_trial` list with `trial`, `onset_sec`, `label_code`, `probabilities`.
- `report`: compact reproducibility record (see spec); UI displays JSON in a `<details>` and offers download.

## Web UI

Vanilla `index.html` + `app.js` + `styles.css` served by FastAPI `StaticFiles`; offline, CSP-friendly (no inline third-party scripts/CDNs). Canvas charts: multi-series waveform with channel/derivative selector, PSD curve, band bars, confidence bars. Sections: header/disclaimer, upload & sample controls, progress, prediction summary cards, waveform comparison, ICA diagnostics + before/after, PSD bands/curve, per-trial predictions, report panel/download. Accessible labels and responsive layout.

## Docker (CPU)

- `eeg_demo/Dockerfile`: `python:3.11-slim`, apt `libgomp1`, pip install CPU torch from PyTorch CPU index, install `eeg_demo/requirements.txt` (fastapi, uvicorn, python-multipart, mne, numpy, scipy), copy `eeg_demo/` and reused `backend/` modules (`denoising`, `preprocessing_contract`, `server/analysis.py`, `server/__init__.py`, `training/eegnet.py`, `training/__init__.py` dependency chain via full minimal copy including `governance`/`eeg_dicom` if needed), run uvicorn on 0.0.0.0:8000, non-root user, healthcheck.
- `eeg_demo/docker-compose.yml`: single `eeg-demo` service, no GPU, `127.0.0.1:8000:8000`, env `MIA_EEG_DEMO_DATA_ROOT=/data`, named volume, healthcheck, no external network needed at runtime.
- Static test validates no GPU reservation, CPU torch install, port/healthcheck, files copied; if Docker available locally, config validated via `docker compose config`.

## Security, Ethics, Limitations

- Research/education only; not clinical diagnosis; not emotion recognition; no external accuracy claim. UI & report include notice.
- Only EEGMMIDB EDF fixed 16 channels/run 4/8/12 T1/T2; report honest metrics; sample subject held out from training; evaluation metrics are small-subject research baselines, not clinical claims.
- Upload size/extension validation, temp file cleanup, no path traversal; report contains no raw signal arrays.
- No real-time streaming, no arbitrary EEG formats, no artifact component topomaps in P0; ICA component review is rule-assisted not a medical artifact classifier; EOG proxy is Fp1/Fp2, not true EOG. Known limitations documented in README/model card.

## Testing Strategy

- `eeg_demo/tests/test_pipeline.py`: direct sample pipeline, ICA mode none vs flagged, reproducibility, unsupported/missing channel/missing events errors, input immutability, PSD/probability invariants.
- `eeg_demo/tests/test_jobs_api.py`: TestClient job lifecycle upload/sample/report/errors/static UI/info/health.
- `eeg_demo/tests/test_artifacts.py`: manifest hashes, held-out S030 excluded from training subjects, CV splits subject-disjoint, metrics present, sample hash matches dataset manifest, no GPU in compose, CPU torch Dockerfile, UI no CDN.
- Training CLI has a lightweight unit test for manifest filtering/hash validation (not full retrain in CI); full training command documented for reproducibility.
