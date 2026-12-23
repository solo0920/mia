# Proposal

## Why

A0／A1 已完成並有測試後，`docs/eeg-engineering/07-a0-a1-next-step-plan.md` 的後續階段（A2 可解釋性、B1 離線分析基礎、B2 進階去噪、C 即時因果串流、D 部署／錄製／熱重載、E 治理邊界）仍只有方法論與介面方向，沒有可執行模組與自動測試。本 change 依既有主規格與方法論文件補齊可執行的核心、API 與測試，並保留所有人工驗收勾選項給使用者。

## What Changes

- 新增 `backend/interpretability/`（A2）：通道座標驗證／對齊／投影、空間濾波器 topomap、Haufe 活化模式、Integrated Gradients、可追溯與唯讀 JSON 報告。
- 新增 `backend/eeg_offline_foundation/`（B1）：通道品質報告、壞通道人工標記、可選 regression 內插、average／bipolar reference、resample、half-open epochs、FIF 往返驗證、前後比較報告。
- 新增 `backend/denoising/`（B2）：OLS／LMS reference regression、ICA 分解與候選 artifact 規則（人工審核、不自動全刪）、calibration-based ASR、Haar wavelet denoising、EMD。
- 擴充 `backend/streaming/`（C）：stateful causal DSP 與有界 ring window、二進位封包編解碼、LSL 時鐘校正與 late/multi marker 對齊（pending／table／reject）。
- 新增 `backend/deployment/`（D）：ONNX parity 驗證與可用時匯出、PyArrow Parquet 無損錄製與 epochs 重建、AdaBN／少量標籤微調、EA matrix 應用、不可變 ModelBundle 原子熱重載與失敗回滾。
- 新增 `backend/model_trust/governance.py`（E）：lineage 組裝與一致性檢查、audit allowlist（剝離 raw 樣本／PHI／secrets）、不可變 model card 與 store。
- 新增受 Bearer token 保護的 `/api/v1/interpretability/*`、`/api/v1/eeg-analysis/foundation/*`、`/api/v1/denoising/*` 與 `/api/v1/deployment/parity` API。
- 不改既有 `EegAnalysisRecipe`／`recipe_sha256`／舊 Run Manifest 行為，不改既有工作台預設流程，不新增套件、不下載外部資料、不 commit。

## Capabilities

### New Capabilities

- 無新增 capability 定義；依 `docs/eeg-engineering/02`–`04`、`07` 與既有主規格之邊界實作。

### Modified Capabilities

- 無規格 delta；本 change 設 `skip_specs: true`。

## Impact

- 新增套件與測試；additive 更新 `backend/server/app.py` 掛載 advanced router，以及對應的後端測試與文件。所有人工驗收 checkbox 留白。
