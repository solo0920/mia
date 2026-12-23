# Proposal

## Why

MIA 已有可重用的 MNE 前處理、ICA 元件清理、Welch PSD、EEGNet、CSP+LDA baseline 與分類指標，但目前分散在 Electron 工作台、遠端分析 API 與 PyTorch 工作台，且沒有單一「上傳 raw EEG → 前處理 → ICA → 特徵／模型 → 視覺化與報告」流程。求職作品集需要一個可在瀏覽器或 `docker compose up` 直接操作的獨立 Demo，同時展示訊號處理、機器學習、全端與可重現性，且不改動既有 Electron 工作台。

## What Changes

- 新增獨立 `eeg_demo/` 應用（FastAPI + 靜態 Web UI + 訓練 CLI + Docker Compose），作為 **MIA EEG Research Demo**；不整合進 Electron、不修改既有工作台流程。
- 新增 pipeline orchestration：上傳 EDF → MNE 讀檔與固定 16 通道檢查 → 1–40 Hz 零相位 FIR＋平均參考＋重採樣 128 Hz → MIA FastICA 元件與規則式偽跡候選 → 可切換移除偽跡 → 0.5–3.5 s epochs → PSD＋ML 與 EEGNet 雙分支預測。
- 新增背景 Job API（建立、查詢狀態／結果、下載 Pipeline Report JSON），記錄輸入 SHA-256、參數、模型版本與 artifact SHA-256、執行時間、預測機率、評估指標與研究用途聲明。
- 新增模型訓練／評估 CLI：只使用 EEGMMIDB `run 4/8/12`（T1 左手／T2 右手運動想像）、依 manifest 重驗 SHA-256、subject-wise 5-fold 評估 CSP+LDA baseline、PSD+ML 與 EEGNet，最終模型排除示範受試者 S030，輸出可重現 artifacts、模型卡與授權標註。
- 新增 Web UI：上傳 EDF 或執行內建 held-out 範例、顯示進度、Raw／Filtered／ICA cleaned 波形比較、ICA 偽跡成分表、PSD 曲線與五頻段、PSD+ML 與 EEGNet 預測及信心、Pipeline Report 下載。
- 新增 CPU Dockerfile／Compose（不依賴 NVIDIA GPU）、範例 EDF 與 ODC-By 1.0 授權標註、README、單元與端到端整合測試。

## Capabilities

### New Capabilities
- `eeg-research-demo`: 獨立 MIA EEG 研究 Demo 的端到端處理、雙分支推論、視覺化、可重現報告、模型訓練評估與 CPU Docker 部署契約。

### Modified Capabilities
（無；既有 Electron／backend capabilities 行為不變。）

## Impact

- 新增：`eeg_demo/`（`pipeline.py`、`preprocessing.py`、`models.py`、`training.py`、`jobs.py`、`server.py`、`cli.py`、`static/`、`artifacts/`、`samples/`、`tests/`、`Dockerfile`、`docker-compose.yml`、`README.md`）、`openspec/changes/add-eeg-research-demo/`。
- 重用但不修改：`backend/denoising/ica.py`（FastICA／artifact flags／apply）、`backend/server/analysis.py`（PyTorch Welch band powers）、`backend/training/eegnet.py`（EEGNet 架構）、`backend/pytorch_workbench/automation/baselines.py`（CSP+LDA）、`backend/pytorch_workbench/metrics.py`（分類指標）。
- 資料：使用已治理且 materialize 的 `eegmmidb@1.0.0`（ODC-By 1.0）；`eeg_demo/samples/S030R04.edf` 作為 held-out 範例並附 attribution／license snapshot。
- 風險邊界：僅支援 EEGMMIDB EDF、固定通道與 T1／T2 運動想像；非臨床診斷、非情緒辨識、不宣稱臨床或外部準確度；不改寫上傳檔。
