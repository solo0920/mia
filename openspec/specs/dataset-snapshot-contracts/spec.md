# dataset-snapshot-contracts Specification

## Purpose

定義 DatasetSnapshot 不可變內容、完整性驗證、治理資格分離、假名受試者與外部重疊、宣告式 label／preprocessing spec，以及 Training Worker 的角色與資料投影隔離。

## Requirements

### Requirement: DatasetSnapshot 不可變且逐檔可驗證

DatasetSnapshot SHALL 包含來源 manifest／approval／license snapshot hash、cohort 定義、label／preprocessing spec 引用與 hash、split manifest 與 hash、quality report hash、逐檔 `path`／`subject_id`／`size_bytes`／`sha256`／`source_path`、`privacy_status` 與 `snapshot_manifest_hash`。建立 snapshot 時 MUST 對所有來源檔案重算完整 SHA-256 並與來源 manifest 比對；任何檔案缺失或 hash 不符 MUST 拒絕建立。同一 subject MUST NOT 跨 train／validation／test／external_test 任一 split。

#### Scenario: 來源檔案 hash 不符
- **WHEN** snapshot 建立時某個來源 EDF 的 size 或 SHA-256 與資料集 manifest 不同
- **THEN** 驗證失敗並回傳 `SNAPSHOT_FILE_HASH_MISMATCH` 或 `SNAPSHOT_SOURCE_MISSING`

#### Scenario: Subject-level split 洩漏
- **WHEN** 同一個 pseudonymous subject 同時出現在 train 與 test split
- **THEN** validator 回傳 `SUBJECT_SPLIT_LEAKAGE`

#### Scenario: 不可變 snapshot 被原地修改
- **WHEN** 修改 snapshot 的內容欄位或 `updated_at` 而沒有建立新版本
- **THEN** validator 回傳 `SNAPSHOT_HASH_MISMATCH` 或 `IMMUTABLE_RECORD_MODIFIED`

### Requirement: Lifecycle 與 Governance Eligibility 分離

Snapshot 的 `lifecycle_status`（`active | superseded`）與 `governance_eligibility`（`approved | suspended | revoked`）SHALL 由獨立的 status record 管理，MUST NOT 修改不可變 snapshot 內容。每次建立 ExecutionManifest 或 EvaluationManifest 前 MUST 重新驗證目前治理資格與 privacy 狀態。

#### Scenario: 授權撤銷不改 snapshot hash
- **WHEN** snapshot status 被更新為 `governance_eligibility: revoked` 且 `updated_at` 更新
- **THEN** snapshot 內容與 `snapshot_manifest_hash` 保持不變，但後續建立 ExecutionManifest 被拒絕並回傳 `GOVERNANCE_ELIGIBILITY_DENIED`

#### Scenario: Superseded snapshot 被拒絕
- **WHEN** snapshot status 為 `superseded`
- **THEN** 任何新的 execution 或 evaluation manifest 建立被拒絕並回傳 `SNAPSHOT_SUPERSEDED`

### Requirement: Pseudonymous subject identity 與 external overlap

Snapshot split SHALL 使用穩定的 pseudonymous namespace 格式 `dataset_id:SUBJ-NNNN`；原始 subject 對照表 MUST 留在 MIA Governance 內部（屬 PHI 相關資料，需存取控制與備份），MUST NOT 出現在 Worker projection 或外部 manifest。跨資料集 external test MUST 在 MIA Governance 內部進行 identity overlap inspection；無法確認時 MUST 記錄 `external_overlap_status: unknown`，不得宣稱無重疊。

#### Scenario: 未確認 external overlap
- **WHEN** 宣告 external_test split 但沒有 overlap 判定依據
- **THEN** `external_overlap_status` 只能為 `unknown`，不得標記 `verified_no_overlap`

#### Scenario: 紙上演練僅單一來源
- **WHEN** snapshot 只使用 `eegmmidb@1.0.0` 且沒有 external_test split
- **THEN** `external_overlap_status` 為 `not_applicable`，報告明確說明未宣稱跨資料集無重疊

### Requirement: Materialization 驗證分級

