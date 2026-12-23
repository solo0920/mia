# Proposal

## Why

既有 PyTorch／EEG 工作台已具備基礎訓練、進階訓練選項、驗收閘門、實驗統計與模型匯出，但 roadmap 仍缺「可自動化、可追溯、可安全上線」的完整訓練與評測系統：資料品質檢查與 IQR 髒樣本剔除、因果濾波與 EA 預處理、AdamW＋warmup＋cosine 等標準配方、EEGNet max-norm 與資料增強、受試者分組切分與鎖定 golden holdout、Cohen's κ／log loss／P10 最差受試者等完整指標、Dummy → CSP+LDA／Riemann MDM → Champion → Challenger 的 baseline ladder、Fp1/Fp2 與 >40 Hz 純雜訊上線壓力測試、ONNX 數值與 P99 latency 閘門、本機 HPO／實驗追蹤帳本、新資料量與資料漂移觸發重訓、資料檔案 SHA-256 provenance，以及 Champion 晉升與安全 reload／rollback。此 change 依研究治理邊界補齊上述可執行功能、API、UI、測試與文件。

## What Changes

- **資料品質、因果前處理與 provenance**：新增 `backend/pytorch_workbench/automation/{provenance,quality}.py`；資料集檔案逐檔計算 SHA-256 不可變 manifest、鎖定 golden holdout 受試者；`extract_epochs` 支援 `average_reference`、因果 SOS（`family=iir`,`phase=causal`）與 frozen EA 校準，訓練端加入通道 flatline／非有限值檢查與 IQR 髒 epoch 剔除（僅由 train 統計決定，測試集不參與）。所有 provenance 與 holdout 驗證失敗以明確錯誤碼拒絕。
- **標準訓練配方**：`normalize_config` 與 worker 新增 `optimizerType=adamw`、`weightDecay`、`lrWarmupEpochs`（warmup＋cosine）、label smoothing、`sampler=weighted`（WeightedRandomSampler）、EEGNet depthwise max-norm 約束、時間遮罩／通道 dropout／高斯雜訊增強、SWA（末段權重平均）、單 batch 過擬合 sanity check；early stopping 還原最佳權重。所有實際生效選項記錄於 `effectiveTrainingOptions`，CPU 或不可用功能必須回報原因而不宣稱生效。
- **防洩漏切分與完整評測**：`datasets.compute_split`／`build_split_plan` 支援鎖定 golden holdout、受試者分組與 LOSO fold 規劃；新增自動化評測（新 worker mode `automated_evaluate`）輸出 Cohen's κ、balanced accuracy、Macro-F1、log loss、ECE／Brier、per-subject 統計、P10 最差受試者與受試者間標準差；golden holdout 只用於最終評測，不用於 HPO、早停或 AdaBN 校準。
- **Baseline ladder**：新增 `automation/baselines.py` 以 numpy／scipy 實作 Dummy、CSP+LDA 與 Riemann MDM（log-Euclidean），對同一 holdout 特徵產生 Dummy → 傳統 baseline → Champion → Challenger 的比較表與可解釋淘汰原因。
- **上線閘門與安全晉升**：新增自動化評測閘門，涵蓋 provenance／holdout 鎖、主要指標、baseline 勝出、Fp1/Fp2 遮蔽壓力測試、>40 Hz 純雜訊壓力測試、ONNX parity 與 P99 latency；報告不可變保存。新增 Champion／Challenger 決策（未通過 gate 或未勝過 Champion 一律拒絕），通過後以 `HotReloadService` 執行 contract-guarded warm-up reload，並提供 rollback；登錄不可變 Artifact Registry 與實驗帳本事件。
- **HPO、實驗追蹤與重訓觸發**：新增本機多階段 HPO（白名單參數、最多 30 trials、依中位數 pruning 的 stage 淘汰，不依賴 Optuna／MLflow）；新增 SQLite WAL append-only、hash chain 的實驗帳本；新增新資料量／資料漂移偵測（與 job 凍結統計比較），可回報建議或自動提交重訓工作。
- **API、角色分類與前端**：新增 `/api/v1/pytorch/workbench/automation/*` API（provenance、quality、hpo、evaluations、promotions、reload、rollback、triggers、context）；同步 `service_roles.py` 的 training／evaluation 路徑前綴與 scoped token；前端新增 automation 型別、IPC／preload／mock、store 動作與 `PyTorchAutomationPanel`，顯示 provenance、HPO trials、gate／baseline／P10、Champion 與 reload／rollback 狀態。
- **研究治理邊界**：所有新功能標示研究用途／非臨床；外部驗證維持 blocked；正式 A1 threshold policy 維持 `provisional`／Gate `not_executed`；自動化晉升屬 research deployment gate，不冒充正式 A1 核准，也不宣稱真實資料準確度。不 commit，`[使用者驗收]` 留給使用者自行勾選。

## Capabilities

### Modified Capabilities
- `pytorch-model-workbench`：資料品質／因果前處理／EA、訓練配方、防洩漏切分、完整指標與 baseline ladder、HPO、實驗帳本、閘門、晉升／reload／rollback、重訓觸發與前端自動化面板。
- `remote-gpu-backend`：自動化 API 的 training／evaluation 角色路徑分類與 scoped token 驗證。
- `artifact-registry-runtime`：資料檔案 SHA-256 provenance 與晉升 artifact 登錄、不可變與 local-only 分類。

## Impact

- 後端：`backend/pytorch_workbench/automation/{__init__,provenance,quality,baselines,ledger,hpo,service}.py`、`backend/pytorch_workbench/{datasets,manager,worker,metrics}.py`、`backend/server/{pytorch_models,service_roles}.py`、相關測試。
- 前端：`src/shared/{types,channels}.ts`、`src/preload/bridge.ts`、`src/main/{ipc-handlers,pytorch/service}.ts`、`src/renderer/src/store/pytorch-store.ts`、`src/renderer/src/modules/PyTorchAutomationPanel.tsx`、`tests/renderer/*`。
- 文件：`docs/pytorch-workbench-runtime.md`、`README.md`（若需要）。
- 不含外部授權資料下載、未授權 EEG 驗證、Docker digest image 發佈或 git commit。
