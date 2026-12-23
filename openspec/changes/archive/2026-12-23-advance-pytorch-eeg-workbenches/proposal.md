# Proposal

## Why

PyTorch 與 EEG 工作台已有基礎訓練、驗收、治理、B1/B2 研究工具與封裝版 App，但 roadmap 中仍有數項缺口：進階訓練選項與 checkpoint 續訓、單一超參數自動掃描與配對顯著性、ONNX／TorchScript 匯出與量測校準 UI、串流即時推論、服務角色分離與 Artifact Registry、本機 LLM 導讀；EEG 端仍缺互動 Montage 編輯、ERP／TFR／地形圖、ICA 元件管理、source localization、causal EEG、SNIRF／fNIRS、研究報告匯出與封裝版內建 Python runtime。此 change 依既有治理邊界補齊上述可執行功能、API、UI、測試與文件，讓使用者可直接從 App 前端操作後端功能。

## What Changes

- **PyTorch 進階訓練與續訓**：`WorkbenchManager.normalize_config` 驗證 LR scheduler（step／cosine／plateau）、early stopping、class weight、AMP、gradient accumulation／clipping、`torch.compile`；worker 實作與記錄 `effectiveTrainingOptions`（CPU 上 AMP 標示 `requires_cuda` 未生效、compile 失敗回退）；保存 `resume_state.pt`，新增 `POST /api/v1/pytorch/workbench/training-jobs/{id}/resume` 以新 job 續訓；訓練表單與歷史 UI 顯示選項與續訓控制。
- **單一超參數掃描與配對統計**：實驗引擎新增 `kind=sweep`（白名單參數、2–8 個去重值、自動納入 baseline、整數參數驗證）；以共同 test 受試者做 paired t-test、bootstrap CI、Cohen's d 與 Holm-Bonferroni 校正，受試者不足時明確不可用；UI 可提交掃描並檢視統計表與限制聲明。
- **模型匯出、量測、校準與可視化**：worker 新增 ONNX／TorchScript parity 匯出（TorchScript 支援 private fallback）、模型大小／CPU-GPU latency／RSS／CUDA peak 量測、D 階段 AdaBN／fine-tune 跨受試者校準（排除保留 test 受試者、來源 checkpoint 不變）；驗收報告新增 calibration bins／ECE／Brier／ROC 與列正規化混淆矩陣，UI 新增可靠度圖、正規化矩陣與 runtime 操作面板。
- **服務分離與 Artifact Registry**：新增 `MIA_BACKEND_SERVICE_ROLE=training|evaluation`（預設 `all` 相容）與 `MIA_TRAINING_SERVICE_TOKEN`／`MIA_EVALUATION_SERVICE_TOKEN`、`/api/v1/service/status`、專用 ASGI 入口；角色不符回 `403 SERVICE_ROLE_FORBIDDEN`、token 錯誤回 `401 SERVICE_TOKEN_REQUIRED`／`SERVICE_TOKEN_INVALID`；Artifact Registry 以不可變、可驗證紀錄登錄模型匯出並暴露 `/api/v1/model-trust/artifacts`，分類維持 `source_unverified`／`restricted_governance`／`local_only` 且禁止遠端傳輸。
- **即時串流推論**：新增 `backend/streaming/inference.py` 與 `/api/v1/eeg/stream/inference/sessions` API，載入 ONNX bundle、輸出 causal IIR 或明示 `offline_window_emulation`（含 `preprocessingWarning`）、滑動窗 balanced accuracy／per-class recall 與 recent predictions；UI 在即時串流面板選擇已完成模型工作、建立推論工作階段、顯示看板與模擬／人工標註狀態。
- **EEG 進階分析工具**：後端新增 `erp`、`tfr`、`topomap`、`ica_apply`、`source_localization`、`causal`、`snirf`、`fnirs` 與 Montage `mode`／`referenceChannels`／`pairs` 驗證計畫；`.snirf` reader；前端新增 `EegAdvancedPanel`（互動 Montage 編輯器、ERP、TFR／地形圖、ICA 元件管理、source localization、causal 前處理、SNIRF／fNIRS、JSON／SVG／PNG 報告與波形匯出）、`eeg-report.ts` 報告序列化與 `EegInferencePanel`。
- **可選本機 LLM 導讀**：新增 `src/main/pytorch/local-llm.ts` 與設定頁選項；只允許 loopback OpenAI 相容端點，未設定不影響規則 tooltip；結果標示 AI 生成並以來源 hash／區塊／模型快取；tooltip 新增 PyTorch 官方文件連結。
- **封裝版 bundled Python**：`resolvePython` 新增 `bundled` 來源（設定／環境變數優先，其次 `<resources>/python`，再 fallback `.venv`／PATH）；新增 `backend/requirements-bundled.txt`、`scripts/prepare-bundled-python.sh`、`electron-builder.yml` 打包設定與 `h5py` 伺服器需求；文件記錄打包限制與驗證。
- **測試與文件**：新增 backend pytest（進階訓練／續訓、sweep paired、export／benchmark／adapt、streaming inference、service role／registry、EEG advanced tools／SNIRF／fnIRS）與 frontend unit／renderer（local LLM、bundled resolver、EEG report、PyTorch advanced／runtime／sweep／calibration／settings、EEG advanced、inference dashboard）；更新 README 與相關 docs。
- 不新增外部資料下載或未授權測試，不宣稱臨床／外部準確度；正式 A1 Gate 與 Docker 隔離 gate 仍維持既有 blocked／skipped 邊界；不 commit，`[使用者驗收]` 留給使用者自行勾選。