Snapshot 建立時 SHALL 全量驗證 SHA-256；每次 materialize MUST 至少驗證 manifest hash、路徑安全、檔案存在、size 與 mtime；確認性評鑑 MUST 全量重算 SHA-256。Size 與 mtime 快速檢查 MUST NOT 被標示為密碼學完整性證明；快速檢查異常時 MUST 拒絕使用並執行全量驗證或重新 materialize。Worker MUST NOT 直接讀取原始病患 Library root，Materialization 必須產出 MIA 控制的唯讀目錄並寫入 audit。

#### Scenario: 快速檢查異常
- **WHEN** materialize 時檔案的 size 或 mtime 與 manifest／上次物化紀錄不符
- **THEN** 系統拒絕使用該 snapshot，執行全量 SHA-256 驗證或重新 materialize，不靜默繼續

#### Scenario: Confirmatory evaluation 全量驗證
- **WHEN** 執行正式確認性評鑑前讀取 test snapshot
- **THEN** 系統對所有使用檔案重算 SHA-256 並與 snapshot manifest 比對

### Requirement: 宣告式 Label 與 Preprocessing Spec

Label／preprocessing spec SHALL 使用 schema 驗證的有限 declarative JSON／YAML，MUST NOT 接受任意 Python。Hash MUST 對 schema 驗證後的 canonical JSON 計算 SHA-256；等價 YAML 與 JSON MUST 產生相同 hash。Label spec MUST 支援依 run／task 條件的 annotation 映射，未映射或衝突規則 MUST 被拒絕。Preprocessing operator MUST 固定 implementation、版本與完整運算語意；normalization MUST `fit_scope: train_only`、套用 train/validation/test 並將訓練統計凍結為 preprocessing state，供 Evaluation 只讀使用不得重新 fit。MNE operator 的 `implementation_version` MUST 等於 manifest 的 `environment.mne_version`。

#### Scenario: EEGMMIDB run 條件映射
- **WHEN** 以 label spec 映射 run 04／T1、run 06／T1、run 04／T2、run 06／T2
- **THEN** 分別得到 `imagine_left_fist`、`imagine_both_fists`、`imagine_right_fist`、`imagine_both_feet`，且 T0 映射到 `rest`

#### Scenario: 未映射 annotation 被拒絕
- **WHEN** 遇到 label spec 未涵蓋的 run／annotation 組合
- **THEN** 回傳 `UNMAPPED_ANNOTATION`，不靜默丟棄或套用預設類別

#### Scenario: Normalization 洩漏防護
- **WHEN** normalization operator 的 `fit_scope` 不是 `train_only` 或 `apply_to` 未涵蓋 test split
- **THEN** validator 拒絕 spec，且 Evaluation 綁定的 frozen preprocessing state hash 不符時回傳 `PREPROCESSING_STATE_MISMATCH`

#### Scenario: MNE 版本不一致
- **WHEN** preprocessing spec 的 MNE operator `implementation_version` 與 manifest 的 `environment.mne_version` 不同
- **THEN** validator 回傳 `ENVIRONMENT_SPEC_MISMATCH`

### Requirement: Training Worker 只取得 train／validation projection

MIA Governance SHALL 保存完整 split manifest，但 Training Worker MUST 只取得去識別化的 Training Execution Projection：僅含 train／validation subject keys、對應檔案清單與唯讀 mounts。Projection MUST NOT 含 test／external_test 的 subject key、檔名、hash、`source_path` 或任何 test 結構資訊；Access contract MUST 拒絕請求 test 路徑、來源路徑、`..` 遍歷與絕對路徑。第一版實際 Docker 掛載隔離與 container 內讀取 test 失敗測試 MUST 作為後續 `add-execution-manifest` 的實作 Gate，不得在 runtime 驗證前宣稱已完成隔離。

#### Scenario: Projection 洩漏防護
- **WHEN** 檢視紙上演練的 TP-0001 或嘗試把 test 檔案加入 projection
- **THEN** TP-0001 只含 48 個 train/validation 檔案且不含任何 test 字串；被注入 test 檔案的 projection 被拒絕

#### Scenario: Access contract 拒絕繞道
- **WHEN** Training access contract 收到 test 檔案路徑、snapshot 內任一 `source_path`、`../` 路徑或絕對路徑
- **THEN** 全部回傳 `TRAINING_ACCESS_DENIED`
