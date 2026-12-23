# Tasks

## 1. 資料 provenance、品質、因果／EA 與防洩漏切分

- [x] 1.1 新增 `backend/pytorch_workbench/automation/provenance.py`：逐檔 SHA-256 manifest、不可變 snapshot、`PROVENANCE_INTEGRITY_FAILED`／`PROVENANCE_CONFLICT` 驗證與 `verify`。
- [x] 1.2 新增 `backend/pytorch_workbench/automation/quality.py`：channel flatline／非有限值品質檢查、IQR 髒 epoch 剔除（train only）與增強工具函數。
- [x] 1.3 新增 golden holdout 鎖與防洩漏檢查（`HOLDOUT_LOCK_CONFLICT`、`HOLDOUT_LEAKAGE`），擴充 `datasets.compute_split`／`build_split_plan` 支援鎖定 holdout、受試者分組與 LOSO fold 規劃。
- [x] 1.4 擴充 `datasets.extract_epochs` 支援 `average_reference`、causal IIR SOS 濾波（`family=iir`,`phase=causal`）與 frozen EA 校準，並維持 legacy zero-phase FIR 行為。
- [x] 1.5 `backend/pytorch_workbench/manager.py` 的 `normalize_config` 新增前處理、IQR 與訓練配方欄位驗證；`submit_training` 使用鎖定 golden holdout 產生 split。

## 2. 訓練配方與 worker 自動化評測、指標與 baseline ladder

- [x] 2.1 擴充 `worker._training_loop`／`run_training`：AdamW、weight decay、warmup＋cosine、label smoothing、WeightedRandomSampler、EEGNet max-norm、時間遮罩／通道 dropout／高斯雜訊增強、SWA、單 batch 過擬合 sanity check，記錄 `effectiveTrainingOptions`，CPU AMP／compile 原因維持。
- [x] 2.2 `worker.run_training` 支援 causal／reference／EA 契約、train-only EA 校準與 IQR 剔除，將結果寫入 `stats_artifact`／`model_meta.json` 並保持 resume 相容。
- [x] 2.3 `metrics.compute_classification_metrics` 新增 `logLoss` 與 `summarize_subject_metrics`（P10 最差受試者、標準差、mean／min／max）。
- [x] 2.4 新增 `backend/pytorch_workbench/automation/baselines.py`：Dummy、CSP+LDA、Riemann MDM（numpy／scipy）與 baseline ladder 比較表，退化資料明確 `available:false`。
- [x] 2.5 新增 worker `mode=automated_evaluate`：重用 checkpoint／contract／frozen EA／stats 驗證，輸出完整指標、log loss、per-subject／P10 統計、Fp1/Fp2 遮蔽與 >40 Hz 純雜訊壓力測試、baseline ladder 與 ONNX parity／P99 latency。

## 3. HPO、實驗帳本與重訓觸發

- [x] 3.1 新增 `backend/pytorch_workbench/automation/ledger.py`：SQLite WAL append-only hash chain 實驗帳本，提供 append／list／verify／summary 與 `LEDGER_INTEGRITY_FAILED`。
- [x] 3.2 新增 `backend/pytorch_workbench/automation/hpo.py`：多階段 HPO 白名單參數、`maxTrials` 上限、中位數 pruning、透過既有訓練 job 評估並輸出最佳 trial 與帳本事件。
- [x] 3.3 在 `automation/service.py` 實作 provenance／holdout／quality／HPO 操作，以及新資料量／資料漂移偵測與可選自動重訓提交。

## 4. 上線閘門、晉升、安全 reload／rollback、API 與角色分類

- [x] 4.1 實作自動化評測 gate checks（provenance_binding、holdout_lock、primary_metrics、baseline_ladder、channel_masking_stress、frequency_stress、onnx_parity、p99_latency）與不可變報告保存，policy 可覆寫但不可捏造未執行結果。
- [x] 4.2 實作 Champion／Challenger 晉升決策（`GATE_NOT_PASSED`／`CHALLENGER_NOT_BETTER`）、`HotReloadService` warm-up reload、contract guard、rollback 與 promotion／reload 狀態持久化，並登錄 Artifact Registry。
- [x] 4.3 擴充 `backend/server/pytorch_models.py` automation API 路由與 `service_roles.py` 的 training／evaluation／shared 路徑分類，確保 scoped token／角色拒絕與 shared context 可用。
- [x] 4.4 確保自動化流程登錄 Artifact Registry 與實驗帳本事件，且不繞過既有 lifecycle／A1 Gate 邊界（研究部署 gate 與正式 A1 分離）。

## 5. 前端自動化面板、型別／IPC、測試與文件

- [x] 5.1 新增 shared 型別與 `PyTorchWorkbenchContext.automation`，同步 `src/shared/channels.ts`、`src/preload/bridge.ts`、`src/main/ipc-handlers.ts`、`src/main/pytorch/service.ts`。
- [x] 5.2 擴充 `src/renderer/src/store/pytorch-store.ts` 與新增 `PyTorchAutomationPanel.tsx`，整合於 `PyTorchRuntimePanel`，顯示 provenance／品質／HPO／gate／baseline／P10／Champion 與 reload／rollback／重訓控制。
- [x] 5.3 新增 backend pytest 與 frontend Vitest／mock 測試，覆蓋 provenance、IQR／EA／causal、新訓練配方、切分防洩漏、metrics／baseline／壓力測試、HPO／ledger、gate／promotion／reload／rollback、重訓觸發、角色分類與 API／UI。
- [x] 5.4 更新 `docs/pytorch-workbench-runtime.md` 與 `README.md` 說明自動化流程、研究治理邊界與驗證指令。

## 6. 人工驗收

- [ ] 6.1 [使用者驗收] 由使用者人工檢視自動化訓練與評測系統之 App 操作流程、研究治理聲明、外部驗證 blocked 邊界與測試結果後自行勾選；AI 不得代勾或代取消。
