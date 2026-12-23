# artifact-registry-runtime Specification

## Purpose

定義 MIA Artifact Registry runtime：受 fencing 保護的 artifact upload authorization、兩階段 staging／finalize 登錄、ArtifactRecord 狀態與隱私／存取／來源政策執行。

## Requirements

### Requirement: Upload Authorization 與政策檢查

控制平面 SHALL 在發放 artifact upload authorization 前驗證 active lease、目前 fencing token、worker_id、running Run、manifest 的 allowed artifact types、安全檔名與副檔名、大小上限、來源 workspace 與 privacy 政策。過期 token、非 running Run、原始 EDF／DICOM、路徑穿越、超大小或未允許類型 MUST 被拒絕，且授權必須有到期時間。

#### Scenario: 合法授權
- **WHEN** running Run 的 Worker 以目前 lease／fencing token 請求 `metrics` 類型、`metrics.json`、大小在 manifest 上限內的 upload authorization
- **THEN** 回傳含 upload_id、lease_id、fencing_token、artifact_type、filename、max_size_bytes 與 expires_at 的授權

#### Scenario: 不安全或未允許上傳
- **WHEN** 請求 `../metrics.json`、`raw.edf`、超大小檔案或非 allowed artifact type
- **THEN** 回傳 `INVALID_ARTIFACT_FILENAME`、`ARTIFACT_EXTENSION_NOT_ALLOWED`、`ARTIFACT_TOO_LARGE` 或 `ARTIFACT_TYPE_NOT_ALLOWED`，不建立授權

### Requirement: 兩階段登錄與二次 fencing 檢查

Artifact 登錄 MUST 分兩階段：Worker 完成 temporary staging upload 後提交 hash／size，控制平面建立 `pending_staging` 紀錄並在正式登錄前再次驗證目前 fencing token、lease 與授權有效性；只有通過第二次檢查與原子 rename 後才能標記 `available`。Lease 在 authorization 後被接手時，舊 token MUST NOT 能完成登錄，pending 紀錄 MUST 保持可追蹤或可轉 `orphaned`。

#### Scenario: 上傳期間 lease 被接手
- **WHEN** token 2 取得 authorization 並建立 pending_staging 後，Job 由 token 3 接手，舊 Worker 以 token 2 finalize
- **THEN** 第二次 fencing 檢查拒絕，ArtifactRecord 不變成 available，可轉為 orphaned 並留下可追蹤錯誤紀錄

#### Scenario: 正常完成登錄
- **WHEN** 合法 Worker 在 lease 有效期內完成 staging、hash／size 驗證並通過第二次 fencing 檢查
- **THEN** ArtifactRecord 狀態由 pending_staging 轉為 available，URI、sha256、size、privacy_class、access_policy 與 run／fencing token 關聯完整

### Requirement: ArtifactRecord 隱私與來源政策

所有正式 ArtifactRecord MUST 通過 schema 與 semantic validator：checkpoint／model artifact MUST 為 `privacy_class=restricted` 與 `access_policy=restricted_governance`；來源 MUST 為核准 run workspace；大小與類型 MUST 符合 manifest policy。不合規紀錄 MUST 被拒絕，錯誤 MUST 不包含 PHI 或 secret。

#### Scenario: Checkpoint 權限不足
- **WHEN** 嘗試登錄 privacy_class=internal 的 checkpoint ArtifactRecord
- **THEN** 回傳 `ARTIFACT_PRIVACY_POLICY_VIOLATION` 或 `ARTIFACT_ACCESS_POLICY_VIOLATION`

#### Scenario: Artifact 內容 hash 不符
- **WHEN** finalize 提交的 size／SHA-256 與 staging 內容不一致
- **THEN** 回傳 `ARTIFACT_HASH_MISMATCH` 或 `ARTIFACT_SIZE_MISMATCH`，不建立 available 紀錄

### Requirement: 失敗清理、Orphan Recovery 與查詢

控制平面 SHALL 保留 staging 暫存與 pending 紀錄的 recovery 狀態，允許授權過期、上傳中斷或 rename 失敗時清理暫存或標記 `orphaned`，不得留下看似 available 的部分 artifact。API SHALL 提供依 run／artifact id 查詢，且只允許受控讀取 metadata；checkpoint／model artifact 不得經由一般 project reviewer 端點讀取。

