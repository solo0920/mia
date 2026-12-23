# Tasks

## P0.1 Pipeline Orchestration & OpenSpec
- [x] 1.1 建立獨立 `eeg_demo/` 套件骨架與 OpenSpec change（本文件）並通過 `openspec validate --strict`
- [x] 1.2 實作 `eeg_demo/pipeline.py` 單一 orchestrator：`analyze_edf(path, ica_mode)` 串接現有 MIA／MNE 模組並回傳 visuals + report
- [x] 1.3 實作結構化錯誤（不支援格式／缺通道／缺事件／無 epochs）與輸入 SHA-256、參數、環境、耗時紀錄
- [x] 1.4 實作 `eeg_demo/cli.py analyze` 供無伺服器 CLI 執行與除錯

## P0.2 Raw EEG Processing（MNE + ICA）
- [x] 2.1 固定 16 通道 canonical 名稱正規化與 EEGMMIDB EDF 讀取、1–40 Hz FIR、平均參考、重採樣 128 Hz
- [x] 2.2 重用 `backend/denoising` FastICA／規則式偽跡標記（Fp1/Fp2 proxy、kurtosis threshold 8、corr 0.8）與 `apply_ica_clean`
- [x] 2.3 實作 `ica_mode=flagged|none`，回傳成分診斷、excluded components、before/after RMS 與 raw/filtered/cleaned 波形
- [x] 2.4 實作 T1/T2 MNE epoching（0.5–3.5 s）與 epoch 摘要

## P0.3 Feature & Model（PSD+ML、CSP+LDA baseline、EEGNet）
- [x] 3.1 重用 `backend/server/analysis.py` `compute_band_features` 產生每 epoch PSD 特徵與視覺化五頻段
- [x] 3.2 實作 `eeg_demo/training.py` 訓練 CLI：manifest 驗證、僅 run 4/8/12、快取前處理、subject-wise 5-fold CV、S030 held-out
- [x] 3.3 實作 PSD+ML（標準化＋linear softmax）、重用 `backend/training/eegnet.py` 訓練 EEGNet、重用 `baselines.evaluate_csp_lda` 評估 baseline
- [x] 3.4 產生並提交 `eeg_demo/artifacts/`（model manifest、權重、MODEL_CARD.md）與 `eeg_demo/samples/S030R04.edf`＋ODC-By attribution
- [x] 3.5 實作 `eeg_demo/models.py` 載入與 artifact SHA-256 驗證、雙分支推論（mean probabilities + per-trial）

## P0.4 Web UI & Job API
- [x] 4.1 實作 `eeg_demo/jobs.py` 非同步 JobManager（queued/running/completed/failed、stage/progress、report 持久化、上傳清理）
- [x] 4.2 實作 `eeg_demo/server.py` FastAPI：health/info/jobs/jobs sample/report/static
- [x] 4.3 實作離線 Web UI（上傳、sample、進度、波形比較、ICA 表、PSD 曲線/頻段、雙模型預測、報告下載、免責聲明）
- [x] 4.4 UI 不引用外部 CDN、支援 ICA 模式切換重跑並可讀取 report

## P0.5 CPU Docker
- [x] 5.1 新增 `eeg_demo/requirements.txt`、`Dockerfile`（CPU PyTorch、非 root、healthcheck）與 `docker-compose.yml`（單一 CPU service、volume）
- [x] 5.2 驗證 `docker compose config` 與（若可用）映像建置／容器 `/health` 及 sample pipeline
- [x] 5.3 撰寫 `eeg_demo/README.md`（快速開始、架構、API、模型卡摘要、重用對照、限制與 ODC-By attribution）

## P0.6 Tests & Verification
- [x] 6.1 新增 `eeg_demo/tests/`：pipeline 直跑、ICA 模式、錯誤邊界、可重現性、輸入不改寫
- [x] 6.2 新增 Job API／report／UI 靜態內容／health 測試
- [x] 6.3 新增 artifacts 完整性、S030 排除、subject-wise 切分、manifest 過濾、Docker 靜態檢查測試
- [x] 6.4 執行 `pytest eeg_demo/tests`、CLI 範例分析、既有相關 backend 測試回歸，確認全數通過並更新本任務清單
