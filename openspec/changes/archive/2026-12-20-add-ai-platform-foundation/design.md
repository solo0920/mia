# Design

## Context

- 動機與 scope 見 `proposal.md`；ADR 見 `docs/adr/0001-environment-and-reproducibility.md`、`docs/adr/0002-dataset-snapshot-and-isolation.md`、`docs/adr/0003-declarative-label-preprocessing-spec.md`。
- 行為契約見五個 delta specs；既有架構只讀盤點見 [`compatibility-analysis.md`](compatibility-analysis.md)；紙上演練見 [`paper-exercise.md`](paper-exercise.md)。
- 本 change 是 **Foundation／design-only**：交付 ADR、JSON Schema、pure validator、契約測試與 EEGMMIDB 紙上演練。**不**安裝 MLflow／PostgreSQL／MinIO／Redis，**不**實作 LocalTracker／Worker／Job Service／Evaluation Service runtime，**不**建立新資料庫或 UI，**不**修改既有 `backend/training/`、`backend/governance/`、`backend/server/`、`src/`、`datasets/` 或依賴檔。
- 既有治理狀態：`backend/governance/` 以 manifest／approval／license snapshot／lockfile 與 JSONL audit 運作，沒有 PostgreSQL schema；`backend/training/train.py` 有 gate、MNE 前處理、EEGNet 與 lineage JSON，但沒有 Job/Run 分離、凍結 test split、獨立 Evaluation、template 核准或 tracker。詳見相容性分析。

## Goals / Non-Goals

**Goals:**

- 以可驗證契約固定 MIA 的研究資料模型、ID、狀態機、不可變規則與 schema 版本策略。
- 讓 Training Worker 在結構上取得不到 test／external_test 資料；讓正式評鑑由獨立 Evaluation Center 重算。
- 把 PHI Gate、Artifact 上傳雙重 fencing、LocalTracker crash recovery、Audit hash chain、Test Set 使用管制與核准模板寫成可測試契約。
- 以實際 EEGMMIDB 60 EDF／10 subjects 跑通紙上演練，確認每個 schema 欄位都有寫入者、讀取者與用途。
- 完成 strict OpenSpec validation，停在 Apply 前等待人工審核。

**Non-Goals:**

- 不實作 runtime 服務、資料庫 schema、Worker API server、LocalTracker SQLite WAL、Evaluation container runner 或 UI。
- 不部署 MLflow、Model Registry（MLflow 或 MIA 的 runtime）、Optuna、W&B、DVC、PostgreSQL、MinIO、Redis、Ray、Kubernetes。
- 不修改既有訓練程式或既有 governance gate 行為；不重跑或改寫既有 baseline 結果。
- 不在 Foundation 加入沒有紙上演練用途的未來欄位（例如 Optuna `study_id`／`parent_run_id`；未來以 additive-only schema 版本擴充）。
- 不宣稱 pattern scan 能保證清除所有 PHI；不承諾 bitwise reproducibility；不宣稱 hash chain 單獨具備不可否認性。

## Decisions

### 1. 三個 ADR 為已定案邊界

- **ADR-0001（環境與重現性）**：
  - 重現性分 Environment／Computational／Bitwise；Foundation 只承諾前兩者，validator 拒絕報告宣稱 `bitwise`。
  - `environment` 必須記錄 container digest/platform、environment lock hash、GPU model/compute capability、driver、CUDA、cuDNN、PyTorch、MNE、deterministic flags 與 seed；MNE 版本須與 preprocessing spec 的 MNE implementation version 一致。
  - Evaluation 與 training environment 不一致時必須 `environment_mismatch`，不可正式通過。
  - `tolerance_policy` 必須在正式評鑑前固定並以 canonical hash 鎖定；分類標籤須完全一致；數值容忍只在固定 policy 內才算 match；超限或標籤不一致標 `reproducibility_warning`。
  - CPU 只作數值重現比較基準，不取代 GPU 部署驗證；正式 tolerance 數值待 checkpoint 重算實驗後訂定（紙上演練 0.0 僅示範佔位）。
