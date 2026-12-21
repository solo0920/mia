# EEGMMIDB 紙上演練報告與欄位用途對照表

- 日期：2026-12-20
- Change：`add-ai-platform-foundation`
- 範圍：Foundation 契約、schema、validator 與紙上演練；**未執行 training / inference、未安裝 MLflow、未修改既有 runtime、未新增資料庫或依賴**。
- 重要聲明：本報告的 metrics、artifact bytes、ephemeral approval/reviewer 欄位與環境欄位中標示 unmeasured 的值，都是契約演練用的 **simulated placeholders**，不是模型效能、實際硬體量測或正式人體／研究核准紀錄。
- 來源資料：本機既有 `var/mia-data/raw/eegmmidb/1.0.0` 十位受試者、60 個 EDF（`eegmmidb@1.0.0`，ODC-By-1.0，MIA governance 已核准 download/training/demo）。

## 1. 來源資料與實際驗證

- 來源 manifest SHA-256：`2c07399650a9921c03ea0ea1afadb56df31244f20b3a294ad97dec617d73b5af`
- 來源 approval SHA-256：`43d2a5e9282646a2ea8b8f3efdaacfc2089e1eead9b2a8e66594bfcec02def0c`
- 來源 license snapshot SHA-256：`4de9fe604cfdefe505220cfa826b422185c33ba04010cf6556a07916bfa1e9d9`
- 實際檔案：60 個 EDF，10 位受試者；channels=[64]、sampling rates=[160.0] Hz、sample counts=[19680, 20000]；每檔 duration min/max=123.0/125.0 秒。
- Annotation 合計：{'T0': 900, 'T1': 454, 'T2': 446}（T0 為 rest；T1/T2 依 run 類型有不同語意）。
- 全部 60 檔實際 bytes 的 size 與 SHA-256 均與 `eegmmidb@1.0.0` manifest 相符；quality report hash：`7bae4734959733cb529c1f40144033babd734ce62b2e03e2668acc2ec178bb93`。
- **誠實揭露**：60 個 EDF 來自 **10 位受試者**，不是 60 位獨立受試者；本規模不足以宣稱模型泛化能力。

## 2. DatasetSnapshot、subject-level split 與角色隔離

- Snapshot：`SNAP-0001`，manifest hash `0196ede34059edeb58237326024321652b7e639b151f44b0c7bb43b047d052de`；`updated_at == created_at`（immutable）。
- Status：lifecycle=`active`、governance_eligibility=`approved`；狀態與 snapshot 內容分離，revoke 時只改 status，下一次 manifest 驗證會拒絕且 snapshot hash 不變。
- Split（pseudonymous keys，namespace `eegmmidb:SUBJ-NNNN`）：train=6 位／48 檔，validation=2 位，test=2 位／12 檔；四 split 互斥且聯集等於 snapshot 的 10 位受試者。
- 原始 subject 對照表屬 governance 內部資料，不由 snapshot/Worker projection 輸出；Worker 只拿到 pseudonymous keys，且 projection 不含任何 test 檔名、hash、subject key 或 source_path。
- Split manifest hash：`6dc60aa65be9ba910424ee194be6d7eead9d55335e2a29aa2bc8e827154b04aa`；test split hash：`33b6ec290bc235749ce1ff5b1a8dcf63e0ccf81840548ce56116c7366278230e`；external_test 為空，external_overlap_status=`not_applicable`（未宣稱跨資料集無重疊）。
- Training projection `TP-0001` hash `540c8418f7b8771f65948dfab6b487c76802cb9552300e69b9c495dce0de0f53`：只含 train/validation 共 48 檔與兩個唯讀 mount（train、validation）；contract test 驗證任何 test 路徑、source 路徑、`..`、絕對路徑形式皆被 `TRAINING_ACCESS_DENIED` 拒絕；projection 本身不含 test 結構資訊。實際 container symlink／掛載探測測試留待後續 change。
- 注意：Foundation 階段沒有實作 container runtime；真正的 Docker 掛載隔離與 container 內讀取 test 失敗測試列為後續 `add-execution-manifest` 的實作 Gate（見 design 的未解問題）。

## 3. 宣告式 Label／Preprocessing Spec

- Label spec `LABEL-EEGMMIDB-MI-1` hash `4336ef2a6759952bb1664968859f555dfc3a1e4d58de2ca00e5717229871a3eb`：5 條規則，`unmapped_policy=reject`。
  - 抽查：run 04/T1 → `imagine_left_fist`；run 04/T2 → `imagine_right_fist`；run 06/T1 → `imagine_both_fists`；run 06/T2 → `imagine_both_feet`；T0 → `rest`（rest 不列入 task_labels）。
  - 此案例證明同一 annotation code 在不同 run 可映射不同語意，避免舊 baseline 直接把所有 run 的 T1/T2 當成同一類。
- Preprocessing spec `PREP-EEGMMIDB-MI-1` hash `ccdfde5d0f6989c0bec00b1200138eedfad34e60630d92aec7cbcc8943cab4c9`：operators=['bandpass', 'resample', 'epoch', 'normalization']；MNE operator version 固定為 `1.13.2`，必須與 manifest environment 一致。
- Normalization 要求 `fit_scope: train_only`、套用 train/validation/test，並以 `preprocessing_state.json` 凍結參數；Evaluation 只讀取凍結 state（`preprocessing_state_sha256`），不得重新 fit。
- Canonical hash 對 schema 驗證後 canonical JSON 計算；JSON 與等價 YAML 會得到相同 hash（validator 測試涵蓋）。

## 4. ExecutionManifest、Job／Run 與失敗重試

- Training manifest `EM-0001` hash `b2177b89364212a9d8e72c8ef39dfd448f12da8ee2fa7bb6eff370ac8c3fa3ef`；綁定 snapshot/split/label/preprocessing/model spec/environment/approval IDs；建立前重新驗證 snapshot status active + eligibility approved。
- 環境記錄：container digest `sha256:b4a2c43532ec0f05869335e16c185397dfab0ed8e0841e552cf17c171a6aa2fe`、platform `linux/amd64`、PyTorch `2.4.1`、CUDA `12.1`、cuDNN `9`、MNE `1.13.2`、seed `42`、deterministic_algorithms=`True`；GPU/driver 欄位明確標示 unmeasured（紙上演練未量測）。
- TrainingJob `JOB-0001` 最終 state=`succeeded`、attempt_count=2、run_ids=['RUN-0001', 'RUN-0002']；狀態軌跡：queued → leased(token=1) → running → expired → queued → leased(token=2) → running → succeeded
- 第一次 Run `RUN-0001`：attempt=1、status=`aborted`、exit_reason=`WORKER_LOST`、fencing_token=1；失敗紀錄永久保留，不覆蓋。
- 重試 Run `RUN-0002`：attempt=2、status=`completed`、exit_reason=`COMPLETED`、fencing_token=2；舊 token 1 的任何 run update、heartbeat、artifact 授權或完成登錄皆被拒絕。
- 同步狀態：Paper exercise 的 Run.tracking_status=`local_only`（Foundation 不安裝 MLflow）；`pending/synced/failed` 狀態機與 event_id 冪等同步由 contract tests 驗證。

## 5. ArtifactRecord、Fencing 與 PHI Gate

