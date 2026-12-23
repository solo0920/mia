# Spec Delta

## ADDED Requirements

### Requirement: 資料檔案 SHA-256 provenance 與 golden holdout 鎖定

自動化 workflow SHALL 為後端資料集每個 EEG 檔案計算 SHA-256 並寫入不可變 provenance manifest（含 `manifest_sha256`、subject、sizeBytes 與 snapshot 指標）；相同內容 MUST 為 idempotent，內容竄改 MUST 回 `PROVENANCE_INTEGRITY_FAILED`，不同記錄衝突 MUST 回 `PROVENANCE_CONFLICT`。系統 SHALL 能鎖定 golden holdout 受試者並保存 provenance 綁定；與既有鎖不一致 MUST 回 `HOLDOUT_LOCK_CONFLICT`。HPO、early stopping、SWA 選擇與 AdaBN 校準 MUST NOT 使用 golden holdout 受試者，違反 MUST 回 `HOLDOUT_LEAKAGE`。訓練切分與 LOSO／受試者分組規劃 MUST 使 train／validation／test 受試者互不重疊且排除 golden holdout 於開發折外。

#### Scenario: 記錄與驗證資料 provenance
- **WHEN** 使用者對 `eeg-fixture@1.0.0` 請求記錄 provenance
- **THEN** 回傳含逐檔 SHA-256 與 `manifestSha256` 的不可變 manifest，再次請求相同內容回傳相同 hash；檔案被修改後 verify 回報不符

#### Scenario: 鎖定 golden holdout 並阻止洩漏
- **WHEN** 自動化流程鎖定 test 受試者為 golden holdout 後嘗試以重疊受試者作為 tuning／calibration 資料
- **THEN** 系統回傳 `HOLDOUT_LEAKAGE`，training／HPO 的 split 不含任何 golden holdout 受試者

#### Scenario: 受試者分組與 LOSO 切分無重疊
- **WHEN** 對 4 位受試者規劃 `loso` 或 `grouped` 切分且鎖定 1 位 golden holdout
- **THEN** 每個 fold 的 train 與 validation 受試者互斥，且不含 golden holdout；golden holdout 僅出現在最終評測

### Requirement: 資料品質檢查、因果濾波、EA 與 IQR 髒樣本剔除

PyTorch worker SHALL 支援 contract 的 `average_reference`、causal IIR SOS bandpass（`family=iir`,`phase=causal`）與 frozen EA 校準，並維持 legacy zero-phase FIR 行為。EA 校準矩陣 MUST 只由 train epochs 以 `freeze_ea_calibration` 計算並凍結於 `stats_artifact`，評估時 MUST 以 `apply_frozen_ea` 驗證 hash 與 metadata。系統 SHALL 提供 channel flatline／非有限值檢查與 IQR epoch 剔除；剔除門檻 MUST 只由 train 統計決定，至少保留 1 個 epoch，validation／test MUST NOT 被剔除；結果 MUST 記錄於 `model_meta.dataQuality`。IQR 剔除 MUST 可由 config `rejectIqrOutliers`／`iqrK` 控制。

#### Scenario: causal 濾波與 EA 訓練
- **WHEN** 以 `filterMode=causal`、`referenceType=average_reference`、`eaEnabled=true` 提交訓練
- **THEN** 契約記錄 causal IIR 與 EA 設定，stats artifact 含 train-only EA 校準矩陣與 hash；驗收重建 frozen EA 後可完成推論

#### Scenario: IQR 剔除離群 epoch
- **WHEN** train epochs 中含明顯振幅離群的 epoch 且啟用 `rejectIqrOutliers`
- **THEN** worker 剔除該 epoch 並記錄 removed 數量與門檻，validation 樣本不被剔除

#### Scenario: EA 校準逸出 train split
- **WHEN** EA 校準來源 split 標示 test 或受試者與評估 holdout 重疊
- **THEN** 系統回傳 `EA_CALIBRATION_LEAKAGE` 且不產生模型

### Requirement: 自動化訓練配方與可追溯生效選項