- **ADR-0002（Snapshot 與隔離）**：
  - DatasetSnapshot 內容不可變、含逐檔 `size_bytes`/`sha256`/`source_path`、source manifest/approval/license hashes、split manifest、quality report hash、snapshot manifest hash；subject-level split 有交集即 `SUBJECT_SPLIT_LEAKAGE`。
  - `datasetSnapshotStatus` 與 snapshot 分離管理 `lifecycle_status` 與 `governance_eligibility`；每次建立 Manifest／Evaluation manifest 前重驗，revoke 不改 snapshot hash。
  - Subject key 使用 `dataset_id:SUBJ-NNNN` pseudonymous namespace；原始對照表留在 governance，不進 Worker projection；external overlap 無法確認時只能是 `unknown`，不得宣稱無重疊。
  - 驗證分級：建立 snapshot 全量 SHA-256；每次 materialize 至少 manifest/path/size/mtime（**非密碼學完整性證明**，異常即拒絕並全量驗證）；confirmatory evaluation 全量 SHA-256。
  - Training Worker 只取得 `trainingWorkerProjection`（train/validation subjects、files、唯讀 mounts）；projection 不含 test 檔名／hash／subject／source_path。Access contract 拒絕 test path、source path、`..`、絕對路徑。實際 Docker 掛載隔離與 container 內讀取 test 失敗測試列為後續 `add-execution-manifest` 實作 Gate。
- **ADR-0003（宣告式 Spec）**：
  - Label／preprocessing spec 為有限 declarative YAML／JSON；hash 對 schema 驗證後的 canonical JSON 計算；JSON／YAML 等價內容 hash 相同。
  - EEGMMIDB label 規則依 run 條件映射：R04/R08/R12 T1/T2 為 left/right fist imagery；R06/R10/R14 T1/T2 為 both fists/feet imagery；T0 為 rest（不列入 task_labels）；未映射或衝突即拒絕。
  - Bandpass 固定 implementation、version、method、phase、FIR design/window、padding；normalization 必須 `fit_scope: train_only`、`apply_to` 涵蓋 train/validation/test、凍結參數至 `preprocessing_state.json`；Evaluation 讀取凍結 `preprocessing_state_sha256`，不可重新 fit。
  - 新增 operator 需新 schema 版本／change；不接受任意 Python。

### 2. ID 體系、Schema Versioning 與不可變規則

ID 前綴（validator／schema pattern）：

| 物件 | ID 格式 | 範例 |
| --- | --- | --- |
| Research Project | `PRJ-NNNN` | `PRJ-0001` |
| Experiment | `EXP-NNNN` | `EXP-0001` |
| Dataset Snapshot | `SNAP-NNNN` | `SNAP-0001` |
| Execution／Evaluation Manifest | `EM-NNNN` | `EM-0001`／`EM-0002` |
| TrainingJob | `JOB-NNNN` | `JOB-0001` |
| TrainingRun | `RUN-NNNN` | `RUN-0001` |
| ArtifactRecord | `ART-NNNN` | `ART-0001` |
| Evaluation Report／Usage | `EVAL-NNNN` | `EVAL-0001` |
| Model／ModelVersion | `MODEL-NNNN`／`MVER-NNNN` | `MODEL-0001`／`MVER-0001` |
| Model Template | `TPL-NNNN` | `TPL-0001` |
| Training Projection | `TP-NNNN` | `TP-0001` |
| Artifact Upload | `UPL-NNNN` | `UPL-0001` |
| Worker Lease | `LEASE-...` | `LEASE-0002` |

規則：

- 所有持久結構具 `schema_version`、`created_at`、`updated_at`（Worker lease 用 `expires_at`；事件／審計具 timestamp／sequence）。
- 不可變紀錄（DatasetSnapshot、ExecutionManifest、EvaluationManifest、EvaluationReport、ModelTemplateApproval）MUST `updated_at == created_at`，且改內容未重算／新版本即被 hash validator 拒絕（`IMMUTABLE_RECORD_MODIFIED`／`*_HASH_MISMATCH`）。修正以新版本＋舊版 `superseded` 表示，不原地改寫舊內容。
- Schema 升級優先 additive-only；不相容變更建立新 `schema_version`，不得重新解釋舊欄位；舊紀錄保留原版本。
- 不加入紙上演練未使用的未來欄位；Optuna `study_id`／`parent_run_id` 等未來以 additive `schema_version` 擴充。

### 3. JSON Schema 與 pure validator 設計