| Artifact | 類型 | 狀態 | Fencing token | 隱私分類／存取 | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `ART-0001` | `log` | `available` | 2 | `internal`／`project_reviewers` | `ce8bd0eb8444401f66061f94676c798346f950a5f0c084c84232dfc1cbfd333e` |
| `ART-0002` | `metrics` | `available` | 2 | `internal`／`project_reviewers` | `090f024e42ddd281de0a48b7671a36ad561445a124661a3ca9afc3da9b9f5e01` |
| `ART-0003` | `checkpoint` | `available` | 2 | `restricted`／`restricted_governance` | `01e0695bcf8b7b0b48ebbdc45bd3f4d67437ba0f69ca361158525728ab18aad5` |
| `ART-0004` | `model_artifact` | `available` | 2 | `restricted`／`restricted_governance` | `4eaeb73bfd2efe17d7ee7958f6976b915262102fabec6ea734b0c9c32e2bcebc` |

- Artifact 上傳流程：authorization 先驗 lease/fencing token → 上傳 temporary staging → 計算 SHA-256/size/type/policy → 建立 `pending_staging` 紀錄 → 再次驗證 fencing token → 原子 rename 後標為 `available`。
- Contract test 模擬『authorization 後 lease 被接手／token 變成 3』：第二次 fencing 檢查拒絕完成登錄，`pending_staging` 保留為可追蹤狀態並可轉 `orphaned`，不會變成 available。
- File system rename 與 DB transaction 非同一原子交易：contract 以 `pending_staging → available / quarantined / orphaned` 狀態與 orphan recovery 流程表達，不假設兩者 atomic。
- PHI Gate 採三層：Source（只允許核准 snapshot）、Telemetry（payload key 白名單＋型別限制＋pattern 輔助掃描；自由文字與 PHI 類 key 拒絕）、Artifact（來源限核准 workspace、類型／副檔名／size 白名單、checkpoint/model artifact 列 restricted）。不宣稱 pattern scan 能保證清除所有 PHI，模型權重與圖表主要靠來源限制、access policy 與人工審核。

## 6. Evaluation 權威性、Test Set 使用紀錄與 ModelVersion

- Evaluation manifest `EM-0002` 綁定 test_split_hash、model artifact hash、frozen preprocessing state hash 與核准模板 `TPL-0001`（hash `66c97a63bc8e8bffdf3fad64e7eb3be0cbf171cd6462fb9c87e025ba09072b92`，核准紀錄 `APR-TPL-0001`）。
- EvaluationReport `EVAL-0001`：metric_authority=`independent_evaluation_center`、purpose=`confirmatory`、status=`complete`、environment_match=True、reproducibility_level=`computational`、training_self_report_status=`match`、label_exact_match=True。
- Tolerance policy `POLICY-EEGMMIDB-MI-1` hash `a803adf1e9daaf5ec957771e76fd75f422a4a0448a3935f5fb2de186018bfed4`，`fixed_before_evaluation=true`；**示範值 0.0 僅為 paper exercise 佔位，正式任務容忍值須先做 checkpoint 重算實驗後在 task policy 固定**。
- 獨立重算結果（**simulated placeholder**）：balanced_accuracy=0.855769、macro_f1=0.855744、cohen_kappa=0.807692；confusion matrix labels=['imagine_left_fist', 'imagine_right_fist', 'imagine_both_fists', 'imagine_both_feet']；per-subject=[{'subject_id': 'eegmmidb:SUBJ-0009', 'balanced_accuracy': 0.92, 'n_epochs': 52}, {'subject_id': 'eegmmidb:SUBJ-0010', 'balanced_accuracy': 0.94, 'n_epochs': 52}]；baseline_comparison 亦為 simulated placeholders（majority_class 與 logistic_regression；僅供研究對照，不是可部署模型）。
- 規則：正式 metrics 只認 Evaluation Center 在凍結 test split 獨立載入 model artifact 重算的結果；訓練程式自報的 test 數字不具正式效力，只用於 reproducibility warning 比對。
- TestEvaluationUsage `EVAL-0001`：purpose=`confirmatory`、approval_id=`APR-EVAL-0001`、test_contamination_risk=`none`；第一個 confirmatory use；未核准或重複重用 approval_id 會被拒，重複 confirmatory 會被標記 contamination risk=possible。
- ModelVersion `MVER-0001`：status=`candidate`、human_review_status=`pending`；candidate 不可跳級直接 released，evaluating→validated 需人工審核 approved 且 evaluation complete。MLflow Model Registry 未使用。

## 7. 硬 Gate 與契約測試證據

| Gate | 測試／驗證方式 | 結果 |
| --- | --- | --- |
| Snapshot 檔案 SHA-256 / manifest hash | validate_dataset_snapshot、validate_snapshot_file_hashes；tamper 測試 | PASS |
| Subject-level split 無洩漏 | split 交集為空、聯集等於 snapshot 受試者；洩漏測試 | PASS |
| Snapshot lifecycle 與 governance eligibility 分離 | status record 改 revoked 後 manifest 拒絕且 snapshot hash 不變 | PASS |
| Training Worker 結構上取不到 test | projection 無 test 檔名/hash/subject/source_path；access contract 測試（含 ..、絕對路徑、source path）拒絕 | PASS（runtime container 掛載測試留待後續 change） |
| Label mapping 依 run 條件 | run 04/06 的 T1/T2 映射不同；未映射／衝突拒絕；YAML canonical hash | PASS |
| Preprocessing 語意與版本鎖定 | operator 欄位完整性、train_only normalization、MNE version 與 manifest 不一致拒絕 | PASS |
| Manifest 不可變與 hash 驗證 | hash mismatch／updated_at 變更拒絕；snapshot 改動使 manifest 驗證失敗 | PASS |
| Job 重試產生新 Run、失敗 Run 保留 | queued→leased→running→expired→queued→leased→running→succeeded；RUN-0001 aborted 保留 | PASS |
| Worker lease／fencing token 舊世代拒絕 | lease 到期、heartbeat 舊 token、run/artifact 舊 token 提交皆拒絕 | PASS |
| Artifact 雙重 fencing 與 staging／orphan 狀態 | authorization 與 final registration 二次檢查；lease 接手後 pending_staging 不得 available，可 orphaned | PASS |
| Artifact upload PHI Gate | 任意路徑、原始 EDF/DICOM 副檔名、超大小、未核准類型、checkpoint 非 restricted 均拒絕 | PASS |
| TelemetrySanitizer 白名單優先 | 未允許 key、自由文字 notes、PHI pattern 值拒絕且不回印值；唯讀 payload hash | PASS |
| LocalTracker event spool 契約 | event_id 冪等、sequence 連續、payload hash、sync 只送未同步事件、磁碟不足明確失敗 | PASS（runtime SQLite WAL 留待後續 change） |
| Audit hash chain tamper-evident | prev_hash/entry_hash 驗證；竄改任一筆即失敗；不宣稱不可否認性 | PASS |
| Evaluation 環境重現與 tolerance | 記錄環境欄位；環境不一致→environment_mismatch；tolerance 超限或 label 不一致→reproducibility_warning；tolerance policy 事前固定與 hash | PASS |
| 測試集與正式評鑑隔離 | 確認性評鑑需 approval_id；重複用同一 approval 拒絕；重複確認性使用回報 possible contamination | PASS |
| Evaluation 不信任訓練自報 | metric_authority=independent_evaluation_center；訓練自報不一致只會標 warning，不覆蓋獨立結果 | PASS |
| 核准模板與 model package | template id/hash/approver/approval record；model package path、weights/preprocessing state hash、container digest 綁定 | PASS |
| ModelVersion lifecycle | candidate 不得直接 released；validated 需人工 approved 與 complete evaluation；MLflow stage 未使用 | PASS |
| Schema versioning / additive-only / migration | schema_version、immutable hash、additive-only 規範文件化；不相容欄位以新版本；測試涵蓋不可變紀錄修改拒絕 | PASS（Foundation 無既有資料庫 migration runtime） |
| 既有架構相容性 | 唯讀盤點；未修改 backend/training、governance、server、src 或依賴；既有測試保持通過 | PASS（詳見 compatibility-analysis.md） |