## Capabilities

### New Capabilities
- 無新增 capability 名稱；沿用既有 `pytorch-model-workbench`、`eeg-analysis-workbench`、`eeg-viewer`、`eeg-stream-viewer`、`remote-gpu-backend`、`artifact-registry-runtime`。

### Modified Capabilities
- `pytorch-model-workbench`：進階訓練／續訓、sweep／paired 顯著性、匯出／量測／校準、官方文件與本機 LLM 導讀。
- `remote-gpu-backend`：訓練／評估服務角色分離與 scoped token、服務狀態 API。
- `artifact-registry-runtime`：模型匯出 Artifact Registry 登錄、不可變驗證與 local-only 分類。
- `eeg-analysis-workbench`：Montage 互動編輯器、ERP／TFR／地形圖、ICA 管理、source localization、causal、SNIRF／fNIRS 與研究報告匯出。
- `eeg-viewer`：封裝版 bundled Python runtime 優先解析。
- `eeg-stream-viewer`：即時串流 ONNX 推論、視窗模擬標示與滑動窗看板。

## Impact

- 後端新增／擴充：`backend/pytorch_workbench/{manager,worker,experiments,metrics}.py`、`backend/model_trust/registry.py`、`backend/server/{service_roles,training_service,evaluation_service,app,pytorch_models,model_trust}.py`、`backend/streaming/{inference,app}.py`、`backend/eeg_analysis/{advanced,tools,processing,worker}.py`、`backend/requirements-server.txt`、`backend/requirements-bundled.txt`、`backend/tests/*`。
- 主程序／共享／前端：`src/shared/{types,channels,analysis,streaming,pytorch-analysis}.ts`、`src/main/{index,ipc-handlers,analysis/service,pytorch/service,pytorch/local-llm,eeg/interpreter,streaming/client,streaming/service}.ts`、`src/preload/bridge.ts`、`src/renderer/src/modules/*`、`store/*`、`lib/eeg-report.ts`、`tests/*`。
- 封裝與腳本：`electron-builder.yml`、`package.json`、`.gitignore`、`scripts/prepare-bundled-python.sh`。
- 外部驗證與正式 A1 Gate blocker 不變；所有新功能標示研究用途／非臨床診斷，模擬推論與視窗模擬不宣稱 parity 或臨床準確度。
