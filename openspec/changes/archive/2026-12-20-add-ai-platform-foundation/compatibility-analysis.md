# 既有架構相容性分析（只讀盤點）

- 日期：2026-12-20
- Change：`add-ai-platform-foundation`
- 範圍：僅盤點既有檔案與執行環境；**未修改** `backend/training/`、`backend/governance/`、`backend/server/`、`src/`、`datasets/`、`docker-compose*.yml`、`backend/Dockerfile`、`backend/requirements*.txt`、`package.json` 或既有 OpenSpec changes。

## 1. 現有訓練與治理能力

| 區域 | 實際內容 | Foundation 相容方式／缺口 |
| --- | --- | --- |
| `backend/training/train.py` | `train_baseline()`：先呼叫 `GovernanceService.read_for_use(..., action="training")` 與 `load_manifest()`，再對支援副檔名重驗 actual SHA-256（TOCTOU guard）；呼叫 `extract_epochs()` + `build_subject_splits()`，以 `torch.save({state_dict, config, seed, ...})` 存 fold checkpoint，輸出 `lineage.json`（`schema_version: 1`、run_id 以時間戳產生、splits、preprocessing、checkpoints、environment 只含 Python/MNE/torch/numpy/device）。 | Foundation **不重寫**此訓練器；未來以 `ExecutionManifest` + `TrainingRun` 包裝。現有 lineage 沒有 `TrainingJob`／attempt／fencing token、沒有 frozen test split 與獨立 Evaluation Center、checkpoint 不是 package manifest + `weights_only` 載入契約、沒有 model template 核准。 |
| `backend/training/preprocess.py` | `extract_epochs()` 硬編碼 filter（`raw.filter(l_freq, h_freq)` 預設參數）、resample、epoch 與 per-epoch/channel z-score；`event_map` 只看 annotation code（`T1`/`T2`），**未依 run 編號映射**（EEGMMIDB R04 與 R06 的 T1 語意不同）。 | Foundation 以 ADR-0003 宣告式 label／preprocessing spec 補齊；既有 preprocess 暫不修改，後續 change 再把 train-only normalization state 凍結到 model package。 |
| `backend/training/eegnet.py` | 現有 compact EEGNet baseline（PyTorch）。 | 未來 model template hash 可由 `eegnet.py` 等來源計算；本 change 只做紙上合約，不載入或改寫模型。 |
| `scripts/datasets/train_eeg_baseline.py` | CLI：呼叫 `GovernanceService` gate + `train_baseline()`，輸出 summary JSON。 | 不在本 change 修改；後續 `add-execution-manifest` 才接 Manifest／Job/Run。 |
| `backend/tests/test_training.py` | 以合成 FIF 測 training gate、hash 重驗、lineage 與 checkpoint hash。 | 本 change 不動既有測試；新增 `backend/tests/test_ai_platform_foundation.py` 與其並存。 |

## 2. Governance、manifest、approval、audit 與儲存

| 區域 | 實際內容 | Foundation 相容方式／缺口 |
| --- | --- | --- |
| `backend/governance/manifest.py` | `validate_manifest()` 嚴格允許欄位（含 `derivation`、`entries`）、`validate_approval()` 固定 `approved_for` 五動作與 `privacy_reviews`；`load_manifest()`／`load_approval()` 回傳 raw SHA-256。 | Foundation `DatasetSnapshot.source_datasets[]` 直接綁定既有 manifest/approval/license snapshot hash；不修改既有 manifest schema。 |
| `backend/governance/service.py` | `GovernanceService.verify_and_gate()`／`read_for_use()`／`materialize()` 以檔案型 storage（quarantine/downloads/raw/lockfiles）運作；derived EEG-DICOM materialize 走 derived 流程；gate decision 寫 audit JSONL。 | Foundation 保留 MIA Governance 為核准與隱私權威；Snapshot status 與 eligibility 分離，manifest 建立前重驗。現有 `materialize()` 只做 download gate 與 derived conversion，**沒有** Snapshot 物化、role-specific projection、mtime/size 快速檢查或 confirmatory full-hash 分級，這些是後續 `add-execution-manifest` 實作缺口。 |
| `backend/governance/audit.py` | `AuditLogger` 以每月 JSONL append-only 寫入，**沒有 prev_hash / entry_hash 雜湊鏈**。 | Foundation 定義 `auditEntry` schema + hash chain contract（tamper-evident）；既有 audit 檔案不修改，後續 change 再逐步接上雜湊鏈或 migration。 |
| 資料庫／PostgreSQL | 專案目前**沒有 PostgreSQL schema、SQLAlchemy 或 DB migration**；governance 以 JSON manifest／approval／lockfile 與 JSONL audit 為系統紀錄；`backend/requirements*.txt` 無 DB 或 MLflow 套件。 | Foundation 不新增 DB／依賴；`schema_version` 與 additive-only 規則已定義，真正資料庫 migration 留待 runtime change。 |
| `datasets/` 與本機資料 | `eegmmidb@1.0.0` manifest（60 entries／10 subjects）、approval（download/training/demo 核准，redistribution/remote_transfer 未核准）、ODC-By license snapshot；raw 60 EDF 已 materialize 於 `var/mia-data/raw/eegmmidb/1.0.0`。 | 紙上演練直接使用既有 60 EDF/10 subjects；不新增或修改 datasets metadata；EEGMMIDB 品質檢查結果與 hash 寫入 `paper-exercise.md` 與 `paper-exercise/data/`。 |