## 8. 紙上演練流程摘要

```text
DatasetSnapshot SNAP-0001 (immutable; 60 EDF, 10 pseudonymous subjects)
  -> Status active/approved (separate mutable governance record)
  -> ExecutionManifest EM-0001 (hash binds snapshot/split/spec/model/env)
  -> TrainingWorkerProjection TP-0001 (train+val only; no test paths/hashes)
  -> TrainingJob JOB-0001 queued -> leased(token1) -> running -> expired -> queued -> leased(token2) -> running -> succeeded
       RUN-0001 aborted (WORKER_LOST, attempt 1, retained)
       RUN-0002 completed (attempt 2, token 2)
  -> ArtifactRecord ART-0001..0004 (log/metrics/checkpoint/model_artifact; available; token 2)
       checkpoint & model_artifact: restricted / restricted_governance
  -> EvaluationManifest EM-0002 (test split + model artifact + frozen preprocessing state + approved template)
  -> EvaluationReport EVAL-0001 (independent recompute authority; environment match; simulated metrics)
  -> TestEvaluationUsage EVAL-0001 (confirmatory; approval APR-EVAL-0001; risk none)
  -> ModelVersion MVER-0001 status candidate, human_review pending
```

## 9. 產物清單

- 機器可讀 artifacts：`paper-exercise/data/*.json`（schema 驗證與 domain validator 全數通過）。
- 欄位覆蓋：以下第 10 節列出每個 schema 欄位的寫入者、讀取者與用途；contract test 逐欄檢查所有 schema property 都在紙上演練資料中出現。

## 10. 欄位讀寫用途對照表