- 位置：`backend/ai_platform/schemas/ai-platform-foundation.schema.json`（單一 JSON Schema Draft 2020-12 bundle，23 個 `$defs`、382 個欄位路徑；每個屬性有 description，每個 def 有 `x-writer`／`x-reader` 供欄位用途表產生）。
- `backend/ai_platform/schema_validator.py`：stdlib-only 實作 bundle 使用的 JSON Schema subset（local `$ref`、type、properties、required、additionalProperties、items、enum、const、pattern、minLength、maxLength、minimum、maximum、minItems、uniqueItems）。原因是 `.venv` **沒有 `jsonschema`**，且本 change 不新增依賴。
- `backend/ai_platform/canonical.py`：canonical JSON（sorted keys、UTF-8、無多餘空白、拒絕 NaN/Inf）與 SHA-256；`record_hash()` 排除自身 hash 欄位。
- `backend/ai_platform/domain.py`：pure semantic validators（不寫檔、不呼叫服務）：
  - snapshot／status／hash／split leakage／file hash／eligibility
  - label spec 規則、run-conditioned mapping、preprocessing operator semantics、environment version lock
  - execution manifest／projection／access check／job-run state machines／tracking status
  - lease／heartbeat（只信 MIA server time）／fencing／artifact authorization／staging→available/orphan 二次檢查
  - TelemetrySanitizer 白名單與 pattern 輔助、Artifact privacy gate、event spool append/sync/capacity
  - Audit hash chain、template approval、model package contract、evaluation manifest/report、test usage approval/contamination、model version lifecycle
- YAML 解析在 `parse_declarative_spec()` 以既有 PyYAML 進行；JSON 用 stdlib；未新增 requirements。

### 4. 狀態機與核心契約

**TrainingJob**：`queued → leased → running → succeeded / failed / canceled / expired`；`failed | expired → queued` 可重試；`leased` 時 attempt_count+1 並記錄新 Run ID；失敗／aborted Run 永久保留、不可覆蓋。

**TrainingRun**：`created → running → completed / failed / aborted`；`fencing_token` 對應 lease 世代；`tracking_status`：`local_only → pending → synced | failed`（`failed → pending` 可重試；`synced` terminal）。重試產生新 Run，舊 token 不可更新。

**Worker Lease／Fencing**：lease 有 `lease_id`、`worker_id`、`fencing_token`（單調遞增）、`expires_at`；時間以 MIA 控制平面為準，Worker 時鐘不可信；lease 過期不代表 Worker 已停止，故所有 Run 狀態、heartbeat、Artifact 授權與完成登錄都必須帶目前 token；舊世代一律拒絕。Foundation 不做 claim 競爭／自動回收 runtime，只定義 schema、規則與 pure contract 測試。

**Artifact 上傳契約**：`authorize_artifact_upload()`（驗 lease/token/run running/type/filename/size/policy）→ `begin_artifact_registration()`（上傳完成 hash/size 驗證後建立 `pending_staging` 紀錄）→ 再次 fencing 檢查 → atomic rename → `complete_artifact_registration()` 轉 `available`。因檔案系統 rename 與 DB transaction 非同一交易，失敗保留 `pending_staging` 並可轉 `orphaned`；不可能在舊 token 下變成 available。`checkpoint`／`model_artifact` 必須 `restricted`／`restricted_governance`。不實作實際 storage／DB runtime。

**Tracker／LocalTracker**：Tracker interface 僅定義 `start_run/log_params/log_metrics/set_tags/log_artifact/end_run` 語意；LocalTracker 是 append-only event spool，不是第二套 registry。Event 必含 `event_id`、`run_id`、`sequence_number`（每 Run 連續單調）、`event_type`、`timestamp`、`payload_hash`、`payload`。同步以 `event_id` 冪等、只送未同步事件；磁碟不足必須明確失敗（`SPOOL_CAPACITY_EXCEEDED`），不可靜默丟棄；payload hash 不符／sequence gap 會被偵測。Crash recovery 契約要求原子寫入、fsync 後確認、重啟恢復 sequence 與未完成事件、損壞保留錯誤紀錄；actual SQLite WAL 實作留待 `add-tracker-and-event-spool`。

**PHI 三層 Gate**：

