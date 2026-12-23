# Design

## Goals / Non-Goals

**Goals**
- 以既有 `WorkbenchManager`／worker／preprocessing contract／Artifact Registry／HotReloadService 為基礎，建立可從 App 操作的 PyTorch EEG 自動化訓練與評測流程。
- 不新增第三方必要依賴：baseline 與 HPO 以 numpy／scipy 等價實作，實驗追蹤以本機 SQLite WAL append-only hash chain 帳本實作，保留未來替換 adapter 的空間。
- 所有資料切分與統計嚴格隔離：golden holdout 只用於最終自動化評測；HPO、早停、SWA 選擇與 AdaBN 校準只能使用 train／validation（非 holdout）受試者。

**Non-Goals**
- 不把自動化 gate 包裝成正式 A1 Gate；正式 A1 threshold policy 仍為 `provisional`、formal Gate 仍 `not_executed`。
- 不下載或使用未授權外部資料，不宣稱臨床或外部驗證準確度；`S001R04` 不得用於準確度驗證。
- 不引入 Optuna／MLflow／sklearn 必裝依賴，不發佈固定 digest Docker image。
- 不 commit，不代勾 `[使用者驗收]`。

## Decisions

### 1. Provenance 與 golden holdout 鎖
- `DatasetProvenanceStore(data_root)` 於 `<data_root>/pytorch-workbench/automation/provenance/<dataset>/<version>/` 寫入不可變 manifest（逐檔 `path`、`subject`、`sizeBytes`、`sha256` 與 `manifest_sha256`）及 `latest.json` 指標；recording 相同內容 idempotent，不同內容建立新 snapshot 供重訓觸發比較，snapshot 檔案被竄改回 `PROVENANCE_INTEGRITY_FAILED`。
- `HoldoutLockStore(data_root)` 於 `<data_root>/pytorch-workbench/automation/holdout/` 儲存不可變 golden holdout 受試者清單與 provenance 綁定；與既有鎖不同時回 `HOLDOUT_LOCK_CONFLICT`。`ensure_no_holdout_usage` 對 `tuning`／`early_stopping`／`adaptation` 用途檢查重疊，違反回 `HOLDOUT_LEAKAGE`。
- `datasets.compute_split(subjects, golden_holdout=None)`：若有 golden holdout，test 固定為 holdout 與 subjects 交集（排序），其餘受試者依原規則切 train／validation；管理員 `submit_training`、`evaluate` 與自動化流程皆使用相同切分。`build_split_plan` 額外提供 `subject_holdout`、`grouped`（受試者分組）與 `loso` fold 規劃，供 HPO／實驗使用；LOSO fold 不得包含 golden holdout 受試者。

### 2. 資料品質、因果濾波、EA 與 IQR
- `extract_epochs` 的 contract 支援：`reference.type in {none, raw, average_reference}`、`filters` 允許 single bandpass `family=fir,phase=zero_phase`（既有）或 `family=iir,phase=causal`（以 `design_causal_sos`＋`filter_full_stream_causal` 對完整 raw 訊號濾波，與串流因果濾波一致），`spatial_alignment.enabled` 不再直接拒絕而是交由 worker 在 epoch 層套用 frozen EA。不支援的 filter 組合仍回 `CONTRACT_MISMATCH`。
- EA 校準只在 train epochs 上以 `freeze_ea_calibration`（`calibration_source.split="train"`，含 train 受試者與檔案 SHA-256）計算；矩陣與 metadata 存入 `stats_artifact.ea_calibration`（非 train 資料不參與）。驗收時以 `FrozenEACalibration` 重建並由 `apply_frozen_ea` 驗證 `rbar_sha256`／metadata，任何不符回 `EA_CALIBRATION_HASH_MISMATCH` 或 `EA_CONTRACT_MISMATCH`。
- `quality.py` 提供 `check_channel_quality`（非有限值、flatline 門檻）與 `reject_iqr_epochs`：以每個 epoch 的 RMS 振幅計算 Q1／Q3 與 IQR，剔除落在 `[Q1-k*IQR, Q3+k*IQR]` 外的 train epochs（`k` 由 `iqrK` 設定，預設 3.0；至少保留 1 個 epoch 且不更動 validation／test）。設定 `rejectIqrOutliers=true` 時於 worker 訓練前執行並把統計寫入 `model_meta.dataQuality`。
- 訓練 config 新增 `referenceType`、`filterMode`（`zero_phase` 預設、`causal`）、`spatialAlignment`（`eaEnabled`）、`rejectIqrOutliers`、`iqrK`；預設維持 legacy zero-phase FIR 行為以相容既有 jobs／tests。

