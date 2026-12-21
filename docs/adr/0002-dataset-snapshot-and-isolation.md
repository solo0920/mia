# ADR-0002：Dataset Snapshot 與 Training／Evaluation 隔離

- 狀態：Accepted（Foundation 設計定案；runtime 實作留待後續 change）
- 日期：2026-12-20
- 相關文件：`openspec/changes/add-ai-platform-foundation/design.md`、`backend/ai_platform/domain.py`、`openspec/changes/add-ai-platform-foundation/paper-exercise.md`

## Context

只記錄 `dataset_snapshot_id` 或 manifest hash 不能保證訓練真的只看到核准資料，也不能保證 test split 沒有被 Training Worker 讀取。對醫療研究而言，資料來源、受試者層級切分、檔案完整性、治理資格與執行角色權限必須分開且可驗證。

Foundation 階段沒有 runtime 執行服務，但必須提供可實作、可測試的契約與 validator；實際 container 掛載與 OS 權限隔離在後續 `add-execution-manifest` 實作並驗收。

## Decision

### 1. DatasetSnapshot 是不可變內容，檔案完整性以 SHA-256 鎖定

Snapshot MUST 包含：

- `snapshot_id`、`schema_version`、`created_at`、`updated_at`（不可變紀錄 MUST `updated_at == created_at`）
- `source_datasets[]`：`dataset_id`、`version`、`manifest_sha256`、`approval_sha256`、`license_id`、`license_snapshot_sha256`
- `cohort_definition`（納入／排除規則、受試者數、recording 數；不得以 epoch 數冒充受試者數）
- `label_spec_id/hash`、`preprocessing_spec_id/hash`
- `split_manifest`（train／validation／test／external_test、subject key 規則、external overlap status/basis）與 `split_manifest_hash`
- `quality_report_hash`
- `file_manifest[]`：每個檔案的 snapshot 內部去識別化 `path`、`subject_id`、`size_bytes`、`sha256`、治理內部 `source_path`
- `privacy_status`
- `snapshot_manifest_hash`（排除本欄位後的 canonical SHA-256）

**建立時**：MUST 對來源檔案逐一重算 full SHA-256 並與來源 manifest 比對，任何缺失或 hash 不符即拒絕建立 snapshot（`SNAPSHOT_FILE_HASH_MISMATCH`／`SNAPSHOT_SOURCE_MISSING`）。同一 subject MUST NOT 跨任何兩個 split（`SUBJECT_SPLIT_LEAKAGE`）。修改不可變 snapshot 任一欄位而未建立新版本，hash 驗證必失敗。

### 2. Snapshot lifecycle 與 governance eligibility 分離

不可變 snapshot 本身不存放可變的授權狀態；另以 `datasetSnapshotStatus` 記錄：

- `lifecycle_status`: `active | superseded`
- `governance_eligibility`: `approved | suspended | revoked`
- `reason`、`created_at`、`updated_at`

每次建立 ExecutionManifest／EvaluationManifest 前 MUST 重新驗證目前 status 與 snapshot 的 privacy/approval 條件；`revoked`／`suspended`／`superseded` 時拒絕（`GOVERNANCE_ELIGIBILITY_DENIED`／`SNAPSHOT_SUPERSEDED`），且修改 status 不需要、也不得修改 snapshot 內容或 snapshot hash。修正 snapshot 內容時 MUST 建立新版本／新 snapshot 並將舊版標為 `superseded`。

### 3. Subject identity：穩定假名、命名空間與外部重疊

- split 與 Worker 可見識別 MUST 使用穩定 pseudonymous research ID，例如 `eegmmidb:SUBJ-0001`（`dataset_id:SUBJ-NNNN` namespace）；不得使用原始病患識別。
- 原始 subject 對照表屬 MIA Governance 內部 PHI 相關資料：需受存取控制與備份，MUST NOT 出現在 Worker projection、MLflow 或外部 artifact。
- 同一資料集內以穩定假名 split；跨資料集 external test MUST 在 MIA Governance 內部做 identity overlap inspection。無法確認時 `external_overlap_status` MUST 為 `unknown`，不得宣稱無重疊；`verified_no_overlap` 需保存判定依據。未宣告 external_test 時可記 `not_applicable`（紙上演練僅用 eegmmidb，因此為 `not_applicable`）。

### 4. Materialization 驗證分級與 audit

| 時機 | 驗證策略 |
| --- | --- |
| Snapshot 建立 | 全量 SHA-256，逐檔比對來源 manifest |
| 每次 materialize | 至少驗 manifest hash、路徑安全、檔案存在、size、mtime；快速檢查異常即拒絕，改做全量 SHA-256 或重新 materialize |
| Confirmatory evaluation | 全量 SHA-256 |
| 正式訓練前 | 依 manifest／risk policy；若採抽樣需明示策略，不得為效能悄悄降級 |

**size 與 mtime 不是密碼學完整性證明**；不可將快速檢查標示為 cryptographic integrity verification。Snapshot 必須物化為 MIA 控制的唯讀目錄，Worker MUST NOT 直接讀取原始病患 Library root；materialize 必須逐檔驗證並寫入 audit（實作於後續 change；audit 事件契約見 foundation spec）。

### 5. Training／Evaluation 角色隔離（結構上拿不到 test）

- Canonical ExecutionManifest 由 MIA Governance 保存完整 split 定義的 hash；**Training Worker 只取得 Training Execution Projection**：
  - 只包含 `train_subject_ids`、`validation_subject_ids` 與對應 train/validation 檔案清單；
  - **完全不含** test／external_test 的 subject key、檔名、hash、`source_path`，也不含任何 test 結構資訊；
  - mounts 只允許 train/validation 唯讀路徑。
- Evaluation 使用獨立 Evaluation Manifest、獨立入口與角色權限，才可取得 test split。
- 第一版同機 x570 仍須以不同執行入口與角色權限隔離；真正的硬 Gate 是 **training container 不掛載 test 路徑**，並以自動測試證明在 training 環境直接讀取、透過 `..` 遍歷、符號連結／掛載探測、由 manifest 猜測 test 檔名皆失敗。Foundation 先以 contract validator 與 projection 結構測試證明資料不含 test 資訊與 access validator 拒絕；實際 Docker/OS 隔離測試列為 `add-execution-manifest` 的 Apply Gate，不得在 runtime 尚未驗證前對外宣稱已完成執行隔離。
- 訓練程式不得自行重新選 cohort、重新 split 或自行取得 test set；Worker 僅依 projection／manifest 執行。

## Consequences

- 優點：test split 洩漏風險由「程式自律」提升為資料契約與掛載權限；授權撤銷不需破壞不可變 snapshot。
- 成本：需要 snapshot 物化、唯讀權限、投影產生器與 container 掛載測試；完整 hash 驗證在大資料集需搭配風險分級與快取策略。
- 限制：Foundation 沒有 runtime，故 container 層隔離與 materialize audit 實作是後續 change 的明確驗收條件，本 ADR 不假稱已完成 runtime 隔離。
