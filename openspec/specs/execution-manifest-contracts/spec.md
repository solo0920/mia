# execution-manifest-contracts Specification

## Purpose

定義不可變 ExecutionManifest、TrainingJob／TrainingRun、Worker lease／fencing 與 Artifact 上傳狀態機的契約與模擬測試；本 capability 不實作 Training Job Service、Worker API server 或實際 artifact storage。

## Requirements

### Requirement: ExecutionManifest 綁定與建立前重驗

ExecutionManifest SHALL 綁定 snapshot 與 split hash、label／preprocessing spec hash、model spec、code bundle、environment、執行政策、approval IDs 與 tracker config。建立前 MUST 重驗 snapshot 為 active 且 governance eligibility 為 approved；內容與 hash 一經核准 MUST NOT 原地修改，Evaluation MUST 使用獨立 EvaluationManifest。

#### Scenario: Manifest hash 不可被修改
- **WHEN** 修改已建立 ExecutionManifest 中的 timeout 或其他欄位而沒有建立新版本
- **THEN** validator 回傳 `MANIFEST_HASH_MISMATCH`

#### Scenario: 治理資格失效時拒絕建立
- **WHEN** snapshot status 為 revoked 時嘗試建立 ExecutionManifest
- **THEN** validator 回傳 `GOVERNANCE_ELIGIBILITY_DENIED`

### Requirement: TrainingJob 與 TrainingRun 分離並保留失敗紀錄

TrainingJob SHALL 描述排程生命週期、attempt_count 與 run_ids；TrainingRun SHALL 描述實際一次執行的 worker、lease、fencing_token、開始／結束時間、exit_reason 與 tracking_status。Job 重試 MUST 建立新的 TrainingRun，先前 failed／aborted Run MUST 永久保留且不可被覆蓋。

#### Scenario: Worker 中斷後重試
- **WHEN** RUN-0001 因 `WORKER_LOST` 被標記為 `aborted` 且 lease 到期
- **THEN** JOB-0001 可回到 queued、取得 token 2 並建立 RUN-0002；RUN-0001 仍在 run_ids 中且狀態維持 aborted

#### Scenario: Job 與 Run 的引用關係
- **WHEN** 檢視紙上演練最終的 JOB-0001 與兩個 Run
- **THEN** Job 的 attempt_count 為 2、run_ids 為 RUN-0001/0002，兩個 Run 的 attempt 分別為 1/2 且各自有獨立的 fencing_token 與 lease_id

### Requirement: Worker lease 與 fencing token 契約

Worker lease SHALL 包含 lease_id、job_id、worker_id、單調遞增 fencing_token、狀態與 MIA 控制平面時間的 expires_at。Job claim 必須原子化、lease 過期後 Job 可重新派發；Worker heartbeat、Run 狀態變更、Artifact 授權與完成登錄 MUST 驗證目前 lease 與 fencing token。Lease 過期不代表原 Worker 已停止，舊世代 token 的任何提交 MUST 被拒絕。Foundation SHALL 只交付 worker request/response JSON Schema（registration、lease、heartbeat、artifact upload authorization/finalize）、狀態規則與 pure 模擬測試，MUST NOT 實作完整 Worker 服務。

#### Scenario: 舊 fencing token 被拒絕
- **WHEN** Job 已由 token 2 的 lease 接手，舊 Worker 以 token 1 提交 heartbeat、run 更新或 artifact 完成登錄
- **THEN** 全部被拒絕並回傳 `FENCING_TOKEN_REJECTED`

#### Scenario: Lease 到期與控制平面時間
- **WHEN** heartbeat 在 MIA server_time 超過 lease.expires_at 後到達
- **THEN** heartbeat 回傳 `accepted: false` 且需要 active lease 的操作失敗

#### Scenario: Worker contract schema 可驗證
- **WHEN** 以 JSON Schema 驗證紙上演練的 worker registration、lease、heartbeat、artifact authorization 與 finalize request
- **THEN** 全部通過 schema 驗證，且無 Worker runtime 被啟動

### Requirement: Artifact 上傳雙重 fencing 與非原子狀態復原

Artifact 上傳 SHALL 依序經過：驗證 lease／fencing token 的 upload authorization、temporary staging 上傳與 SHA-256／size／type／policy 驗證、建立 `pending_staging` 紀錄、再次驗證 fencing token、atomic rename 與登錄為 `available`。由于檔案系統 rename 與 DB transaction 非同一原子交易，狀態機 MUST 保留 `pending_staging → available | quarantined | orphaned` 與 orphan recovery 路徑；舊 token MUST NOT 使任何 pending artifact 變成 available。ArtifactRecord MUST 記錄來源 Run、類型、URI、SHA-256、大小、隱私分類、存取政策、retention、來源類別、fencing token 與狀態。

#### Scenario: Authorization 後 lease 被接手
- **WHEN** token 2 的 Worker 取得授權並建立 pending_staging 後，lease 被 token 3 接手且舊 Worker 嘗試完成登錄
- **THEN** 第二次 fencing 檢查拒絕完成登錄，紀錄維持 pending_staging 並可轉為 orphaned，不得變成 available

#### Scenario: 原子 rename 失敗保留可追蹤狀態
- **WHEN** 模擬正式 rename 未完成
- **THEN** complete contract 回傳 `orphaned` 狀態而不是 `available`，ArtifactRecord 保留可追蹤資訊

#### Scenario: Checkpoint／model artifact 受限
- **WHEN** 為 `checkpoint` 或 `model_artifact` 建立存取政策為一般內部權限的紀錄
- **THEN** validator 回傳 `ARTIFACT_PRIVACY_POLICY_VIOLATION` 或 `ARTIFACT_ACCESS_POLICY_VIOLATION`