PyTorch 訓練設定 SHALL 支援 AdamW、weight decay、warmup＋cosine 學習率、label smoothing、WeightedRandomSampler、EEGNet depthwise max-norm、時間遮罩／通道 dropout／高斯雜訊增強、SWA 權重平均與單 batch 過擬合 sanity check；非法數值 MUST 回 `CONFIG_INVALID`。實際生效選項（含 AMP／compile fallback 原因、SWA 是否採用、sanity check 結果與 max-norm layer 數）MUST 記錄於 `effectiveTrainingOptions` 與 `model_meta.json`；early stopping MUST 還原最佳 validation 權重。sanity check 若 loss 未下降 MUST 回 `SANITY_CHECK_FAILED`。

#### Scenario: 以完整配方訓練
- **WHEN** 使用者提交 `optimizerType=adamw`、`lrWarmupEpochs=1`、`labelSmoothing=0.1`、`sampler=weighted`、`eegnetMaxNorm=1`、增強參數、`swaEpochs=1` 與 `overfitSanityCheck=true`
- **THEN** 訓練完成，`effectiveTrainingOptions` 包含 optimizer、warmup、labelSmoothing、sampler、maxNormLayerCount、augmentation、swa 與 sanityCheck 結果；舊有設定仍維持 backward compatible

#### Scenario: 非法配方被拒
- **WHEN** 送出超出範圍的 `labelSmoothing`、`lrWarmupEpochs`、`iqrK` 或未知 optimizerType
- **THEN** 後端回傳 `CONFIG_INVALID`，不建立訓練工作

### Requirement: 完整評測指標、P10 最差受試者與 baseline ladder

自動化評測 SHALL 輸出 balanced accuracy、Macro-F1、Cohen's κ、log loss、ECE／Brier 校準指標、per-subject 指標與 `subjectSummary`（mean、std、P10 worst-tail、min、max、worstSubject）。系統 MUST 以 numpy／scipy 等價實作 Dummy、CSP+LDA 與 Riemann MDM baseline，並對同一 golden holdout 輸出 Dummy → 傳統 baseline → Champion → Challenger 的 baseline ladder；資料退化或非二元 MUST 標示 `available:false` 與原因，不得捏造指標。

#### Scenario: 自動化評測產生指標與 baseline ladder
- **WHEN** 對已完成訓練工作執行自動化評測
- **THEN** 報告含 logLoss、cohenKappa、macroF1、subjectSummary.p10、worstSubject 與 baseline ladder 的 dummy／csp_lda／riemann_mdm／champion 列，每列有 metrics 或 available:false 原因

#### Scenario: 二元 CSP+LDA 與 Riemann MDM 數值穩定
- **WHEN** 以可分的合成 2-class epochs 訓練 baselines
- **THEN** Dummy 使用 train 先驗，CSP+LDA 與 Riemann MDM 回傳可用指標，且 baseline 僅在 train split 擬合、在 holdout 評估

### Requirement: HPO、本機實驗帳本與資料量／漂移觸發重訓

系統 SHALL 提供本機多階段 HPO：白名單參數、每參數 2–8 個合法去重值、`maxTrials` ≤ 30、依 validation 指標中位數 pruning，並記錄 trial 的 jobId、params、objective 與狀態；非法設定 MUST 回 `HPO_CONFIG_INVALID`。系統 SHALL 提供 SQLite WAL append-only hash chain 實驗帳本，事件含 runId、kind、payload 與連鎖 hash；竄改 MUST 回 `LEDGER_INTEGRITY_FAILED`。系統 SHALL 比較目前 provenance 與 job 綁定 provenance（新增／變更檔案）及凍結 channel 統計（漂移門檻），回報 `new_data`／`data_drift` 觸發；`autoSubmit=true` 且觸發時 SHALL 建立重訓 job 並記錄，但不使用 golden holdout 於訓練。

#### Scenario: 多階段 HPO 與 pruning
- **WHEN** 對已完成 job 提交 2 階段、`maxTrials=2` 的 dropout／learningRate 搜尋
- **THEN** study 含各 trial 的 jobId、params、stage、objective 與 pruned/completed 狀態，選出最佳 trial 並寫入 ledger 事件

#### Scenario: 實驗帳本防竄改
- **WHEN** 直接修改 ledger SQLite 的事件 payload
- **THEN** verify 回傳 `LEDGER_INTEGRITY_FAILED`，不宣稱帳本有效