#### Scenario: 上傳中斷留下 orphan
- **WHEN** Worker 上傳或 finalize 程序中斷且授權過期
- **THEN** 再次查詢顯示 pending／orphaned 狀態，recovery 可清理暫存且不影響已 available 的其他 artifacts

#### Scenario: 限制 checkpoint 讀取
- **WHEN** 一般 project reviewer 嘗試透過 artifact API 取得 checkpoint 或 model artifact 內容
- **THEN** 回傳 403／`ARTIFACT_ACCESS_DENIED`，不洩漏內容

### Requirement: Artifact 操作納入 Audit 與 API

Artifact authorization、staging pending、finalize 成功、拒絕與 orphan 事件 MUST 寫入控制平面 hash-chained audit，且 FastAPI `/api/v1/ai/artifacts...` 端點接沿用 Bearer token 驗證。Audit payload 只記錄識別碼、hash、狀態與錯誤碼，MUST NOT 記錄檔案內容或 PHI。

#### Scenario: Artifact 登錄留下 audit
- **WHEN** 一個合法 artifact 完成 authorization 與 finalize
- **THEN** audit chain 新增對應事件且可驗證，payload 不含 artifact 原始內容

#### Scenario: 未授權呼叫
- **WHEN** 未帶有效 Bearer token 呼叫 artifact API
- **THEN** 回傳 401 且不執行任何狀態變更

### Requirement: 模型匯出 Artifact Registry 登錄與不可變治理

系統 SHALL 提供不可變 Artifact Registry（`<data_root>/model-registry/artifacts/`）與受保護 API `/api/v1/model-trust/artifacts`。註冊 MUST 驗證 SHA-256、format、size、hash、安全 id 與 `registeredBy`，紀錄 MUST write-exclusive／唯讀、以 canonical `record_sha256` 驗證完整性並標示 `source_unverified`／`restricted_governance`／`local_only`、禁止遠端傳輸。衝突回 `ARTIFACT_CONFLICT`；PyTorch 匯出成功後 SHALL 自動登錄，失敗 MUST 保存 `artifactRegistryError`；Audit 與 UI SHALL 顯示登錄結果。

#### Scenario: 首次登錄與冪等重送
- **WHEN** 以相同匯出 payload 註冊 artifact 兩次
- **THEN** 回傳相同 `artifact_id` 與 `record_sha256`；清單僅一筆且分類為 restricted_governance／local_only／禁止遠端傳輸

#### Scenario: 衝突與竄改偵測
- **WHEN** 相同 SHA-256 以不同 size 重新註冊，或已儲存紀錄被修改
- **THEN** 衝突回 `ARTIFACT_CONFLICT`；竄改於讀取時回 `ARTIFACT_INTEGRITY_FAILED`，不將損毀紀錄視為有效

#### Scenario: 匯出後自動登錄與失敗揭露
- **WHEN** PyTorch 模型匯出成功
- **THEN** 匯出報告含 `artifactId` 與 registry record hash；若 registry 失敗則含 `artifactRegistryError` 且不宣稱已登錄

### Requirement: 自動化 provenance 與晉升 artifact 登錄

自動化評測與晉升 SHALL 將 ONNX 模型或 promotion 紀錄登錄於不可變 `ArtifactRegistry`，payload MUST 包含 `sha256`、`format`、`sizeBytes`、`jobId`、`modelId`、`version`、`contractSha256`、`checkpointSha256`、`registeredBy` 與 note；Artifact Registry MUST 維持 `local_only` 與 `restricted_governance` 分類，不得允許遠端傳輸。資料 provenance manifest MUST 保存逐檔 SHA-256 與整體 manifest hash，重複登錄相同內容 MUST 為 idempotent，內容衝突或完整性失敗 MUST 明確拒絕。晉升紀錄 MUST 引用 gate report 與 evaluation hash，並在 ledger 留下對應事件。

#### Scenario: 自動化匯出登錄 Artifact Registry
- **WHEN** 自動化評測產生 ONNX 輸出並晉升成功
- **THEN** `GET /api/v1/model-trust/artifacts` 可看到對應 artifact（`format=onnx`、local-only、具 contract／checkpoint hash），重複登錄相同內容回傳相同 artifact id

#### Scenario: 資料 provenance 完整性
- **WHEN** provenance snapshot 檔案在寫入後被修改且呼叫 verify
- **THEN** 回傳 `PROVENANCE_INTEGRITY_FAILED`，不宣稱 provenance 有效
