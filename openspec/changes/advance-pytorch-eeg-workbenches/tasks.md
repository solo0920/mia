# Tasks

## 1. 後端：PyTorch 進階訓練、續訓與匯出量測

- [x] 1.1 擴充 `backend/pytorch_workbench/manager.py`：`normalize_config` 驗證進階訓練欄位，新增 `resume_training`、`export_model`、`benchmark_job`、`adapt_model`、`get_inference_bundle` 與 API route。
- [x] 1.2 擴充 `backend/pytorch_workbench/worker.py`：LR scheduler、early stopping、class weight、AMP（CPU reason）、gradient accumulation／clipping、torch.compile fallback、`resume_state.pt` 載入續訓、ONNX／TorchScript export parity、profile、adapt（AdaBN／fine-tune）。
- [x] 1.3 擴充 `backend/pytorch_workbench/metrics.py` 產生 calibration bins／ECE／Brier／ROC 與 normalized confusion matrix；manager 保存於驗收報告。
- [x] 1.4 新增 `backend/tests/test_pytorch_advanced.py` 涵蓋進階選項、續訓、ONNX／TorchScript parity、benchmark、adapt 邊界、inference bundle、API 與 sweep paired 統計。

## 2. 後端：Sweep、服務分離、Registry 與串流推論

- [x] 2.1 擴充 `backend/pytorch_workbench/experiments.py`：`normalize_sweep`、`paired_significance`（paired t-test、bootstrap CI、Cohen's d）、Holm correction、`summarize_sweep`；manager 支援 `kind=sweep` trials 與摘要。
- [x] 2.2 新增 `backend/model_trust/registry.py` 不可變 Artifact Registry 與 `/api/v1/model-trust/artifacts` API；匯出模型成功後登錄並保留 registry 錯誤欄位。
- [x] 2.3 新增 `backend/server/{service_roles,training_service,evaluation_service}.py`、role middleware、`/api/v1/service/status` 與 scoped token 驗證。
- [x] 2.4 新增 `backend/streaming/inference.py` 與 `/api/v1/eeg/stream/inference/sessions` create／chunk／delete；支援 causal IIR 與明示 `offline_window_emulation`、滑動窗指標與手動／模擬標註。
- [x] 2.5 新增 `backend/tests/test_service_isolation_registry.py` 與 `backend/tests/test_streaming_inference.py`，涵蓋不可變／tamper／conflict、role 403／token 401、串流 session 與視窗模擬錯誤邊界。

## 3. 後端：EEG 進階工具與 SNIRF／fNIRS

- [x] 3.1 新增 `backend/eeg_analysis/advanced.py` 並擴充 `tools.py`／`worker.py`：ERP、TFR、topomap、ICA apply、source localization、causal、SNIRF、fNIRS 與 Montage mode／referenceChannels／pairs 驗證計畫。
- [x] 3.2 擴充 `backend/eeg_analysis/processing.py` 支援 `.snirf` 讀取與相關格式辨識；將 `h5py` 加入 `backend/requirements-server.txt`。
- [x] 3.3 新增 `backend/tests/test_eeg_advanced_tools.py` 涵蓋 Montage plan／錯誤、ERP／TFR／topomap／ICA／source／causal chunk parity、SNIRF 讀回與 fNIRS 有限值輸出。

## 4. 主程序、前端、IPC 與 bundled Python

- [x] 4.1 擴充 `src/shared/{types,channels,analysis,streaming,pytorch-analysis}.ts`、`src/main/ipc-handlers.ts`、`src/preload/bridge.ts` 與 mock helpers，新增全部 PyTorch advanced／local LLM／streaming inference／EEG saveReport IPC 與驗證。
- [x] 4.2 擴充 `src/main/pytorch/{service,local-llm}.ts`、`src/main/analysis/service.ts`、`src/main/streaming/{client,service}.ts`；新增 loopback-only 本機 LLM 設定／快取／導讀與 SSE inference client。
- [x] 4.3 前端新增 `PyTorchRuntimePanel`、進階訓練選項、續訓、sweep／paired UI、calibration chart／normalized confusion、官方文件連結與本機 LLM 導讀、Settings LLM 設定。
- [x] 4.4 前端新增 `EegAdvancedPanel`、`EegInferencePanel`、`eeg-report.ts`、`eeg-analysis-store.addReferencePlanStep`，並嵌入 `EegAnalysisWorkbench`／`EegStreamPanel`。
- [x] 4.5 封裝版 bundled Python：`src/main/eeg/interpreter.ts` 新增 `bundled` 來源與優先解析、`engine-store` 標籤、`backend/requirements-bundled.txt`、`scripts/prepare-bundled-python.sh`、`electron-builder.yml`、`package.json` scripts、`.gitignore`、`h5py` 需求與檔案選擇 `.snirf` filter。
- [x] 4.6 新增／更新 frontend 測試：`tests/unit/{pytorch-local-llm,eeg-interpreter-bundled,eeg-interpreter,eeg-analysis-service,eeg-stream-service,preload-bridge,security,pytorch-ipc}.test.ts`、`tests/renderer/{eeg-report,pytorch-advanced,settings,eeg-advanced,eeg-inference}.test.tsx`。

## 5. 文件、規格與完整驗證

- [x] 5.1 建立本 OpenSpec change proposal／design／tasks／delta specs（pytorch-model-workbench、remote-gpu-backend、artifact-registry-runtime、eeg-analysis-workbench、eeg-viewer、eeg-stream-viewer）。
- [x] 5.2 更新 README、`docs/pytorch-workbench-runtime.md`、`docs/eeg-analysis-foundation.md`、`docs/eeg-streaming-foundation.md` 與相關 docs 反映本輪功能、bundled Python 打包方式、限制與測試結果。
- [x] 5.3 執行完整驗證：backend pytest 全套、frontend `npm test`、`npm run typecheck`、`openspec validate --specs --strict`／change strict、`npm run test:e2e`；修正任何失敗並記錄結果。
- [x] 5.4 部署 x570 後端（`X570_HOST=x570 npm run deploy:backend:x570`）並驗證 health／service status／新 API；重新打包 macOS ARM64 App 並更新 `/Applications/MIA Workstation.app`（含 codesign 驗證與 bundled runtime 檢查）。
- [x] 5.5 確認工作樹保留未提交修改、未 commit、未代勾 `[使用者驗收]`；回報實作與驗證摘要。

## 6. 人工驗收

- [ ] 6.1 [使用者驗收] 使用者人工審閱 PyTorch 與 EEG roadmap 改動、App 前端操作、測試結果與研究治理邊界後自行勾選；AI 不代勾、不代取消。