1. Source Gate：只允許核准 snapshot（status active + governance approved）。
2. Telemetry Gate：payload key 白名單＋型別限制；自由文字與 PHI 類 key（patient/name/dob/notes/subject 等）拒絕；pattern scan（email、URL、SSN、labeled ID/name/DOB、長數字）只作輔助，錯誤不回印原值。`experiment notes` 留在 MIA，不同步。
3. Artifact Gate：只允許核准 run workspace 輸出；artifact type／副檔名／大小白名單；禁止原始 EDF／DICOM；checkpoint／model artifact 受限存取；明確承認圖表與模型權重無可靠內容級 PHI 掃描，靠來源限制、存取政策與人工審核，不宣稱「保證無 PHI」。

**Audit hash chain**：append-only entry 具 `sequence`、`timestamp`、`actor`、`event_type`、`subject_ref`、`payload`、`prev_hash`、`entry_hash`；`entry_hash` 對排除自身後的 canonical JSON 計算；genesis prev_hash 為 64 個 0。定位為 **tamper-evident**（可偵測一般修改），不宣稱不可否認；未來可加簽章 checkpoint。

**Evaluation 權威性**：

- EvaluationManifest 綁定 snapshot/split/test_split_hash、model spec/artifact hash、frozen preprocessing state hash、approved template hash 與環境；`approval_id` 必填。
- EvaluationReport `metric_authority` const `independent_evaluation_center`；訓練自報指標只影響 `training_self_report_status`；正式結論只看獨立重算 metrics；環境不一致／tolerance 超限／label 不一致分別強制 `environment_mismatch`／`reproducibility_warning`。
- `tolerance_policy` hash／fixed_before_evaluation／labels_exact 強制檢查；第一版不承諾 bitwise。
- `TestEvaluationUsage`：每次 confirmatory 需 `approval_id`；重複 confirmatory 不得重用同一 approval_id；若已有 prior confirmatory 對同一 test_split_hash，報告 risk 必須是 `possible`，否則拒絕。
- 正式評鑑只接受具 `template_id`／version／hash／approved_by／approval_record_id 且 hash 相符的核准模板；Model package manifest 必須宣告 `weights.pt`（`weights_only=True` 載入契約）、`model_spec` hash、`preprocessing_state` hash、`source_bundle_hash`、`environment_lock_hash`、`container_digest`、`model_card_stub`；path 必須安全相對路徑。
- ModelVersion 狀態：`candidate → evaluating → validated → released / rejected / deprecated`；`candidate` 不可直接 released；`validated` 需 human_review approved + evaluation complete；`released` 需人工 approved。MLflow Model Registry 第一版不使用。

### 5. 紙上演練設計與欄位用途證明

- 來源：實際 `var/mia-data/raw/eegmmidb/1.0.0` 60 EDF（10 subjects，runs 04/06/08/10/12/14）；逐一重算 SHA-256/size 與 `eegmmidb@1.0.0` manifest 比對；MNE 讀 header 產生 quality report（64 channels、160 Hz、sample counts 19680/20000、duration 123/125s、annotations T0=900/T1=454/T2=446）。
- Subject 映射：存在 governance 內部（`eegmmidb:S00X` → `eegmmidb:SUBJ-NNNN`），不輸出到 snapshot/projection artifacts；split 6 train / 2 validation / 2 test (subjects)，train+val projection 48 files，test 12 files 完全不在 projection。
- 流程：SNAP-0001 immutable + status active/approved → EM-0001 → TP-0001 → JOB-0001 with lease token1 expired/token2 succeeded → RUN-0001 aborted(attempt1) + RUN-0002 completed(attempt2) → ART-0001..0004 available(token2) → EM-0002 evaluation manifest → EVAL-0001 confirmatory report/tolerance/environment complete → TestEvaluationUsage → MVER-0001 candidate pending review。
- **誠實限制**：紙上演練沒有執行 training／inference；metrics（balanced_accuracy 0.855769 等）、artifact bytes、template reviewer／approval、environment 的 unmeasured 欄位與 0.0 tolerance 都是明確標示的 simulated placeholders，不是模型效能或正式核准。實際 training／evaluation runtime 尚未實作。
- 產物：`openspec/changes/add-ai-platform-foundation/paper-exercise/data/*.json`（27 個 JSON 檔），`paper-exercise.md` 含完整流程摘要、硬 Gate 表與**所有 schema 欄位**的「誰寫入／誰讀取／為何需要」對照表；`check_field_usage_coverage()` 逐欄確認 schema property 皆在演練資料出現，`validate_committed_exercise()` 驗證所有 schema／hash／semantic 規則。

