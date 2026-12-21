# ai-platform-domain-contracts Specification

## Purpose

定義 MIA AI Research Platform Foundation 的共用 domain 契約：ID 體系、schema versioning、不可變紀錄、狀態機、審計雜湊鏈、控制平面時間與 Worker 憑證要求；本 capability 只交付 schema／validator／契約測試，不實作 runtime。

## Requirements

### Requirement: ID 體系與 schema 版本控制

所有 Foundation 持久化研究紀錄 SHALL 使用固定前綴 ID（`PRJ`、`EXP`、`SNAP`、`EM`、`JOB`、`RUN`、`ART`、`EVAL`、`MODEL`、`MVER`、`TPL`、`TP`、`UPL`、`LEASE`）並包含 `schema_version`、`created_at`、`updated_at`。Schema SHALL 優先採 additive-only 擴充；不相容變更 MUST 建立新 `schema_version`，MUST NOT 重新解釋舊版本欄位，MUST NOT 在 Foundation 預埋紙上演練未使用的未來欄位。

#### Scenario: 無效或未知欄位被拒絕
- **WHEN** 驗證一份缺少必要欄位、含未知欄位或 ID pattern 不符的 domain record
- **THEN** validator 回傳 `SCHEMA_VALIDATION` 並拒絕該 record

#### Scenario: additive-only 擴充規則
- **WHEN** 後續需要新增與現有紀錄相容的欄位（例如 Optuna 關聯）
- **THEN** 以新 `schema_version` 採 additive-only 方式擴充，舊版本紀錄保留且不需重新解釋既有欄位

### Requirement: 不可變研究紀錄與 canonical hash

DatasetSnapshot、ExecutionManifest、EvaluationManifest、EvaluationReport 與 ModelTemplateApproval SHALL 為不可變紀錄，MUST 具有 canonical JSON SHA-256 hash 欄位且 MUST `updated_at == created_at`；任何內容修改而未建立新版本 MUST 被 validator 拒絕。修正 MUST 以新版本建立並將舊版標記 `superseded`，不得原地覆寫舊內容。

#### Scenario: 不可變紀錄遭修改
- **WHEN** 直接修改 snapshot、manifest、evaluation report 或 template approval 的內容或 `updated_at` 而未建立新版本
- **THEN** validator 回傳 `IMMUTABLE_RECORD_MODIFIED` 或對應的 hash mismatch 錯誤

#### Scenario: canonical JSON hash 穩定
- **WHEN** 兩個語意相同的 JSON 物件僅鍵順序不同
- **THEN** canonical JSON 與 SHA-256 完全相同；含 NaN/Inf 的輸入被拒絕

### Requirement: 狀態機與執行世代

TrainingJob SHALL 遵循 `queued → leased → running → succeeded | failed | canceled | expired`，其中 `failed`／`expired` MAY 回到 `queued` 重試；TrainingRun SHALL 遵循 `created → running → completed | failed | aborted` 且重試 MUST 建立新 Run、失敗 Run MUST 永久保留；Worker lease MUST 使用單調遞增 `fencing_token`；`tracking_status` SHALL 遵循 `local_only → pending → synced | failed`。不合法狀態轉換 MUST 被拒絕，舊 fencing token 的提交 MUST 被拒絕。

#### Scenario: Job 失敗後重試產生新 Run
- **WHEN** JOB-0001 第一次嘗試 lease token 1 到期並產生 `aborted` 的 RUN-0001，之後重新排入佇列取得 token 2
- **THEN** JOB-0001 的 `attempt_count` 增加且 `run_ids` 保留 RUN-0001 與新 RUN-0002，RUN-0001 紀錄不被覆蓋

#### Scenario: 不合法狀態跳躍
- **WHEN** 嘗試讓 `queued` Job 直接轉為 `succeeded` 或讓已 `completed` Run 回到 `running`
- **THEN** validator 回傳 `JOB_STATE_TRANSITION_INVALID` 或 `RUN_STATE_TRANSITION_INVALID`

#### Scenario: 同步狀態不可倒退
- **WHEN** `tracking_status` 已為 `synced` 時嘗試轉回 `pending`
- **THEN** validator 回傳 `TRACKING_STATUS_TRANSITION_INVALID`

### Requirement: 控制平面時間、審計雜湊鏈與 Worker 憑證

Worker lease 到期、heartbeat、狀態變更與 artifact 登錄 SHALL 以 MIA 控制平面時間為準，MUST NOT 信任 Worker 時鐘。Audit log SHALL 為 append-only 且每筆包含 `prev_hash` 與 `entry_hash` 形成雜湊鏈；此機制 MUST 僅宣稱 tamper-evident，MUST NOT 宣稱單獨具備不可否認性。Worker 認證憑證 SHALL 具有 `credential_fingerprint` 欄位；憑證發放、輪替與安全儲存要求列入後續 change 實作。

#### Scenario: Audit 雜湊鏈偵測竄改
- **WHEN** 修改 audit chain 任一筆的 payload、`prev_hash` 或 `entry_hash`
- **THEN** validator 回傳 `AUDIT_HASH_MISMATCH`、`AUDIT_PREV_HASH_MISMATCH` 或 `AUDIT_SEQUENCE_INVALID`，驗證失敗

#### Scenario: 以 MIA 時間判定 lease
- **WHEN** Worker 以自身時間聲稱 lease 仍有效，但 MIA 控制平面時間已超過 `expires_at`
- **THEN** heartbeat 回傳 `accepted: false` 且需要 fencing 的操作被拒絕

### Requirement: Foundation 契約驗證器不引入新 runtime 依賴

Foundation SHALL 以 JSON Schema 與 pure Python validator 驗證契約；核心 JSON／hash／validation MUST 只使用 Python stdlib，MUST NOT 新增 MLflow、資料庫或第三方 schema 套件依賴。Foundation MUST NOT 修改既有 `backend/training/`、`backend/governance/`、`backend/server/`、`src/` 或依賴檔。

#### Scenario: 以 stdlib 驗證 schema
- **WHEN** 在沒有安裝 `jsonschema` 套件的 `.venv` 執行 Foundation 契約測試
- **THEN** validator 仍可完成 schema 驗證與契約測試，且 `backend/requirements*.txt` 與 `package.json` 未被修改

#### Scenario: 不呼叫 MLflow 或 runtime 服務
- **WHEN** 執行 Foundation 測試與紙上演練
- **THEN** 未安裝或呼叫 MLflow，未建立資料庫／容器／Worker 服務，所有結果皆由本機檔案與 validator 產生