### 3. 訓練配方
- `normalize_config` 新增並驗證：
  - `optimizerType`: `adam|adamw`（預設 `adam`）；`weightDecay`: 0–0.1（AdamW 預設 0.01，Adam 忽略）。
  - `lrWarmupEpochs`: 0–10（Warmup 後接 cosine 或 step／plateau；`lrScheduler` 新增 `cosine` 的 warmup 支援）。
  - `labelSmoothing`: 0–0.5（傳入 CrossEntropyLoss）。
  - `sampler`: `none|weighted`（weighted 使用 WeightedRandomSampler，依 class 頻率倒數抽樣）。
  - `eegnetMaxNorm`: 0–10（>0 時在每個 optimizer step 後對 `Conv2d(groups>1)` 的 depthwise 權重依 output filter 做 max-norm 投影，記錄 constrained layer 數）。
  - 增強：`augmentTimeMaskProb` 0–1、`augmentTimeMaskWidth` 1–256、`augmentChannelDropoutProb` 0–1、`augmentGaussianNoiseStd` 0–1；只在 train batch 前套用，validation 不增強。
  - `swaEpochs`: 0–10（>0 時平均最後 N 個 epoch 的 state_dict，並在 validation 比較 best 與 SWA，記錄 `swaEffective`／`swaEpochsAveraged`／`swaValidationScore`）。
  - `overfitSanityCheck`: bool（預設 false；true 時先以 `copy.deepcopy(model)` 對單一 batch 訓練最多 8 步，若 final loss 未低於 initial loss 即 `SANITY_CHECK_FAILED`，結果寫入 `effectiveTrainingOptions.overfitSanityCheck`）。
- resume state 額外保存 `effectiveOptions` 與新配方狀態（相容舊 `schema_version=1` 載入）；CPU 上 AMP、`torch.compile` 的既有 fallback／reason 規則維持。
- early stopping 仍還原最佳 validation balanced accuracy 權重；SWA 選擇必須優於或等於 best 才替換，否則保留 best 並記錄原因。

### 4. 自動化評測、指標與 baseline ladder
- `metrics.compute_classification_metrics` 新增 `logLoss`（多類別 cross-entropy，機率 clip 到 `[1e-15,1]` 後取平均；無有效機率時為 `None`）；`summarize_subject_metrics` 計算 per-subject balanced accuracy 的 mean、population std、P10（worst-tail 10th percentile）、min、max 與最差受試者，回傳 `subjectSummary`。
- Worker 新 `mode=automated_evaluate`（`run_automated_evaluation`）：重用 checkpoint／contract／stats 驗證，載入 holdout 受試者 epochs（套用 frozen EA、IQR 報告但不刪 holdout 樣本），輸出完整指標、per-subject、`subjectSummary`、`logLoss`、壓力測試與 baseline ladder。
- `baselines.py` 不依賴 sklearn：
  - Dummy：以 train 類別先驗機率輸出機率，argmax 預測。
  - CSP+LDA：二元 CSP（class covariance 廣義特徵分解取 m=2 極端分量、對數變異數特徵）＋閉式 LDA（共享協方差 shrinkage 與 pseudo-inverse）；非二元或退化資料標示 `available:false` 與原因，不捏造數字。
  - Riemann MDM：trial 空間協方差正則化後取 matrix log，計算到各類 log-Euclidean 平均的距離，最近類別預測並以 softmax(-distance) 輸出機率；小樣本或非有限值回 `available:false`。
  - `build_baseline_ladder` 依序輸出 `dummy`、`csp_lda`、`riemann_mdm`、`champion`、`challenger`（可選）與相對比較（`beatsDummy`、`beatsBestTraditional`、`beatsChampion`）。
- 自動化評測測試集標示 `evaluation.split="golden_holdout"`，納入 holdout 鎖定檢查與 provenance 綁定。