### 6. 相容性與依賴邊界

- 新增檔案只在 `docs/adr/`、`backend/ai_platform/`、`backend/tests/test_ai_platform_foundation.py`、`openspec/changes/add-ai-platform-foundation/`；不動既有 runtime 檔案、資料庫、訓練程式、前端、依賴或既有 OpenSpec changes。
- 沒有 MLflow／W&B／Optuna／jsonschema 依賴；驗證器只用 Python 3.11 stdlib（YAML 解析使用環境既有 PyYAML，且 JSON canonical path 不需要 PyYAML）。
- 既有 `.venv` MNE 版本 1.13.2 與 Docker base tag PyTorch 2.4.1/CUDA 12.1/cuDNN 9 對應紙上演練 environment 記錄；GPU/driver 實測值未量測且明確標示。

## Risks / Trade-offs

- **紙上演練可能被誤讀為模型結果** → 文件與 artifacts 明確標示 simulated placeholders；metrics 與 artifact bytes 位於 `paper_exercise.py` 中以 `paper_exercise_simulated` 或 placeholder 內容產生；報告不宣稱效能或泛化能力（60 EDF 僅 10 subjects）。
- **Foundation 文件／schema 過大** → 以 5 capabilities 的 delta specs 與單一 schema bundle 控制；每個欄位都被紙上演練使用，沒有預留空欄位；後續 change 只實作必要 runtime。
- **Contract 測試不等於 runtime 隔離** → 明確在 ADR-0002、paper exercise 與 Open Questions 標示實際 Docker/OS 隔離、SQLite WAL、Evaluation container 等仍待後續 change 實作與驗收，不提前宣稱完成。
- **PyYAML 未列入 requirements** → 只作為既有開發環境的 YAML 解析選項；validator 與 JSON canonical hash 核心不依賴；若環境無 PyYAML，YAML 入口回傳明確 `YAML_PARSER_UNAVAILABLE`，後續 runtime change 再決定是否納入 requirements。
- **Tolerance 0.0 佔位** → 文件明確禁止當正式 policy；正式 task policy 需先做環境重現實驗再固定。
- **Schema 版本未來擴充** → additive-only 規則已定，但不建立 runtime migration；後續資料庫 change 再補 migration 工具與測試。

## Migration Plan

1. 本 change 不執行 runtime migration；既有檔案／OpenSpec changes 保持不變。
2. 人工審核 Foundation（ADR-1/2/3、proposal/design、5 delta specs、paper exercise、schema/validator/tests）後才進入 Apply。
3. 後續順序建議：`add-tracker-and-event-spool` → `add-execution-manifest` → `add-evaluation-center` → `add-mlflow-tracker`（有實際需求才做）→ `add-model-registry` → `add-research-knowledge`。開始 runtime 實作前先跑 checkpoint 重算實驗與實際 container digest／GPU/driver 量測，更新 tolerance policy 與 environment 實測值。
4. 回滾：本 change 只新增檔案，無既有程式或資料變更；移除新增檔案即可完全回滾。

## Open Questions

### P0（runtime 實作前必須決定／驗證）

1. **Metric tolerance 實際數值與環境重現實驗**：用同一 checkpoint 在訓練端與評估端（同 digest＋同 GPU，必要時同容器）重算，量測 balanced accuracy、macro F1、kappa 差異，再固定 task policy 容忍值。Foundation 僅提供固定 policy 契約與 0.0 示範佔位。
2. **實際 Training container test 隔離**：後續 change 必須以 Docker NVIDIA runtime 只掛載 train/validation 並用自動測試證明 container 內讀取 test 路徑、`..`、symlink、掛載探測皆失敗；Foundation contract test 只證明 projection 不含 test 資訊與 access validator 拒絕。
3. **Snapshot 唯讀物化與 audit 實作**：materialization API 的唯讀目錄、mtime/size fast check、confirmatory full hash、audit 事件與撤銷後拒絕流程需在 `add-execution-manifest` 落地並測試；`source_subject` 對照表的存取控制、備份與跨資料集 overlap 檢查找不到 graceful 機制。
4. **LocalTracker runtime crash recovery**：SQLite WAL／fsync／磁碟滿停止、spool 損壞保留錯誤紀錄、未完成事件恢復與 `tracking_status` 實作需在 `add-tracker-and-event-spool` 驗證；Foundation 僅 pure contract。
5. **Evaluation runtime 模型載入與沙箱**：核准模板的簽核者／金鑰／角色流程、model package 載入（`torch.load(weights_only=True)`）、受限容器（無網路、資源限制）、CPU 權威與 GPU deployment validation 流程需在 `add-evaluation-center` 定案；目前 template approval 只是 schema/validator 契約。
6. **Snapshot 物化與備份／還原**：MIA 成為 system of record 後需備份 DB（若引入）／artifact staging／audit／snapshot manifest，定期 SHA-256 巡檢與還原演練；Foundation 只列要求，未實作自動化腳本。

