# Proposal

## Why

MIA 正從 EEG／DICOM／PACS 工作站擴展為病患資料瀏覽與 Medical AI Research & Model Lifecycle Platform。目前只有 `backend/training/` 的 EEG baseline（gate + MNE 前處理 + EEGNet + lineage JSON）與檔案型 Dataset Governance，尚無 Experiment Registry、TrainingJob／TrainingRun 分離、不可變 ExecutionManifest、Training/Evaluation 角色隔離、獨立 Evaluation Center、Model Registry 或正式 experiment tracking。

在安裝 MLflow、PostgreSQL、MinIO 或建立 Training/Evaluation 服務之前，必須先把研究資料模型、可重現性、資料不可變性、角色隔離、評鑑權威性與 PHI Gate 變成可驗證的契約；否則工具或 runtime 會先綁死 MIA 的研究資料結構。依三方架構審查定案，本 change 只交付 **ADR、契約、JSON Schema、validator、模擬契約測試與 EEGMMIDB 紙上演練**，停在 Apply 前等待人工審核。

## What Changes

- **ADR-0001 環境與重現性**：區分 Environment／Computational／Bitwise Reproducibility；第一版承諾前兩者；固定記錄 container／GPU／driver／CUDA／cuDNN／PyTorch／MNE／deterministic flags／seed；環境不一致標 `environment_mismatch`；tolerance policy 必須事前固定；CPU 只作數值比較基準，不取代 GPU 部署驗證。
- **ADR-0002 DatasetSnapshot 與隔離**：Snapshot 內容不可變、逐檔 SHA-256、quality report hash；lifecycle 與 governance eligibility 分離；pseudonymous subject namespace 與 external overlap 狀態；materialization 驗證分級（fast check 非密碼學證明；confirmatory 全量 hash）；Training Worker 只取得 train/validation projection，結構上不含 test 路徑／hash／subject／source_path；實際 container 掛載隔離列為後續實作 Gate。
- **ADR-0003 宣告式 Label／Preprocessing Spec**：有限 declarative YAML／JSON operators；canonical JSON hash；filter 必須固定 implementation、版本、phase、FIR/window、padding；normalization 必須 `train_only` 並凍結參數供 Evaluation 使用；EEGMMIDB 依 run 條件的 T1/T2 映射納入驗收案例；implementation version 與 manifest environment 不一致即拒絕。
- **Domain Schema、JSON Schema 與 validator**：新增 `backend/ai_platform/` 契約套件（stdlib-only JSON Schema subset validator + canonical SHA-256 + pure domain validators），涵蓋 ID、schema_version、狀態機、不可變 hash、additive-only 規則、Audit hash chain、Worker lease／fencing、Artifact 雙重 fencing、Event Spool 同步與 crash 規則、PHI 三層 Gate、Evaluation 權威性、TestEvaluationUsage、核准模板與 Model Registry 狀態。
- **EEGMMIDB 紙上演練**：使用本機既有 `eegmmidb@1.0.0` 實際 60 個 EDF（10 位受試者）完成 `DatasetSnapshot → Status → ExecutionManifest → Training projection → TrainingJob → TrainingRun(aborted) → TrainingRun(completed) → ArtifactRecord → EvaluationManifest → EvaluationReport → TestEvaluationUsage → ModelVersion(candidate)`，產出可重讀 JSON artifacts、欄位讀寫用途對照表與 `paper-exercise.md`。
- **相容性分析與未解問題**：唯讀盤點既有 training、governance、audit、FastAPI、Docker、前端與 OpenSpec changes；列出 P0/P1 待解與後續 change 邊界。
- **明確不在本 change 範圍**：不安裝或整合 MLflow；不實作 LocalTracker runtime（SQLite WAL）、Worker runtime、Training Job Service、Evaluation Service、新資料庫、大型 UI；不修改既有訓練程式、Governance runtime、FastAPI routes、Electron 程式或既有 OpenSpec changes；不使用 MLflow Model Registry；不執行跨機分散式訓練。

## Capabilities

### New Capabilities

- `ai-platform-domain-contracts`：定義 Foundation 的 ID 體系、schema versioning／immutability／additive-only 規則、狀態機、Audit hash chain、控制平面時間與 Worker credential 契約要求。
- `dataset-snapshot-contracts`：定義 DatasetSnapshot 不可變內容、檔案 SHA-256、lifecycle／eligibility 分離、subject pseudonym namespace、materialization 驗證分級、declarative label／preprocessing spec、train-only 凍結 normalization，以及 Training Worker projection 的角色隔離。
- `execution-manifest-contracts`：定義 ExecutionManifest 綁定與重驗、TrainingJob／TrainingRun 重試保留、Worker lease／fencing、Artifact upload 授權→staging→二次 fencing→available／orphan 的契約與 Worker API request/response Schema（僅契約與模擬測試）。
- `tracker-event-spool-contracts`：定義可替換 Tracker interface、LocalTracker append-only event spool 的 event_id 冪等／crash recovery／磁碟不足與損壞規則、`tracking_status`、PHI 三層 Gate 與 TelemetrySanitizer 白名單政策，以及 MLflow 延後且不作為核心依賴。
- `evaluation-authority-contracts`：定義獨立 Evaluation Manifest／Report、不信任訓練自報、環境重現與 tolerance policy、TestEvaluationUsage 確認性評鑑核准與 contamination risk、核准模板與 model package 最小可載入格式、MIA Model Registry 狀態與人工審核，以及第一版不使用 MLflow Model Registry。

### Modified Capabilities

（無；本 change 不變更既有 `remote-gpu-backend`、`eeg-viewer`、`dicom-viewer`、`workbench-layout` 等 capability 行為。）

## Impact

- 新增：`docs/adr/0001-*`、`0002-*`、`0003-*`；`backend/ai_platform/`（schema bundle、canonical/schema validator、domain validators、paper exercise）；`backend/tests/test_ai_platform_foundation.py`；`openspec/changes/add-ai-platform-foundation/`（proposal／design／5 delta specs／tasks／paper-exercise／compatibility-analysis／data artifacts）。
- 既有 runtime、資料庫、訓練程式、FastAPI、Electron 與依賴檔皆不修改；無新 pip／npm 依賴。YAML 解析使用環境既有 PyYAML，核心 JSON／驗證器僅用 Python stdlib。
- 後續 change 依賴：人工審核本 Foundation 後，才開 `add-tracker-and-event-spool`、`add-execution-manifest`、`add-evaluation-center` 等；MLflow adapter（`add-mlflow-tracker`）延後至有實際比較需求再評估。
