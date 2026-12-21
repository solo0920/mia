# training-job-control-plane Specification

## Purpose

定義 MIA Training 控制平面：不可變 ExecutionManifest 建立與重驗、TrainingJob／TrainingRun 狀態機、Worker lease／fencing／heartbeat、SQLite 持久化、FastAPI 端點與 hash-chained audit。

## Requirements

### Requirement: ExecutionManifest 建立、綁定與重驗

系統 SHALL 建立不可變 `ExecutionManifest`，綁定 project／experiment、snapshot 與 split hash、label／preprocessing spec hash、model spec、code bundle／git commit、環境、資源與 timeout／retry／cancel／network／artifact 政策、approval IDs 與 tracker config。建立前 MUST 重驗 snapshot 為 active／approved 且環境與 MNE spec 版本一致；不合法輸入 MUST 拒絕且 manifest hash 驗證失敗時 MUST NOT 可被當作有效 manifest 使用。

#### Scenario: 建立有效 Manifest
- **WHEN** 以 active／approved snapshot、有效 spec、模型與環境建立 ExecutionManifest
- **THEN** 回傳 canonical hash 通過驗證的 `EM-NNNN`，並持久化不可變 manifest 與 audit 事件

#### Scenario: 治理資格失效或版本不符
- **WHEN** snapshot 已被撤銷或 preprocessing 的 MNE 版本與環境不同
- **THEN** 回傳 `GOVERNANCE_ELIGIBILITY_DENIED` 或 `ENVIRONMENT_SPEC_MISMATCH`，不建立 manifest

### Requirement: TrainingJob 與 TrainingRun 生命週期

系統 SHALL 以 SQLite 交易持久化 TrainingJob（queued／leased／running／succeeded／failed／canceled／expired、attempt_count、run_ids）與 TrainingRun（created／running／completed／failed／aborted、attempt、lease、fencing token、exit reason）。Job 重試 MUST 產生新 Run，失敗／aborted Run MUST 永久保留；依狀態機不允許的轉移 MUST 被拒絕。

#### Scenario: 重試建立新 Run
- **WHEN** JOB-0001 第一次嘗試的 lease token 1 過期並留下 aborted 的 RUN-0001，接著重新排入佇列並以 token 2 執行
- **THEN** JOB-0001 的 attempt_count 為 2、run_ids 保留 RUN-0001 與 RUN-0002，兩次 Run 的嘗試編號與 lease 各自獨立

#### Scenario: 非法狀態轉移
- **WHEN** 嘗試讓 succeeded Job 再轉回 running 或 completed Run 再轉回 running
- **THEN** 控制平面回傳狀態轉移錯誤且資料庫狀態不變

### Requirement: 原子 Job claim、lease 與 fencing token

控制平面 MUST 以 SQLite 交易原子執行 Job claim 與 lease 建立，為每次 lease 指派單調遞增 `fencing_token`。Worker heartbeat、Run 狀態更新、artifact 授權與完成登錄 MUST 驗證 lease_id、worker_id、目前 fencing token 與 MIA 控制平面時間的 expires_at；舊 token 或已到期 lease MUST 被拒絕。

#### Scenario: 舊世代提交被拒絕
- **WHEN** Job 已由 token 2 接手，原 Worker 以 token 1 提交 heartbeat、Run completed 或 artifact finalize
- **THEN** 全部回傳 `FENCING_TOKEN_REJECTED` 或 `LEASE_INACTIVE`，不改變目前狀態

#### Scenario: 以伺服器時間判定 lease 過期
- **WHEN** 請求抵達時 MIA server time 已超過 lease.expires_at，即使請求攜帶舊時間戳
- **THEN** heartbeat 回傳 accepted=false 且需要 active lease 的操作被拒絕

### Requirement: Worker API 與既有後端相容

系統 SHALL 在既有 FastAPI 後端新增 `/api/v1/ai/...` worker／job／lease endpoints，沿用 `MIA_BACKEND_API_TOKEN` Bearer token 驗證（未設定 token 時維持與既有 API 相同的開發行為）。Request／response JSON MUST 符合 Foundation schema 與 ID pattern；錯誤 MUST 使用結構化錯誤碼且不包含秘密或 PHI；既有 `/health`、`/updates/*`、`/api/v1/datasets`、`/api/v1/eeg/analyze` 行為 MUST 不退化。

#### Scenario: Worker 註冊與 claim
- **WHEN** 已註冊 Worker 以有效 token 呼叫 claim endpoint 取得 queued Job
- **THEN** 回傳 lease、fencing token、job 與 training projection 參照，DB 中 Job 在單一交易內轉為 leased

#### Scenario: 既有 API 回歸
- **WHEN** 執行既有後端測試與新增 AI API 測試
- **THEN** 既有 API 全部維持通過，新 endpoints 也通過 schema／錯誤碼／驗證測試

### Requirement: Kill-worker 復原與 aborted Run 保留

Worker 在執行中被終止（kill process group）時，控制平面 MUST 將該 Run 保留為 `aborted`（或由 lease 過期回收後標記），不得誤標為 completed；Job MUST 可重新排入佇列並在 retry 上限內以新 Run 重試。程序重啟後 Job／Run／lease 狀態 MUST 從 SQLite 復原。

#### Scenario: 中斷後留下 aborted Run
- **WHEN** 測試啟動 Worker 執行 Run 後強制終止其 process group，再等待 lease 到期或回收
- **THEN** RUN 狀態為 aborted、exit_reason 記錄 worker lost／terminated，Job 轉為 expired／queued 且可由新嘗試建立新 Run

#### Scenario: 重啟後狀態保留
- **WHEN** 控制平面程序重開 SQLite 資料庫
- **THEN** 既有 Job、Run、lease、fencing token 與 audit chain 完整保留且新 claim 使用下一個 fencing token

### Requirement: Hash-chained audit 持久化

控制平面 SHALL 將 snapshot 建立、manifest 建立、job claim／lease、run 結束、artifact 授權／登錄與失敗事件寫入 append-only hash-chained audit（含 sequence、prev_hash、entry_hash、MIA 時間、actor、subject_ref 與無 PHI payload）。Audit 驗證 MUST 能偵測任一記錄竄改，且 API／CLI 提供唯讀驗證端點。

#### Scenario: Audit 鏈可驗證
- **WHEN** 建立 snapshot、manifest、claim job 並完成 run 後呼叫 audit 驗證
- **THEN** 所有 entries 的 sequence 連續、prev_hash 相接且 entry_hash 重算相符

#### Scenario: Audit 被竄改
- **WHEN** 直接修改 SQLite／audit 儲存中的任一 entry payload 或 hash
- **THEN** 驗證回傳 `AUDIT_HASH_MISMATCH`、`AUDIT_PREV_HASH_MISMATCH` 或 `AUDIT_SEQUENCE_INVALID`