### P1（後續階段）

7. **Worker credential 發放、輪替、儲存**：Foundation 只定義 `credential_fingerprint` 欄位與要求在後續 change 實作。
8. **Schema migration runner**：additive-only／新版本規則已定；目前無 DB，未來引入 PostgreSQL 時需實作 migration 工具與舊版可讀測試。
9. **MLflow adapter 與 UI**：待有多實驗比較／artifact 管理痛點，才開 `add-mlflow-tracker`；第一版用 SQLite + local artifact store，不啟用 MLflow Model Registry。
10. **Optuna / study / parent_run**：等實際 hyperparameter search 需求以 additive-only 擴充 schema，不提前加入未使用欄位。
11. **Evaluation Center UI、Model Card、Research Knowledge Base、AI Research Assistant**：留待 `add-evaluation-center` 後續 change；LLM 不得直接讀原始病患資料或自行決定臨床可用性。
12. **Task-specific artifact 分類與備份 retention policy**：需累積實際 artifact 類型後再擴充白名單與審核流程。

## Implementation Notes

- 實作檔案：
  - `docs/adr/0001-environment-and-reproducibility.md`、`0002-dataset-snapshot-and-isolation.md`、`0003-declarative-label-preprocessing-spec.md`
  - `backend/ai_platform/__init__.py`、`canonical.py`、`schema_validator.py`、`domain.py`、`paper_exercise.py`、`schemas/ai-platform-foundation.schema.json`
  - `backend/tests/test_ai_platform_foundation.py`
  - `openspec/changes/add-ai-platform-foundation/`：proposal／design／5 delta specs／tasks／`paper-exercise.md`／`compatibility-analysis.md`／`paper-exercise/data/*.json`
- 紙上演練重現命令：
  - `.venv/bin/python -m backend.ai_platform.paper_exercise`（讀本機 60 EDF 產生 artifacts 與報告）
  - `.venv/bin/python -m backend.ai_platform.paper_exercise --validate-only`（只驗證已提交 artifacts，不需 raw EDF）
- 驗證結果（實際執行，2026-12-20）：
  - focal tests：`.venv/bin/python -m pytest backend/tests/test_ai_platform_foundation.py -q` → **15 passed**
  - full backend tests：`.venv/bin/python -m pytest backend/tests -q` → **123 passed, 1 warning**（StarletteDeprecationWarning，與本 change 無關）
  - 前端回歸：`npx vitest run tests/renderer tests/unit` → **51 files / 380 tests passed**
  - strict OpenSpec validation：`openspec validate add-ai-platform-foundation --strict` → **valid**；既有 `add-eeg-dicom-waveform-pipeline`、`add-mia-demo-pacs-workflow`、`add-dataset-governance-safe-demo` 仍 valid
  - 紙上演練重現：`.venv/bin/python -m backend.ai_platform.paper_exercise` → 27 record files、4 artifact records 成功；`.venv/bin/python -m backend.ai_platform.paper_exercise --validate-only` → `{"ok": true, "records": 27, ...}`
  - schema 覆蓋：`check_field_usage_coverage()` 通過；23 個 `$defs`、382 個欄位路徑皆在紙上演練中出現，並產出欄位讀寫用途表
- 停止點：目前**未執行 Apply**，未勾選 `[使用者驗收]`，未修改既有 runtime／依賴／既有 OpenSpec changes，未執行 `openspec archive`。