### 5. 上線閘門與晉升
- `automation/service.py` 的 `evaluate_automation`：
  1. 驗證 provenance 已記錄且 holdout 鎖存在、未被訓練／HPO 使用；否則 `PROVENANCE_MISSING`／`HOLDOUT_LOCK_MISSING`／`HOLDOUT_LEAKAGE`。
  2. 呼叫 worker `automated_evaluate`；取得指標、baseline ladder、壓力測試、ONNX parity 與 P99 latency（重新匯出 ONNX 至 job `automation-onnx/`，以 onnxruntime 量測 CPU latency 樣本並算 P99，parity 比對 torch 與 onnx logits maxAbsDiff；Artifact Registry 登錄模型 artifact）。
  3. 產生 gate checks（每項 `check_id`、`status: passed|failed|not_executed`、`reason`、`observed`）：`provenance_binding`、`holdout_lock`、`primary_metrics`（balanced accuracy ≥ `minBalancedAccuracy` 預設 0.5、log loss 有限）、`baseline_ladder`（若 `requireBaselineWin=true`，Champion 必須勝過 Dummy 與最佳傳統 baseline；預設 true）、`channel_masking_stress`（Fp1/Fp2 遮蔽後 balanced accuracy ≥ `minMaskedBalancedAccuracy` 預設 0.4）、`frequency_stress`（>40 Hz 純雜訊 balanced accuracy ≤ `maxNoiseBalancedAccuracy` 預設 0.7）、`onnx_parity`（maxAbsDiff ≤ atol 預設 1e-4）、`p99_latency`（≤ `maxP99LatencyMs` 預設 250 ms）。Policy 可由 request `gatePolicy` 覆寫並記錄於報告。
  4. 報告不可變寫入 `<data_root>/pytorch-workbench/automation/evaluations/<id>.json`（hash chain／`report_sha256`），加入 manager 的 `evaluations` 狀態供既有 UI／API 讀取，同時寫入實驗帳本事件 `automation_evaluation` 與 `gate_decision`。
- `decide_promotion(payload)`：驗證 challenger evaluation 的 gate `overall.status == "passed"`，否則 `GATE_NOT_PASSED`；若已有 Champion 且 challenger balanced accuracy ≤ champion + `minImprovement`（預設 0）則 `CHALLENGER_NOT_BETTER`。通過後先以 `HotReloadService` 載入 ONNX session（`ModelBundle(model=onnx predictor, version=..., contract_sha256=..., checkpoint_sha256=..., input_shape=[1,1,C,T])`）並 `reload(..., dummy_input=zeros)` 驗證 warm-up／contract guard；reload 失敗不變更 Champion 並回 `RELOAD_FAILED`。成功後原子寫入 promotion／champion／reload history，登錄 promotion artifact 與帳本事件；`autoReload=false` 時只更新 Champion 狀態並記錄待 reload。
- `deploy_reload()` 重新載入目前 Champion（warm-up 驗證）；`rollback()` 將 active 切回上一個 Champion（若無則 `NO_PREVIOUS_CHAMPION`），同樣經 warm-up 與 contract guard，失敗保留目前 active 並記錄 `DEPLOY_ROLLBACK_FAILED`。重啟後 `AutomationService` 由持久化 active champion 建立 ONNX session。

### 6. HPO、實驗帳本與重訓觸發
- `hpo.py`：`run_study(manager, manager_job, payload)` 白名單參數（`learningRate`、`dropout`、`weightDecay`、`labelSmoothing`、`batchSize`、`augmentGaussianNoiseStd`、`eegnetMaxNorm`），每個參數值列表 2–8 個去重合法值；若未提供 `parameterSpace` 則由 base config 產生最多 `maxTrials`（1–30）個候選（grid 或決定性抽樣）。多階段（`stages` 1–3，預設 2）依 `epochs` 分配逐步增加的 epoch 預算；每階段依 validation balanced accuracy 中位數淘汰後半（pruning，剩餘至少 1 個），被淘汰 trial 標 `pruned`。所有 trial 透過既有 `submit_training` 建立 job（不使用 holdout 受試者），結果、objective、rank 寫入 study 與帳本事件（`hpo_trial`、`hpo_study`）；回傳 `bestTrial`（config 差額與 jobId）。
- `ExperimentsLedger(data_root)`：`<data_root>/pytorch-workbench/automation/ledger/events.sqlite3`，SQLite `journal_mode=WAL`、`synchronous=FULL`、append-only `events`（`seq`、`timestamp`、`run_id`、`kind`、`payload_json`、`prev_hash`、`event_hash`），`event_hash = sha256(prev_hash + canonical_json)`；提供 `append`、`list_events`、`verify`（竄改回 `LEDGER_INTEGRITY_FAILED`）、`summary`。
- `check_retrain_triggers(payload)`：比較目前 dataset provenance 與綁定的訓練 provenance（若有差異→`new_data`，含新增／變更檔案數），並以 `extract_epochs` 抽樣計算目前資料的 channel mean／std 與 job `stats_artifact` 比較（通道 mean 偏移 > `driftThreshold` 預設 1.0 或 std 比例超出 [0.5,2.0] 的通道比例 > `driftChannelFraction` 預設 0.25→`data_drift`）。`autoSubmit=true` 且觸發時，以綁定 job 的 source／entryClass／config 呼叫 `submit_training` 建立重訓 job（新 job 仍沿用鎖定 holdout），記錄觸發與 jobId；否則只回報建議。

