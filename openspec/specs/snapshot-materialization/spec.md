# snapshot-materialization Specification

## Purpose

定義 MIA AI Platform 的 DatasetSnapshot 物化 runtime：從已核准的治理資料集建立不可變 snapshot、獨立治理狀態、唯讀物化與分級完整性驗證，以及只含 train／validation 的 Training Worker projection。

## Requirements

### Requirement: 由核准治理來源建立 Snapshot

系統 SHALL 透過現有 `GovernanceService` 閘門讀取已核准的來源資料集 manifest、approval、license snapshot 與宣告式 label／preprocessing spec，建立 immutable `DatasetSnapshot`（含來源 hash、subject-level split、file manifest、quality report hash 與 snapshot hash）。未經核准、hash 不符、split 有 subject 洩漏或 label／preprocessing spec 無效時 MUST 拒絕建立。

#### Scenario: 建立 EEGMMIDB Snapshot
- **WHEN** 以已核准的 `eegmmidb@1.0.0`、有效 label／preprocessing spec 與 6/2/2 subject-level split 建立 snapshot
- **THEN** 產生通過 schema 與 semantic validator 的 `SNAP-NNNN`、獨立 status 與 quality report，且所有 60 個 EDF 的 size／SHA-256 與來源 manifest 一致

#### Scenario: 來源或 split 無效
- **WHEN** 來源資料集未核准 training、檔案被替換、或同一 subject 跨 train／test
- **THEN** 回傳對應的 gate／hash／`SUBJECT_SPLIT_LEAKAGE` 錯誤，不寫入正式 snapshot

### Requirement: 建立時全量 SHA-256 與 quality report

Snapshot 建立時系統 MUST 逐檔重算完整 SHA-256 與大小並與來源 manifest 比對；檔案缺失或不符 MUST 回傳 `SNAPSHOT_FILE_HASH_MISMATCH`／`SNAPSHOT_SOURCE_MISSING`。系統 SHALL 產生 canonical JSON quality report 並以 `quality_report_hash` 綁定；Snapshot 內容 immutable，任何修改未建立新版本 MUST 被 hash 驗證拒絕。

#### Scenario: 來源檔案被替換
- **WHEN** materialize 前來源 EDF 的內容 hash 或 size 與 manifest 不同
- **THEN** snapshot 建立失敗，不產生正式 snapshot 或唯讀物化目錄

#### Scenario: 不可變 Snapshot 被修改
- **WHEN** snapshot JSON 的 cohort 或 file manifest 被原地修改但 `snapshot_manifest_hash` 未重算
- **THEN** validator 回傳 `IMMUTABLE_RECORD_MODIFIED` 或 `SNAPSHOT_HASH_MISMATCH`

### Requirement: 唯讀物化與分級完整性驗證

系統 SHALL 將 Snapshot 檔案物化到 MIA 控制之唯讀目錄，並在每次物化時檢查 manifest hash、安全路徑、檔案存在、size 與 mtime；快速檢查異常 MUST 拒絕使用並執行全量 SHA-256 驗證或重新物化。正式確認性評鑑前 MUST 全量重算 SHA-256。Size／mtime MUST NOT 被標示為密碼學完整性證明；Worker MUST NOT 直接讀取原始病患 Library root。

#### Scenario: 快速檢查異常觸發全量驗證
- **WHEN** 物化目錄檔案的 mtime 或 size 與 manifest／物化紀錄不一致
- **THEN** 系統拒絕使用，重新全量驗證或重建物化目錄，不靜默繼續

#### Scenario: Confirmatory evaluation 全量重算
- **WHEN** 為了正式確認性評鑑讀取 test split 物化資料
- **THEN** 系統對所有使用檔案重算 SHA-256 並與 snapshot manifest 比對，全部相符才回傳可用

### Requirement: Snapshot 狀態與治理資格分離

Snapshot SHALL 擁有獨立的 status record，管理 `lifecycle_status`（active／superseded）與 `governance_eligibility`（approved／suspended／revoked）。建立 ExecutionManifest 或 EvaluationManifest 前 MUST 重新檢查目前資格與 privacy 狀態；狀態被撤銷或 superseded 時 MUST 拒絕新 manifest，且 MUST NOT 修改不可變 snapshot 內容或 hash。

#### Scenario: 撤銷資格
- **WHEN** 操作者將 snapshot status 更新為 `governance_eligibility: revoked`
- **THEN** snapshot manifest hash 不變，後續建立 manifest 被拒絕並回傳 `GOVERNANCE_ELIGIBILITY_DENIED`

#### Scenario: 狀態查詢
- **WHEN** 查詢 snapshot 目前狀態
- **THEN** 回傳分離的 lifecycle_status、governance_eligibility、reason 與更新時間

### Requirement: Training Projection 與 test 隔離

系統 SHALL 產生 `trainingWorkerProjection`，只包含 train／validation subject keys、對應檔案清單與唯讀 mounts；projection MUST NOT 包含 test／external_test 的 subject、檔名、hash、`source_path` 或任何來源路徑。Access guard MUST 拒絕 direct test path、source path、`..`、絕對路徑與 symlink／解析後越界路徑。

#### Scenario: Projection 不含 test 資訊
- **WHEN** 為 SNAP-0001 產生 training projection
- **THEN** projection 只有 train／validation 檔案與 mounts，序列化內容不含任何 test path、hash、subject key 或 `source_path`

#### Scenario: 繞道存取被拒絕
- **WHEN** 以 test 檔案路徑、來源路徑、`../` 或絕對路徑呼叫 training access guard
- **THEN** 回傳 `TRAINING_ACCESS_DENIED`，不讀取檔案

### Requirement: Snapshot API／CLI 與 hash-chained audit

系統 SHALL 透過 service／CLI／FastAPI `/api/v1/ai/snapshots...` 提供建立、查詢、物化與驗證操作，API MUST 沿用既有 Bearer token 保護。Snapshot 建立、物化、驗證成功或失敗 MUST 寫入 hash-chained audit 記錄；錯誤訊息、audit 與日誌 MUST NOT 包含 PHI 原值或秘密。

#### Scenario: 經 API 建立並物化
- **WHEN** 以有效 Bearer token 呼叫建立 snapshot（指定已核准來源與 spec）並觸發物化
- **THEN** 回傳 snapshot id、status、manifest hash 與物化目錄資訊，audit chain 新增對應事件且驗證通過

#### Scenario: 未授權存取被拒絕
- **WHEN** 未帶或帶錯誤 Bearer token 呼叫 snapshot API
- **THEN** 回傳 401，不執行建立或物化，也不洩漏 token 或內部路徑內容