| Schema 物件 | 欄位 | 誰寫入 | 誰讀取 | 為何需要 |
| --- | --- | --- | --- | --- |
| `artifactFinalizeRequest` | `schema_version` | Worker | MIA Artifact Registry / fencing verifier | Artifact finalize request schema 版本 |
| `artifactFinalizeRequest` | `upload_id` | Worker | MIA Artifact Registry / fencing verifier | 對應 upload authorization ID |
| `artifactFinalizeRequest` | `job_id` | Worker | MIA Artifact Registry / fencing verifier | Job ID |
| `artifactFinalizeRequest` | `run_id` | Worker | MIA Artifact Registry / fencing verifier | Run ID |
| `artifactFinalizeRequest` | `worker_id` | Worker | MIA Artifact Registry / fencing verifier | Worker ID |
| `artifactFinalizeRequest` | `lease_id` | Worker | MIA Artifact Registry / fencing verifier | Lease ID |
| `artifactFinalizeRequest` | `fencing_token` | Worker | MIA Artifact Registry / fencing verifier | 登錄前必須再次驗證的 fencing token |
| `artifactFinalizeRequest` | `sha256` | Worker | MIA Artifact Registry / fencing verifier | 上傳內容 SHA-256 |
| `artifactFinalizeRequest` | `size_bytes` | Worker | MIA Artifact Registry / fencing verifier | 上傳內容大小（bytes） |
| `artifactRecord` | `schema_version` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | ArtifactRecord schema 版本 |
| `artifactRecord` | `artifact_id` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 識別碼 |
| `artifactRecord` | `run_id` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | 來源 Run ID |
| `artifactRecord` | `artifact_type` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 類型 |
| `artifactRecord` | `uri` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | 受控 artifact URI（不得為任意路徑） |
| `artifactRecord` | `sha256` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 內容 SHA-256 |
| `artifactRecord` | `size_bytes` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 大小（bytes） |
| `artifactRecord` | `privacy_class` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 隱私分類 |
| `artifactRecord` | `access_policy` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 存取政策 |
| `artifactRecord` | `retention_policy` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | 保存政策 |
| `artifactRecord` | `source_path_class` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 來源只允許核准 run workspace 輸出 |
| `artifactRecord` | `fencing_token` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | 登錄 Artifact 時驗證的 fencing token |
| `artifactRecord` | `status` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | Artifact 登錄狀態 |
| `artifactRecord` | `created_at` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | 建立時間 |
| `artifactRecord` | `updated_at` | MIA Artifact Registry (future) | Evaluation Center、Model Registry、Governance audit | 最後更新時間 |
| `artifactUploadAuthorization` | `schema_version` | MIA Control Plane | Worker artifact uploader | Artifact upload authorization schema 版本 |
| `artifactUploadAuthorization` | `upload_id` | MIA Control Plane | Worker artifact uploader | Upload authorization ID |
| `artifactUploadAuthorization` | `job_id` | MIA Control Plane | Worker artifact uploader | Job ID |
| `artifactUploadAuthorization` | `run_id` | MIA Control Plane | Worker artifact uploader | Run ID |
| `artifactUploadAuthorization` | `worker_id` | MIA Control Plane | Worker artifact uploader | Worker ID |
| `artifactUploadAuthorization` | `lease_id` | MIA Control Plane | Worker artifact uploader | 目前有效 lease ID |
| `artifactUploadAuthorization` | `fencing_token` | MIA Control Plane | Worker artifact uploader | 授權時驗證的 fencing token |
| `artifactUploadAuthorization` | `artifact_type` | MIA Control Plane | Worker artifact uploader | 允許的 artifact 類型 |
| `artifactUploadAuthorization` | `filename` | MIA Control Plane | Worker artifact uploader | 核准的暫存檔名（不得含路徑穿越） |
| `artifactUploadAuthorization` | `max_size_bytes` | MIA Control Plane | Worker artifact uploader | 此次上傳大小上限（bytes） |
| `artifactUploadAuthorization` | `expires_at` | MIA Control Plane | Worker artifact uploader | Upload authorization 到期時間 |
| `auditEntry` | `schema_version` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | Audit entry schema 版本 |
| `auditEntry` | `sequence` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | Audit chain 單調遞增序號 |
| `auditEntry` | `timestamp` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | MIA 控制平面時間 |
| `auditEntry` | `actor` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | 操作者或控制平面元件 |
| `auditEntry` | `event_type` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | Audit 事件類型 |
| `auditEntry` | `subject_ref` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | 事件主體 ID（例如 JOB-0001、RUN-0002） |
| `auditEntry` | `payload` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | 不含 PHI 原值或秘密的稽核摘要 |
| `auditEntry` | `prev_hash` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | 前一筆 entry_hash；genesis 為 64 個 0 |
| `auditEntry` | `entry_hash` | MIA Control Plane audit logger | Audit chain verifier、Research Governance | 本筆 canonical SHA-256（排除 entry_hash，包含 prev_hash） |
| `datasetSnapshot` | `schema_version` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | DatasetSnapshot schema 版本 |
| `datasetSnapshot` | `snapshot_id` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Dataset Snapshot 識別碼 |
| `datasetSnapshot` | `source_datasets` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源治理資料集參照清單 |
| `datasetSnapshot` | `source_datasets[].dataset_id` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源資料集 ID |
| `datasetSnapshot` | `source_datasets[].version` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源資料集版本 |
| `datasetSnapshot` | `source_datasets[].manifest_sha256` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源 manifest SHA-256 |
| `datasetSnapshot` | `source_datasets[].approval_sha256` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源治理 approval SHA-256 |
| `datasetSnapshot` | `source_datasets[].license_id` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源授權 ID |
| `datasetSnapshot` | `source_datasets[].license_snapshot_sha256` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 來源 license snapshot SHA-256 |
| `datasetSnapshot` | `cohort_definition` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Cohort 納入／排除條件與受試者、recording 計數 |
| `datasetSnapshot` | `cohort_definition.inclusion_rule` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 納入研究 cohort 的條件 |
| `datasetSnapshot` | `cohort_definition.exclusion_rule` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 排除條件 |
| `datasetSnapshot` | `cohort_definition.subject_count` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 受試者數（不得以 epoch 數取代） |
| `datasetSnapshot` | `cohort_definition.recording_count` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | recording 檔案數 |
| `datasetSnapshot` | `label_spec_id` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 引用的 label spec 識別碼 |
| `datasetSnapshot` | `label_spec_hash` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Label spec canonical SHA-256 |
| `datasetSnapshot` | `preprocessing_spec_id` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 引用的 preprocessing spec 識別碼 |
| `datasetSnapshot` | `preprocessing_spec_hash` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Preprocessing spec canonical SHA-256 |
| `datasetSnapshot` | `split_manifest` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 完整 train/validation/test/external_test pseudonymous subject split 與 external overlap 狀態 |
| `datasetSnapshot` | `split_manifest.subject_key_rule` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 跨資料集受試者鍵命名空間規則（dataset_id:SUBJ-NNNN） |
| `datasetSnapshot` | `split_manifest.train` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Train split 的 pseudonymous subject keys |
| `datasetSnapshot` | `split_manifest.validation` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Validation split 的 pseudonymous subject keys |
| `datasetSnapshot` | `split_manifest.test` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Test split 的 pseudonymous subject keys |
| `datasetSnapshot` | `split_manifest.external_test` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | External test split 的 pseudonymous subject keys（可為空） |
| `datasetSnapshot` | `split_manifest.external_overlap_status` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | External test 與訓練來源重疊檢查狀態 |
| `datasetSnapshot` | `split_manifest.external_overlap_basis` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | External overlap 判定依據 |
| `datasetSnapshot` | `split_manifest_hash` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Split manifest canonical SHA-256 |
| `datasetSnapshot` | `quality_report_hash` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Quality report canonical SHA-256 |
| `datasetSnapshot` | `file_manifest` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Snapshot 全部檔案的相對路徑、大小與 SHA-256 |
| `datasetSnapshot` | `file_manifest[].path` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Snapshot 內部去識別化相對路徑（例如 SUBJ-0001/R04.edf） |
| `datasetSnapshot` | `file_manifest[].subject_id` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 對應的 pseudonymous subject key |
| `datasetSnapshot` | `file_manifest[].size_bytes` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 檔案大小（bytes） |
| `datasetSnapshot` | `file_manifest[].sha256` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 檔案內容 SHA-256（snapshot 建立時全量驗證） |
| `datasetSnapshot` | `file_manifest[].source_path` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 治理內部來源相對路徑；Training projection 必須剝除 |
| `datasetSnapshot` | `privacy_status` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 建立 snapshot 時的隱私審查狀態；目前治理資格另由 status record 管理 |
| `datasetSnapshot` | `snapshot_manifest_hash` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | Snapshot manifest canonical SHA-256（排除本欄位） |
| `datasetSnapshot` | `created_at` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 建立時間（不可變紀錄要求 updated_at == created_at） |
| `datasetSnapshot` | `updated_at` | MIA Dataset Snapshot Builder | MIA Governance、Manifest/Projection builders、Evaluation Center | 最後更新時間（不可變紀錄僅新增版本，不原地修改） |
| `datasetSnapshotStatus` | `schema_version` | MIA Governance | Manifest builder、Execution/Evaluation gates | Status record schema 版本 |
| `datasetSnapshotStatus` | `snapshot_id` | MIA Governance | Manifest builder、Execution/Evaluation gates | 對應的 immutable snapshot ID |
| `datasetSnapshotStatus` | `lifecycle_status` | MIA Governance | Manifest builder、Execution/Evaluation gates | Snapshot 生命週期狀態 |
| `datasetSnapshotStatus` | `governance_eligibility` | MIA Governance | Manifest builder、Execution/Evaluation gates | 目前治理使用資格 |
| `datasetSnapshotStatus` | `reason` | MIA Governance | Manifest builder、Execution/Evaluation gates | 狀態變更原因 |
| `datasetSnapshotStatus` | `created_at` | MIA Governance | Manifest builder、Execution/Evaluation gates | 建立時間 |
| `datasetSnapshotStatus` | `updated_at` | MIA Governance | Manifest builder、Execution/Evaluation gates | 最後更新時間（治理決策可改變狀態，不需修改 snapshot 內容） |
| `environment` | `container_digest` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | 固定執行容器 digest（sha256:<64 hex>） |
| `environment` | `container_platform` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | 容器平台（例如 linux/amd64） |
| `environment` | `environment_lock_hash` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | 套件／環境 lock 檔案的 canonical SHA-256 |
| `environment` | `gpu_model` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | 執行 GPU 型號或未量測標記 |
| `environment` | `gpu_compute_capability` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | GPU compute capability 或未量測標記 |
| `environment` | `nvidia_driver_version` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | NVIDIA driver 版本或未量測標記 |
| `environment` | `cuda_runtime_version` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | CUDA runtime 版本 |
| `environment` | `cudnn_version` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | cuDNN 版本 |
| `environment` | `pytorch_version` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | PyTorch 版本 |
| `environment` | `mne_version` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | MNE 版本（必須與 preprocessing spec 的 mne implementation_version 一致） |
| `environment` | `deterministic_algorithms` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | 是否啟用 torch deterministic algorithms |
| `environment` | `cudnn_deterministic` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | cuDNN deterministic 設定 |
| `environment` | `cudnn_benchmark` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | cuDNN benchmark 設定 |
| `environment` | `random_seed` | Training/Evaluation environment recorder | MIA manifest/evaluation validators、Evaluation Center | 固定 random seed |
| `evaluationManifest` | `schema_version` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Evaluation manifest schema 版本 |
| `evaluationManifest` | `evaluation_manifest_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Evaluation Manifest 識別碼 |
| `evaluationManifest` | `evaluation_manifest_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Evaluation Manifest canonical SHA-256（排除本欄位） |
| `evaluationManifest` | `project_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Research project ID |
| `evaluationManifest` | `experiment_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Experiment ID |
| `evaluationManifest` | `dataset_snapshot_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 使用之 snapshot ID |
| `evaluationManifest` | `snapshot_manifest_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 綁定 snapshot manifest SHA-256 |
| `evaluationManifest` | `split_manifest_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 完整 split manifest SHA-256 |
| `evaluationManifest` | `test_split_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Test split 專屬 hash；只用於 Evaluation |
| `evaluationManifest` | `label_spec_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 綁定 label spec canonical SHA-256 |
| `evaluationManifest` | `preprocessing_spec_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 綁定 preprocessing spec canonical SHA-256 |
| `evaluationManifest` | `model_spec_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 模型規格 ID |
| `evaluationManifest` | `model_spec_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 模型規格 canonical SHA-256 |
| `evaluationManifest` | `model_version_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 受評模型版本 ID |
| `evaluationManifest` | `model_artifact_sha256` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 受評 model artifact SHA-256 |
| `evaluationManifest` | `preprocessing_state_sha256` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 凍結 preprocessing state SHA-256 |
| `evaluationManifest` | `template_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 核准模板 ID |
| `evaluationManifest` | `template_hash` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 核准模板 SHA-256 |
| `evaluationManifest` | `evaluator_version` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 獨立法規評鑑程式契約版本 |
| `evaluationManifest` | `environment` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Evaluation 執行環境與重現性欄位 |
| `evaluationManifest` | `resource_limits` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Training 執行資源上限 |
| `evaluationManifest` | `resource_limits.cpu_cores` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | CPU core 上限 |
| `evaluationManifest` | `resource_limits.ram_gb` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | RAM 上限（GB） |
| `evaluationManifest` | `resource_limits.gpu_memory_gb` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | GPU memory 上限（GB） |
| `evaluationManifest` | `timeout_policy` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Timeout 秒數與逾時行為 |
| `evaluationManifest` | `timeout_policy.timeout_seconds` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Evaluation timeout 秒數 |
| `evaluationManifest` | `timeout_policy.on_timeout` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Timeout 時行為 |
| `evaluationManifest` | `network_access_policy` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | Evaluation container 禁止網路 |
| `evaluationManifest` | `approval_id` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 正式評鑑核准 ID |
| `evaluationManifest` | `created_at` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 建立時間 |
| `evaluationManifest` | `updated_at` | MIA Evaluation Center manifest builder | Evaluation Worker (future)、Evaluation Report validator | 最後更新時間（不可變 manifest 僅新增版本） |
| `evaluationReport` | `schema_version` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | EvaluationReport schema 版本 |
| `evaluationReport` | `evaluation_report_hash` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Evaluation Report canonical SHA-256（排除本欄位） |
| `evaluationReport` | `evaluation_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Evaluation 識別碼 |
| `evaluationReport` | `evaluation_manifest_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 獨立 Evaluation Manifest ID |
| `evaluationReport` | `dataset_snapshot_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 使用的 snapshot ID |
| `evaluationReport` | `test_split_hash` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 受評 test split hash |
| `evaluationReport` | `model_version_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 受評模型版本 ID |
| `evaluationReport` | `model_spec_hash` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 模型規格 canonical SHA-256 |
| `evaluationReport` | `model_artifact_sha256` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 受評 model artifact SHA-256 |
| `evaluationReport` | `preprocessing_state_sha256` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 凍結 preprocessing state SHA-256 |
| `evaluationReport` | `template_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 核准模板 ID |
| `evaluationReport` | `template_hash` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 核准模板 SHA-256 |
| `evaluationReport` | `metric_authority` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 正式指標權威來源；不接受訓練程式自報數字 |
| `evaluationReport` | `purpose` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 評鑑用途分類 |
| `evaluationReport` | `training_self_report_status` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 與訓練端自報值的一致性狀態；僅供重現性警示，不作為正式結論 |
| `evaluationReport` | `label_exact_match` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 分類預測標籤是否完全一致 |
| `evaluationReport` | `tolerance_policy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 正式評鑑前固定的 task tolerance policy |
| `evaluationReport` | `tolerance_policy.policy_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Task policy 識別碼 |
| `evaluationReport` | `tolerance_policy.policy_hash` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Policy canonical SHA-256（排除 policy_hash） |
| `evaluationReport` | `tolerance_policy.labels_must_match_exactly` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 分類標籤是否要求完全一致 |
| `evaluationReport` | `tolerance_policy.metric_abs_tolerance` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 各指標的絕對誤差容忍值 |
| `evaluationReport` | `tolerance_policy.metric_abs_tolerance.balanced_accuracy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Balanced accuracy 絕對容忍值 |
| `evaluationReport` | `tolerance_policy.metric_abs_tolerance.macro_f1` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Macro F1 絕對容忍值 |
| `evaluationReport` | `tolerance_policy.metric_abs_tolerance.cohen_kappa` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Cohen's kappa 絕對容忍值 |
| `evaluationReport` | `tolerance_policy.metric_rel_tolerance` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 各指標的相對誤差容忍值 |
| `evaluationReport` | `tolerance_policy.metric_rel_tolerance.balanced_accuracy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Balanced accuracy 相對容忍值 |
| `evaluationReport` | `tolerance_policy.metric_rel_tolerance.macro_f1` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Macro F1 相對容忍值 |
| `evaluationReport` | `tolerance_policy.metric_rel_tolerance.cohen_kappa` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Cohen's kappa 相對容忍值 |
| `evaluationReport` | `tolerance_policy.fixed_before_evaluation` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 容忍值是否在正式評鑑前固定 |
| `evaluationReport` | `environment` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Evaluation 執行環境 |
| `evaluationReport` | `environment_match` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 與 training manifest 環境是否一致 |
| `evaluationReport` | `status` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Evaluation 結論狀態 |
| `evaluationReport` | `reproducibility_level` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 達成的重現性等級（第一版只承諾 environment 與 computational） |
| `evaluationReport` | `metrics` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 獨立評鑑重算的正式指標、confusion matrix、per-subject 結果與 additive baseline 對照 |
| `evaluationReport` | `metrics.balanced_accuracy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Balanced accuracy |
| `evaluationReport` | `metrics.macro_f1` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Macro F1 |
| `evaluationReport` | `metrics.cohen_kappa` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Cohen's kappa |
| `evaluationReport` | `metrics.confusion_matrix` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 標籤順序與 N×N 整數 confusion matrix |
| `evaluationReport` | `metrics.confusion_matrix.labels` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Confusion matrix 標籤順序 |
| `evaluationReport` | `metrics.confusion_matrix.values` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Confusion matrix 整數列 |
| `evaluationReport` | `metrics.per_subject` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Per-subject 評鑑結果 |
| `evaluationReport` | `metrics.per_subject[].subject_id` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Test subject 的 pseudonymous ID |
| `evaluationReport` | `metrics.per_subject[].balanced_accuracy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 該受試者 balanced accuracy |
| `evaluationReport` | `metrics.per_subject[].n_epochs` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 該受試者評估 epoch 數 |
| `evaluationReport` | `metrics.baseline_comparison` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | additive-only baseline 對照（majority-class 與簡單 logistic regression；僅供研究對照，不是可部署模型） |
| `evaluationReport` | `metrics.baseline_comparison.majority_class` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 以 train split 多數類預測 test split 的 majority-class baseline |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.label` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Train split 多數類標籤 |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.balanced_accuracy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Majority-class balanced accuracy |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.macro_f1` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Majority-class macro F1 |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.cohen_kappa` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Majority-class Cohen's kappa |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.confusion_matrix` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Majority-class confusion matrix |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.confusion_matrix.labels` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Confusion matrix 標籤順序 |
| `evaluationReport` | `metrics.baseline_comparison.majority_class.confusion_matrix.values` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Confusion matrix 整數列 |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 以 numpy／torch 實作的簡單 deterministic logistic regression baseline（不新增 sklearn） |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.feature` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Baseline 特徵定義識別字串 |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.seed` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Baseline deterministic seed |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.balanced_accuracy` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Logistic regression balanced accuracy |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.macro_f1` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Logistic regression macro F1 |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.cohen_kappa` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Logistic regression Cohen's kappa |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.confusion_matrix` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Logistic regression confusion matrix |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.confusion_matrix.labels` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Confusion matrix 標籤順序 |
| `evaluationReport` | `metrics.baseline_comparison.logistic_regression.confusion_matrix.values` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Confusion matrix 整數列 |
| `evaluationReport` | `metrics.baseline_comparison.note` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | Baseline 僅供研究對照、不是可部署模型的聲明 |
| `evaluationReport` | `test_contamination_risk` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 重複使用 test split 的污染風險 |
| `evaluationReport` | `created_at` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 建立時間 |
| `evaluationReport` | `updated_at` | MIA Evaluation Center（獨立評鑑） | Model Registry、Human reviewer、Research Knowledge Base | 最後更新時間（不可變報告僅新增版本） |
| `executionManifest` | `schema_version` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | ExecutionManifest record schema 版本 |
| `executionManifest` | `execution_manifest_id` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Execution Manifest 識別碼 |
| `executionManifest` | `execution_manifest_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Manifest canonical SHA-256（排除本欄位） |
| `executionManifest` | `project_id` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Research project ID |
| `executionManifest` | `experiment_id` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Experiment ID |
| `executionManifest` | `dataset_snapshot_id` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 使用之 Dataset Snapshot ID |
| `executionManifest` | `snapshot_manifest_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 綁定的 snapshot manifest SHA-256 |
| `executionManifest` | `split_manifest_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 完整 split manifest SHA-256（由 MIA Governance 管理，不暴露 test 路徑） |
| `executionManifest` | `label_spec_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 綁定的 label spec canonical SHA-256 |
| `executionManifest` | `preprocessing_spec_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 綁定的 preprocessing spec canonical SHA-256 |
| `executionManifest` | `model_spec_id` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 模型規格識別碼 |
| `executionManifest` | `model_spec_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 模型規格 canonical SHA-256 |
| `executionManifest` | `code_bundle_hash` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 核准訓練程式碼 bundle SHA-256 |
| `executionManifest` | `git_commit` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 程式碼 git commit |
| `executionManifest` | `environment` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 固定執行環境與重現性欄位 |
| `executionManifest` | `worker_requirements` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Training Worker 必要運算裝置與資源需求 |
| `executionManifest` | `worker_requirements.device` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Worker 運算裝置 |
| `executionManifest` | `worker_requirements.gpu_count` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 必要 GPU 數量 |
| `executionManifest` | `worker_requirements.min_vram_gb` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 最低 GPU VRAM（GB） |
| `executionManifest` | `resource_limits` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Training 執行資源上限 |
| `executionManifest` | `resource_limits.cpu_cores` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | CPU core 上限 |
| `executionManifest` | `resource_limits.ram_gb` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | RAM 上限（GB） |
| `executionManifest` | `resource_limits.gpu_memory_gb` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | GPU memory 上限（GB） |
| `executionManifest` | `timeout_policy` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Timeout 秒數與逾時行為 |
| `executionManifest` | `timeout_policy.timeout_seconds` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 執行 timeout 秒數 |
| `executionManifest` | `timeout_policy.on_timeout` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Timeout 時行為 |
| `executionManifest` | `retry_policy` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 重試上限與可重試原因 |
| `executionManifest` | `retry_policy.max_attempts` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 最大嘗試次數（每次重試建立新 Run） |
| `executionManifest` | `retry_policy.retry_on` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 允許重試的原因清單 |
| `executionManifest` | `cancellation_policy` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 取消策略（例如 cooperative_then_terminate） |
| `executionManifest` | `network_access_policy` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Training container 預設禁止網路 |
| `executionManifest` | `artifact_upload_policy` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 允許上傳的 artifact 類型、大小與來源政策 |
| `executionManifest` | `artifact_upload_policy.allowed_artifact_types` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 允許上傳的 artifact 類型清單 |
| `executionManifest` | `artifact_upload_policy.max_size_bytes` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 單一 artifact 大小上限（bytes） |
| `executionManifest` | `artifact_upload_policy.require_approved_workspace` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 是否只允許核准 run workspace 輸出 |
| `executionManifest` | `artifact_upload_policy.checkpoint_access_policy` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Checkpoint 存取政策 |
| `executionManifest` | `approval_ids` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 建立 manifest 時重新驗證的治理核准識別碼 |
| `executionManifest` | `tracker_config` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Tracker adapter 與同步模式（Foundation 只允許 local event spool） |
| `executionManifest` | `tracker_config.adapter` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | Tracker adapter；Foundation 只定義 local spool 契約 |
| `executionManifest` | `tracker_config.sync_mode` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 同步模式；Foundation 不啟用 MLflow |
| `executionManifest` | `created_at` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 建立時間 |
| `executionManifest` | `updated_at` | MIA Governance / Execution Manifest builder | Training Job Service (future)、Training Worker via projection、Evaluation Center | 最後更新時間（不可變 manifest 僅新增版本） |
| `labelSpec` | `schema_version` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | Label spec schema 版本 |
| `labelSpec` | `spec_id` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | Label spec 識別碼 |
| `labelSpec` | `task_name` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 任務名稱（例如 motor_imagery_run_conditioned） |
| `labelSpec` | `task_labels` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 納入分類的語意標籤清單 |
| `labelSpec` | `unmapped_policy` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 未映射 annotation 的政策；Foundation 只允許拒絕而非靜默丟棄 |
| `labelSpec` | `rules` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 依 run 與 annotation 條件的映射規則清單 |
| `labelSpec` | `rules[].rule_id` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 規則識別碼 |
| `labelSpec` | `rules[].run_numbers` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 符合此規則的 run 編號（EEGMMIDB 需要依 run 條件映射） |
| `labelSpec` | `rules[].annotation_code` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 來源 annotation 代碼（例如 T0/T1/T2） |
| `labelSpec` | `rules[].label` | Research/Governance label specification author | Dataset Snapshot builder、Training/Evaluation label mapping validator | 映射後的語意標籤 |
| `modelPackageManifest` | `schema_version` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | Model package manifest schema 版本 |
| `modelPackageManifest` | `model_spec_id` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 模型規格 ID |
| `modelPackageManifest` | `model_spec_hash` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | Model spec canonical SHA-256 |
| `modelPackageManifest` | `template_id` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 核准模板 ID |
| `modelPackageManifest` | `template_hash` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 核准模板 SHA-256 |
| `modelPackageManifest` | `weights_path` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | State dict 相對路徑（例如 weights.pt） |
| `modelPackageManifest` | `weights_sha256` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | State dict SHA-256；Evaluation 以 torch.load(weights_only=True) 載入 |
| `modelPackageManifest` | `preprocessing_state_path` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 凍結 normalization 參數相對路徑 |
| `modelPackageManifest` | `preprocessing_state_sha256` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 凍結 normalization 參數 SHA-256 |
| `modelPackageManifest` | `source_bundle_hash` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 模型程式碼 source bundle SHA-256 |
| `modelPackageManifest` | `environment_lock_hash` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 環境 lock SHA-256 |
| `modelPackageManifest` | `container_digest` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 模型建立容器 digest |
| `modelPackageManifest` | `model_card_stub_path` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | Model Card stub 相對路徑 |
| `modelPackageManifest` | `created_at` | Training Run / model packaging contract | Evaluation Center loader/validator、Model Registry | 建立時間 |
| `modelTemplateApproval` | `schema_version` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | Template approval schema 版本 |
| `modelTemplateApproval` | `template_id` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 模板 ID |
| `modelTemplateApproval` | `template_version` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 模板版本 |
| `modelTemplateApproval` | `template_sha256` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 模板程式碼／source bundle SHA-256 |
| `modelTemplateApproval` | `approved_by` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 核准者識別 |
| `modelTemplateApproval` | `approved_at` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 核准時間 |
| `modelTemplateApproval` | `approval_record_id` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 核准紀錄 ID |
| `modelTemplateApproval` | `created_at` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 建立時間 |
| `modelTemplateApproval` | `updated_at` | MIA Governance / model template reviewer | Evaluation Center、Model packaging | 最後更新時間（不可變核准僅新增版本） |
| `modelVersion` | `schema_version` | MIA Model Registry | Research UI、Human reviewer、Governance | ModelVersion schema 版本 |
| `modelVersion` | `model_version_id` | MIA Model Registry | Research UI、Human reviewer、Governance | Model Version 識別碼 |
| `modelVersion` | `model_id` | MIA Model Registry | Research UI、Human reviewer、Governance | Model 識別碼 |
| `modelVersion` | `version` | MIA Model Registry | Research UI、Human reviewer、Governance | 人類可讀版本（例如 v1） |
| `modelVersion` | `model_spec_id` | MIA Model Registry | Research UI、Human reviewer、Governance | 模型規格 ID |
| `modelVersion` | `model_spec_hash` | MIA Model Registry | Research UI、Human reviewer、Governance | 模型規格 canonical SHA-256 |
| `modelVersion` | `source_run_id` | MIA Model Registry | Research UI、Human reviewer、Governance | 來源 Training Run ID |
| `modelVersion` | `artifact_id` | MIA Model Registry | Research UI、Human reviewer、Governance | 來源 model artifact ID |
| `modelVersion` | `artifact_sha256` | MIA Model Registry | Research UI、Human reviewer、Governance | Model artifact SHA-256 |
| `modelVersion` | `dataset_snapshot_id` | MIA Model Registry | Research UI、Human reviewer、Governance | 訓練 dataset snapshot ID |
| `modelVersion` | `evaluation_report_id` | MIA Model Registry | Research UI、Human reviewer、Governance | 獨立 Evaluation Report ID |
| `modelVersion` | `status` | MIA Model Registry | Research UI、Human reviewer、Governance | MIA Model Registry 狀態 |
| `modelVersion` | `human_review_status` | MIA Model Registry | Research UI、Human reviewer、Governance | 人工審核狀態 |
| `modelVersion` | `created_at` | MIA Model Registry | Research UI、Human reviewer、Governance | 建立時間 |
| `modelVersion` | `updated_at` | MIA Model Registry | Research UI、Human reviewer、Governance | 最後更新時間 |
| `preprocessingSpec` | `schema_version` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Preprocessing spec schema 版本 |
| `preprocessingSpec` | `spec_id` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Preprocessing spec 識別碼 |
| `preprocessingSpec` | `operators` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 宣告式 preprocessing operator 順序清單 |
| `preprocessingSpec` | `operators[].operator` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 有限 operator 名稱 |
| `preprocessingSpec` | `operators[].implementation` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 實作函式或模組名稱（宣告式固定語意） |
| `preprocessingSpec` | `operators[].implementation_version` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 實作版本；MNE operator 必須與 manifest environment.mne_version 一致 |
| `preprocessingSpec` | `operators[].l_freq_hz` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Bandpass 低截止頻率（Hz） |
| `preprocessingSpec` | `operators[].h_freq_hz` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Bandpass 高截止頻率（Hz） |
| `preprocessingSpec` | `operators[].method` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Bandpass／resample 方法（例如 fir、fft） |
| `preprocessingSpec` | `operators[].phase` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Bandpass phase response（例如 zero） |
| `preprocessingSpec` | `operators[].fir_design` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | FIR design（例如 firwin） |
| `preprocessingSpec` | `operators[].fir_window` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | FIR window（例如 hamming） |
| `preprocessingSpec` | `operators[].padding` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Boundary padding 策略（例如 reflect_limited） |
| `preprocessingSpec` | `operators[].sampling_rate_hz` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Resample 目標取樣率（Hz） |
| `preprocessingSpec` | `operators[].tmin_s` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Epoch 起始秒數 |
| `preprocessingSpec` | `operators[].tmax_s` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Epoch 結束秒數 |
| `preprocessingSpec` | `operators[].reject_by_annotation` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 是否依 annotation 排除 epoch |
| `preprocessingSpec` | `operators[].normalization_method` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Normalization 方法（例如 zscore） |
| `preprocessingSpec` | `operators[].fit_scope` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | Normalization 統計只能 fit 在 train split |
| `preprocessingSpec` | `operators[].apply_to` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 套用 normalization 的 split 清單 |
| `preprocessingSpec` | `operators[].frozen_state_path` | Research/Preprocessing spec author | Dataset Snapshot builder、Training/Evaluation preprocessing validators | 凍結 normalization 參數在 model package 內的相對路徑；Evaluation 只能讀取不得重新 fit |
| `testEvaluationUsage` | `schema_version` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | Test usage schema 版本 |
| `testEvaluationUsage` | `evaluation_id` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 對應 Evaluation Report ID |
| `testEvaluationUsage` | `dataset_snapshot_id` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 使用之 snapshot ID |
| `testEvaluationUsage` | `test_split_hash` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 被使用的 test split hash |
| `testEvaluationUsage` | `model_version_id` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 受評模型版本 ID |
| `testEvaluationUsage` | `model_artifact_sha256` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 受評 artifact SHA-256 |
| `testEvaluationUsage` | `evaluator_version` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | Evaluator 契約版本 |
| `testEvaluationUsage` | `container_digest` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | Evaluation 容器 digest |
| `testEvaluationUsage` | `purpose` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 評鑑目的 |
| `testEvaluationUsage` | `operator` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 執行操作者 |
| `testEvaluationUsage` | `executed_at` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 執行時間 |
| `testEvaluationUsage` | `approval_id` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 正式 confirmatory 評鑑必須有核准 ID；exploratory 可為 null |
| `testEvaluationUsage` | `created_at` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 建立時間 |
| `testEvaluationUsage` | `updated_at` | MIA Evaluation Center usage ledger | Research Governance、Evaluation gate | 最後更新時間 |
| `trackerEvent` | `schema_version` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | Tracker event schema 版本 |
| `trackerEvent` | `event_id` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | UUID event_id（同步冪等鍵） |
| `trackerEvent` | `run_id` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | 所屬 Training Run ID（MIA 產生） |
| `trackerEvent` | `sequence_number` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | 每 Run 單調遞增 sequence |
| `trackerEvent` | `event_type` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | Tracker event 類型 |
| `trackerEvent` | `timestamp` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | MIA 控制平面時間 |
| `trackerEvent` | `payload` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | 已通過 TelemetrySanitizer 白名單的結構化 payload |
| `trackerEvent` | `payload_hash` | Tracker Adapter (LocalTracker event spool contract) | Tracker sync、Audit verifier | Payload canonical SHA-256 |
| `trainingJob` | `schema_version` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | TrainingJob schema 版本 |
| `trainingJob` | `job_id` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | Training Job 識別碼 |
| `trainingJob` | `execution_manifest_id` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | 綁定之 execution manifest ID |
| `trainingJob` | `dataset_snapshot_id` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | 綁定之 snapshot ID |
| `trainingJob` | `state` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | Job 狀態機狀態 |
| `trainingJob` | `attempt_count` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | 已建立／嘗試的 TrainingRun 次數 |
| `trainingJob` | `run_ids` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | 此 Job 產生的所有 Run（含失敗／aborted） |
| `trainingJob` | `created_at` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | 建立時間 |
| `trainingJob` | `updated_at` | MIA Training Job Service (future contract) | Scheduler、Worker、Research Registry | 最後更新時間 |
| `trainingRun` | `schema_version` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | TrainingRun schema 版本 |
| `trainingRun` | `run_id` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | Training Run 識別碼（MIA 產生） |
| `trainingRun` | `job_id` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 所屬 Job ID |
| `trainingRun` | `attempt` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | Job 內第幾次嘗試 |
| `trainingRun` | `worker_id` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 執行 Worker ID |
| `trainingRun` | `lease_id` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 執行期間 lease ID |
| `trainingRun` | `fencing_token` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 執行世代 fencing token |
| `trainingRun` | `execution_manifest_id` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 執行使用之 manifest ID |
| `trainingRun` | `status` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | Run 狀態 |
| `trainingRun` | `exit_reason` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 結束原因（成功或失敗代碼） |
| `trainingRun` | `tracking_status` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | Tracker 同步狀態 |
| `trainingRun` | `started_at` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 開始時間 |
| `trainingRun` | `finished_at` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 結束時間 |
| `trainingRun` | `created_at` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 建立時間 |
| `trainingRun` | `updated_at` | MIA Control Plane + Worker reporting contract | Research Registry、Evaluation Center、Tracker adapter | 最後更新時間 |
| `trainingWorkerProjection` | `schema_version` | MIA Governance (projection builder) | Training Worker、container mount verifier | Projection schema 版本 |
| `trainingWorkerProjection` | `projection_id` | MIA Governance (projection builder) | Training Worker、container mount verifier | Training Execution Projection 識別碼 |
| `trainingWorkerProjection` | `created_at` | MIA Governance (projection builder) | Training Worker、container mount verifier | 建立時間 |
| `trainingWorkerProjection` | `source_execution_manifest_id` | MIA Governance (projection builder) | Training Worker、container mount verifier | 來源 canonical execution manifest ID |
| `trainingWorkerProjection` | `execution_manifest_hash` | MIA Governance (projection builder) | Training Worker、container mount verifier | 來源 manifest canonical SHA-256 |
| `trainingWorkerProjection` | `dataset_snapshot_id` | MIA Governance (projection builder) | Training Worker、container mount verifier | 來源 snapshot ID |
| `trainingWorkerProjection` | `train_subject_ids` | MIA Governance (projection builder) | Training Worker、container mount verifier | 投影允許的 train subjects（pseudonymous） |
| `trainingWorkerProjection` | `validation_subject_ids` | MIA Governance (projection builder) | Training Worker、container mount verifier | 投影允許的 validation subjects（pseudonymous） |
| `trainingWorkerProjection` | `files` | MIA Governance (projection builder) | Training Worker、container mount verifier | 只包含 train/validation 的檔案清單；不得包含 test 檔名或 hash |
| `trainingWorkerProjection` | `files[].path` | MIA Governance (projection builder) | Training Worker、container mount verifier | Snapshot 內部相對路徑（僅 train/validation） |
| `trainingWorkerProjection` | `files[].subject_id` | MIA Governance (projection builder) | Training Worker、container mount verifier | Pseudonymous subject key |
| `trainingWorkerProjection` | `files[].size_bytes` | MIA Governance (projection builder) | Training Worker、container mount verifier | 檔案大小（bytes） |
| `trainingWorkerProjection` | `files[].sha256` | MIA Governance (projection builder) | Training Worker、container mount verifier | 檔案 SHA-256 |
| `trainingWorkerProjection` | `mounts` | MIA Governance (projection builder) | Training Worker、container mount verifier | Container 只掛載 train/validation 的宣告 |
| `trainingWorkerProjection` | `mounts[].split` | MIA Governance (projection builder) | Training Worker、container mount verifier | 允許掛載的 split |
| `trainingWorkerProjection` | `mounts[].mount_path` | MIA Governance (projection builder) | Training Worker、container mount verifier | Container 內掛載路徑 |
| `trainingWorkerProjection` | `mounts[].read_only` | MIA Governance (projection builder) | Training Worker、container mount verifier | 是否唯讀掛載 |
| `trainingWorkerProjection` | `projection_hash` | MIA Governance (projection builder) | Training Worker、container mount verifier | Projection canonical SHA-256（排除本欄位） |
| `workerHeartbeat` | `schema_version` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | Worker heartbeat schema 版本 |
| `workerHeartbeat` | `worker_id` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | Worker ID（request） |
| `workerHeartbeat` | `lease_id` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | Lease ID（request） |
| `workerHeartbeat` | `fencing_token` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | Fencing token（request） |
| `workerHeartbeat` | `accepted` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | MIA 控制平面是否接受 heartbeat（response） |
| `workerHeartbeat` | `server_time` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | MIA 控制平面時間（response） |
| `workerHeartbeat` | `lease_expires_at` | MIA Control Plane heartbeat response / Worker request | Worker、Scheduler | MIA 控制平面回報的 lease 到期時間（response） |
| `workerLease` | `schema_version` | MIA Training Job Service (lease contract) | Worker、fencing validator | Worker lease schema 版本 |
| `workerLease` | `lease_id` | MIA Training Job Service (lease contract) | Worker、fencing validator | Lease 識別碼 |
| `workerLease` | `job_id` | MIA Training Job Service (lease contract) | Worker、fencing validator | 被租用的 Job ID |
| `workerLease` | `worker_id` | MIA Training Job Service (lease contract) | Worker、fencing validator | 取得 lease 的 Worker ID |
| `workerLease` | `fencing_token` | MIA Training Job Service (lease contract) | Worker、fencing validator | 單調遞增執行世代 token |
| `workerLease` | `state` | MIA Training Job Service (lease contract) | Worker、fencing validator | Lease 狀態 |
| `workerLease` | `created_at` | MIA Training Job Service (lease contract) | Worker、fencing validator | Lease 建立時間（MIA 控制平面時間） |
| `workerLease` | `updated_at` | MIA Training Job Service (lease contract) | Worker、fencing validator | 最後更新時間（MIA 控制平面時間） |
| `workerLease` | `expires_at` | MIA Training Job Service (lease contract) | Worker、fencing validator | Lease 到期時間（MIA 控制平面時間，不信任 Worker 時鐘） |
| `workerRegistration` | `schema_version` | MIA Worker Registry | Scheduler、Worker auth | Worker registration schema 版本 |
| `workerRegistration` | `worker_id` | MIA Worker Registry | Scheduler、Worker auth | Worker 識別碼 |
| `workerRegistration` | `display_name` | MIA Worker Registry | Scheduler、Worker auth | Worker 顯示名稱 |
| `workerRegistration` | `device` | MIA Worker Registry | Scheduler、Worker auth | Worker 裝置類型 |
| `workerRegistration` | `gpu_model` | MIA Worker Registry | Scheduler、Worker auth | GPU 型號或 none |
| `workerRegistration` | `cpu_cores` | MIA Worker Registry | Scheduler、Worker auth | CPU core 數 |
| `workerRegistration` | `ram_gb` | MIA Worker Registry | Scheduler、Worker auth | RAM 容量（GB） |
| `workerRegistration` | `credential_fingerprint` | MIA Worker Registry | Scheduler、Worker auth | Worker 憑證 fingerprint；實際發放／輪替留待後續 change |
| `workerRegistration` | `created_at` | MIA Worker Registry | Scheduler、Worker auth | 建立時間 |
| `workerRegistration` | `updated_at` | MIA Worker Registry | Scheduler、Worker auth | 最後更新時間 |