### 7. API、角色與前端
- 路由集中於 `backend/server/pytorch_models.py` 的 `automation` 前綴：
  - `GET /api/v1/pytorch/workbench/automation/context`（shared）
  - `POST /api/v1/pytorch/workbench/automation/provenance`、`POST .../provenance/verify`
  - `POST /api/v1/pytorch/workbench/automation/quality`
  - `POST /api/v1/pytorch/workbench/automation/hpo`（training）
  - `POST /api/v1/pytorch/workbench/automation/evaluations`（evaluation）
  - `POST /api/v1/pytorch/workbench/automation/promotions`、`POST .../deploy/reload`、`POST .../deploy/rollback`（evaluation）
  - `POST /api/v1/pytorch/workbench/automation/triggers/check`（training）
- `service_roles.py`：`_TRAIN_PATH_PREFIXES` 加入 `/api/v1/pytorch/workbench/automation/hpo`、`/api/v1/pytorch/workbench/automation/triggers`；`_EVAL_PATH_PREFIXES` 加入 `/api/v1/pytorch/workbench/automation/evaluations`、`/api/v1/pytorch/workbench/automation/promotions`、`/api/v1/pytorch/workbench/automation/deploy`；`_SHARED_PREFIXES` 加入 `/api/v1/pytorch/workbench/automation/context`、`/api/v1/pytorch/workbench/automation/provenance`、`/api/v1/pytorch/workbench/automation/quality`。Scoped token／role 檢查沿用既有 middleware。
- Shared types／IPC：新增 `PyTorchAutomationContext`、`PyTorchHpoStudy`、`PyTorchAutomationEvaluation`、`PyTorchGateCheck`、`PyTorchPromotionRecord`、`PyTorchDeployRecord`、`PyTorchRetrainTriggerReport` 等型別；新增 IPC channels `pytorchAutomationContext`、`pytorchAutomationRecordProvenance`、`pytorchAutomationQuality`、`pytorchAutomationRunHpo`、`pytorchAutomationEvaluate`、`pytorchAutomationPromote`、`pytorchAutomationReload`、`pytorchAutomationRollback`、`pytorchAutomationCheckTriggers`，同步 preload allowlist、main handlers、`PyTorchService`、renderer store 與測試 mock。
- 前端 `PyTorchAutomationPanel` 嵌入 `PyTorchRuntimePanel`（既有 PyTorch 驗收頁）：顯示 provenance／holdout 狀態、品質摘要、HPO 表與最佳 trial、自動化評測 gate checks／baseline ladder／P10／log loss、Champion／Challenger 比較、reload／rollback 控制與觸發重訓按鈕；所有控制僅在對應 job／evaluation 可用時啟用，錯誤以可讀 alert 顯示；保留研究用途聲明。

## Risks / Trade-offs
- 直接於 server 程序匯入 mne 進行品質與漂移抽樣速度較慢；所有重運算（訓練、評測、ONNX parity／latency）仍走既有隔離 worker，品質／漂移僅在明確請求時執行並快取於狀態。
- 多階段 HPO 會建立多個訓練 job；以 `MAX_TRIALS=30` 與每階段 epoch 預算限制成本，測試使用 `epochs=1` 與小資料夾具。
- 自動化 promotion 是研究部署閘門，與正式 A1 Gate 區隔；文件與 UI 明確標示，不繞過既有 lifecycle 的 `promoted` 限制。
- 既有 legacy FIR zero-phase 契約與 job metadata 保持不變；新配方需明確啟用，避免破壞歷史報告與測試。