#### Scenario: 新資料與漂移觸發重訓
- **WHEN** 已綁定 provenance 的資料集新增檔案或通道統計偏移超過門檻後呼叫 triggers/check 且 `autoSubmit=true`
- **THEN** 報告回報 `new_data`／`data_drift` 觸發與建議，並建立新的重訓 job，記錄 triggerJobId

### Requirement: 自動化上線閘門、Champion 晉升與安全 reload／rollback

自動化評測 SHALL 執行 provenance／holdout、主要指標、baseline ladder、Fp1/Fp2 遮蔽、>40 Hz 純雜訊、ONNX parity 與 P99 latency checks，逐項回報四態並保存不可變報告。Champion 晉升 MUST 要求 gate `passed`（否則 `GATE_NOT_PASSED`）且勝過現任 Champion（否則 `CHALLENGER_NOT_BETTER`）；通過後 SHALL 以 `HotReloadService` warm-up 與 contract-guarded reload 才更新 Champion，失敗回 `RELOAD_FAILED` 並保留原 Champion。Rollback 無前版 MUST 回 `NO_PREVIOUS_CHAMPION`。正式 A1 Gate 與 `provisional` 邊界 MUST 維持不變。

#### Scenario: Gate 未通過不得晉升
- **WHEN** 以嚴格 policy（如 `minBalancedAccuracy=1.0` 或 `maxP99LatencyMs=0.0001`）執行評測後嘗試晉升
- **THEN** gate `overall.status` 為 `failed`，晉升回傳 `GATE_NOT_PASSED` 且 Champion 不變

#### Scenario: 通過 gate 的 Challenger 晉升與 reload
- **WHEN** 自動化評測在寬鬆但仍明確記錄的 policy 下全部 checks passed，且尚無 Champion 或新分數較高
- **THEN** 晉升成功、Champion 更新、`HotReloadService` reload 歷史含 warm-up 成功紀錄、Artifact Registry 有對應 artifact，帳本可見 promotion 事件

#### Scenario: Rollback 還原前版 Champion
- **WHEN** 已有前版 Champion 時呼叫 rollback
- **THEN** active 切回前版並通過 warm-up 驗證，reload 歷史記錄 rollback；無前版時回傳 `NO_PREVIOUS_CHAMPION`

#### Scenario: 契約不同模型 reload 被拒
- **WHEN** 嘗試以不同 contractSha256 的模型對目前 active 進行 reload 且未明確允許
- **THEN** 回傳 `CONTRACT_MISMATCH`，目前 active 與 Champion 保持不變

### Requirement: 自動化 API、角色分離與研究治理 UI

系統 SHALL 於 `/api/v1/pytorch/workbench/automation/*` 提供 context、provenance、quality、hpo、evaluations、promotions、reload／rollback 與 triggers API；角色分類 MUST 依 `service_roles.py` 的 training／evaluation／shared 前綴並維持 scoped token 拒絕。前端 SHALL 以 `PyTorchAutomationPanel` 整合於 PyTorch 驗收頁，顯示 provenance、品質、HPO、gate、baseline ladder、P10、Champion 與 reload／rollback／重訓控制，並保留研究用途／非臨床聲明；外部驗證 MUST 維持 blocked，不得宣稱臨床或外部準確度。

#### Scenario: 角色與 scoped token 存取自動化 API
- **WHEN** 後端角色為 training、evaluation 時分別呼叫 automation 的 hpo／triggers 與 evaluations／promotions
- **THEN** 相符角色與 token 可存取，跨角色回 `403 SERVICE_ROLE_FORBIDDEN`，缺 token 回 `401 SERVICE_TOKEN_REQUIRED`，context 以符合 shared 規則存取

#### Scenario: 前端顯示自動化結果與操作
- **WHEN** 使用者在 PyTorch 驗收頁查看自動化面板並觸發 provenance、HPO、評測或晉升操作
- **THEN** 面板顯示 provenance hash、HPO 最佳 trial、gate 檢查、baseline ladder、P10 與 promotion／reload 結果，錯誤以可讀訊息呈現，不隱藏研究用途聲明
