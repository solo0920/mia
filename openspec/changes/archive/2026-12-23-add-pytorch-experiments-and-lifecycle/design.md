# Design

## Goals / Non-Goals

**Goals**

- 提供可重現、可稽核的多 seed、subject-wise k-fold 與 channel ablation 研究實驗，包含受試者層級不確定性與配對 effect size。
- 提供不可修改歷史報告的模型版本生命週期：candidate → reviewed → promoted → retired，promoted 必須有不可變且 passed 的 A1 Gate 報告。
- 保持既有訓練／驗收／A1 行為；UI 只做研究參考與人工治理，不自動確認或宣稱臨床效果。

**Non-Goals**

- 不新增主導覽頁籤；實驗與生命週期面板放在既有「模型驗收」模式。
- 不改寫 `models/<id>/records.json` 或 `backend/ai_platform` evaluation ledger；列後續整合。
- 不自動下載外部資料、不產生正式準確度宣稱；threshold policy 仍 provisional 時正式 Gate 維持 `not_executed`。

## Decisions

### 實驗引擎

- 實驗狀態存於既有 `pytorch-workbench/state.json`（新增 `experiments`／`nextExperiment`），trial 產物在 `pytorch-workbench/experiments/<PTEXP-id>/`；ID 為 `PTEXP-NNNN`，完成後保存 canonical `experimentSha256`。
- `kind=multi_seed`：使用既有 deterministic subject-wise split，對每個 seed 重跑 train + 以保留 test 受試者 evaluate。
- `kind=k_fold`：排序後受試者 round-robin 分為 `folds`（2–5）組，每折 test = 該組；其餘受試者取最後一位為 validation、其他為 train；驗證 `len(subjects) - ceil(n/folds) >= 2`。`seeds` 預設為 base config seed；若大於 1 則每折每 seed 各訓練一次。上限 30 trials。
- `kind=ablation`：每個 seed 訓練一次 checkpoint，再對同一 checkpoint evaluate `full` 與 `ablated`；worker 在 z-score 後把指定通道設 0（訓練集均值），回傳 `ablatedChannels`、`perSubject`。若無任何指定通道 match 回 `ABLATION_CHANNEL_NOT_FOUND`。
- 摘要：`_variant_summary` 對 per-subject 指標先平均，再以 `model_trust.statistics.subject_bootstrap_ci`（1000 resamples、seed 20261222、95%）計算 CI；少於 2 位受試者明示 `available: false`。Ablation 對配對受試者差值計算 mean／median／CI／Cohen's d（sd 為 0 時 d=0 或 null）。受試者 < 5 或 seed < 5 加註 `smallSampleWarning`。
- 實驗可由 `jobId` 重用已完成 job 的 source snapshot 與 config，避免 UI 傳任意歷史檔案路徑或改寫訓練工作；回應只回傳摘要與 metrics，不回傳 raw 訊號。

### 模型版本生命週期

- `ModelLifecycleStore` 位於 `<data_root>/model-lifecycle/versions/<PTMVER-id>/rev-NNNN.json`；write-exclusive、`chmod 0444`、canonical `snapshot_sha256` 驗證。每次狀態轉換寫新修訂，不覆寫舊檔。
- 建立 candidate 驗證：job／evaluation 均 completed、`evaluation.jobId == job.id`、source／checkpoint／contract hash 一致、`contractStatus == contract_bound` 且具 stats hash、`a1Eligible != false`；同 job+evaluation 不可重複建立。建立 model card（`model-trust/model-cards/`）與 optional lineage。
- 狀態轉換表固定：candidate→reviewed、reviewed→promoted、promoted→retired；actor／reason 必填；`promoted` 檢查 `gate_status == "passed"` 否則 `GATE_NOT_PASSED`。
- Gate 報告引用：API 只載入 `ModelTrustReportStore.get_report(report_id)` 的不可變報告；`gateReport` 若帶 hash 必須相符；未儲存內容拒絕。
- Audit 使用 `ModelTrustAudit` append-only allowlist，新增 `model_version_id`、`training_job_id`、`evaluation_id`、`from_status`、`to_status` 等安全欄位；不記 raw／PHI／secret。

### UI 與 IPC

- 新增 IPC：`pytorch:submit-experiment`、`pytorch:model-lifecycle-versions`、`pytorch:model-lifecycle-create`、`pytorch:model-lifecycle-transition`；preload 凍結方法與 typed Result。
- `PyTorchExperimentsPanel` 使用已選取已完成 job，提供 kind／seeds／folds／ablationChannels 表單、案件列表與摘要（CI、CI 不可用原因、ablation 差異、小樣本警語、免責聲明）；進行中實驗每 2 秒靜默刷新 context。
- `PyTorchLifecyclePanel` 由目前選取 job 與同一 job 的完成驗收建立 candidate；版本卡顯示狀態、Gate 狀態、hashes、歷史與下一步人工轉換表單；promoted 前若無 passed Gate 顯示原因並停用按鈕。
- 訓練與驗收工具列顯示 `workerRuntime`：Docker 顯示固定 digest 與 digest 前綴，local 顯示本機受限子程序。

## Risks / Trade-offs

- 多 seed／k-fold 會重複訓練，耗時為單次訓練的 trials 倍；實驗在背景執行緒（同步模式供測試）並設 30 trials 上限；UI 以 polling 更新。
- CI 以受試者為單位；單一保留 test 受試者時 CI 不可用，報表明示而不以 seed 變異冒充受試者 CI。
- Ablation 僅為推論時輸入遮蔽測試，不代表因果或特徵重要性；報表明示。
- Lifecycle 尚未寫回 `records.json`／AI Platform evaluation ledger；目前以獨立不可變快照與 model card 保存 lineage。
- Docker runtime 為 opt-in 且需使用者自備固定 digest image；本輪未建立／發佈映像，因此實際隔離 gate 測試仍以 mock runner 驗證。