## 3. 後端 API、容器與前端邊界

| 區域 | 實際內容 | Foundation 相容方式／缺口 |
| --- | --- | --- |
| `backend/server/app.py` | FastAPI 端點：`GET /health`、`GET /updates/{filename}`、`GET /api/v1/datasets`、`GET /api/v1/datasets/{id}/{version}`、`POST .../verify`、`POST .../materialize`、`POST .../read`、`POST /api/v1/eeg/analyze`（可選 Bearer token）。**沒有** training、evaluation、tracker、worker 或 model registry API。 | Foundation 只定義 JSON Schema／contract validator 與模擬測試，**不新增或修改 route**；後續 `add-execution-manifest`、`add-evaluation-center` 才在 FastAPI 加 API。 |
| `backend/Dockerfile`、`docker-compose.yml` | 單一 `mia-backend` container（PyTorch 2.4.1 CUDA 12.1 cuDNN 9 runtime base），GPU reservation、healthcheck、volume `mia-data`；沒有 MLflow、PostgreSQL、MinIO、Redis、Worker container。 | Foundation 不新增任何 service／container；ADR-0001 環境欄位記錄 base image 版本並把 GPU/driver 標為 unmeasured；實際 container digest 與 training/eval container 隔離留待後續 change。 |
| `backend/requirements*.txt`、`package.json` | 無 MLflow／W&B／Optuna／jsonschema 套件；`.venv` 有 pytest、MNE 1.13.2、torch、pydicom、numpy、PyYAML，但 **jsonschema 未安裝**。 | Foundation JSON Schema validator 以純 Python stdlib 實作（不新增依賴）；YAML parser 使用既有 PyYAML（未改 requirements）。不呼叫 MLflow。 |
| `src/` Electron／renderer | 現有模組為 Home／DICOM／PACS／EEG／OpenSpec／Settings；沒有 AI Platform／Experiment／Model Registry UI；renderer 不直接接觸 Python training 套件。 | Foundation 不改任何 `src/` 檔案、不新增 UI；未來 UI 透過主程序/FastAPI gateway，不直接呼叫 MLflow。 |
| 既有 OpenSpec changes | `add-eeg-dicom-waveform-pipeline`（29/30，6.1 使用者驗收未勾）、`add-mia-demo-pacs-workflow`（25/26）、`add-dataset-governance-safe-demo`（18/19）；均已存在且未 archive。 | 本 change 不修改、不勾選、不 archive 這些 changes；新 AI Platform 工作完全獨立。 |

## 4. 本機執行環境與資料

- `.venv` Python 3.11.18；MNE `1.13.2`；PyTorch 版本由容器 base tag 與既有 requirements 支援；無 `jsonschema`、無 MLflow。
- 既有 `eegmmidb@1.0.0` manifest 含 60 entries，涵蓋 `S001`–`S010` 十位受試者、runs R04/R06/R08/R10/R12/R14。
- 紙上演練實測（唯讀）：
  - 60 個 EDF 全部存在且 size/SHA-256 與 manifest 相符。
  - 每個 recording 64 channels、160 Hz；sample count 為 19,680 或 20,000（duration 123.0／125.0 秒）。
  - Annotation 合計 T0=900、T1=454、T2=446；節奏與 PhysioNet EEGMMIDB 說明一致（T0 rest，T1/T2 依 run 類型分為 unilateral/bilateral imagery）。
- 原始 EDF header patient field 為 `X X X X` placeholder；本 change 唯讀，未修改任何 raw 檔案。

## 5. 相容性結論

1. Foundation 只新增設計文件、OpenSpec、`backend/ai_platform/` 契約套件與新測試，不修改既有 runtime、資料庫、訓練程式或依賴；既有 `npm`/Python 測試可獨立運行。
2. 既有 `backend/training` 的 lineage 可作為後續 `TrainingRun` 與 artifact 的輸入來源，但目前**不能**直接當成正式研究紀錄：缺少 job/run 分離、凍結 test split、獨立 evaluation、template 核准、fenced artifact upload、hash chain audit 與 train-only frozen normalization state。這些都由 Foundation specs 定義為後續 change 的實作前置條件。
3. 現有架構沒有 PostgreSQL schema，也沒有 MLflow；Foundation 不新增，避免先付運維成本與工具綁定。
4. 唯一需要後續 change 明確補強的 runtime Gate：training container 實際只掛載 train/validation、container 內讀取 test 失敗測試、snapshot 唯讀物化與 audit、LocalTracker SQLite WAL/磁碟滿行為、Evaluation container 受限執行與 models 載入沙箱、備份還原演練。這些在 Foundation 只到契約／validator／紙上演練層級，不宣稱已完成 runtime 實作。
